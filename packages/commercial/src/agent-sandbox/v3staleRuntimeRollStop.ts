/**
 * Stage 2 & 3 of V5 Stale-Runtime Idle Rolling Upgrade (OCV5-944):
 *   - Fence-covered Docker stop with automatic in-flight 10s drain-fence renewal;
 *   - Hard post-stop state verification (NEVER force-remove a still-running container);
 *   - Non-force container removal (`force: false`) + CC5/Codex sidecar cleanup + DB `vanished` convergence.
 *
 * Layer: app-container (L4). Zero `process.env`, zero file cycles.
 */

import type { PoolClient } from "pg";
import { DEFAULT_V3_CODEX_CONTAINER_DIR } from "../codex-auth/constants.js";
import { removeCodexContainerAuthDir } from "../codex-auth/codexAuthFile.js";
import { removeContainerSavingLogs } from "../compute-pool/containerLogArchive.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import { SupervisorError } from "./types.js";
import { requestRuntimeRecycleDrain } from "./v3ensureRunning.js";
import type { IdleSweepLogger } from "./v3idleSweep.js";
import {
  markV3ContainerVanished,
  type V3ContainerStatus,
  type V3SupervisorDeps,
} from "./v3supervisor.js";

/** 容器网关 RuntimeRecycleDrainCoordinator 单次受理双闸 TTL(ms) */
export const DRAIN_FENCE_TTL_MS = 10_000;

export const STALE_ROLL_STOP_TIMEOUT_SEC = 5;

export interface DrainWindow {
  drainStartedAt: number;
  drainCompletedAt: number;
}

export interface StaleRollCandidateRef {
  id: number;
  userId: number;
  containerInternalId: string;
}

export interface DockerContainerDiagSnapshot {
  state: string;
  lastWsActivity: Date | null;
  containerInternalId: string | null;
  openMigration: boolean;
}

export type StaleRollStopOutcome =
  | { kind: "swept" }
  | { kind: "vanished_cleanup_failed"; error: string }
  | { kind: "skip"; reason: "skippedBusy" | "skippedGeneration" };

export async function runStaleRollDrainRequest(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
): Promise<"accepted" | "busy" | "failed"> {
  return deps.adminRuntimeRecycleDrain
    ? deps.adminRuntimeRecycleDrain(status)
    : requestRuntimeRecycleDrain(deps, status);
}

/**
 * 共享容器行与未完成迁移快照查询(供 v3idleSweep 与 v3staleRuntimeRoll 锁未命中/终态收敛复用)。
 */
