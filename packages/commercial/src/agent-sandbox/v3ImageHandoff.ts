/** Selfhost only. The immutable image is warmed on the release train; a
 * browser stays on the master while the sole state owner changes at a turn
 * boundary. No extra gateway with an attached user volume, and no force-rm.
 */
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RUNTIME_CHANNEL_LABEL_KEY } from "../compute-pool/containerService.js";
import {
  atImageBoundary, cancelImageReservation, claimImagePeers, imageBoundaryEdge,
  IMAGE_VERIFY_BURST_MS, signalImageBoundary, withdrawImageYield,
} from "../dispatch/imageHandoffGate.js";
import { isContainerStopFenced } from "../dispatch/containerStopFence.js";
import { isV5Channel } from "../runtimeChannel.js";
import { RUNTIME_BOOT_HASH_LABEL_KEY, RUNTIME_RELEASE_LABEL_KEY } from "./platformBundle.js";
import { RUNTIME_MOUNT_MODE_LABEL_KEY, RUNTIME_MOUNT_MODE_SYMLINK } from "./runtimeSymlinkMount.js";
import { SYNTHETIC_EVAL_MANIFEST_LABEL } from "./syntheticEvalOverlay.js";
import { markCandidateRetiringProtectedInTx, resolveReadyDesiredRuntime } from "./v3staleRuntimeRoll.js";
import {
  releaseAbandonedImageDrain, runStaleRollPrepareRequest, runStaleRollRetireRequest, stopDockerThenConvergeVanished,
} from "./v3staleRuntimeRollStop.js";
import { canHandoffLocalVolumes } from "./handoffVolumes.js";
import { turnHostFull, turnHostServing } from "./turnHostCapacity.js";
import { getV3ContainerStatus } from "./v3supervisor.js";
import {
  V3_MANAGED_LABEL_KEY, V3_UID_LABEL_KEY, supervisorLog,
  type V3ContainerStatus, type V3SupervisorDeps, type VerifySurface,
} from "./v3supervisor/types.js";

const IMAGE = /^sha256:[0-9a-f]{64}$/;
const DIGEST = /^[0-9a-f]{12}$/;
const RELEASE = /^rel-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;
type Wake = (uid: bigint) => Promise<unknown>;

function validBundle(t: NonNullable<V3SupervisorDeps["runtimeTuple"]>): boolean {
  return !!t.bundleResolvedPath && !!t.platformRoot && IMAGE.test(t.imageId ?? "") &&
    DIGEST.test(t.bootHash ?? "") && DIGEST.test(t.bundleRev ?? "") &&
    t.bundleRev === basename(t.bundleResolvedPath);
}

export function matchesImageReceipt(deps: V3SupervisorDeps, raw: string): boolean {
  const t = deps.runtimeTuple;
  if (!t?.releaseResolvedPath || !validBundle(t) ||
      !RELEASE.test(basename(t.releaseResolvedPath)) ||
      t.releaseResolvedPath !== t.releasePath || raw.length > 1024) return false;
  try {
    const p = JSON.parse(raw);
    return p?.version === 1 && p.imageReady === true && !p.disabled &&
      p.image === t.imageId && p.boot === t.bootHash && p.release === basename(t.releaseResolvedPath) &&
      p.bundle === t.bundleRev && typeof p.sha256 === "string" && SHA.test(p.sha256) &&
      typeof p.abi === "string" && SHA.test(p.abi);
  } catch { return false; }
}

// This file is published atomically *after* the locked, networkless image
// probe. Do not infer readiness from a mutable Docker tag or the live symlink.
async function sealedPointer(deps: V3SupervisorDeps): Promise<string> {
  const root = deps.runtimeTuple?.platformRoot;
  if (!root) return "";
  const dir = join(root, "turn-generations");
  const file = join(dir, "current.json");
  try {
    const [parent, stat] = await Promise.all([lstat(dir), lstat(file)]);
    if (!parent.isDirectory() || !stat.isFile() || stat.size > 1024 ||
        [parent, stat].some(s => s.uid !== 0 || (s.mode & 0o022) !== 0)) return "";
    return await readFile(file, "utf8");
  } catch { return ""; }
}

