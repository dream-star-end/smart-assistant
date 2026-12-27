/**
 * Shared non-force retiring container cleanup & vanish convergence helpers (OCV5-944).
 *
 * Enforces the durable retiring generation invariant:
 *   - NEVER calls `force: true` remove on a container whose `docker stop` is still in flight;
 *   - NEVER marks `agent_containers.state = 'vanished'` (which would allow a replacement
 *     container to mount the same user volumes concurrently) until `inspectContainerStopState`
 *     confirms `"stopped"` or `"gone"`.
 *
 * Layer: app-container (L4). Zero `process.env`, zero `node:http`, zero `interface-ws`, zero cycles.
 */

import { randomUUID } from "node:crypto";
import { createLimitRegistry } from "@openclaude/kernel";
import type { PoolClient } from "pg";
import { computeInboundNonce } from "../bridgeSecret.js";
import { removeCodexContainerAuthDir } from "../codex-auth/codexAuthFile.js";
import { DEFAULT_V3_CODEX_CONTAINER_DIR } from "../codex-auth/constants.js";
import { removeContainerSavingLogs } from "../compute-pool/containerLogArchive.js";
import {
  readTunnelHttpResponse,
  readTunnelStatusLineOnly,
  type TunnelReadableSocket,
} from "../compute-pool/tunnelHttpFraming.js";
import {
  acquireContainerStopInFlight,
  clearContainerStopTaint,
  isContainerStopInFlight,
  markContainerStopTainted,
} from "../dispatch/containerStopFence.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import { settleCc5ReleaseAfterDockerCleanup } from "./v3supervisor/cc5ReleaseCleanup.js";
import {
  beginCc5Release,
  markV3ContainerVanished,
  tryAcquireUserLifecycleLock,
  type V3ContainerStatus,
  type V3SupervisorDeps,
} from "./v3supervisor.js";

export const STALE_ROLL_STOP_TIMEOUT_SEC = 5;

export interface RuntimeRecycleDrainResponseMeta {
  httpStatus?: number;
  truncated?: true;
  supportsRetire?: boolean;
  supportsCancel?: boolean;
  cancelled?: boolean;
  retired?: boolean;
  reason?: string;
}

// Unknown modes are treated as prepare by older gateways. Never infer a
// cancellation capability or acknowledgement from HTTP success alone.
function imageDrainFlags(p: Record<string, unknown>): RuntimeRecycleDrainResponseMeta {
  if (p.ok !== true || p.retired !== undefined || p.reason !== undefined || p.renewed !== undefined) return {};
  if (p.cancelled === true && p.drainTtlMs === 0 && p.supportsRetire === undefined && p.supportsCancel === undefined) {
    return { cancelled: true };
  }
  if (p.supportsCancel === true && p.supportsRetire === true && p.cancelled === undefined &&
      typeof p.drainTtlMs === "number" && Number.isSafeInteger(p.drainTtlMs) && p.drainTtlMs > 0) {
    return { supportsCancel: true };
  }
  return {};
}

export function parseDrainResponseJson(
  body: string,
  httpStatus?: number,
): RuntimeRecycleDrainResponseMeta | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const parsed = raw as Record<string, unknown>;
    return {
      ...imageDrainFlags(parsed),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(parsed.supportsRetire === true ? { supportsRetire: true } : {}),
      ...(parsed.retired === true ? { retired: true } : {}),
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
    };
  } catch {
    return undefined;
  }
}

const DRAIN_TUNNEL_MAX_BYTES = 16 * 1024;

export async function readRemoteRuntimeRecycleDrainStatus(
  socket: TunnelReadableSocket,
  timeoutMs: number,
  options: {
    onResponseMeta?: (meta: RuntimeRecycleDrainResponseMeta) => void;
    onConflictReason?: (reason?: string) => void;
  },
): Promise<number | null> {
  const wantsBody = Boolean(options.onResponseMeta || options.onConflictReason);
  if (!wantsBody) {
    return readTunnelStatusLineOnly(socket, timeoutMs, DRAIN_TUNNEL_MAX_BYTES);
  }
  const resp = await readTunnelHttpResponse(
    socket,
    timeoutMs,
    DRAIN_TUNNEL_MAX_BYTES,
    (head) => Boolean(options.onResponseMeta || head.statusCode === 409),
  );
  if (!resp) return null;
  const { head, body } = resp;
  if (!options.onResponseMeta && head.statusCode !== 409) {
    return head.statusCode;
  }
  const meta: RuntimeRecycleDrainResponseMeta =
    body !== null
      ? (parseDrainResponseJson(body.toString("utf8"), head.statusCode)
          ?? { httpStatus: head.statusCode, truncated: true })
      : { httpStatus: head.statusCode, truncated: true };
  options.onResponseMeta?.(meta);
  if (head.statusCode === 409) options.onConflictReason?.(meta.reason);
  if (head.statusCode === 200 && options.onResponseMeta && meta.truncated) {
    return null;
  }
  return head.statusCode;
}

