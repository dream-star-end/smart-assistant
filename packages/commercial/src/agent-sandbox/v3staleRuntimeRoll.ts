/**
 * V5 Stale-Runtime Idle Rolling Upgrade — 存量旧版本用户容器在空闲窗口自动无感滚动升级。
 *
 * 两阶段代际围栏交接(OCV5-944):
 *   阶段 0(事务外预检与排空):
 *     getV3ContainerStatus + computeSteadyStaleRuntime(含稳态下 ccb-baseline/skills 漂移检查,豁免 syntheticEval)
 *     → 记录 drainStartedAt → requestRuntimeRecycleDrain(网关封门 10s TTL) → 记录 drainCompletedAt。
 *   阶段 1(受保护态双语句校验事务,保持 agent_containers.state = 'active'):
 *     BEGIN → tryAcquireUserLifecycleLock(nowait)
 *     → 语句 1: FOR UPDATE 独占锁住 agent_containers 行(等待在途 FOR KEY SHARE 受理事务提交)并读取 host_uuid
 *     → 语句 2(全新 READ COMMITTED 快照): 重查 turn_dispatches 确保无刚提交的 admitted/近期回合
 *     → 语句 3: FOR SHARE 锁住 deploy_state 单行核验 phase='stable' 且 lock_version 未跳变,同时重验 current 软链
 *     → 校验 drain 有效期(<8s) → COMMIT(此时 state 仍保持 'active',v3orphanReconcile 与 provision 共同识别为受保护运行态)。
 *   阶段 1.5(COMMIT 尾延迟跨过 8s 窗口时的代际重认):
 *     若 8–10s 内仍在首轮协调器双闸窗口,先等待首轮 10s TTL 自然到期(避免真实协调器返 drain_in_progress),
 *     随后发起全新 drain + 二次受保护校验;任一步返回 busy/failed 或新回合到达时直接放弃,DB 全程保持 state='active'。
 *   阶段 2 & 3(安全停止后收敛终态):
 *     在已确认排空窗口内执行 cleanupV3ContainerDocker(stop + remove);仅当容器确认已停止或不存在后才将 DB 行
 *     收敛为 state='vanished'(若 docker stop 自身失败且容器仍在运行则保留 state='active' 防孤儿误杀)。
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

/** 网关 runtime-recycle-drain 封门 10s TTL 下的校验与启动停止安全上限(预留 2s 安全裕度) */
export const DRAIN_COMMIT_BUDGET_MS = 8_000;

/** 容器网关 RuntimeRecycleDrainCoordinator 单次受理双闸 TTL(ms) */
export const DRAIN_FENCE_TTL_MS = 10_000;

/** 单次候选扫描页大小(跨 tick 游标翻页,实际破坏性回收严格受 remainingBudget 限制) */
export const DEFAULT_STALE_SCAN_PAGE_SIZE = 100;

const STOP_TIMEOUT_SEC = 5;

export interface StaleRollCursorState {
  afterId: number;
}

const defaultCursorState: StaleRollCursorState = { afterId: 0 };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
 * 共享容器行与未完成迁移快照查询(供 v3idleSweep 与 v3staleRuntimeRoll 锁未命中分类复用)。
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

/**
 * 双语句重验(OCV5-944 R2 P1-1):
 *   1) 先执行纯 `agent_containers ... FOR UPDATE` 获取容器行独占锁(等待任何持有 FOR KEY SHARE
 *      的并发 admitDispatch 事务提交)并读取 host_uuid;
 *   2) 拿到行锁后发出独立第二条 SQL 查询 `turn_dispatches`,在 READ COMMITTED 下使用获锁后的全新
 *      语句快照观察刚刚提交的 admitted 回合,彻底消除单语句旧子查询快照盲区。
 */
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

async function classifyCandidateLockMiss(
  client: PoolClient,
  row: CandidateRow,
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
  if (!staleCheck.stale) {
    return { kind: "not_stale" };
  }
  const drainStartedAt = now();
  const drained = await runDrainRequest(deps, status);
  const drainCompletedAt = now();
  if (drained === "busy") return { kind: "skip", reason: "skippedBusy" };
  if (drained !== "accepted") return { kind: "skip", reason: "skippedDrainFailed" };
  if (drainCompletedAt - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }
  return {
    kind: "drained",
    status,
    drainStartedAt,
    drainCompletedAt,
    staleReasons: staleCheck.reasons,
  };
}

