/**
 * V5 Stale-Runtime Idle Rolling Upgrade — 存量旧版本用户容器在空闲窗口自动无感滚动升级。
 *
 * 收敛闭环(挂入每 60s 的 runIdleSweepTick,共享剩余 batchLimit 破坏性预算):
 *   1. 配置与稳态门:仅 v5 channel + 有效 runtimeTuple + 必需 CCB 基线就绪(ccbBaselineReady !== false)
 *      + 平台 bundle 非激活切换中间态 + deploy_state 处于 stable 非灰度稳态时启用。
 *   2. 跨 tick 游标扫描:按 `c.id > afterId ORDER BY c.id ASC` 推进并到尾自动回绕,防前排长连健康容器饿死后排。
 *   3. 事务外预检与排空(避免持 PG 行锁跨网做 HTTP I/O):
 *        getV3ContainerStatus + computeSteadyStaleRuntime(含稳定态下 ccb_baseline_skills 漂移检查,豁免 syntheticEval)
 *        → 记录 drainStartedAt → requestRuntimeRecycleDrain(网关封门 10s TTL)。
 *   4. 持锁双语句快照重验与互斥提交:
 *        BEGIN → tryAcquireUserLifecycleLock(nowait)
 *        → 语句 1: FOR UPDATE 独占锁住 agent_containers 行(等待在途 FOR KEY SHARE 受理事务提交)
 *        → 语句 2(全新 READ COMMITTED 快照): 重查 turn_dispatches 确保无刚提交的 admitted/近期回合
 *        → 语句 3: FOR SHARE 锁住 deploy_state 单行核验 phase='stable' 且 lock_version 未跳变,同时重验 current 软链
 *        → 校验 drain 有效期(<8s) → markV3ContainerVanished → COMMIT 前复查时间 → COMMIT(扣减批次预算)
 *        → 若极端提交尾延迟跨过 8s 窗口,cleanup 前重发一次 drain 确认非 busy 后再执行 docker stop+remove。
 */

import type { Pool, PoolClient } from "pg";
import { getRuntimeChannel, isV5Channel } from "../runtimeChannel.js";
import {
  assertCurrentMatches,
  DEFAULT_PLATFORM_ROOT,
} from "./platformBundle.js";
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

/** 旧版本容器在最近一次回合结束(且容器存活)满多少分钟后允许后台无感滚动升级 */
export const DEFAULT_STALE_RUNTIME_QUIET_MIN = 5;

/** 网关 runtime-recycle-drain 封门 10s TTL 下的提交安全上限(预留 2s 安全裕度) */
export const DRAIN_COMMIT_BUDGET_MS = 8_000;

/** 单次候选扫描页大小(跨 tick 游标翻页,实际破坏性 vanish 严格受 remainingBudget 限制) */
export const DEFAULT_STALE_SCAN_PAGE_SIZE = 100;

const STOP_TIMEOUT_SEC = 5;

export interface StaleRollCursorState {
  afterId: number;
}

const defaultCursorState: StaleRollCursorState = { afterId: 0 };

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

/**
 * 校验当前实例是否具备安全的后台 stale-runtime 滚动目标。
 */
export function resolveReadyDesiredRuntime(deps: V3SupervisorDeps): SteadyDesiredRuntime | null {
  if (!isV5Channel()) return null;
  const tuple = deps.runtimeTuple;
  if (!tuple) return null;
  if (tuple.ccbBaselineReady === false) return null;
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
  if (!base.imageId && !base.release && !base.bootHash && !skillsDir) {
    return null;
  }
  return { ...base, ...(skillsDir ? { skillsDir } : {}) };
}

/**
 * 稳态下的完整 stale 判定:复用前台三元组判定,并在单槽 stable 稳态下追加检查只读 ccb-baseline/skills
 * 挂载源漂移(豁免 syntheticEval 容器)。前台 v3ensureRunning 不调本扩展,故双槽灰度期间绝无路径乒乓。
 */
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
      ? `SELECT phase, candidate_slot, lock_version::text AS lock_version
           FROM deploy_state
          WHERE singleton = true
          FOR SHARE`
      : `SELECT phase, candidate_slot, lock_version::text AS lock_version
           FROM deploy_state
          WHERE singleton = true`;
    const r = await queryable.query<{
      phase: string;
      candidate_slot: string | null;
      lock_version: string;
    }>(sql);
    if ((r.rowCount ?? 0) === 0 || !r.rows[0]) {
      return { stable: true, lockVersion: null };
    }
    const row = r.rows[0];
    const noCandidate = row.candidate_slot === null || row.candidate_slot === "";
    return {
      stable: row.phase === "stable" && noCandidate,
      lockVersion: row.lock_version,
    };
  } catch (err) {
    const pgCode = (err as { code?: string } | null)?.code;
    if (pgCode === "42P01") {
      return { stable: true, lockVersion: null };
    }
    return { stable: false, lockVersion: null };
  }
}

