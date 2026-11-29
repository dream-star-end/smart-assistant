/**
 * V5 Stale-Runtime Idle Rolling Upgrade — 存量旧版本用户容器在空闲窗口自动无感滚动升级(OCV5-944)。
 *
 * 两阶段受保护围栏交接:
 *   0. 预检与首轮排空(事务外):getV3ContainerStatus + computeSteadyStaleRuntime → requestRuntimeRecycleDrain(10s 双闸)。
 *   1. 受保护校验事务(保持 state='active'):tryAcquireUserLifecycleLock → FOR UPDATE 锁容器行读 host_uuid →
 *      独立新快照查 turn_dispatches → FOR SHARE 锁 deploy_state 核验稳态与软链 → 校验 <8s 窗口 → COMMIT(仍保持 active)。
 *   1.5. 慢提交代际重认(>=8s):若处于 8–10s 首轮双闸存活窗口,先等待首轮 10s TTL 自然到期再重发全新 drain + 二次校验;
 *      任一步 busy/failed 直接放弃,DB 全程保持 state='active',禁止暴露给 orphanReconcile 或并行 provision。
 *   2 & 3. 核验宿主路由可达 → cleanupV3ContainerDocker → 强制 inspect 确认已停止或 404 后,才收敛终态 state='vanished'。
 */

import type { Pool, PoolClient } from "pg";
import { getRuntimeChannel, isV5Channel } from "../runtimeChannel.js";
import { assertCurrentMatches, DEFAULT_PLATFORM_ROOT } from "./platformBundle.js";
import { SYNTHETIC_EVAL_MANIFEST_LABEL } from "./syntheticEvalOverlay.js";
import {
  computeRuntimeStale,
  deriveDesiredRuntime,
  requestRuntimeRecycleDrain,
  type DesiredRuntime,
  type RuntimeStaleResult,
} from "./v3ensureRunning.js";
import type { IdleSweepLogger } from "./v3idleSweep.js";
import {
  cleanupV3ContainerDocker,
  getV3ContainerStatus,
  markV3ContainerVanished,
  readPlatformBundleOptionalFromEnv,
  tryAcquireUserLifecycleLock,
  type V3ContainerStatus,
  type V3SupervisorDeps,
} from "./v3supervisor.js";

export const DEFAULT_STALE_RUNTIME_QUIET_MIN = 5;
export const DRAIN_COMMIT_BUDGET_MS = 8_000;
export const DRAIN_FENCE_TTL_MS = 10_000;
export const DEFAULT_STALE_SCAN_PAGE_SIZE = 100;

const STOP_TIMEOUT_SEC = 5;

export interface StaleRollCursorState {
  afterId: number;
}

const defaultCursorState: StaleRollCursorState = { afterId: 0 };
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface SteadyDesiredRuntime extends DesiredRuntime {
  skillsDir?: string;
}

interface CandidateRow {
  id: number;
  userId: number;
  containerInternalId: string;
}

interface DeploySteadySnapshot {
  stable: boolean;
  lockVersion: string | null;
}

export interface DockerContainerDiagSnapshot {
  state: string;
  lastWsActivity: Date | null;
  containerInternalId: string | null;
  openMigration: boolean;
}

export type StaleRollSkipReason =
  | "racedWithActivity"
  | "skippedLocked"
  | "skippedBusy"
  | "skippedDrainFailed"
  | "skippedGeneration"
  | "racedWithMigration";

type CandidateOutcome =
  | { kind: "not_stale" }
  | { kind: "stop_batch" }
  | { kind: "swept" }
  | { kind: "vanished_cleanup_failed"; error: string }
  | { kind: "skip"; reason: StaleRollSkipReason };

export interface StaleRuntimeRollSummary {
  scanned: number;
  swept: number;
  budgetConsumed: number;
  racedWithMigration: number;
  racedWithActivity: number;
  skippedLocked: number;
  skippedBusy: number;
  skippedDrainFailed: number;
  skippedGeneration: number;
  errors: Array<{ containerId: number; error: string }>;
}

function emptySummary(): StaleRuntimeRollSummary {
  return {
    scanned: 0,
    swept: 0,
    budgetConsumed: 0,
    racedWithMigration: 0,
    racedWithActivity: 0,
    skippedLocked: 0,
    skippedBusy: 0,
    skippedDrainFailed: 0,
    skippedGeneration: 0,
    errors: [],
  };
}

function sameSteadyDesiredRuntime(a: SteadyDesiredRuntime, b: SteadyDesiredRuntime): boolean {
  return (
    a.imageId === b.imageId
    && a.release === b.release
    && a.bootHash === b.bootHash
    && a.skillsDir === b.skillsDir
  );
}