export function buildDrainRequestHeaders(
  bridgeSecret: string,
  containerId: number,
  ownerToken?: string,
  mode?: "prepare" | "retire" | "cancel",
): Record<string, string> {
  return {
    "x-openclaude-container-id": String(containerId),
    "x-openclaude-inbound-nonce": computeInboundNonce(bridgeSecret, containerId),
    ...(ownerToken ? { "x-openclaude-drain-owner": ownerToken } : {}),
    ...(mode === "retire" || mode === "cancel" ? { "x-openclaude-drain-mode": mode } : {}),
    "content-length": "0",
  };
}

export interface DockerContainerDiagSnapshot {
  state: string;
  lastWsActivity: Date | null;
  containerInternalId: string | null;
  updateRequired: boolean;
  openMigration: boolean;
}

export interface RetiringContainerRef {
  id: number;
  userId: number;
  containerInternalId: string;
}

export type InspectedStopState = "stopped" | "gone" | "running" | "unknown";

export function isDockerHttpStatusCode(err: unknown, code: number): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { statusCode?: unknown; httpStatus?: unknown };
  return e.statusCode === code || e.httpStatus === code;
}

export function resolveRoutableCleanupTarget(
  deps: V3SupervisorDeps,
  hostUuid: string | null,
): { routable: true; isRemote: boolean } | { routable: false } {
  const isMultiHost = typeof deps.selfHostId === "string" && deps.containerService !== undefined;
  if (hostUuid === null && isMultiHost) return { routable: false };
  const isRemote =
    typeof hostUuid === "string"
    && hostUuid !== ""
    && typeof deps.selfHostId === "string"
    && hostUuid !== deps.selfHostId;
  if (isRemote && deps.containerService === undefined) return { routable: false };
  return { routable: true, isRemote };
}

export async function queryDockerContainerDiagSnapshot(
  client: PoolClient,
  containerId: number,
): Promise<DockerContainerDiagSnapshot | null> {
  const r = await client.query<{
    state: string;
    last_ws_activity: Date | null;
    container_internal_id: string | null;
    update_required?: boolean;
    open_migration: boolean;
  }>(
    `SELECT c.state,
            c.last_ws_activity,
            c.container_internal_id,
            c.update_required,
            EXISTS (
              SELECT 1 FROM agent_migrations m
               WHERE m.agent_container_id = c.id
                 AND m.phase NOT IN ('committed', 'rolled_back')
            ) AS open_migration
       FROM agent_containers c
      WHERE c.id = $1::bigint
        AND c.runtime_channel = $2::text
        AND c.runtime_kind = 'docker'`,
    [String(containerId), getRuntimeChannel()],
  );
  if ((r.rowCount ?? 0) === 0 || !r.rows[0]) return null;
  const rec = r.rows[0];
  const openMig: unknown = rec.open_migration;
  const updReq: unknown = rec.update_required;
  return {
    state: rec.state,
    lastWsActivity: rec.last_ws_activity,
    containerInternalId: rec.container_internal_id ?? null,
    updateRequired: updReq === true || updReq === "t",
    openMigration: openMig === true || openMig === "t",
  };
}

const CONFIRMED_STOPPED_LIFECYCLE_STATES: ReadonlySet<string> = new Set([
  "created",
  "exited",
  "dead",
]);

const NON_STOPPED_LIFECYCLE_STATES: ReadonlySet<string> = new Set([
  "running",
  "paused",
  "restarting",
  "removing",
]);

function classifyContainerLifecycleStatus(rawStatus: string): InspectedStopState {
  const normalized = rawStatus.trim().toLowerCase();
  if (CONFIRMED_STOPPED_LIFECYCLE_STATES.has(normalized)) return "stopped";
  if (NON_STOPPED_LIFECYCLE_STATES.has(normalized)) return "running";
  return "unknown";
}

function hasActiveLifecycleFlag(
  running: unknown,
  paused: unknown,
  restarting: unknown,
): boolean {
  return running === true || paused === true || restarting === true;
}

function classifyDockerInspectState(stateObj: {
  Running?: unknown;
  Paused?: unknown;
  Restarting?: unknown;
  Status?: unknown;
}): InspectedStopState {
  if (hasActiveLifecycleFlag(stateObj.Running, stateObj.Paused, stateObj.Restarting)) {
    return "running";
  }
  if (typeof stateObj.Status === "string") {
    return classifyContainerLifecycleStatus(stateObj.Status);
  }
  return stateObj.Running === false ? "stopped" : "unknown";
}