function eligible(deps: V3SupervisorDeps, s: V3ContainerStatus): boolean {
  return isV5Channel() && s.state === "running" && !s.retiring && !isContainerStopFenced(s.containerId) &&
    !!deps.selfHostId && s.hostId === deps.selfHostId && !!s.dockerContainerId &&
    !!s.imageId && IMAGE.test(s.imageId) &&
    s.labels?.[V3_MANAGED_LABEL_KEY] === "1" && s.labels[V3_UID_LABEL_KEY] === String(s.userId) &&
    s.labels[RUNTIME_CHANNEL_LABEL_KEY] === "v5" && !s.labels[SYNTHETIC_EVAL_MANIFEST_LABEL];
}

// Match the loader's immutable boot ABI, not the current symlink, an HTTP
// error, or a transient "not ready". A compatible host keeps all its pins.
async function sealedBootAbi(source: string): Promise<string> {
  const file = join(source, "packages/gateway/dist/turn-core.abi");
  try {
    if (await realpath(file) !== file) return "";
    const stat = await lstat(file);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || stat.size > 128) return "";
    return (await readFile(file, "utf8")).trim();
  } catch { return ""; }
}

function hasSealedMount(s: V3ContainerStatus, source: string): boolean {
  const mounts = s.runtimeInspection?.mounts.filter(m => m.destination === "/opt/openclaude");
  return mounts?.length === 1 && mounts[0]!.source === source && mounts[0]!.type === "bind" && !mounts[0]!.rw;
}

type Change = "image" | "boot" | "abi" | "capacity";
async function coldChange(
  deps: V3SupervisorDeps, s: V3ContainerStatus, raw: string, readAbi: typeof sealedBootAbi,
  confirmedCapacity = false,
): Promise<Change | undefined> {
  if (!eligible(deps, s) || !matchesImageReceipt(deps, raw)) return;
  const target = JSON.parse(raw);
  if (s.imageId !== target.image) return "image";
  const labels = s.labels!;
  const release = labels[RUNTIME_RELEASE_LABEL_KEY] ?? "";
  const boot = labels[RUNTIME_BOOT_HASH_LABEL_KEY] ?? "";
  if (!RELEASE.test(release) || !DIGEST.test(boot) ||
      labels[RUNTIME_MOUNT_MODE_LABEL_KEY] === RUNTIME_MOUNT_MODE_SYMLINK ||
      (release === target.release && boot === target.boot)) return;

  // Construct the path from the supervisor's validated root. Never open a
  // path supplied by Docker. Require the inspected ID and one direct RO bind.
  const source = join(dirname(deps.runtimeTuple!.releaseResolvedPath!), release);
  if (!hasSealedMount(s, source)) return;
  if (await readAbi(deps.runtimeTuple!.releaseResolvedPath!) !== target.abi) return;
  if (boot !== target.boot) return "boot";
  const abi = await readAbi(source);
  if (SHA.test(abi) && abi !== target.abi) return "abi";
  // The probe is a scheduling hint, never an authority. Under PG locks
  // recheck immutable evidence only, never wait for a container round-trip.
  if (abi === target.abi && deps.bridgeSecret &&
      (confirmedCapacity || await turnHostFull(s, release, target.release))) return "capacity";
}

async function inspectBoundary(deps: V3SupervisorDeps, s: V3ContainerStatus, release: string) {
  // A visible row might be a terminal CAS still awaiting commit. Count any
  // such row as busy. Return one stable reader's identity solely to distinguish
  // an unrelated long turn from the final CAS that woke this check.
  const r = await deps.pool.query<{version: string; busy: boolean; overlap: boolean; reader: string | null}>(
    `SELECT lock_version::text AS version, active.n > 0 AS busy, active.steady > 1 AS overlap, active.reader
      FROM deploy_state CROSS JOIN (
        SELECT count(*) AS n, count(*) FILTER (WHERE steady) AS steady,
               min(dispatch_id::text) FILTER (WHERE steady) AS reader FROM (
          SELECT dispatch_id, xmax = 0 AS steady FROM turn_dispatches
           WHERE agent_container_id=$1::bigint AND status IN ('admitted','accepted','rejecting')
           LIMIT 2
        ) AS visible
      ) AS active
      WHERE singleton=true AND phase='stable' AND candidate_slot IS NULL AND active_release=$2::text`,
    [String(s.containerId), release],
  );
  return r.rows[0];
}

function allowOtherTurns(id: number, edge: symbol | undefined, snapshot: { overlap: boolean; reader: string | null }) {
  if (snapshot.overlap) withdrawImageYield(id, edge);
  else if (snapshot.reader) withdrawImageYield(id, edge, snapshot.reader);
}

