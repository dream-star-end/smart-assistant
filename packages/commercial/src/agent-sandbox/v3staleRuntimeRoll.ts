/**
 * V5 Stale-Runtime Idle Rolling Upgrade — 存量旧版本用户容器在空闲窗口自动无感滚动升级(OCV5-944)。
 *
 * 全链路代际围栏协议:
 *   0. 预检与首轮排空(事务外):getV3ContainerStatus + computeSteadyStaleRuntime → requestRuntimeRecycleDrain(10s 双闸)。
 *   1. 受保护校验事务(保持 state='active'):tryAcquireUserLifecycleLock → FOR UPDATE 锁容器行读 host_uuid →
 *      独立新快照查 turn_dispatches → FOR SHARE 锁 deploy_state 核验稳态与软链 → 校验 <8s 预算 → COMMIT(保持 active)。
 *   2. 停止前围栏裕度保证:启动 docker stop 前必须剩余 >=7s 双闸寿命(覆盖 5s stop 超时 + 2s 余量);不足(如 7.9s 慢提交
 *      或 >=8s)则等首轮 10s 双闸自然到期后发起全新 drain + 二次受保护校验,busy/failed 直接退出并保持 state='active'。
 *   3. 受围栏保护的停止与非强制删除(见 v3staleRuntimeRollStop.ts):stop 在途自动续期双闸;stop 失败或停止后仍 running 时
 *      严禁 remove 并重判 busy;仅确认容器已停止(Running=false)后才以 force:false 删除并收敛 vanished。
 */

import type { Pool, PoolClient } from "pg";
import { getRuntimeChannel, isV5Channel } from "../runtimeChannel.js";
import { assertCurrentMatches, DEFAULT_PLATFORM_ROOT } from "./platformBundle.js";
import { SYNTHETIC_EVAL_MANIFEST_LABEL } from "./syntheticEvalOverlay.js";
import {
  computeRuntimeStale,
  deriveDesiredRuntime,
  type DesiredRuntime,
  type RuntimeStaleResult,
} from "./v3ensureRunning.js";
import type { IdleSweepLogger } from "./v3idleSweep.js";
import {
  DRAIN_FENCE_TTL_MS,
  queryDockerContainerDiagSnapshot,
  runStaleRollDrainRequest,
  STALE_ROLL_STOP_TIMEOUT_SEC,
  stopDockerThenConvergeVanished,
  type DockerContainerDiagSnapshot,
  type DrainWindow,
  type StaleRollCandidateRef,
} from "./v3staleRuntimeRollStop.js";
import {
  getV3ContainerStatus,
  readPlatformBundleOptionalFromEnv,
  tryAcquireUserLifecycleLock,
  type V3ContainerStatus,
  type V3SupervisorDeps,
} from "./v3supervisor.js";

export { DRAIN_FENCE_TTL_MS, queryDockerContainerDiagSnapshot, type DockerContainerDiagSnapshot };

export const DEFAULT_STALE_RUNTIME_QUIET_MIN = 5;
export const DRAIN_COMMIT_BUDGET_MS = 8_000;
export const DEFAULT_STALE_SCAN_PAGE_SIZE = 100;

/** 启动 docker stop 前必须保有的最小双闸剩余寿命(5s stop + 2s 安全余量 = 7s,即已耗时 <=3s) */
const MIN_STOP_FENCE_REMAINING_MS = STALE_ROLL_STOP_TIMEOUT_SEC * 1_000 + 2_000;
const MAX_ELAPSED_BEFORE_STOP_MS = DRAIN_FENCE_TTL_MS - MIN_STOP_FENCE_REMAINING_MS;

export interface StaleRollCursorState {
  afterId: number;
}

const defaultCursorState: StaleRollCursorState = { afterId: 0 };
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface SteadyDesiredRuntime extends DesiredRuntime {
  skillsDir?: string;
}

interface DeploySteadySnapshot {
  stable: boolean;
  lockVersion: string | null;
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
): Promise<StaleRollCandidateRef[]> {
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

async function lockAndVerifyQuietCandidateRow(
  client: PoolClient,
  row: StaleRollCandidateRef,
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

async function classifyCandidateLockMiss(
  client: PoolClient,
  row: StaleRollCandidateRef,
): Promise<StaleRollSkipReason> {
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

async function precheckAndDrainStaleCandidate(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  desired: SteadyDesiredRuntime,
  now: () => number,
): Promise<
  | { kind: "not_stale" }
  | { kind: "skip"; reason: StaleRollSkipReason }
  | ({ kind: "drained"; status: V3ContainerStatus; staleReasons: string[] } & DrainWindow)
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
  const drained = await runStaleRollDrainRequest(deps, status);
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
  row: StaleRollCandidateRef,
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

type FenceReadyResult =
  | ({ kind: "ready"; hostUuid: string | null } & DrainWindow)
  | { kind: "stop_batch" }
  | { kind: "skip"; reason: StaleRollSkipReason };

async function ensureStopWindowCoveredByFence(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  status: V3ContainerStatus,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  initialWindow: DrainWindow,
  initialHostUuid: string | null,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  log: IdleSweepLogger | undefined,
): Promise<FenceReadyResult> {
  if (now() - initialWindow.drainStartedAt <= MAX_ELAPSED_BEFORE_STOP_MS) {
    return { kind: "ready", hostUuid: initialHostUuid, ...initialWindow };
  }
  const waitMs = initialWindow.drainCompletedAt + DRAIN_FENCE_TTL_MS + 1 - now();
  if (waitMs > 0) await sleep(Math.min(waitMs, DRAIN_FENCE_TTL_MS + 1));

  const reDrainStartedAt = now();
  const redrained = await runStaleRollDrainRequest(deps, status);
  const reDrainCompletedAt = now();
  if (redrained === "busy") return { kind: "skip", reason: "skippedBusy" };
  if (redrained !== "accepted" || reDrainCompletedAt - reDrainStartedAt > MAX_ELAPSED_BEFORE_STOP_MS) {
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
  if (now() - reDrainStartedAt > MAX_ELAPSED_BEFORE_STOP_MS) {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }
  return {
    kind: "ready",
    hostUuid: reverified.hostUuid,
    drainStartedAt: reDrainStartedAt,
    drainCompletedAt: reDrainCompletedAt,
  };
}

async function rollOneCandidate(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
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

  const fenced = await ensureStopWindowCoveredByFence(
    deps,
    row,
    drained.status,
    desired,
    expectedLockVersion,
    quietMin,
    { drainStartedAt: drained.drainStartedAt, drainCompletedAt: drained.drainCompletedAt },
    firstVerify.hostUuid,
    now,
    sleep,
    log,
  );
  if (fenced.kind !== "ready") return fenced;

  return stopDockerThenConvergeVanished(
    deps,
    row,
    drained.status,
    fenced.hostUuid,
    { drainStartedAt: fenced.drainStartedAt, drainCompletedAt: fenced.drainCompletedAt },
    drained.staleReasons,
    now,
    sleep,
    log,
  );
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