async function verifyGenerationLockedForShare(
  client: PoolClient,
  deps: V3SupervisorDeps,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
): Promise<boolean> {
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

type ProtectedVerifyResult =
  | { kind: "verified"; hostUuid: string | null }
  | { kind: "stop_batch" }
  | { kind: "skip"; reason: StaleRollSkipReason };

/**
 * 阶段 1:在持锁事务内核验静默与发布代次,但【不】提前将 state 翻为 vanished,
 * 确保在确认排空并完成安全停止前,v3orphanReconcile 与 provision 始终识别其受保护状态。
 */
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
    const locked = await tryAcquireUserLifecycleLock(client, row.userId);
    if (!locked) {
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
    await client.query("COMMIT");
    txOpen = false;
    return { kind: "verified", hostUuid: quietRes.hostUuid };
  } catch (err) {
    if (txOpen) {
      await safeRollbackOnFailure(client, row.id, log);
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 阶段 1.5:若阶段 1 COMMIT 返回跨过 8s 安全预算:
 *   - 若仍在首轮 10s 双闸存活期内(8–10s),等待首轮 TTL 自然释放后再发全新 drain,避免触发协调器 drain_in_progress;
 *   - 全新 drain 或二次受保护校验未通过时立即放弃(DB 仍为 state='active',不暴露给 orphanReconcile)。
 */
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
  const firstFenceExpiresAt = drainCompletedAt + DRAIN_FENCE_TTL_MS + 1;
  const waitMs = firstFenceExpiresAt - now();
  if (waitMs > 0) {
    await sleep(Math.min(waitMs, DRAIN_FENCE_TTL_MS + 1));
  }
  const reDrainStartedAt = now();
  const redrained = await runDrainRequest(deps, status);
  if (redrained === "busy") {
    log?.info?.("[v3/idleSweep] deferred stale-runtime roll after late verify: container busy", {
      containerId: row.id,
    });
    return { kind: "skip", reason: "skippedBusy" };
  }
  if (redrained !== "accepted" || now() - reDrainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
    log?.warn?.("[v3/idleSweep] deferred stale-runtime roll after late verify: re-drain unproved", {
      containerId: row.id,
      redrained,
    });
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
  const isRemote =
    typeof hostUuid === "string"
    && hostUuid !== ""
    && typeof deps.selfHostId === "string"
    && hostUuid !== deps.selfHostId;
  if (isRemote && !deps.containerService) return false;
  try {
    const info = isRemote
      ? await deps.containerService!.inspect(hostUuid!, cid)
      : await deps.docker.getContainer(cid).inspect();
    if ("State" in info && info.State) {
      return info.State.Running === false;
    }
    if ("state" in info && typeof info.state === "object" && info.state !== null) {
      const st = info.state as { running?: unknown };
      return st.running === false;
    }
    return false;
  } catch (err) {
    return isInspectNotFound(err);
  }
}

/**
 * 阶段 2 & 3:在 state='active' 保护围栏下执行 Docker stop+remove,确认停止后再收敛终态 vanished。
 */
async function stopDockerThenConvergeVanished(
  deps: V3SupervisorDeps,
  row: CandidateRow,
  hostUuid: string | null,
  staleReasons: string[],
  log: IdleSweepLogger | undefined,
): Promise<CandidateOutcome> {
  try {
    await cleanupV3ContainerDocker(
      deps,
      { id: row.id, container_internal_id: row.containerInternalId },
      STOP_TIMEOUT_SEC,
      hostUuid,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stoppedOrGone = await isContainerConfirmedStoppedOrGone(
      deps,
      row.containerInternalId,
      hostUuid,
    );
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

  try {
    const vanished = await markV3ContainerVanished(
      deps.pool,
      { id: row.id, container_internal_id: row.containerInternalId },
      { requireNoOpenMigration: true },
    );
    if (!vanished.hit) {
      const checkClient = await deps.pool.connect();
      try {
        const snap = await queryDockerContainerDiagSnapshot(checkClient, row.id);
        if (snap && snap.state === "active" && snap.containerInternalId === row.containerInternalId) {
          return {
            kind: "vanished_cleanup_failed",
            error: snap.openMigration
              ? "open migration blocked vanish convergence after docker cleanup"
              : "markV3ContainerVanished matched 0 rows while container row stayed active",
          };
        }
      } finally {
        checkClient.release();
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log?.warn?.("[v3/idleSweep] stale-runtime vanish convergence failed after stop", {
      containerId: row.id,
      err: msg,
    });
    return { kind: "vanished_cleanup_failed", error: msg };
  }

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

  return stopDockerThenConvergeVanished(
    deps,
    row,
    confirmed.hostUuid,
    drained.staleReasons,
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
  let candidates = await selectQuietActiveCandidates(
    deps.pool,
    options.quietMin,
    scanLimit,
    cursor.afterId,
  );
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