// Parallel read-only preflight, before any browser or gateway is parked.
// Neither result is reused as admission by the replacement writer.
async function checkHandoffTarget(deps: V3SupervisorDeps, status: V3ContainerStatus, image: string | undefined): Promise<boolean> {
  if (!image) return false;
  const [target, volumesReady] = await Promise.all([
    deps.docker.getImage(deps.image).inspect().catch(() => null),
    canHandoffLocalVolumes(deps, status),
  ]);
  return volumesReady && !!target && target.Id === image &&
    target.Config?.Labels?.["oc.runtime.features"]?.split(/\s+/).includes("v3-sink") === true;
}

async function handoff(
  deps: V3SupervisorDeps, status: V3ContainerStatus, release: string, retry: () => Promise<void>,
  readPointer: typeof sealedPointer, readAbi: typeof sealedBootAbi,
): Promise<"defer" | "removed"> {
  const id = status.containerId;
  let edge = imageBoundaryEdge(id);
  const desired = resolveReadyDesiredRuntime(deps);
  if (!desired) { atImageBoundary(id); return "defer"; }
  const raw = await readPointer(deps);
  const change = await coldChange(deps, status, raw, readAbi);
  if (edge !== imageBoundaryEdge(id)) return "defer";
  if (!change) { atImageBoundary(id); return "defer"; }
  // Arm before querying PG: the last terminal may commit between the
  // snapshot and its delivery. Never wait another sweep for that edge.
  if (!edge) {
    atImageBoundary(id, retry);
    edge = imageBoundaryEdge(id);
  }
  const snapshot = await inspectBoundary(deps, status, release);
  if (edge !== imageBoundaryEdge(id)) return "defer";
  if (!snapshot?.version) { atImageBoundary(id); return "defer"; }
  const defer = () => {
    if (imageBoundaryEdge(id) === edge) {
      atImageBoundary(id, retry);
      cancelImageReservation(id);
    }
    return "defer" as const;
  };
  if (snapshot.busy !== false) {
    allowOtherTurns(id, edge, snapshot);
    return defer();
  }

  const ready = await checkHandoffTarget(deps, status, desired.imageId);
  if (edge !== imageBoundaryEdge(id)) return "defer";
  if (!ready) {
    atImageBoundary(id);
    return "defer";
  }
  const gate = claimImagePeers(id);
  if (!gate) return defer();
  const row = { id, userId: status.userId, containerInternalId: status.dockerContainerId };
  // Only the protected, just-verified five-volume path may attest continuity.
  // Legacy gateways still see an opaque image: owner and do a full export.
  const prefix = deps.protectLocalVolumes === true && isV5Channel() ? "image:local-volumes:" : "image:";
  const owner = prefix + id + ":" + randomUUID();
  let finish: "wait" | "resume" | "replace" = "wait";
  let cancelOwner: string | undefined;
  try {
    const started = Date.now();
    const prepared = await runStaleRollPrepareRequest(deps, status, owner);
    if (prepared.kind === "busy") {
      finish = "resume";
      return defer();
    }
    if (prepared.kind !== "accepted" || !prepared.supportsRetire) return "defer";
    // Zero recent-activity grace ONLY here. Open work is still barred twice:
    // by the gateway itself and by a new PG snapshot under the admission lock.
    finish = "replace"; // includes ambiguous COMMIT or a transport exception
    const mark = await markCandidateRetiringProtectedInTx(
      deps, row, desired, snapshot.version, 0, started, Date.now, supervisorLog,
      { release, stillCurrent: async () => {
        if (await coldChange(deps, status, raw, readAbi, change === "capacity") !== change) return false;
        return await readPointer(deps) === raw && gate.idle() && !isContainerStopFenced(id);
      } },
    );
    if (mark.kind !== "marked") {
      finish = "wait";
      // Only these two results confirm the exact active writer under lock
      // and a successful ROLLBACK before any UPDATE. Other skips keep TTL.
      const rolledBack = mark.kind === "stop_batch" || mark.reason === "skippedDrainFailed";
      if (rolledBack && prepared.supportsCancel) cancelOwner = owner;
      return defer();
    }
    atImageBoundary(id);
    // The new browser binding joins this very same ensure singleflight; do not
    // await it here. Its socket receives no ACK until normal durable admission.
    gate.finish(true);
    const retired = await runStaleRollRetireRequest(deps, status, owner);
    if (retired.kind !== "retired") throw new Error("retire unconfirmed");
    const result = await stopDockerThenConvergeVanished(
      deps, row, mark.hostUuid, owner, ["committed_image_handoff"], false, supervisorLog,
    );
    if (result.kind !== "swept") throw new Error("image stop unconfirmed");
    supervisorLog.info("image handoff: writer retired", {
      containerId: id, uid: row.userId, image: desired.imageId, release: desired.release, change,
    });
    return "removed";
  } finally {
    // An ambiguous COMMIT must never release queued input onto the old link.
    if (finish === "wait") await releaseAbandonedImageDrain(deps, status, cancelOwner);
    gate.finish(finish === "replace");
  }
}