export function resolveReadyDesiredRuntime(deps: V3SupervisorDeps): SteadyDesiredRuntime | null {
  if (!isV5Channel()) return null;
  const tuple = deps.runtimeTuple;
  if (!tuple || tuple.ccbBaselineReady === false) return null;
  if (tuple.releasePath && !tuple.releaseResolvedPath) return null;
  if (tuple.bundlePath) {
    if (!tuple.bundleResolvedPath) {
      if (!readPlatformBundleOptionalFromEnv()) return null;
    } else {
      try {
        assertCurrentMatches(tuple.platformRoot ?? DEFAULT_PLATFORM_ROOT, tuple.bundleResolvedPath);
      } catch {
        return null;
      }
    }
  }
  const base = deriveDesiredRuntime(deps);
  const skillsDir = tuple.skillsDirResolvedPath?.trim() || undefined;
  if (!base.imageId && !base.release && !base.bootHash && !skillsDir) return null;
  return { ...base, ...(skillsDir ? { skillsDir } : {}) };
}

function computeSteadyStaleRuntime(
  status: V3ContainerStatus,
  deps: V3SupervisorDeps,
  desired: SteadyDesiredRuntime,
): RuntimeStaleResult {
  const res = computeRuntimeStale(status, deps, desired);
  const reasons = [...res.reasons];
  if (
    status.state === "running"
    && desired.skillsDir
    && status.runtimeInspection
    && !status.labels?.[SYNTHETIC_EVAL_MANIFEST_LABEL]
  ) {
    const mount = status.runtimeInspection.mounts.find(
      (m) => m.destination === "/run/oc/claude-config/skills",
    );
    if (mount?.source !== desired.skillsDir) {
      reasons.push(`ccb_baseline_skills ${mount?.source ?? "<missing>"} != ${desired.skillsDir}`);
    }
  }
  return { stale: reasons.length > 0, reasons };
}

async function readDeploySteadyState(
  queryable: Pool | PoolClient,
  lockForShare: boolean,
): Promise<DeploySteadySnapshot> {
  try {
    const sql = lockForShare
      ? "SELECT phase, candidate_slot, lock_version::text AS lock_version FROM deploy_state WHERE singleton = true FOR SHARE"
      : "SELECT phase, candidate_slot, lock_version::text AS lock_version FROM deploy_state WHERE singleton = true";
    const r = await queryable.query<{ phase: string; candidate_slot: string | null; lock_version: string }>(sql);
    if ((r.rowCount ?? 0) === 0 || !r.rows[0]) return { stable: true, lockVersion: null };
    const row = r.rows[0];
    const noCandidate = row.candidate_slot === null || row.candidate_slot === "";
    return { stable: row.phase === "stable" && noCandidate, lockVersion: row.lock_version };
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "42P01") return { stable: true, lockVersion: null };
    return { stable: false, lockVersion: null };
  }
}

async function selectQuietActiveCandidates(
  pool: Pool,
  quietMin: number,
  scanLimit: number,
  afterId: number,
): Promise<CandidateRow[]> {
  const r = await pool.query<{ id: string; user_id: string; container_internal_id: string }>(
    `SELECT c.id, c.container_internal_id, c.user_id
       FROM agent_containers c
      WHERE c.state = 'active'
        AND c.runtime_channel = $3::text
        AND c.runtime_kind = 'docker'
        AND c.container_internal_id IS NOT NULL
        AND c.id > $4::bigint
        AND c.created_at < NOW() - ($1::int * interval '1 minute')
        AND NOT EXISTS (
              SELECT 1 FROM agent_migrations m
               WHERE m.agent_container_id = c.id
                 AND m.phase NOT IN ('committed', 'rolled_back')
            )
        AND NOT EXISTS (
              SELECT 1 FROM turn_dispatches td
               WHERE td.agent_container_id = c.id
                 AND (
                   td.status IN ('admitted', 'accepted', 'rejecting')
                   OR COALESCE(td.terminal_at, td.last_attempt_at, td.admitted_at)
                        >= NOW() - ($1::int * interval '1 minute')
                 )
            )
      ORDER BY c.id ASC
      LIMIT $2::int`,
    [quietMin, scanLimit, getRuntimeChannel(), String(afterId)],
  );
  return r.rows.map((row) => ({
    id: Number.parseInt(row.id, 10),
    userId: Number.parseInt(row.user_id, 10),
    containerInternalId: row.container_internal_id,
  }));
}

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

