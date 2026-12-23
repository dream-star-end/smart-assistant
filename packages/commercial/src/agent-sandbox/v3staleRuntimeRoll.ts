/**
 * V5 Stale-Runtime Idle Rolling Upgrade — 存量旧版本用户容器在空闲窗口自动无感滚动升级(OCV5-944)。
 *
 * 全链路代际退休协议(零续租循环、跨 Master 重启持久防线、封死容器内自主 Cron/Delegate 入口):
 *   0. Phase 1 `prepare`(事务外):铸造唯一 ownerToken 调容器网关排空握手;若未返回 `supportsRetire: true`
 *      (存量仅支持有限 10s TTL 的旧容器),立即跳过(`skippedGeneration`,不改 DB、不发 `docker stop`)。
 *   1. 受保护代际打标事务:tryAcquireUserLifecycleLock → FOR UPDATE 锁 active+update_required=false 容器行 →
 *      独立新快照复核 turn_dispatches 静默 → FOR SHARE 锁 deploy_state 核验稳态与软链 → 校验 <8s 预算 →
 *      持久化 `update_required = true` 代际标记 → COMMIT + 置内存 `tainted`。
 *   2. Phase 2 `retire`(事务外,发 `docker stop` 前必经确认):携带同 ownerToken 调 `x-openclaude-drain-mode: retire`,
 *      将容器网关入口、`SessionManager`(含 Cron `sessions.submit`)、`DelegateJobStore` 永久闩死(`MAX_SAFE_INTEGER`):
 *        - 提交后的 `update_required = true` 严格单调不可逆(防迟到 actor 覆盖已接管的恢复状态):若返 409/503 或网络超时/截断,
 *          绝不盲发 stop,保留 `update_required = true` 与 taint 交后续残留恢复路径收敛;
 *        - 唯有收到 `200 { ok: true, retired: true }`:才发起 `docker stop`,仅确认 `stopped`/`gone` 后
 *          `force: false` 删除并收敛 `vanished`。
 */

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { isContainerStopTainted, markContainerStopTainted } from "../dispatch/containerStopFence.js";
import { getRuntimeChannel, isV5Channel } from "../runtimeChannel.js";
import { assertCurrentMatches, DEFAULT_PLATFORM_ROOT } from "./platformBundle.js";
import { SYNTHETIC_EVAL_MANIFEST_LABEL } from "./syntheticEvalOverlay.js";
import {
  computeRuntimeStale,
  deriveDesiredRuntime,
  usesGenerationHandoff,
  type DesiredRuntime,
  type RuntimeStaleResult,
} from "./v3ensureRunning.js";
import type { IdleSweepLogger } from "./v3idleSweep.js";
import { resolveRoutableCleanupTarget } from "./v3retireCleanup.js";
import {
  DRAIN_FENCE_TTL_MS,
  queryDockerContainerDiagSnapshot,
  runStaleRollPrepareRequest,
  runStaleRollRetireRequest,
  stopDockerThenConvergeVanished,
  type DockerContainerDiagSnapshot,
  type StaleRollCandidateRef,
} from "./v3staleRuntimeRollStop.js";
import {
  getV3ContainerStatus,
  readPlatformBundleOptionalFromEnv,
  tryAcquireUserLifecycleLock,
  type V3ContainerStatus,
  type V3SupervisorDeps,
} from "./v3supervisor.js";

export {
  DRAIN_FENCE_TTL_MS,
  queryDockerContainerDiagSnapshot,
  type DockerContainerDiagSnapshot,
};

export const DEFAULT_STALE_RUNTIME_QUIET_MIN = 5;
export const DRAIN_COMMIT_BUDGET_MS = 8_000;
export const DEFAULT_STALE_SCAN_PAGE_SIZE = 100;

export interface StaleRollCursorState {
  afterId: number;
}

const defaultCursorState: StaleRollCursorState = { afterId: 0 };

function mintDrainOwnerToken(containerId: number): string {
  return `stale-roll:${containerId}:${randomUUID()}`;
}

export interface SteadyDesiredRuntime extends DesiredRuntime {
  skillsDir?: string;
}