// Only called for the currently deployed, sealed receipt. Do not refill an
// idle writer that is about to be replaced. An unrelated active turn, by
// contrast, is not a dependency of a host-only PR. Session contention stays
// under normal atomic origin admission.
async function surfaceReady(
  current: V3ContainerStatus, raw: string, busy: boolean,
  scope: VerifySurface | undefined, serving: typeof turnHostServing,
) {
  if (busy && scope?.surface === "master") return true;
  const target = JSON.parse(raw);
  const base = current.labels?.[RUNTIME_RELEASE_LABEL_KEY] ?? "";
  if (!RELEASE.test(base)) return false;
  const turnOnly = busy && scope?.surface === "turn";
  if (current.imageId !== target.image || current.labels?.[RUNTIME_BOOT_HASH_LABEL_KEY] !== target.boot) {
    // A separate image's planner alone never proves execution. Require a
    // live factory bound to the exact core digest in the sealed receipt.
    return turnOnly && await serving(current, base, target.release, true, target.sha256);
  }
  return serving(current, base, target.release, turnOnly);
}

export function makeImageHandoff(
  deps: V3SupervisorDeps, release: string, wake: Wake,
  readPointer = sealedPointer, readAbi = sealedBootAbi, serving = turnHostServing,
): NonNullable<V3SupervisorDeps["imageHandoff"]> {
  type Denial = { id: number; edge: symbol; raw: string };
  const checks = new Map<number, { until: number; result: Promise<boolean | Denial> }>();
  const resume = async (uid: number, expected: string) => {
    try {
      const current = await getV3ContainerStatus(deps, uid);
      if (current?.dockerContainerId !== expected) return;
      let edge = imageBoundaryEdge(current.containerId);
      if (!await coldChange(deps, current, await readPointer(deps), readAbi)) {
        if (imageBoundaryEdge(current.containerId) === edge) atImageBoundary(current.containerId);
        return;
      }
      if (imageBoundaryEdge(current.containerId) !== edge) return;
      if (!edge) {
        atImageBoundary(current.containerId, () => resume(uid, expected));
        edge = imageBoundaryEdge(current.containerId);
      }
      // Discovery must not turn a busy PG row into periodic foreground
      // readiness/self-heal attempts. The singleflight repeats this check.
      const snapshot = await inspectBoundary(deps, current, release);
      if (imageBoundaryEdge(current.containerId) !== edge) return;
      if (!snapshot?.version) { atImageBoundary(current.containerId); return; }
      if (snapshot.busy !== false) {
        atImageBoundary(current.containerId, () => resume(uid, expected));
        allowOtherTurns(current.containerId, edge, snapshot);
        cancelImageReservation(current.containerId);
        return;
      }
      await wake(BigInt(uid));
    } catch {
      supervisorLog.warn("image handoff: background ensure deferred", { uid });
    }
  };
  const probe = async (uid: number, scope?: VerifySurface): Promise<boolean | Denial> => {
    const current = await getV3ContainerStatus(deps, uid);
    if (!current || !deps.runtimeTuple?.releasePath) return false;
    if (current.retiring && current.hostId === deps.selfHostId) return true;
    if (!eligible(deps, current)) return false;

    // The success outbox can be delivered after survivor commit but BEFORE
    // the sealed pointer is published. Missing cold-change proof is NOT
    // evidence of activation. Defer only the bounded verify callback; an
    // old, absent or disabled pointer never grants permission to recycle.
    const raw = await readPointer(deps);
    if (!matchesImageReceipt(deps, raw)) return true;
    const edge = imageBoundaryEdge(current.containerId);
    const snapshot = await inspectBoundary(deps, current, release);
    if (!snapshot?.version) return true;
    if (await surfaceReady(current, raw, snapshot.busy, scope, serving)) {
      return await readPointer(deps) !== raw || imageBoundaryEdge(current.containerId) !== edge;
    }
    if (!await coldChange(deps, current, raw, readAbi)) return true;
    const id = current.containerId;
    if (imageBoundaryEdge(id) !== edge) return true;
    atImageBoundary(id, () => resume(uid, current.dockerContainerId));
    // Coalesce same-tick ready probes with the terminal path. A first arm
    // also covers a terminal that raced this initial observation.
    if (!snapshot.busy || !edge) signalImageBoundary(id, 0);
    allowOtherTurns(id, edge, snapshot);
    const armed = imageBoundaryEdge(id);
    return snapshot.busy === true && armed ? { id, edge: armed, raw } : true;
  };
  return {
    retire: s => handoff(deps, s, release, () => resume(s.userId, s.dockerContainerId), readPointer, readAbi),
    async beforeVerify(userId, scope) {
      // A verification turn must not become a new reader of the very old
      // runtime it is supposed to verify. Do not provision a missing writer.
      const uid = Number(userId);
      if (!Number.isSafeInteger(uid) || uid <= 0 || !isV5Channel()) return false;
      // A denial cached for the whole writer must not mask a narrow PR.
      // Conversely, never cache an exception as a whole-writer decision.
      if (scope) return scope.release !== release || await probe(uid, scope) !== false;
      // Scope is this immutable supervisor generation and uid. Join only a
      // proven cold, busy denial. A positive, error, or unknown result must
      // never authorize another caller, including concurrent waiters.
      const prior = checks.get(uid);
      if (prior && performance.now() < prior.until) {
        const controller = new AbortController();
        const denial = await Promise.race([
          prior.result,
          delay(Math.max(0, prior.until - performance.now()), undefined, { signal: controller.signal, ref: false }),
        ]).catch(() => undefined).finally(() => controller.abort());
        if (typeof denial === "object" && await readPointer(deps) === denial.raw &&
            performance.now() < prior.until && checks.get(uid) === prior &&
            imageBoundaryEdge(denial.id) === denial.edge) return true;
      }
      const check = { until: performance.now() + IMAGE_VERIFY_BURST_MS, result: probe(uid) };
      if (checks.size >= 512) checks.delete(checks.keys().next().value!);
      checks.set(uid, check);
      let retain = false;
      try {
        const result = await check.result;
        retain = typeof result === "object";
        return result !== false;
      } finally {
        if (!retain && checks.get(uid) === check) checks.delete(uid);
      }
    },
    discover: imageDiscovery(deps, readPointer, resume),
  };
}