async function lockAndVerifyQuietCandidateRow(
  client: PoolClient,
  row: CandidateRow,
  quietMin: number,
): Promise<{ quiet: true; hostUuid: string | null } | { quiet: false }> {
  const lockedRow = await client.query<{ id: string; host_uuid: string | null }>(
    `SELECT id, host_uuid
       FROM agent_containers
      WHERE id = $1::bigint
        AND runtime_channel = $2::text
        AND runtime_kind = 'docker'
        AND state = 'active'
        AND container_internal_id = $4::text
        AND created_at < NOW() - ($3::int * interval '1 minute')
        AND NOT EXISTS (
              SELECT 1 FROM agent_migrations m
               WHERE m.agent_container_id = agent_containers.id
                 AND m.phase NOT IN ('committed', 'rolled_back')
            )
      FOR UPDATE`,
    [String(row.id), getRuntimeChannel(), quietMin, row.containerInternalId],
  );
  if ((lockedRow.rowCount ?? 0) === 0) return { quiet: false };

  const turnCheck = await client.query<{ busy: boolean }>(
    `SELECT EXISTS (
              SELECT 1 FROM turn_dispatches td
               WHERE td.agent_container_id = $1::bigint
                 AND (
                   td.status IN ('admitted', 'accepted', 'rejecting')
                   OR COALESCE(td.terminal_at, td.last_attempt_at, td.admitted_at)
                        >= NOW() - ($2::int * interval '1 minute')
                 )
            ) AS busy`,
    [String(row.id), quietMin],
  );
  const busy: unknown = turnCheck.rows[0]?.busy;
  if (busy === true || busy === "t") return { quiet: false };
  return { quiet: true, hostUuid: lockedRow.rows[0]?.host_uuid ?? null };
}

async function classifyCandidateLockMiss(client: PoolClient, row: CandidateRow): Promise<StaleRollSkipReason> {
  try {
    const snap = await queryDockerContainerDiagSnapshot(client, row.id);
    if (!snap || snap.state !== "active" || snap.containerInternalId !== row.containerInternalId) {
      return "skippedGeneration";
    }
    return snap.openMigration ? "racedWithMigration" : "racedWithActivity";
  } catch {
    return "racedWithMigration";
  }
}

async function runDrainRequest(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
): Promise<"accepted" | "busy" | "failed"> {
  return deps.adminRuntimeRecycleDrain
    ? deps.adminRuntimeRecycleDrain(status)
    : requestRuntimeRecycleDrain(deps, status);
}

async function precheckAndDrainStaleCandidate(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  desired: SteadyDesiredRuntime,
  now: () => number,
): Promise<
  | { kind: "not_stale" }
  | { kind: "skip"; reason: StaleRollSkipReason }
  | {
      kind: "drained";
      status: V3ContainerStatus;
      drainStartedAt: number;
      drainCompletedAt: number;
      staleReasons: string[];
    }
> {
  const status = await getV3ContainerStatus(deps, row.userId);
  if (
    !status
    || status.containerId !== row.id
    || status.state !== "running"
    || status.dockerContainerId !== row.containerInternalId
  ) {
    return { kind: "not_stale" };
  }
  const staleCheck = computeSteadyStaleRuntime(status, deps, desired);
  if (!staleCheck.stale) return { kind: "not_stale" };

  const drainStartedAt = now();
  const drained = await runDrainRequest(deps, status);
  const drainCompletedAt = now();
  if (drained === "busy") return { kind: "skip", reason: "skippedBusy" };
  if (drained !== "accepted" || drainCompletedAt - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }
  return { kind: "drained", status, drainStartedAt, drainCompletedAt, staleReasons: staleCheck.reasons };
}

async function verifyGenerationLockedForShare(
  client: PoolClient,
  deps: V3SupervisorDeps,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
): Promise<boolean> {
  const steady = await readDeploySteadyState(client, true);
  if (!steady.stable || steady.lockVersion !== expectedLockVersion) return false;
  const currentDesired = resolveReadyDesiredRuntime(deps);
  return Boolean(currentDesired && sameSteadyDesiredRuntime(currentDesired, expectedDesired));
}

type ProtectedVerifyResult =
  | { kind: "verified"; hostUuid: string | null }
  | { kind: "stop_batch" }
  | { kind: "skip"; reason: StaleRollSkipReason };

