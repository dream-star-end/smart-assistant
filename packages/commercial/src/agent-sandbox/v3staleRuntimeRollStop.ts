/**
 * Stage 2 & 3 of V5 Stale-Runtime Idle Rolling Upgrade (OCV5-944):
 *   - Two-phase container-acknowledged permanent `retire` handshake (`prepare` -> DB `update_required=true` -> `retire`);
 *   - Master-side continuous in-flight stop fence (`acquireContainerStopInFlight`) + durable retiring generation;
 *   - Hard post-stop state verification (`inspectContainerStopState` === `stopped`/`gone`) + non-force removal (`force: false`).
 *
 * Layer: app-container (L4). Zero `process.env`, zero file cycles.
 */

import {
  acquireContainerStopInFlight,
  clearContainerStopTaint,
  markContainerStopTainted,
} from "../dispatch/containerStopFence.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import {
  requestRuntimeRecycleDrain,
  type RuntimeRecycleDrainResponseMeta,
} from "./v3ensureRunning.js";
import type { IdleSweepLogger } from "./v3idleSweep.js";
import {
  convergeRowVanishedAfterStop,
  inspectContainerStopState,
  queryDockerContainerDiagSnapshot,
  removeConfirmedStoppedContainer,
  resolveRoutableCleanupTarget,
  STALE_ROLL_STOP_TIMEOUT_SEC,
  stopContainerNonForce,
  type DockerContainerDiagSnapshot,
} from "./v3retireCleanup.js";
import {
  tryAcquireUserLifecycleLock,
  type V3ContainerStatus,
  type V3SupervisorDeps,
} from "./v3supervisor.js";

/** 容器网关 RuntimeRecycleDrainCoordinator Phase 1 prepare 窗口 TTL(ms) */
export const DRAIN_FENCE_TTL_MS = 10_000;
export { STALE_ROLL_STOP_TIMEOUT_SEC, queryDockerContainerDiagSnapshot, type DockerContainerDiagSnapshot };

export interface StaleRollCandidateRef {
  id: number;
  userId: number;
  containerInternalId: string;
  updateRequired?: boolean;
}

export type StaleRollStopOutcome =
  | { kind: "swept" }
  | { kind: "vanished_cleanup_failed"; error: string }
  | { kind: "skip"; reason: "skippedBusy" | "skippedGeneration" };

export type StaleRollPrepareOutcome =
  | { kind: "accepted"; supportsRetire: boolean }
  | { kind: "busy" }
  | { kind: "failed" };

export type StaleRollRetireOutcome =
  | { kind: "retired" }
  | { kind: "busy"; reason?: string }
  | { kind: "explicit_unretired"; httpStatus: number }
  | { kind: "uncertain_failed" };

async function invokeDrainEndpoint(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  options: {
    ownerToken: string;
    mode: "prepare" | "retire";
    onResponseMeta: (meta: RuntimeRecycleDrainResponseMeta) => void;
    onConflictReason: (reason?: string) => void;
  },
): Promise<"accepted" | "busy" | "failed"> {
  return deps.adminRuntimeRecycleDrain
    ? deps.adminRuntimeRecycleDrain(status, options)
    : requestRuntimeRecycleDrain(deps, status, undefined, options);
}

const EXPLICIT_UNRETIRED_REASONS = new Set([
  "active_turn",
  "drain_in_progress",
  "drain_fence_expired",
  "drain_state_unavailable",
]);

export async function runStaleRollPrepareRequest(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  ownerToken: string,
): Promise<StaleRollPrepareOutcome> {
  let meta: RuntimeRecycleDrainResponseMeta | undefined;
  const res = await invokeDrainEndpoint(deps, status, {
    ownerToken,
    mode: "prepare",
    onResponseMeta: (m) => { meta = m; },
    onConflictReason: () => {},
  });
  if (res === "busy") return { kind: "busy" };
  if (res !== "accepted") return { kind: "failed" };
  return {
    kind: "accepted",
    supportsRetire: !meta?.truncated && meta?.supportsRetire === true,
  };
}