async function selectQuietActiveCandidates(
  pool: Pool,
  quietMin: number,
  scanLimit: number,
  afterId: number,
): Promise<CandidateRow[]> {
  const r = await pool.query<{
    id: string;
    user_id: string;
    container_internal_id: string;
  }>(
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

/**
 * 双语句重验(OCV5-944 R2 P1-1):
 *   1) 先执行纯 `agent_containers ... FOR UPDATE` 获取容器行独占锁(等待任何持有 FOR KEY SHARE
 *      的并发 admitDispatch 事务提交);
 *   2) 拿到行锁后发出独立第二条 SQL 查询 `turn_dispatches`,在 READ COMMITTED 下使用获锁后的全新
 *      语句快照观察刚刚提交的 admitted 回合,彻底消除单语句旧子查询快照盲区。
 */
async function lockAndVerifyQuietCandidateRow(
  client: PoolClient,
  row: CandidateRow,
  quietMin: number,
): Promise<boolean> {
  const lockedRow = await client.query<{ id: string }>(
    `SELECT id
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
  if ((lockedRow.rowCount ?? 0) === 0) return false;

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
  return busy !== true && busy !== "t";
}

async function classifyCandidateLockMiss(
  client: PoolClient,
  row: CandidateRow,
): Promise<StaleRollSkipReason> {
  try {
    const r = await client.query<{
      state: string;
      container_internal_id: string | null;
      open_migration: boolean;
    }>(
      `SELECT c.state,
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
      [String(row.id), getRuntimeChannel()],
    );
    if ((r.rowCount ?? 0) === 0) return "skippedGeneration";
    const rec = r.rows[0]!;
    if (rec.state !== "active" || rec.container_internal_id !== row.containerInternalId) {
      return "skippedGeneration";
    }
    const openMig: unknown = rec.open_migration;
    if (openMig === true || openMig === "t") return "racedWithMigration";
    return "racedWithActivity";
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
  if (!staleCheck.stale) {
    return { kind: "not_stale" };
  }
  const drainStartedAt = now();
  const drained = await runDrainRequest(deps, status);
  if (drained === "busy") return { kind: "skip", reason: "skippedBusy" };
  if (drained !== "accepted") return { kind: "skip", reason: "skippedDrainFailed" };
  if (now() - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }
  return { kind: "drained", status, drainStartedAt, staleReasons: staleCheck.reasons };
}

async function verifyGenerationLockedForShare(
  client: PoolClient,
  deps: V3SupervisorDeps,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
): Promise<boolean> {
  // 先对 deploy_state 单行加 FOR SHARE 共享锁直到本容器事务 COMMIT,使并发 casDeployState 切换串行等待
  const steady = await readDeploySteadyState(client, true);
  if (!steady.stable || steady.lockVersion !== expectedLockVersion) {
    return false;
  }
  const currentDesired = resolveReadyDesiredRuntime(deps);
  if (!currentDesired || !sameSteadyDesiredRuntime(currentDesired, expectedDesired)) {
    return false;
  }
  return true;
}

async function safeRollbackOnFailure(
  client: PoolClient,
  containerId: number,
  log: IdleSweepLogger | undefined,
): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackErr) {
    log?.warn?.("[v3/idleSweep] rollback after stale-roll error failed", {
      containerId,
      error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
    });
  }
}

async function commitVanishedWithinDrainWindow(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  drainStartedAt: number,
  now: () => number,
  log: IdleSweepLogger | undefined,
): Promise<
  | { kind: "committed"; hostUuid: string | null }
  | { kind: "stop_batch" }
  | { kind: "skip"; reason: StaleRollSkipReason }