async function verifyCandidateProtectedInTx(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  drainStartedAt: number,
  now: () => number,
  log: IdleSweepLogger | undefined,
): Promise<ProtectedVerifyResult> {
  const client = await deps.pool.connect();
  let txOpen = false;
  try {
    await client.query("BEGIN");
    txOpen = true;
    if (!(await tryAcquireUserLifecycleLock(client, row.userId))) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "skip", reason: "skippedLocked" };
    }
    const quietRes = await lockAndVerifyQuietCandidateRow(client, row, quietMin);
    if (!quietRes.quiet) {
      const reason = await classifyCandidateLockMiss(client, row);
      await client.query("COMMIT");
      txOpen = false;
      return { kind: "skip", reason };
    }
    if (!(await verifyGenerationLockedForShare(client, deps, expectedDesired, expectedLockVersion))) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "stop_batch" };
    }
    if (now() - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "skip", reason: "skippedDrainFailed" };
    }
    await client.query("COMMIT");
    txOpen = false;
    return { kind: "verified", hostUuid: quietRes.hostUuid };
  } catch (err) {
    if (txOpen) {
      await client.query("ROLLBACK").catch((rbErr) => {
        log?.warn?.("[v3/idleSweep] rollback after stale-roll error failed", {
          containerId: row.id,
          error: rbErr instanceof Error ? rbErr.message : String(rbErr),
        });
      });
    }
    throw err;
  } finally {
    client.release();
  }
}