function classifyRemoteInspectState(raw: unknown): InspectedStopState {
  if (typeof raw === "string") {
    return classifyContainerLifecycleStatus(raw);
  }
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as {
      running?: unknown;
      paused?: unknown;
      restarting?: unknown;
      status?: unknown;
    };
    if (hasActiveLifecycleFlag(obj.running, obj.paused, obj.restarting)) {
      return "running";
    }
    if (typeof obj.status === "string") {
      return classifyContainerLifecycleStatus(obj.status);
    }
    return obj.running === false ? "stopped" : "unknown";
  }
  return "unknown";
}

export async function inspectContainerStopState(
  deps: V3SupervisorDeps,
  cid: string,
  hostUuid: string | null,
): Promise<InspectedStopState> {
  const target = resolveRoutableCleanupTarget(deps, hostUuid);
  if (!target.routable) return "unknown";
  try {
    const info = target.isRemote
      ? await deps.containerService!.inspect(hostUuid!, cid)
      : await deps.docker.getContainer(cid).inspect();
    if ("State" in info && info.State) {
      return classifyDockerInspectState(info.State);
    }
    if ("state" in info) {
      return classifyRemoteInspectState((info as { state?: unknown }).state);
    }
    return "unknown";
  } catch (err) {
    return isDockerHttpStatusCode(err, 404) ? "gone" : "unknown";
  }
}

const retireLimits = createLimitRegistry();
const observeStop = "commercial.runtime_handoff.local_stop_observe_ms";
retireLimits.register({
  id: observeStop, domain: "commercial.runtime_handoff", tier: "L2_budget",
  owner: "commercial-supervisor", unit: "ms", value: 12_000, onHit: "backpressure",
  rationale: "Bound the local stop RPC, not the writer's time to persist. Leave room for rebind within the peer hold.",
});

// Retiring rows outlive the supervisor that issued the original handshake.
// Use the same policy on foreground recovery and background sweeps, including
// after a restart with hot loading disabled. Never change the remote protocol.
export function gracefulLocalRetirement(deps: V3SupervisorDeps, host: string | null): boolean {
  return getRuntimeChannel() === "v5" && !!deps.selfHostId && host === deps.selfHostId &&
    (!!deps.imageHandoff || deps.protectLocalVolumes === true);
}