interface DeploySteadySnapshot {
  stable: boolean;
  lockVersion: string | null;
  release?: string;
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
  if (status.retiring === true || isContainerStopTainted(status.containerId)) {
    reasons.push("retiring_pending_recycle");
  }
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
      ? "SELECT phase, candidate_slot, lock_version::text AS lock_version, active_release FROM deploy_state WHERE singleton = true FOR SHARE"
      : "SELECT phase, candidate_slot, lock_version::text AS lock_version FROM deploy_state WHERE singleton = true";
    const r = await queryable.query<{ phase: string; candidate_slot: string | null; lock_version: string; active_release?: string }>(sql);
    if ((r.rowCount ?? 0) === 0 || !r.rows[0]) return { stable: true, lockVersion: null };
    const row = r.rows[0];
    const noCandidate = row.candidate_slot === null || row.candidate_slot === "";
    return { stable: row.phase === "stable" && noCandidate, lockVersion: row.lock_version, release: row.active_release };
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
  excludeUid?: number,
): Promise<StaleRollCandidateRef[]> {
  const excludeParam =
    typeof excludeUid === "number" && Number.isSafeInteger(excludeUid) && excludeUid > 0
      ? String(excludeUid)
      : null;
  const r = await pool.query<{
    id: string;
    user_id: string;
    container_internal_id: string;
    update_required?: boolean;
  }>(
    `SELECT c.id, c.container_internal_id, c.user_id, c.update_required
       FROM agent_containers c
      WHERE c.state = 'active'
        AND c.runtime_channel = $3::text
        AND c.runtime_kind = 'docker'
        AND c.container_internal_id IS NOT NULL
        AND c.id > $4::bigint
        AND ($5::bigint IS NULL OR c.user_id <> $5::bigint)
        AND (
          c.update_required = true
          OR c.created_at < NOW() - ($1::int * interval '1 minute')
        )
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
                   OR (
                     c.update_required = false
                     AND COALESCE(td.terminal_at, td.last_attempt_at, td.admitted_at)
                          >= NOW() - ($1::int * interval '1 minute')
                   )
                 )
            )
      ORDER BY c.id ASC
      LIMIT $2::int`,
    [quietMin, scanLimit, getRuntimeChannel(), String(afterId), excludeParam],
  );
  return r.rows.map((row) => ({
    id: Number.parseInt(row.id, 10),
    userId: Number.parseInt(row.user_id, 10),
    containerInternalId: row.container_internal_id,
    ...(row.update_required === true ? { updateRequired: true } : {}),
  }));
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

async function verifyGenerationLockedForShare(
  client: PoolClient,
  deps: V3SupervisorDeps,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  expectedRelease?: string,
): Promise<boolean> {
  const steady = await readDeploySteadyState(client, true);
  if (!steady.stable || steady.lockVersion !== expectedLockVersion) return false;
  if (expectedRelease !== undefined && steady.release !== expectedRelease) return false;
  const currentDesired = resolveReadyDesiredRuntime(deps);
  return Boolean(currentDesired && sameSteadyDesiredRuntime(currentDesired, expectedDesired));
}

type ProtectedMarkResult =
  | { kind: "marked"; hostUuid: string | null }
  | { kind: "stop_batch" }
  | { kind: "skip"; reason: StaleRollSkipReason };

type QuietLockCheckResult =
  | { kind: "locked"; hostUuid: string | null }
  | { kind: "skip"; reason: StaleRollSkipReason };

async function lockQuietCandidateRowForRetire(
  client: PoolClient,
  row: StaleRollCandidateRef,
  quietMin: number,
): Promise<QuietLockCheckResult> {
  const lockedRow = await client.query<{ id: string; host_uuid: string | null }>(
    `SELECT id, host_uuid
       FROM agent_containers
      WHERE id = $1::bigint
        AND runtime_channel = $2::text
        AND runtime_kind = 'docker'
        AND state = 'active'
        AND update_required = false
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
  if ((lockedRow.rowCount ?? 0) === 0) {
    return { kind: "skip", reason: await classifyCandidateLockMiss(client, row) };
  }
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
  if (busy === true || busy === "t") {
    return { kind: "skip", reason: "racedWithActivity" };
  }
  return { kind: "locked", hostUuid: lockedRow.rows[0]?.host_uuid ?? null };
}

export async function markCandidateRetiringProtectedInTx(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  expectedDesired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  drainStartedAt: number,
  now: () => number,
  log: IdleSweepLogger | undefined,
  handoff?: { release: string; stillCurrent(): Promise<boolean> },
): Promise<ProtectedMarkResult> {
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
    const lockRes = await lockQuietCandidateRowForRetire(client, row, quietMin);
    if (lockRes.kind === "skip") {
      await client.query("COMMIT");
      txOpen = false;
      return lockRes;
    }
    const { hostUuid } = lockRes;
    if (!resolveRoutableCleanupTarget(deps, hostUuid).routable) {
      await client.query("ROLLBACK");
      txOpen = false;
      log?.warn?.("[v3/idleSweep] skipping stale-runtime roll: host_uuid unroutable or unknown in multi-host", {
        containerId: row.id,
        hostUuid,
      });
      return { kind: "skip", reason: "skippedGeneration" };
    }
    if (!(await verifyGenerationLockedForShare(client, deps, expectedDesired, expectedLockVersion, handoff?.release))
      || (handoff && (hostUuid !== deps.selfHostId || !(await handoff.stillCurrent())))) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "stop_batch" };
    }
    if (now() - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "skip", reason: "skippedDrainFailed" };
    }

    const updated = await client.query(
      `UPDATE agent_containers
          SET update_required = true,
              updated_at = NOW()
        WHERE id = $1::bigint
          AND runtime_channel = $2::text
          AND runtime_kind = 'docker'
          AND state = 'active'
          AND container_internal_id = $3::text`,
      [String(row.id), getRuntimeChannel(), row.containerInternalId],
    );
    if (handoff && updated.rowCount !== 1) {
      await client.query("ROLLBACK");
      txOpen = false;
      return { kind: "skip", reason: "skippedGeneration" };
    }
    await client.query("COMMIT");
    txOpen = false;
    markContainerStopTainted(row.id);
    return { kind: "marked", hostUuid };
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

async function verifyRetiringCandidateInTx(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
): Promise<{ kind: "verified"; hostUuid: string | null } | { kind: "skip"; reason: StaleRollSkipReason }> {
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
    const lockedRow = await client.query<{ id: string; host_uuid: string | null }>(
      `SELECT id, host_uuid
         FROM agent_containers
        WHERE id = $1::bigint
          AND runtime_channel = $2::text
          AND runtime_kind = 'docker'
          AND state = 'active'
          AND container_internal_id = $3::text
          AND NOT EXISTS (
                SELECT 1 FROM agent_migrations m
                 WHERE m.agent_container_id = agent_containers.id
                   AND m.phase NOT IN ('committed', 'rolled_back')
              )
        FOR UPDATE`,
      [String(row.id), getRuntimeChannel(), row.containerInternalId],
    );
    if ((lockedRow.rowCount ?? 0) === 0) {
      const reason = await classifyCandidateLockMiss(client, row);
      await client.query("COMMIT");
      txOpen = false;
      return { kind: "skip", reason };
    }
    const inFlightCheck = await client.query<{ busy: boolean }>(
      `SELECT EXISTS (
                SELECT 1 FROM turn_dispatches td
                 WHERE td.agent_container_id = $1::bigint
                   AND td.status IN ('admitted', 'accepted', 'rejecting')
              ) AS busy`,
      [String(row.id)],
    );
    const busy: unknown = inFlightCheck.rows[0]?.busy;
    await client.query("COMMIT");
    txOpen = false;
    if (busy === true || busy === "t") return { kind: "skip", reason: "racedWithActivity" };
    const hostUuid = lockedRow.rows[0]?.host_uuid ?? null;
    if (!resolveRoutableCleanupTarget(deps, hostUuid).routable) {
      return { kind: "skip", reason: "skippedGeneration" };
    }
    return { kind: "verified", hostUuid };
  } catch (err) {
    if (txOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function rollResidualRetiringCandidate(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  status: V3ContainerStatus,
  log: IdleSweepLogger | undefined,
): Promise<CandidateOutcome> {
  markContainerStopTainted(row.id);
  const verified = await verifyRetiringCandidateInTx(deps, row);
  if (verified.kind !== "verified") return verified;

  const ownerToken = mintDrainOwnerToken(row.id);
  if (status.state === "stopped" || status.state === "missing") {
    return stopDockerThenConvergeVanished(
      deps,
      row,
      verified.hostUuid,
      ownerToken,
      ["retiring_already_stopped"],
      true,
      log,
    );
  }
  if (status.state !== "running") return { kind: "not_stale" };

  const firstRetire = await runStaleRollRetireRequest(deps, status, ownerToken);
  if (firstRetire.kind === "busy") return { kind: "skip", reason: "skippedBusy" };
  if (firstRetire.kind === "uncertain_failed") return { kind: "skip", reason: "skippedDrainFailed" };
  if (firstRetire.kind === "explicit_unretired") {
    const prep = await runStaleRollPrepareRequest(deps, status, ownerToken);
    if (prep.kind === "busy") return { kind: "skip", reason: "skippedBusy" };
    if (prep.kind !== "accepted") return { kind: "skip", reason: "skippedDrainFailed" };
    if (!prep.supportsRetire) return { kind: "skip", reason: "skippedGeneration" };
    const secondRetire = await runStaleRollRetireRequest(deps, status, ownerToken);
    if (secondRetire.kind === "busy") return { kind: "skip", reason: "skippedBusy" };
    if (secondRetire.kind !== "retired") return { kind: "skip", reason: "skippedDrainFailed" };
  }

  return stopDockerThenConvergeVanished(
    deps,
    row,
    verified.hostUuid,
    ownerToken,
    ["retiring_recovery"],
    false,
    log,
  );
}

async function rollOneCandidate(
  deps: V3SupervisorDeps,
  row: StaleRollCandidateRef,
  desired: SteadyDesiredRuntime,
  expectedLockVersion: string | null,
  quietMin: number,
  now: () => number,
  log: IdleSweepLogger | undefined,
): Promise<CandidateOutcome> {
  const status = await getV3ContainerStatus(deps, row.userId);
  if (
    !status
    || status.containerId !== row.id
    || status.dockerContainerId !== row.containerInternalId
  ) {
    return { kind: "not_stale" };
  }

  if (row.updateRequired === true || status.retiring === true || isContainerStopTainted(row.id)) {
    return rollResidualRetiringCandidate(deps, row, status, log);
  }

  if (status.state !== "running") return { kind: "not_stale" };
  const staleCheck = computeSteadyStaleRuntime(status, deps, desired);
  if (!staleCheck.stale) return { kind: "not_stale" };
  // The same-image release case also belongs to the held singleflight.
  // Do not race it or destroy a healthy, hot-compatible boot host.
  if (usesGenerationHandoff(deps, status, desired)) {
    return { kind: "skip", reason: "skippedGeneration" };
  }

  const ownerToken = mintDrainOwnerToken(row.id);
  const drainStartedAt = now();
  const prepared = await runStaleRollPrepareRequest(deps, status, ownerToken);
  const drainCompletedAt = now();
  if (prepared.kind === "busy") return { kind: "skip", reason: "skippedBusy" };
  if (prepared.kind !== "accepted") return { kind: "skip", reason: "skippedDrainFailed" };
  if (!prepared.supportsRetire) return { kind: "skip", reason: "skippedGeneration" };
  if (drainCompletedAt - drainStartedAt >= DRAIN_COMMIT_BUDGET_MS) {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }

  const marked = await markCandidateRetiringProtectedInTx(
    deps,
    row,
    desired,
    expectedLockVersion,
    quietMin,
    drainStartedAt,
    now,
    log,
  );
  if (marked.kind !== "marked") return marked;

  const retired = await runStaleRollRetireRequest(deps, status, ownerToken);
  if (retired.kind === "busy") {
    return { kind: "skip", reason: "skippedBusy" };
  }
  if (retired.kind !== "retired") {
    return { kind: "skip", reason: "skippedDrainFailed" };
  }

  return stopDockerThenConvergeVanished(
    deps,
    row,
    marked.hostUuid,
    ownerToken,
    staleCheck.reasons,
    false,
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
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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

  const startedFromZero = cursor.afterId <= 0;
  let candidates = await selectQuietActiveCandidates(
    deps.pool,
    options.quietMin,
    scanLimit,
    cursor.afterId,
    deps.flowPoolUid,
  );
  if (candidates.length === 0 && !startedFromZero) {
    cursor.afterId = 0;
    candidates = await selectQuietActiveCandidates(
      deps.pool,
      options.quietMin,
      scanLimit,
      0,
      deps.flowPoolUid,
    );
  }

  let lastVisitedId = cursor.afterId;
  let stoppedEarly = false;
  for (const row of candidates) {
    if (deps.flowPoolUid !== undefined && row.userId === deps.flowPoolUid) {
      lastVisitedId = row.id;
      continue;
    }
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

  cursor.afterId = stoppedEarly || candidates.length >= scanLimit ? lastVisitedId : 0;
  return summary;
}