export async function queryDockerContainerDiagSnapshot(
  client: PoolClient,
  containerId: number,
): Promise<DockerContainerDiagSnapshot | null> {
  const r = await client.query<{
    state: string;
    last_ws_activity: Date | null;
    container_internal_id: string | null;
    open_migration: boolean;
  }>(
    `SELECT c.state,
            c.last_ws_activity,
            c.container_internal_id,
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
  return {
    state: rec.state,
    lastWsActivity: rec.last_ws_activity,
    containerInternalId: rec.container_internal_id ?? null,
    openMigration: openMig === true || openMig === "t",
  };
}

function resolveRoutableCleanupTarget(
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

function isStatusCode(err: unknown, code: number): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { statusCode?: unknown; httpStatus?: unknown };
  return e.statusCode === code || e.httpStatus === code;
}

type InspectedStopState = "stopped" | "gone" | "running" | "unknown";

async function inspectContainerStopState(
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
      return info.State.Running === false ? "stopped" : "running";
    }
    if ("state" in info) {
      const raw = (info as { state?: unknown }).state;
      if (typeof raw === "string") return raw === "running" ? "running" : "stopped";
      if (typeof raw === "object" && raw !== null) {
        return (raw as { running?: unknown }).running === false ? "stopped" : "running";
      }
    }
    return "unknown";
  } catch (err) {
    return isStatusCode(err, 404) ? "gone" : "unknown";
  }
}

interface StopWithFenceResult {
  stopError: string | null;
  fenceBrokenByBusy: boolean;
  window: DrainWindow;
}

/**
 * 在活跃排空双闸内执行纯 stop(绝不带 force-remove);若 daemon 慢响应逼近 10s 围栏到期,在途自动续期排空双闸。
 */
async function stopContainerWithFenceRenewal(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  cid: string,
  hostUuid: string | null,
  isRemote: boolean,
  initialWindow: DrainWindow,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<StopWithFenceResult> {
  let window = { ...initialWindow };
  let settled = false;
  let fenceBrokenByBusy = false;
  let resolveSettled!: () => void;
  const settledSignal = new Promise<void>((r) => { resolveSettled = r; });

  let stopError: string | null = null;
  const runStop = async (): Promise<void> => {
    try {
      if (isRemote) {
        await deps.containerService!.stop(hostUuid!, cid, { timeoutSec: STALE_ROLL_STOP_TIMEOUT_SEC });
      } else {
        await deps.docker.getContainer(cid).stop({ t: STALE_ROLL_STOP_TIMEOUT_SEC });
      }
    } catch (err) {
      if (!isStatusCode(err, 404) && !isStatusCode(err, 304)) {
        stopError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      settled = true;
      resolveSettled();
    }
  };
  const stopPromise = runStop();

  const renewalTask = (async () => {
    while (!settled) {
      const waitMs = window.drainCompletedAt + DRAIN_FENCE_TTL_MS + 1 - now();
      if (waitMs > 0) {
        await Promise.race([sleep(Math.min(waitMs, DRAIN_FENCE_TTL_MS + 1)), settledSignal]);
      }
      if (settled) break;
      const sAt = now();
      const renewed = await runStaleRollDrainRequest(deps, status);
      const cAt = now();
      if (renewed === "accepted") {
        window = { drainStartedAt: sAt, drainCompletedAt: cAt };
        continue;
      }
      if (renewed === "busy") fenceBrokenByBusy = true;
      break;
    }
  })();

  await Promise.all([stopPromise, renewalTask]);
  return { stopError, fenceBrokenByBusy, window };
}

async function classifyRunningContainerFailure(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  stopRes: StopWithFenceResult,
  fallbackError: string,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<StaleRollStopOutcome> {
  if (stopRes.fenceBrokenByBusy) return { kind: "skip", reason: "skippedBusy" };
  if (now() >= stopRes.window.drainStartedAt + DRAIN_FENCE_TTL_MS) {
    const waitMs = stopRes.window.drainCompletedAt + DRAIN_FENCE_TTL_MS + 1 - now();
    if (waitMs > 0) await sleep(Math.min(waitMs, DRAIN_FENCE_TTL_MS + 1));
    const probe = await runStaleRollDrainRequest(deps, status);
    if (probe === "busy") return { kind: "skip", reason: "skippedBusy" };
  }
  return { kind: "vanished_cleanup_failed", error: fallbackError };
}

async function removeConfirmedStoppedContainer(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  hostUuid: string | null,
  isRemote: boolean,
  postStopState: "stopped" | "gone",
): Promise<void> {
  const cc5Release = deps.cc5?.release(String(row.id), row.containerInternalId) ?? Promise.resolve();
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
      if (!isStatusCode(err, 404)) rmErr = err;
    }
  }
  if (!isRemote) {
    await removeCodexContainerAuthDir(DEFAULT_V3_CODEX_CONTAINER_DIR, String(row.id)).catch(() => undefined);
  } else if (deps.deleteRemoteCodexAuth) {
    await deps.deleteRemoteCodexAuth(hostUuid!, String(row.id)).catch(() => undefined);
  }
  let cc5Failed = false;
  await cc5Release.catch(() => { cc5Failed = true; });
  if (rmErr !== null) throw rmErr;
  if (cc5Failed) throw new SupervisorError("PartialV3Cleanup", "cc5 remote exit remains unproved");
}

async function convergeRowVanishedAfterStop(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  log: IdleSweepLogger | undefined,
): Promise<string | null> {
  try {
    const vanished = await markV3ContainerVanished(
      deps.pool,
      { id: row.id, container_internal_id: row.containerInternalId },
      { requireNoOpenMigration: true },
    );
    if (vanished.hit) return null;
    const checkClient = await deps.pool.connect();
    try {
      const snap = await queryDockerContainerDiagSnapshot(checkClient, row.id);
      if (snap && snap.state === "active" && snap.containerInternalId === row.containerInternalId) {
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
    log?.warn?.("[v3/idleSweep] stale-runtime vanish convergence failed after stop", {
      containerId: row.id,
      err: msg,
    });
    return msg;
  }
}

export async function stopDockerThenConvergeVanished(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  status: V3ContainerStatus,
  hostUuid: string | null,
  window: DrainWindow,
  staleReasons: string[],
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  log: IdleSweepLogger | undefined,
): Promise<StaleRollStopOutcome> {
  const target = resolveRoutableCleanupTarget(deps, hostUuid);
  if (!target.routable) {
    log?.warn?.("[v3/idleSweep] skipping stale-runtime roll: host_uuid unroutable or unknown in multi-host", {
      containerId: row.id,
      hostUuid,
    });
    return { kind: "skip", reason: "skippedGeneration" };
  }

  const stopRes = await stopContainerWithFenceRenewal(
    deps,
    status,
    row.containerInternalId,
    hostUuid,
    target.isRemote,
    window,
    now,
    sleep,
  );
  const postStop = await inspectContainerStopState(deps, row.containerInternalId, hostUuid);
  if (postStop === "running" || postStop === "unknown") {
    return classifyRunningContainerFailure(
      deps,
      status,
      stopRes,
      stopRes.stopError ?? `container state remained ${postStop} after stop; refused force-remove`,
      now,
      sleep,
    );
  }
  if (stopRes.stopError !== null) {
    await markV3ContainerVanished(
      deps.pool,
      { id: row.id, container_internal_id: row.containerInternalId },
      { requireNoOpenMigration: true },
    ).catch(() => undefined);
    return { kind: "vanished_cleanup_failed", error: stopRes.stopError };
  }

  try {
    await removeConfirmedStoppedContainer(deps, row, hostUuid, target.isRemote, postStop);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const afterRm = await inspectContainerStopState(deps, row.containerInternalId, hostUuid);
    if (afterRm === "stopped" || afterRm === "gone") {
      await markV3ContainerVanished(
        deps.pool,
        { id: row.id, container_internal_id: row.containerInternalId },
        { requireNoOpenMigration: true },
      ).catch(() => undefined);
    }
    return { kind: "vanished_cleanup_failed", error: msg };
  }

  const convergeErr = await convergeRowVanishedAfterStop(deps, row, log);
  if (convergeErr !== null) return { kind: "vanished_cleanup_failed", error: convergeErr };

  log?.info?.("[v3/idleSweep] recycled stale-runtime idle container", {
    containerId: row.id,
    userId: row.userId,
    staleReasons,
  });
  return { kind: "swept" };
}