async function observeLocalShutdown(deps: V3SupervisorDeps, cid: string) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("local retirement still pending"));
        controller.abort();
      }, retireLimits.resolve(observeStop));
    });
    // A finite t lets dockerd send SIGKILL *even after* the caller timed out.
    // Bound only our observation. The existing post-stop inspect and durable
    // update_required fence remain authoritative on every error, including abort.
    await Promise.race([deadline, deps.docker.getContainer(cid).stop({
      t: -1, signal: "SIGTERM", abortSignal: controller.signal,
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function stopContainerNonForce(
  deps: V3SupervisorDeps,
  containerId: number,
  cid: string,
  hostUuid: string | null,
  isRemote: boolean,
  timeoutSec = STALE_ROLL_STOP_TIMEOUT_SEC,
): Promise<string | null> {
  markContainerStopTainted(containerId);
  try {
    if (isRemote) {
      await deps.containerService!.stop(hostUuid!, cid, { timeoutSec });
    } else if (gracefulLocalRetirement(deps, hostUuid)) {
      await observeLocalShutdown(deps, cid);
    } else {
      await deps.docker.getContainer(cid).stop({ t: timeoutSec });
    }
    return null;
  } catch (err) {
    if (isDockerHttpStatusCode(err, 404) || isDockerHttpStatusCode(err, 304)) return null;
    return err instanceof Error ? err.message : String(err);
  }
}

export async function removeConfirmedStoppedContainer(
  deps: V3SupervisorDeps,
  row: RetiringContainerRef,
  hostUuid: string | null,
  isRemote: boolean,
  postStopState: "stopped" | "gone",
): Promise<void> {
  const cc5Release = beginCc5Release(deps, row.id, row.containerInternalId);
  let rmErr: unknown = null;
  if (postStopState === "stopped") {
    try {
      if (isRemote) {
        await deps.containerService!.remove(hostUuid!, row.containerInternalId, { force: false });
      } else {
        await removeContainerSavingLogs(
          deps.docker.getContainer(row.containerInternalId),
          "stale_runtime_roll",
          { force: false },
        );
      }
    } catch (err) {
      if (!isDockerHttpStatusCode(err, 404)) rmErr = err;
    }
  }
  if (!isRemote) {
    await removeCodexContainerAuthDir(DEFAULT_V3_CODEX_CONTAINER_DIR, String(row.id)).catch(() => undefined);
  } else if (deps.deleteRemoteCodexAuth) {
    await deps.deleteRemoteCodexAuth(hostUuid!, String(row.id)).catch(() => undefined);
  }
  await settleCc5ReleaseAfterDockerCleanup(
    deps,
    row.id,
    row.containerInternalId || undefined,
    cc5Release,
  );
  if (rmErr !== null) throw rmErr;
}

export async function convergeRowVanishedAfterStop(
  deps: V3SupervisorDeps,
  row: RetiringContainerRef,
  onWarn?: (msg: string, meta: Record<string, unknown>) => void,
): Promise<string | null> {
  try {
    const vanished = await markV3ContainerVanished(
      deps.pool,
      { id: row.id, container_internal_id: row.containerInternalId || null },
      { requireNoOpenMigration: true },
    );
    if (vanished.hit) return null;
    const checkClient = await deps.pool.connect();
    try {
      const snap = await queryDockerContainerDiagSnapshot(checkClient, row.id);
      if (
        snap
        && snap.state === "active"
        && snap.containerInternalId === (row.containerInternalId || null)
      ) {
        return snap.openMigration
          ? "open migration blocked vanish convergence after docker cleanup"
          : "markV3ContainerVanished matched 0 rows while container row stayed active";
      }
      return null;
    } finally {
      checkClient.release();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onWarn?.("[v3/idleSweep] stale-runtime vanish convergence failed after stop", {
      containerId: row.id,
      err: msg,
    });
    return msg;
  }
}

export type EnsureRetiringConvergenceOutcome =
  | "converged"
  | "already_vanished"
  | "in_flight"
  | "locked"
  | "busy"
  | "still_running"
  | "migration_blocked";

async function precheckRetiringRowUnderLifecycleLock(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
): Promise<"proceed" | "locked" | "already_vanished" | "migration_blocked"> {
  const client = await deps.pool.connect();
  let txOpen = false;
  try {
    await client.query("BEGIN");
    txOpen = true;
    if (!(await tryAcquireUserLifecycleLock(client, status.userId))) {
      await client.query("ROLLBACK");
      txOpen = false;
      return "locked";
    }
    const snap = await queryDockerContainerDiagSnapshot(client, status.containerId);
    await client.query("COMMIT");
    txOpen = false;
    if (!snap) return "proceed";
    if (snap.state !== "active") {
      clearContainerStopTaint(status.containerId);
      return "already_vanished";
    }
    if (snap.containerInternalId !== (status.dockerContainerId || null)) {
      return "already_vanished";
    }
    return snap.openMigration ? "migration_blocked" : "proceed";
  } catch (err) {
    if (txOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function convergeRetiringContainerNonForce(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  checkDrainBeforeStop: (ownerToken: string) => Promise<"confirmed_retired" | "busy" | "unconfirmed">,
): Promise<EnsureRetiringConvergenceOutcome> {
  markContainerStopTainted(status.containerId);
  if (isContainerStopInFlight(status.containerId)) return "in_flight";

  const lockState = await precheckRetiringRowUnderLifecycleLock(deps, status);
  if (lockState !== "proceed") return lockState;

  const ownerToken = `ensure-retire:${status.containerId}:${randomUUID()}`;
  const releaseInFlight = acquireContainerStopInFlight(status.containerId, ownerToken);
  try {
    const cid = status.dockerContainerId;
    if (!cid) {
      const convErr = await convergeRowVanishedAfterStop(deps, {
        id: status.containerId,
        userId: status.userId,
        containerInternalId: "",
      });
      if (convErr !== null) {
        if (convErr.includes("open migration")) return "migration_blocked";
        throw new Error(convErr);
      }
      clearContainerStopTaint(status.containerId);
      return "converged";
    }

    const target = resolveRoutableCleanupTarget(deps, status.hostId);
    if (!target.routable) return "still_running";

    if (status.state === "running") {
      const drainGate = await checkDrainBeforeStop(ownerToken);
      if (drainGate === "busy") return "busy";
      if (drainGate !== "confirmed_retired") return "still_running";
      await stopContainerNonForce(deps, status.containerId, cid, status.hostId, target.isRemote);
    }

    const postStop = await inspectContainerStopState(deps, cid, status.hostId);
    if (postStop === "running" || postStop === "unknown") {
      return "still_running";
    }

    const ref: RetiringContainerRef = {
      id: status.containerId,
      userId: status.userId,
      containerInternalId: cid,
    };
    await removeConfirmedStoppedContainer(deps, ref, status.hostId, target.isRemote, postStop);
    const convErr = await convergeRowVanishedAfterStop(deps, ref);
    if (convErr !== null) {
      if (convErr.includes("open migration")) return "migration_blocked";
      throw new Error(convErr);
    }
    clearContainerStopTaint(status.containerId);
    return "converged";
  } finally {
    releaseInFlight();
  }
}