function imageDiscovery(
  deps: V3SupervisorDeps, readPointer: typeof sealedPointer,
  resume: (uid: number, expected: string) => Promise<void>,
) {
  let afterId = "";
  return async (limit: number) => {
    if (limit < 1 || !isV5Channel()) return 0;
    const raw = await readPointer(deps);
    if (!matchesImageReceipt(deps, raw)) return 0;
    const target = JSON.parse(raw);
    let reserved = 0;
    const rows = await deps.docker.listContainers({ filters: { label: [
      V3_MANAGED_LABEL_KEY + "=1", RUNTIME_CHANNEL_LABEL_KEY + "=v5",
    ] } });
    // The Docker list is only a hint. Resolve PG ownership and inspect the
    // exact ID again; never provision a user from a label.
    // Do not starve other users behind a full batch of long-running turns.
    const stale = rows.filter(c => c.ImageID && (c.ImageID !== target.image ||
      c.Labels?.[RUNTIME_BOOT_HASH_LABEL_KEY] !== target.boot ||
      c.Labels?.[RUNTIME_RELEASE_LABEL_KEY] !== target.release))
      .sort((a, b) => a.Id.localeCompare(b.Id));
    const start = Math.max(0, stale.findIndex(c => c.Id > afterId));
    for (let i = 0; i < stale.length; i++) {
      const c = stale[(start + i) % stale.length]!;
      afterId = c.Id;
      const uid = Number(c.Labels?.[V3_UID_LABEL_KEY]);
      if (!Number.isSafeInteger(uid) || uid < 1) continue;
      await resume(uid, c.Id);
      if (++reserved >= limit) break;
    }
    return reserved;
  };
}