> {
  const client = await deps.pool.connect();
  let txOpen = false;
  try {
    await client.query("BEGIN");
    txOpen = true;
    const locked = await tryAcquireUserLifecycleLock(client, row.userId);
    if (!locked) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "skip", reason: "skippedLocked" };
    }
    const quiet = await lockAndVerifyQuietCandidateRow(client, row, quietMin);
    if (!quiet) {
      const reason = await classifyCandidateLockMiss(client, row);
      await client.query("COMMIT");
      txOpen = false;
      return { kind: "skip", reason };
    }
    const generationOk = await verifyGenerationLockedForShare(
      client,
      deps,
      expectedDesired,
      expectedLockVersion,
    );
    if (!generationOk) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "stop_batch" };
    }
    if (now() - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "skip", reason: "skippedDrainFailed" };
    }
    const vanished = await markV3ContainerVanished(
      client,
      { id: row.id, container_internal_id: row.containerInternalId },
      { requireNoOpenMigration: true },
    );
    if (!vanished.hit) {
      const reason = await classifyCandidateLockMiss(client, row);
      await client.query("COMMIT");
      txOpen = false;
      return { kind: "skip", reason };
    }
    if (now() - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "skip", reason: "skippedDrainFailed" };
    }
    await client.query("COMMIT");
    txOpen = false;
    return { kind: "committed", hostUuid: vanished.hostUuid };
  } catch (err) {
    if (txOpen) {
      await safeRollbackOnFailure(client, row.id, log);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function ensureDrainFreshBeforeStop(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  drainStartedAt: number,
  now: () => number,
): Promise<string | null> {
  if (now() - drainStartedAt < DRAIN_COMMIT_BUDGET_MS) return null;
  // 极端 COMMIT 尾延迟跨过 8s 安全窗口:stop 前重发一次 drain 确认容器未在过期瞬间接新活
  const redrained = await runDrainRequest(deps, status);
  if (redrained === "accepted") return null;
  return `drain expired during commit and re-drain returned ${redrained}; skipped docker stop to protect active work`;
}

async function rollOneCandidate(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  desired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  now: () => number,
  log: IdleSweepLogger | undefined,
): Promise<CandidateOutcome> {
  const drained = await precheckAndDrainStaleCandidate(deps, row, desired, now);
  if (drained.kind !== "drained") return drained;

  const txOutcome = await commitVanishedWithinDrainWindow(
    deps,
    row,
    desired,
    expectedLockVersion,
    quietMin,
    drained.drainStartedAt,
    now,
    log,
  );
  if (txOutcome.kind !== "committed") return txOutcome;

  const lateGuardErr = await ensureDrainFreshBeforeStop(
    deps,
    drained.status,
    drained.drainStartedAt,
    now,
  );
  if (lateGuardErr !== null) {
    log?.warn?.("[v3/idleSweep] skipped docker stop after late commit drain expiry", {
      containerId: row.id,
      reason: lateGuardErr,
    });
    return { kind: "vanished_cleanup_failed", error: lateGuardErr };
  }

  try {
    await cleanupV3ContainerDocker(
      deps,
      { id: row.id, container_internal_id: row.containerInternalId },
      STOP_TIMEOUT_SEC,
      txOutcome.hostUuid,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log?.warn?.("[v3/idleSweep] stale-runtime stopAndRemove failed after vanish commit", {
      containerId: row.id,
      err: msg,
    });
    return { kind: "vanished_cleanup_failed", error: msg };
  }

  log?.info?.("[v3/idleSweep] recycled stale-runtime idle container", {
    containerId: row.id,
    userId: row.userId,
    staleReasons: drained.staleReasons,
  });
  return { kind: "swept" };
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
  const scanLimit = Math.max(1, options.scanPageSize ?? DEFAULT_STALE_SCAN_PAGE_SIZE);

  let startedFromZero = cursor.afterId <= 0;
  let candidates = await selectQuietActiveCandidates(
    deps.pool,
    options.quietMin,
    scanLimit,
    cursor.afterId,
  );
  if (candidates.length === 0 && !startedFromZero) {
    cursor.afterId = 0;
    startedFromZero = true;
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

  if (stoppedEarly || candidates.length >= scanLimit) {
    cursor.afterId = lastVisitedId;
  } else {
    cursor.afterId = 0;
  }
  return summary;
}