export async function runStaleRollRetireRequest(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  ownerToken: string,
): Promise<StaleRollRetireOutcome> {
  let meta: RuntimeRecycleDrainResponseMeta | undefined;
  let conflictReason: string | undefined;
  const res = await invokeDrainEndpoint(deps, status, {
    ownerToken,
    mode: "retire",
    onResponseMeta: (m) => { meta = m; },
    onConflictReason: (r) => { conflictReason = r; },
  });
  if (res === "accepted" && !meta?.truncated && meta?.retired === true) {
    return { kind: "retired" };
  }
  const verifiedReason =
    !meta?.truncated && typeof (meta?.reason ?? conflictReason) === "string"
      ? (meta?.reason ?? conflictReason)
      : undefined;
  if (res === "busy" && verifiedReason !== undefined && EXPLICIT_UNRETIRED_REASONS.has(verifiedReason)) {
    return { kind: "busy", reason: verifiedReason };
  }
  if (
    res === "failed"
    && !meta?.truncated
    && (meta?.httpStatus === 409 || meta?.httpStatus === 503)
    && verifiedReason !== undefined
    && EXPLICIT_UNRETIRED_REASONS.has(verifiedReason)
  ) {
    return { kind: "explicit_unretired", httpStatus: meta.httpStatus };
  }
  return { kind: "uncertain_failed" };
}

export async function clearCandidateRetiringFlagSafely(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  log: IdleSweepLogger | undefined,
): Promise<void> {
  const client = await deps.pool.connect();
  let txOpen = false;
  try {
    await client.query("BEGIN");
    txOpen = true;
    if (!(await tryAcquireUserLifecycleLock(client, row.userId))) {
      await client.query("ROLLBACK");
      txOpen = false;
      return;
    }
    await client.query(
      `UPDATE agent_containers
          SET update_required = false,
              updated_at = NOW()
        WHERE id = $1::bigint
          AND runtime_channel = $2::text
          AND runtime_kind = 'docker'
          AND state = 'active'
          AND container_internal_id = $3::text`,
      [String(row.id), getRuntimeChannel(), row.containerInternalId],
    );
    await client.query("COMMIT");
    txOpen = false;
    clearContainerStopTaint(row.id);
  } catch (err) {
    if (txOpen) await client.query("ROLLBACK").catch(() => undefined);
    log?.warn?.("[v3/idleSweep] failed to rollback update_required after unretired response", {
      containerId: row.id,
      err: err instanceof Error ? err.message : String(err),
    });
  } finally {
    client.release();
  }
}

export async function stopDockerThenConvergeVanished(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  hostUuid: string | null,
  ownerToken: string,
  staleReasons: string[],
  alreadyStopped: boolean,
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

  const releaseMasterStopInFlight = acquireContainerStopInFlight(row.id, ownerToken);
  markContainerStopTainted(row.id);
  try {
    const stopError = alreadyStopped
      ? null
      : await stopContainerNonForce(
          deps,
          row.id,
          row.containerInternalId,
          hostUuid,
          target.isRemote,
          STALE_ROLL_STOP_TIMEOUT_SEC,
        );

    const postStop = await inspectContainerStopState(deps, row.containerInternalId, hostUuid);
    if (postStop === "running" || postStop === "unknown") {
      return {
        kind: "vanished_cleanup_failed",
        error: stopError ?? `container state remained ${postStop} after stop; refused force-remove`,
      };
    }

    const warnFn = log?.warn ? (m: string, meta: Record<string, unknown>) => log.warn!(m, meta) : undefined;
    if (stopError !== null) {
      const convErr = await convergeRowVanishedAfterStop(deps, row, warnFn);
      if (convErr === null) clearContainerStopTaint(row.id);
      return { kind: "vanished_cleanup_failed", error: stopError };
    }

    try {
      await removeConfirmedStoppedContainer(deps, row, hostUuid, target.isRemote, postStop);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const afterRm = await inspectContainerStopState(deps, row.containerInternalId, hostUuid);
      if (afterRm === "stopped" || afterRm === "gone") {
        const convErr = await convergeRowVanishedAfterStop(deps, row, warnFn);
        if (convErr === null) clearContainerStopTaint(row.id);
      }
      return { kind: "vanished_cleanup_failed", error: msg };
    }

    const convergeErr = await convergeRowVanishedAfterStop(deps, row, warnFn);
    if (convergeErr !== null) return { kind: "vanished_cleanup_failed", error: convergeErr };
    clearContainerStopTaint(row.id);

    log?.info?.("[v3/idleSweep] recycled stale-runtime idle container", {
      containerId: row.id,
      userId: row.userId,
      staleReasons,
    });
    return { kind: "swept" };
  } finally {
    releaseMasterStopInFlight();
  }
}