async function reconfirmDrainAfterLateVerify(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  status: V3ContainerStatus,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  drainStartedAt: number,
  drainCompletedAt: number,
  initialHostUuid: string | null,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  log: IdleSweepLogger | undefined,
): Promise<ProtectedVerifyResult> {
  if (now() - drainStartedAt < DRAIN_COMMIT_BUDGET_MS) {
    return { kind: "verified", hostUuid: initialHostUuid };
  }
  const waitMs = drainCompletedAt + DRAIN_FENCE_TTL_MS + 1 - now();
  if (waitMs > 0) await sleep(Math.min(waitMs, DRAIN_FENCE_TTL_MS + 1));

  const reDrainStartedAt = now();
  const redrained = await runDrainRequest(deps, status);
  if (redrained === "busy") return { kind: "skip", reason: "skippedBusy" };
  if (redrained !== "accepted" || now() - reDrainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }
  const reverified = await verifyCandidateProtectedInTx(
    deps,
    row,
    expectedDesired,
    expectedLockVersion,
    quietMin,
    reDrainStartedAt,
    now,
    log,
  );
  if (reverified.kind !== "verified") return reverified;
  if (now() - reDrainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }
  return reverified;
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

function isInspectNotFound(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { statusCode?: unknown; httpStatus?: unknown };
  return e.statusCode === 404 || e.httpStatus === 404;
}

async function isContainerConfirmedStoppedOrGone(
  deps: V3SupervisorDeps,
  cid: string,
  hostUuid: string | null,
): Promise<boolean> {
  const target = resolveRoutableCleanupTarget(deps, hostUuid);
  if (!target.routable) return false;
  try {
    const info = target.isRemote
      ? await deps.containerService!.inspect(hostUuid!, cid)
      : await deps.docker.getContainer(cid).inspect();
    if ("State" in info && info.State) return info.State.Running === false;
    if ("state" in info && typeof info.state === "object" && info.state !== null) {
      return (info.state as { running?: unknown }).running === false;
    }
    return false;
  } catch (err) {
    return isInspectNotFound(err);
  }
}

async function convergeRowVanishedAfterStop(
  deps: V3SupervisorDeps,
  row: CandidateRow,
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

async function stopDockerThenConvergeVanished(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  hostUuid: string | null,
  staleReasons: string[],
  log: IdleSweepLogger | undefined,
): Promise<CandidateOutcome> {
  if (!resolveRoutableCleanupTarget(deps, hostUuid).routable) {
    log?.warn?.("[v3/idleSweep] skipping stale-runtime roll: host_uuid unroutable or unknown in multi-host", {
      containerId: row.id,
      hostUuid,
    });
    return { kind: "skip", reason: "skippedGeneration" };
  }

  try {
    await cleanupV3ContainerDocker(
      deps,
      { id: row.id, container_internal_id: row.containerInternalId },
      STOP_TIMEOUT_SEC,
      hostUuid,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stoppedOrGone = await isContainerConfirmedStoppedOrGone(deps, row.containerInternalId, hostUuid);
    if (stoppedOrGone) {
      await markV3ContainerVanished(
        deps.pool,
        { id: row.id, container_internal_id: row.containerInternalId },
        { requireNoOpenMigration: true },
      ).catch(() => undefined);
    }
    log?.warn?.("[v3/idleSweep] stale-runtime docker cleanup failed", {
      containerId: row.id,
      convergedVanished: stoppedOrGone,
      err: msg,
    });
    return { kind: "vanished_cleanup_failed", error: msg };
  }

  const confirmedStopped = await isContainerConfirmedStoppedOrGone(deps, row.containerInternalId, hostUuid);
  if (!confirmedStopped) {
    log?.warn?.("[v3/idleSweep] docker cleanup returned without confirming container stopped; keeping active", {
      containerId: row.id,
      hostUuid,
    });
    return {
      kind: "vanished_cleanup_failed",
      error: "docker cleanup returned without confirming container stopped or gone",
    };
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

async function rollOneCandidate(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  desired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  log: IdleSweepLogger | undefined,
): Promise<CandidateOutcome> {
  const drained = await precheckAndDrainStaleCandidate(deps, row, desired, now);
  if (drained.kind !== "drained") return drained;

  const firstVerify = await verifyCandidateProtectedInTx(
    deps,
    row,
    desired,
    expectedLockVersion,
    quietMin,
    drained.drainStartedAt,
    now,
    log,
  );
  if (firstVerify.kind !== "verified") return firstVerify;

  const confirmed = await reconfirmDrainAfterLateVerify(
    deps,
    row,
    drained.status,
    desired,
    expectedLockVersion,
    quietMin,
    drained.drainStartedAt,
    drained.drainCompletedAt,
    firstVerify.hostUuid,
    now,
    sleep,
    log,
  );
  if (confirmed.kind !== "verified") return confirmed;

  return stopDockerThenConvergeVanished(deps, row, confirmed.hostUuid, drained.staleReasons, log);
}

function recordRollSkip(summary: StaleRuntimeRollSummary, reason: StaleRollSkipReason): void {
  switch (reason) {
    case "racedWithMigration": summary.racedWithMigration++; break;
    case "racedWithActivity": summary.racedWithActivity++; break;
    case "skippedLocked": summary.skippedLocked++; break;
    case "skippedBusy": summary.skippedBusy++; break;
    case "skippedDrainFailed": summary.skippedDrainFailed++; break;
    case "skippedGeneration": summary.skippedGeneration++; break;
  }
}

export interface RunStaleRuntimeRollOptions {
  quietMin: number;
  remainingBudget: number;
  scanPageSize?: number;
  cursor?: StaleRollCursorState;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: IdleSweepLogger;
}

export async function runStaleRuntimeRollPass(
  deps: V3SupervisorDeps,
  options: RunStaleRuntimeRollOptions,
): Promise<StaleRuntimeRollSummary> {
  const summary = emptySummary();
  if (options.remainingBudget <= 0) return summary;
  const desired = resolveReadyDesiredRuntime(deps);
  if (!desired) return summary;
  const steady = await readDeploySteadyState(deps.pool, false);
  if (!steady.stable) return summary;

  const cursor = options.cursor ?? defaultCursorState;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const scanLimit = Math.max(1, options.scanPageSize ?? DEFAULT_STALE_SCAN_PAGE_SIZE);

  const startedFromZero = cursor.afterId <= 0;
  let candidates = await selectQuietActiveCandidates(deps.pool, options.quietMin, scanLimit, cursor.afterId);
  if (candidates.length === 0 && !startedFromZero) {
    cursor.afterId = 0;
    candidates = await selectQuietActiveCandidates(deps.pool, options.quietMin, scanLimit, 0);
  }

  let lastVisitedId = cursor.afterId;
  let stoppedEarly = false;
  for (const row of candidates) {
    if (summary.budgetConsumed >= options.remainingBudget) {
      stoppedEarly = true;
      break;
    }
    lastVisitedId = row.id;
    try {
      const outcome = await rollOneCandidate(
        deps,
        row,
        desired,
        steady.lockVersion,
        options.quietMin,
        now,
        sleep,
        options.logger,
      );
      if (outcome.kind === "not_stale") continue;
      if (outcome.kind === "stop_batch") {
        stoppedEarly = true;
        break;
      }
      summary.scanned++;
      if (outcome.kind === "swept") {
        summary.swept++;
        summary.budgetConsumed++;
        continue;
      }
      if (outcome.kind === "vanished_cleanup_failed") {
        summary.budgetConsumed++;
        summary.errors.push({ containerId: row.id, error: outcome.error });
        continue;
      }
      recordRollSkip(summary, outcome.reason);
    } catch (err) {
      summary.scanned++;
      const msg = err instanceof Error ? err.message : String(err);
      summary.errors.push({ containerId: row.id, error: msg });
      options.logger?.warn?.("[v3/idleSweep] stale-runtime candidate evaluation failed", {
        containerId: row.id,
        err: msg,
      });
    }
  }

  cursor.afterId = stoppedEarly || candidates.length >= scanLimit ? lastVisitedId : 0;
  return summary;
}
