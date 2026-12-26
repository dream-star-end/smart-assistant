// turnDispatchReconciler —— open dispatch 的周期收敛(RFC-v5-durable-turn-dispatch §2.3)。
//
// leaderBundle shared 单跑(双 master 下只 leader 跑,避免双求证竞态)。四分支全 CAS + 有界 LIMIT:
//   ⓪ open ∧ 租约过期 ∧ 会话墓碑/行亡 → manual_reconcile(session_deleted)+ 机器 resolution
//        自动结案(用户面已消失:tape 落不进、状态无处渲染、容器求证永不收敛;不告警)
//   ① admitted ∧ 租约过期 ∧ age>5min → CAS rejecting(epoch fence)→ 容器求证 reject-if-absent:
//        rejected tombstone → terminal(not_accepted) → fail-visible;有行 → accepted;不可达 → 留 rejecting 重试
//   ② accepted ∧ 卡 stuck 阈值 → 容器 dispatch-state:sink_staged/terminal/running 等;sink_stage_failed/
//        行消失 → manual_reconcile+告警
//   ③ terminal(not_accepted/executed_error) ∧ 未通知 → 财务联查(journal+usage_records):
//        未计费 → client_notified 状态可见(免单 tone);有计费证据 → manual_reconcile(绝不写"未计费")+告警
// 另:open>7d 只读告警(永不 GC)。
//
// 钱安全(I5):有任何计费证据一律 manual_reconcile,绝不静默写"未计费"。negative proof(I2):
// 只有容器**显式** rejected tombstone 才允许 not_accepted 终态,不可达/超时一律重试,绝不推断。

import type { Pool } from 'pg'

import { EVENTS } from '../admin/alertEvents.js'
import { safeEnqueueAlert } from '../admin/alertOutbox.js'
import { recordRevokedActionScope } from '../db/revocationEpochStore.js'
import { isPermanentCodexWaiver } from '../billing/billingContracts.js'
import {
  GATEWAY_EXITED_AT_CTX_KEY,
  abortNeverExecutedJournalForDispatchInTx,
  abortSessionDeletedJournalForDispatchInTx,
  clearGatewayShutdownEvidenceByDispatchIds,
  markGatewayShutdownEvidence,
} from '../billing/finalizeJournalReconciler.js'
import { registerProducerFence } from '../db/liveTurnFrames.js'
import { advanceClientTimelineIdentityInTransaction } from '../db/sessions/sqlHelpers.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import { type ProductFrictionEvent, recordProductFrictionEvent } from '../productFriction/events.js'
import type { AbortedJournalRef } from './admissionRestartRecoveryTypes.js'
import { rejectedDispatchFailureCode } from './attachmentTotalFailure.js'
import type { ContainerCallResult, DispatchIdentity } from './containerDispatchClient.js'
import {
  isContainerStopFenced,
  isRemoteCarrierFault,
  markContainerCrashFenced,
} from './containerStopFence.js'
import { reconcileStaleOcpProcesses } from './ocpProcessLifecycleHook.js'
import {
  type DispatchPersistBacklogProbe,
  hasRegisteredDispatchPersistBacklog,
  isPersistBacklogProbeEnabled,
} from './persistBacklogProbe.js'
import {
  DISPATCH_OPEN_ALERT_AGE_MS,
  DISPATCH_REJECT_MIN_AGE_MS,
  type Queryable,
  type TurnDispatchRow,
  casAdmittedToRejecting,
  casRejectingToAccepted,
  casToManualReconcile,
  casToTerminal,
  clearDispatchShutdownEvidence,
  dispatchHasShutdownEvidence,
  getDispatchForUpdate,
  markClientNotified,
  markOpenDispatchShutdownEvidence,
  resolveManualReconcile,
  scanAcceptedStuck,
  scanAdmittedLeaseExpired,
  scanOpenAged,
  scanOpenSessionGone,
  scanRejecting,
  scanTerminalUnnotified,
} from './turnDispatchStore.js'
import {
  isRemoteCarrierDispatch,
  pauseRecoveryJobsForRefusedDispatches,
} from './turnRecoveryStore.js'
import {
  type VisibleFallbackErrorCode,
  aggregateDispatchLiveText,
  emitClosedVisibleOrphanSideEffects,
  prefetchFirstVisibleTraces,
  resolveVisibleOrphanFallback,
  writeOrphanVisibleFallback,
} from './visibleFallbackProjection.js'
import {
  ENGINE_DEAD_QUIET_MS,
  HARD_CAP_AGE_MS,
  classifyVisibleOrphan,
  firstVisibleAtMsForDispatch,
  isHeadlessInternalSession,
  shouldFenceProducer,
} from './visibleOrphan.js'

export const DEFAULT_RECONCILE_INTERVAL_MS = 30_000
export const MIN_INTERVAL_MS = 5_000

const reconcilerLog: Logger = rootLogger.child({ subsys: 'turnDispatchReconciler' })

/**
 * OCV5-194: Structured L1 rejection sub-reason for `DISPATCH_NOT_ACCEPTED` transitions.
 * Strictly bounded snake_case token (`^[a-z0-9_]{1,48}$`), never raw container text.
 */
export function classifyNotAcceptedReason(
  row: Pick<TurnDispatchRow, 'ownerId' | 'shutdownCtx'>,
  res: Extract<ContainerCallResult, { kind: 'ok' }>,
  opts: { from: 'accepted' | 'rejecting'; deadEvidence?: boolean },
): string {
  if (typeof res.userFailureCode === 'string' && res.userFailureCode.length > 0) {
    const base = res.userFailureCode.split(':')[0]!.toLowerCase().replace(/[^a-z0-9_]+/g, '_')
    const token = `container_${base}`.slice(0, 48).replace(/_+$/, '')
    if (/^[a-z0-9_]{1,48}$/.test(token)) return token
  }
  if (opts.from === 'accepted') return 'accepted_probe_rejected'
  if (row.ownerId === 'bridge-admission-handoff') {
    return res.inserted === true ? 'ws_closed_never_queued' : 'ws_closed_container_rejected'
  }
  if (opts.deadEvidence || dispatchHasShutdownEvidence(row)) {
    return 'carrier_shutdown_reject'
  }
  if (res.inserted === true) return 'reconciler_tombstone_absent'
  if (res.inserted === false) return 'container_inbox_rejected'
  return 'reconciler_reject_unknown'
}

/**
 * OCV5-567(plan §1.7 / §7.6):每次 reconciler 把 dispatch 收成终态或转人工,都在状态持久后留一条带
 * dispatchId 的日志(含看到的容器状态与停机证据),oc-trace 才能回答「为什么」而不只是「是什么码」。
 */
function logTransition(
  deps: Pick<TurnDispatchReconcilerDeps, 'log'>,
  row: { dispatchId: string; userId: bigint | string; sessionId: string; clientMessageId: string; traceId: string | null; attemptNo: number },
  fields: Record<string, unknown>,
  level: 'info' | 'warn' = 'warn',
): void {
  ;(deps.log ?? reconcilerLog)[level]('dispatch transition by reconciler', {
    dispatchId: row.dispatchId,
    traceId: row.traceId,
    ...(row.traceId ? {} : { traceIdMissing: 'legacy-dispatch-no-trace' }),
    attempt: row.attemptNo,
    userId: String(row.userId),
    sessionId: row.sessionId,
    clientMessageId: row.clientMessageId,
    ...fields,
  })
}

function maybeNudgeClient(
  deps: Pick<TurnDispatchReconcilerDeps, 'nudgeClient'>,
  userId: bigint | string,
  sessionId: string,
  clientMessageId: string,
  reconcile?: 'turn_completed' | 'interrupted' | 'turn_state_unknown',
): void {
  if (!deps.nudgeClient || isHeadlessInternalSession(sessionId)) return
  try {
    deps.nudgeClient(BigInt(userId), sessionId, clientMessageId, reconcile)
  } catch {
    /* status is durable; live nudge is best-effort */
  }
}

function notifyDispatchTerminal(
  deps: Pick<TurnDispatchReconcilerDeps, 'onDispatchTerminal'>,
  row: { userId: bigint | string; sessionId: string; clientMessageId: string; dispatchId: string; billingRequestId?: string | null },
  outcome: string,
): void {
  if (!deps.onDispatchTerminal) return
  try {
    deps.onDispatchTerminal({
      userId: BigInt(row.userId), sessionId: row.sessionId, clientMessageId: row.clientMessageId,
      dispatchId: row.dispatchId, billingRequestId: row.billingRequestId ?? null, outcome,
    })
  } catch { /* best-effort: bridge cleanup must not disrupt reconciler */ }
}

export function buildTurnDispatchReconcileFrame(input: {
  sessionId: string
  clientMessageId: string
  reconcile?: 'turn_completed' | 'interrupted' | 'turn_state_unknown'
}): Record<string, unknown> {
  const terminal = input.reconcile === 'turn_completed' || input.reconcile === 'interrupted'
  return {
    type: 'outbound.message',
    channel: 'webchat',
    peer: { id: input.sessionId, kind: 'dm' },
    clientMessageId: input.clientMessageId,
    isFinal: terminal,
    meta: {
      reconcile: terminal ? input.reconcile : 'turn_state_unknown',
      clientMessageId: input.clientMessageId,
    },
    ts: Date.now(),
  }
}

export const DEFAULT_LIMIT = 50

let visibleOrphanScanOffset = 0

/** Test-only: reset closeVisibleOrphans OFFSET cursor. */
export function _resetVisibleOrphanScanOffset(): void {
  visibleOrphanScanOffset = 0
}
export const DEFAULT_CODEX_SESSION_MAX_MS = 600_000
/** accepted stuck 阈值 floor = max(codexMax*2, 90min);env 只允许向上夹(更保守)。 */
export const DEFAULT_ACCEPTED_STUCK_FLOOR_MS = 90 * 60 * 1000
export const MAX_ACCEPTED_STUCK_MS = 24 * 3_600_000
/** rejecting 容器不可达超此龄 → 运维告警(不碰用户面)。 */
export const REJECTING_UNREACHABLE_ALERT_MS = 30 * 60 * 1000
/** accepted 等 sink 超此龄 → 告警。 */
export const SINK_WAIT_ALERT_MS = 24 * 3_600_000
/**
 * accepted 行的容器求证持续失败超此龄 → 运维告警。曾经此路径静默 continue,唯一兜底是
 * 7d open_aged:2026-07-18 transport SSRF 白名单网段错配把求证 100% 拦死(81 连败),
 * 收敛链瘫痪 27h 无人知晓。求证失败必须有告警出口,不允许无限静默重试。
 */
export const ACCEPTED_UNREACHABLE_ALERT_MS = 15 * 60 * 1000
/** 优雅停机总预算:先落证据,再尽力求证;超时放弃求证,不挡退出。 */
export const DEFAULT_SHUTDOWN_HANDOFF_BUDGET_MS = 5_000
/** 停机单次容器求证上限,避免默认 5s transport timeout 吃完整预算。 */
export const SHUTDOWN_PROBE_TIMEOUT_MS = 700

/** accepted stuck 阈值解析:向上夹(同 finalizeJournalReconciler.resolveStuckThresholdMs 模式)。 */
export function resolveDispatchStuckThresholdMs(
  envValue: string | number | undefined,
  codexSessionMaxMs?: number,
): number {
  const codexMax =
    typeof codexSessionMaxMs === 'number' &&
    Number.isFinite(codexSessionMaxMs) &&
    codexSessionMaxMs >= 1000
      ? codexSessionMaxMs
      : DEFAULT_CODEX_SESSION_MAX_MS
  const floor = Math.max(codexMax * 2, DEFAULT_ACCEPTED_STUCK_FLOOR_MS)
  const cap = Math.max(floor, MAX_ACCEPTED_STUCK_MS)
  const raw = Number(envValue)
  const fromEnv = Number.isSafeInteger(raw) && raw > floor ? raw : floor
  return Math.min(fromEnv, cap)
}

/** 财务证据评估结果:有任何计费证据 → billed(不可写"未计费")。 */
export type BillingAssessment = 'not_billed' | 'billed'

/**
 * 联查 journal(按 dispatch_id)+ usage_records(按 dispatch_id)判定是否有计费证据。
 * usage_records 是永久财务真相(有行=已计费)。
 *
 * **零计费证明收紧(B8)**:aborted journal **不能**一律当「未计费」。旧实现把任意
 * aborted 都视作零计费,但非永久 abort = 结算瞬态失败(DB 抖动 / 未知 COMMIT),
 * durableCodexBilling.ts §193 的可重开逻辑证明它**可能仍会补账** → 属财务歧义。
 * 只有携带 `permanent_codex_waiver:` 前缀的 aborted(finalizer.fail 的 proven no-usage
 * 决定)才是真「未计费」。判据:
 *   - 有 usage 行                          → billed
 *   - 有非 aborted journal 行(inflight/finalizing/committed) → billed
 *   - 有非永久 waiver 的 aborted 行         → billed(歧义,走 manual_reconcile,绝不写"未计费")
 *   - 无 journal / usage,或 journal 全为永久 waiver aborted → not_billed
 * 在事务内调用时传入锁行的 client(与 SELECT ... FOR UPDATE 同一 snapshot)。
 */
const REMOTE_DRIVER_V4_ZERO_BILLING_WAIVERS = new Set([
  'remote_driver_v4_terminal_null_receipt',
  'remote_driver_v4_pre_dispatch_stopped',
])

function isRemoteDriverV4ZeroBillingWaiver(row: {
  state: string
  error_msg: string | null
  final_credits?: string | number | null
  ledger_id?: string | number | null
}): boolean {
  return (
    row.state === 'aborted' &&
    row.error_msg !== null &&
    REMOTE_DRIVER_V4_ZERO_BILLING_WAIVERS.has(row.error_msg) &&
    row.ledger_id == null &&
    Number(row.final_credits ?? 0) === 0
  )
}

export async function assessDispatchBilling(
  q: Queryable,
  dispatchId: string,
): Promise<BillingAssessment> {
  const usage = await q.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM usage_records WHERE dispatch_id = $1`,
    [dispatchId],
  )
  if (Number(usage.rows[0]?.n ?? '0') > 0) return 'billed'
  const journal = await q.query<{
    state: string
    error_msg: string | null
    final_credits?: string | number | null
    ledger_id?: string | number | null
  }>(
    'SELECT state, error_msg, final_credits, ledger_id FROM request_finalize_journal WHERE dispatch_id = $1',
    [dispatchId],
  )
  for (const r of journal.rows) {
    if (r.state !== 'aborted') return 'billed'
    // aborted 但非永久 waiver = 可重开的瞬态失败 → 财务歧义,当作 billed 走 manual。
    if (!isPermanentCodexWaiver(r.error_msg) && !isRemoteDriverV4ZeroBillingWaiver(r)) {
      return 'billed'
    }
  }
  return 'not_billed'
}

/** Re-exported from `./admissionRestartRecoveryTypes.ts` for backward compatibility. */
export type { AbortedJournalRef }

/**
 * B-R1-1(钱安全):容器 durable **not_accepted** proof(= 从未执行)收敛后,把该 dispatch 的
 * pre-forward inflight journal(bridge attach 前 startInflightJournal 写的,从未产出 usage)CAS 为
 * **永久 no-execution waiver aborted**。复用 abortInflightJournal 的 SET 语义(state='aborted' +
 * final_credits=0 + 清 settlementClaimId)+ permanentCodexWaiverReason 前缀,使随后的
 * assessDispatchBilling 判定 not_billed(否则「非 aborted 的 inflight journal」被当 billed →
 * 全进 manual、用户不可见、违反 I1)。
 *
 * **内嵌 no-usage 守卫**:仅当该 dispatch **无** usage_records 时才 abort。若竟有账(理论上
 * not_accepted 不该有,防御性),WHERE 不命中 → 不动 journal,assess 随后见 usage → billed →
 * manual(钱安全:绝不把有账的写成「未计费」)。同理只碰 state='inflight' 行:finalizing/committed
 * 是在途/已结算,由 settlement fence 独占,永不被本路径抢改。
 *
 * 必须在**锁本 dispatch 行的事务 client** 上调(与 assessDispatchBilling 同一 snapshot)。
 * 返回被 abort 行的 (user_id, request_id) 供释放 reservation。
 */
export async function abortNeverExecutedJournalForDispatch(
  client: Queryable,
  dispatchId: string,
): Promise<AbortedJournalRef[]> {
  return abortNeverExecutedJournalForDispatchInTx(client, dispatchId)
}

export interface TurnDispatchReconcilerDeps {
  pool: Pool
  /** Supported ACKed intent must be proven/requeued before the financial failure verdict. */
  recoverInterruptedAdmission?: (dispatchId: string) => Promise<boolean>
  containerLinkEnabled?: boolean
  /** 测试注入;默认 rootLogger.child({ subsys: 'turnDispatchReconciler' })(OCV5-567) */
  log?: Logger
  container: {
    cancelIfQueued?: (id: DispatchIdentity) => Promise<ContainerCallResult>
    rejectIfAbsent: (id: DispatchIdentity) => Promise<ContainerCallResult>
    getDispatchState: (id: DispatchIdentity) => Promise<ContainerCallResult>
  }
  enqueueAlert?: (event: Parameters<typeof safeEnqueueAlert>[0]) => void
  /** 测试注入:覆盖财务评估(接收锁行事务 client)。 */
  assessBilling?: (q: Queryable, dispatchId: string) => Promise<BillingAssessment>
  /**
   * B-R1-1:释放被 abort 的 pre-forward journal 对应的 preCheck reservation(commit 后 best-effort,
   * 复用 releasePreCheck(preCheckRedis, {userId, requestId}))。reservation 本会自然过期,提前释放
   * 只是尽快归还预扣额度。未注入(deps 缺 preCheckRedis)时对本轮存在的 reservation 记一次 log。
   */
  releaseReservation?: (ref: AbortedJournalRef) => Promise<void>
  /**
   * best-effort 实时通知:verified failure 状态提交后,若用户在线,推一条轻量 sync-nudge
   * 让前端立即拉回 turn_dispatches 状态,不必等下次 hello/sync。published≠delivered
   * 是现实:失败/离线一律无害吞掉(状态已持久,下次进会话/sync 必达)。
   */
  nudgeClient?: (
    uid: bigint,
    sessionId: string,
    clientMessageId: string,
    reconcile?: 'turn_completed' | 'interrupted' | 'turn_state_unknown',
  ) => void
  stuckThresholdMs?: number
  rejectMinAgeMs?: number
  limit?: number
  now?: () => number
  /**
   * 测试注入:本轮哪些 dispatch 带有「承载进程已退出」证据。
   * 默认查 turn_dispatches.shutdown_ctx ∪ journal.ctx.gatewayExitedAt。
   */
  listCarrierDeadDispatchIds?: () => Promise<string[]>
  /** Parts-complete branch: same Phase A entry as HTTP finalize. */
  commitVisibleTape?: (input: {
    userId: string
    sessionId: string
    tapeId: string
  }) => Promise<void>
  /**
   * OCV5-1146 (P0-2a): Read-only persist backlog watermark probe keyed by
   * `dispatchId`. Defaults to querying in-process probes registered by live
   * `userChatBridge` instances (can be disabled via `OC_V5_PERSIST_BACKLOG_PROBE=0`).
   */
  hasPersistBacklogForDispatch?: DispatchPersistBacklogProbe
  /** Optional post-commit visible-fallback friction writer. Failures swallowed. */
  recordFriction?: (event: ProductFrictionEvent) => void | Promise<void>
  /** Best-effort hook invoked when reconciler converges a dispatch to terminal state. */
  onDispatchTerminal?: (info: {
    userId: bigint
    sessionId: string
    clientMessageId: string
    dispatchId: string
    billingRequestId: string | null
    outcome: string
  }) => void
}

function idOf(row: TurnDispatchRow): DispatchIdentity {
  return {
    uid: row.userId,
    dispatchId: row.dispatchId,
    attemptNo: row.attemptNo,
    sessionId: row.sessionId,
    clientMessageId: row.clientMessageId,
    agentContainerId: row.agentContainerId ?? null,
    runtimeKind: row.runtimeKind ?? null,
  }
}

export interface ReconcileTickCounts {
  rejectedTerminal: number
  accepted: number
  manualReconcile: number
  visibleFailures: number
  notified: number
  alerts: number
  /** ⓪ 会话墓碑/行亡 → 自动结案(manual_reconcile(session_deleted)+ 机器 resolution)。 */
  sessionGoneClosed: number
  /** rev2 closeVisibleOrphans: visible fallback / interrupt / fence. */
  visibleOrphans: number
  /**
   * INC-20260831-VISIBLE-ORPHAN-FALSE-KILL follow-up: orphan rows skipped
   * because this tick's typed container state proved the engine live
   * (running/queued/sink_staged) — either from the accepted-stuck probe
   * (provenLiveDispatchIds) or the pre-commit re-probe. "真在飞禁止收口"
   * (visibleOrphan.ts OCV5-57) must hold on the closeVisibleOrphans path too.
   */
  visibleOrphansSkippedLive: number
  /**
   * INC-20260831 follow-up: finalizeOrphanDispatch rolled back because frame /
   * first_visible evidence advanced between the scan and the FOR UPDATE lock.
   */
  visibleOrphansEvidenceStale: number
}

/**
 * 跑一轮收敛。顺序:⓪ 会话亡自动结案 → ① rejecting 求证(可能产出新 terminal)→ ③ terminal
 * 未通知(消化① 的产物)→ ② accepted stuck → open>7d 告警。全 best-effort:单行失败不拖累其余。
 */
export async function runReconcileTick(
  deps: TurnDispatchReconcilerDeps,
): Promise<ReconcileTickCounts> {
  const now = deps.now ?? Date.now
  const limit = deps.limit ?? DEFAULT_LIMIT
  const rejectMinAge = deps.rejectMinAgeMs ?? DISPATCH_REJECT_MIN_AGE_MS
  const stuckMs = deps.stuckThresholdMs ?? DEFAULT_ACCEPTED_STUCK_FLOOR_MS
  const assess = deps.assessBilling ?? assessDispatchBilling
  const enqueue = deps.enqueueAlert ?? safeEnqueueAlert
  const counts: ReconcileTickCounts = {
    rejectedTerminal: 0,
    accepted: 0,
    manualReconcile: 0,
    visibleFailures: 0,
    notified: 0,
    alerts: 0,
    sessionGoneClosed: 0,
    visibleOrphans: 0,
    visibleOrphansSkippedLive: 0,
    visibleOrphansEvidenceStale: 0,
  }

  // ── ⓪ open ∧ 租约过期 ∧ 会话墓碑/行亡 → 自动结案(session_deleted)────────
  // 会话墓碑是 durable proof「用户面已不存在」:tape 落不进(stage 返 session_deleted)、
  // 状态无处渲染、容器常随会话回收 → ①② 的容器求证对这类行永远收敛不动
  // (2026-07-18 e2e 实证:accepted 恒卡,直到 open>7d 才以告警冒头)。执行 outcome 无从
  // 求证也不可伪造(I2:not_accepted 只认容器 tombstone)→ 不走 terminal,走
  // manual_reconcile(证据行永存)+ 机器 resolution 立即记账进 90d GC 窗。不告警:
  // 用户删会话 / e2e teardown 是正常生命周期,不是运维事件。放最前:免得这类行先被
  // ①CAS 进 rejecting 白耗容器求证轮次。
  const gone = await scanOpenSessionGone(deps.pool, { minAgeMs: rejectMinAge, limit, now: now() })
  for (const row of gone) {
    if (isHeadlessInternalSession(row.sessionId) || isHeadlessAnchorlessDispatch(row)) {
      continue
    }
    const closed = await closeSessionGoneDispatchInTx(deps.pool, {
      dispatchId: row.dispatchId,
      now: now(),
    })
    if (closed === null) continue // 竞态:tape finalize / 别的路径先动了
    for (const ref of closed.abortedJournals) {
      if (deps.releaseReservation) {
        await deps.releaseReservation(ref).catch(() => {})
      }
    }
    logTransition(
      deps,
      row,
      {
        to: 'manual_reconcile',
        conflictReason: 'session_deleted',
        resolution: 'auto_closed:session_deleted',
      },
      'info',
    )
    await clearExitMark(deps, row)
    counts.sessionGoneClosed++
  }

  // ── ① admitted ∧ 租约过期 ∧ age>rejectMinAge ─────────────────────────────
  // 租约过期本身就是「owner 进程不再续租」的证据;5min age 门只挡无证据的幼龄行。
  const admitted = await scanAdmittedLeaseExpired(deps.pool, { minAgeMs: 0, limit, now: now() })
  const youngAdmitted = admitted.filter((row) => now() - row.admittedAt.getTime() < rejectMinAge)
  const admittedDeadIds = new Set(await resolveCarrierDeadDispatchIds(deps, youngAdmitted))
  for (const row of admitted) {
    const admittedAge = now() - row.admittedAt.getTime()
    if (admittedAge < rejectMinAge && !admittedDeadIds.has(row.dispatchId)) continue
    const rejecting = await casAdmittedToRejecting(deps.pool, {
      dispatchId: row.dispatchId,
      expectedEpoch: row.leaseEpoch,
      ownerId: 'turn-dispatch-reconciler',
      now: now(),
    })
    if (rejecting === null) continue // 竞态:bridge 心跳续上 / 别的路径先动了
    await resolveRejecting(deps, rejecting, counts, enqueue, now())
  }

  // 已在 rejecting 但上轮不可达的行,本轮继续求证。
  const stillRejecting = await scanRejecting(deps.pool, { limit })
  for (const row of stillRejecting) {
    await resolveRejecting(deps, row, counts, enqueue, now())
  }

  // ── ③ terminal(not_accepted/executed_error) ∧ 未通知 → fail-visible ──────
  // B8:每行走**单事务** SELECT ... FOR UPDATE 锁本 dispatch 行 → tx 内重验终态 + 财务联查
  // (journal/usage 同 snapshot)→ markClientNotified 同 tx 提交。与 tape
  // finalize 的 convergeDispatchOnFinalize(其 casToTerminal 取本行写锁)共享互斥序:要么先
  // late-tape 转 manual,要么先状态通知——绝不并发产出「失败状态 + 完整 tape」。
  const unnotified = await scanTerminalUnnotified(deps.pool, { limit })
  for (const scanned of unnotified) {
    if (deps.recoverInterruptedAdmission && await deps.recoverInterruptedAdmission(scanned.dispatchId)) continue
    await settleTerminalUnnotified(deps, scanned, counts, enqueue, assess, now())
  }

  // ── ② accepted:>ALERT_MS 起只读求证探测(告警),>stuckMs 才进入状态收敛 ──
  // 扫描下限取 ALERT_MS(15min)而非 stuckMs(下限 90min):否则求证系统性瘫痪
  // (如 SSRF 拦死)要等 stuckMs 才首告(Codex R1 MAJOR)。[ALERT_MS, stuckMs)
  // 窗口内的行**只探测+告警,零状态迁移**——所有既有收敛分支仍由下方 age 门守住。
  const dispatchStates = new Map<string, ContainerCallResult>()
  const stuck = await scanAcceptedStuck(deps.pool, {
    // Read typed container state every tick. This is a bounded indexed page,
    // not a timeout: it lets a restarted executor publish an interruption
    // without fabricating an Agent tape or waiting 15/90 minutes.
    stuckMs: 0,
    limit,
    now: now(),
  })
  const youngAccepted = stuck.filter(
    (row) => now() - (row.acceptedAt ?? row.admittedAt).getTime() < stuckMs,
  )
  const acceptedDeadIds = new Set(await resolveCarrierDeadDispatchIds(deps, youngAccepted))
  // INC-20260831-VISIBLE-ORPHAN-FALSE-KILL follow-up: the typed-state verdict
  // from this loop ("真在飞") must flow into closeVisibleOrphans. Without it the
  // orphan scan re-classifies the same row from PG evidence alone and kills a
  // live engine that simply has not persisted a frame for 15+ minutes.
  const provenLiveDispatchIds = new Set<string>()
  const probedDispatchIds = new Set<string>()
  for (const row of stuck) {
    const age = now() - (row.acceptedAt ?? row.admittedAt).getTime()
    const hasDeadEvidence = acceptedDeadIds.has(row.dispatchId) || dispatchHasShutdownEvidence(row)
    probedDispatchIds.add(row.dispatchId)
    const res = await deps.container.getDispatchState(idOf(row)).catch(
      (): ContainerCallResult => ({
        kind: 'unreachable',
        detail: 'dispatch state query failed',
      }),
    )
    dispatchStates.set(JSON.stringify([row.dispatchId, row.attemptNo]), res)
    if (
      res.kind === 'ok' &&
      (res.state === 'running' || res.state === 'queued' || res.state === 'sink_staged')
    ) {
      // 真在飞:禁止因停机证据收口。清掉证据,避免下一轮不可达时误杀。
      provenLiveDispatchIds.add(row.dispatchId)
      if (hasDeadEvidence) await clearExitMark(deps, row)
      if (res.state === 'sink_staged' && age > SINK_WAIT_ALERT_MS) {
        alertWarn(
          enqueue,
          row,
          `accepted dispatch awaiting sink for ${Math.round(age / 3_600_000)}h`,
          'sink_wait',
        )
        counts.alerts++
      }
      continue
    }
    if (res.kind !== 'ok') {
      // 不可达/超时/error ≠ 容器已死。保留停机证据等下轮拿到明确非存活状态
      // (absent / recovery_pending / terminal+crashed) 再收口;持续失败才告警。
      if (age > ACCEPTED_UNREACHABLE_ALERT_MS) {
        alertWarn(
          enqueue,
          row,
          `accepted dispatch 容器求证持续失败 ${Math.round(age / 60_000)}min(${res.kind}: ${res.detail})`,
          'accepted_unreachable',
        )
        counts.alerts++
      }
      continue
    }
    if (res.state === 'terminal' && res.outcome === 'crashed') {
      // OCV5-995 / OCV5-1050: immediately fence a crashed local docker container
      // so no subsequent admission or recovery attempt binds back to a dead container ID,
      // while NEVER fencing on remote-carrier / remote-channel failures.
      if (
        row.runtimeKind !== 'desktop' &&
        row.agentContainerId != null &&
        !isRemoteCarrierFault(res.userFailureCode, row.failureCode)
      ) {
        const remoteCarrier = await isRemoteCarrierDispatch(
          deps.pool,
          row.dispatchId,
          row.model,
        ).catch(() => false)
        if (!remoteCarrier) {
          markContainerCrashFenced(row.agentContainerId, 'reconciler_crashed')
        }
      }
      // 容器只证明执行进程结束,不证明原因。有停机证据才允许 SERVICE_RESTART;
      // 无证据回到 RESULT_RECOVERY_PENDING(第 1 批前 sentinel)。真实重启 tape
      // 自带 errorCode:'SERVICE_RESTART',由 converge 透传到 failure_code,reconciler
      // 不替它猜——猜会把 RUNNER_CRASHED / ENGINE_FAULT 画成可恢复琥珀点。
      const closed = await closeAcceptedAsExecutedError(
        deps,
        row,
        now(),
        hasDeadEvidence ? 'SERVICE_RESTART' : 'RESULT_RECOVERY_PENDING',
        { containerState: res.state, containerOutcome: res.outcome, deadEvidence: hasDeadEvidence },
      )
      if (closed) {
        counts.visibleFailures++
        counts.notified++
        await clearExitMark(deps, row)
        maybeNudgeClient(deps, row.userId, row.sessionId, row.clientMessageId)
      }
      continue
    }
    if (res.state === 'recovery_pending') {
      // 只有停机证据才允许 SERVICE_RESTART。无证据的 recovery_pending 可能是
      // 真崩溃(RUNNER_CRASHED / ENGINE_FAULT)；写成 SERVICE_RESTART 会让侧栏
      // 画出「可恢复的琥珀点」。无证据时保持既有等待 / 90min stuck 门。
      if (hasDeadEvidence) {
        const closed = await closeAcceptedAsServiceRestart(deps, row, now(), {
          containerState: res.state,
        })
        if (closed) {
          counts.visibleFailures++
          counts.notified++
          await clearExitMark(deps, row)
          maybeNudgeClient(deps, row.userId, row.sessionId, row.clientMessageId)
        }
      }
      continue
    }
    if (res.state === 'rejected') {
      // A durable rejected inbox tombstone is explicit negative proof, not an
      // absence inference. It can only be written from queued and is terminal
      // on the container, so keeping the Master row accepted for the generic
      // 90-minute stuck window only prolongs a split-brain visible state.
      const failureCode = rejectedDispatchFailureCode(res)
      const terminal = await casNotAcceptedToTerminalInTx(deps.pool, {
        dispatchId: row.dispatchId,
        failureCode,
        fromStatuses: ['accepted'],
        now: now(),
      })
      if (terminal) {
        counts.rejectedTerminal++
        logTransition(deps, row, {
          to: 'terminal',
          outcome: 'not_accepted',
          failureCode,
          rejectReason: classifyNotAcceptedReason(row, res, {
            from: 'accepted',
            deadEvidence: hasDeadEvidence,
          }),
          ...(res.userFailureCode ? { containerUserFailureCode: res.userFailureCode } : {}),
          ...(row.ownerId ? { ownerId: row.ownerId } : {}),
          deadEvidence: hasDeadEvidence,
          containerState: res.state,
        })
        notifyDispatchTerminal(deps, row, 'not_accepted')
        await clearExitMark(deps, row)
      }
      continue
    }
    // OCV5-1019: Remote-v4 delegate/swarm turns execute via independent remote-relay and are
    // absent from the container's webchat turn_dispatch_inbox. When an active remote-v4 inflight
    // journal + non-released v4 binding has recent liveness, treat the turn as proven live so
    // Branch ② neither kills it as SERVICE_RESTART nor parks it in manual_reconcile(container_absent).
    if (
      res.state === 'absent' &&
      (await hasLiveRemoteV4Turn(deps.pool, row.dispatchId, now()).catch(() => false))
    ) {
      provenLiveDispatchIds.add(row.dispatchId)
      if (hasDeadEvidence) await clearExitMark(deps, row)
      continue
    }
    // 无进程死亡证据时保持 90min 门(防误杀活流);有标记则容器已给出 rejected/absent 即可收敛。
    if (age < stuckMs && !hasDeadEvidence) continue
    if (res.state === 'absent' && hasDeadEvidence) {
      // 重启后行消失:已执行过,写 SERVICE_RESTART,绝不 not_accepted。
      const closed = await closeAcceptedAsServiceRestart(deps, row, now(), {
        containerState: res.state,
      })
      if (closed) {
        counts.visibleFailures++
        counts.notified++
        await clearExitMark(deps, row)
        maybeNudgeClient(deps, row.userId, row.sessionId, row.clientMessageId)
      }
    } else if (res.state === 'sink_stage_failed' || res.state === 'absent') {
      const held = await casToManualReconcile(deps.pool, {
        dispatchId: row.dispatchId,
        conflictReason: `container_${res.state}`,
        now: now(),
      })
      if (held) {
        logTransition(deps, held, {
          to: 'manual_reconcile',
          conflictReason: `container_${res.state}`,
          containerState: res.state,
          deadEvidence: hasDeadEvidence,
        })
        counts.manualReconcile++
        alertManual(enqueue, row, `container inbox state=${res.state} for an accepted dispatch`)
        counts.alerts++
        await clearExitMark(deps, row)
      }
    } else if (res.state === 'sink_staged' || res.state === 'terminal') {
      // 等 sink ACK(无 TTL 必达);过久告警但不动状态。
      if (age > SINK_WAIT_ALERT_MS) {
        alertWarn(
          enqueue,
          row,
          `accepted dispatch awaiting sink for ${Math.round(age / 3_600_000)}h`,
          'sink_wait',
        )
        counts.alerts++
      }
    }
    // running/queued 已在上方 live 分支 continue。
  }

  // ── closeVisibleOrphans (rev2 B4): tapeless fallback + fence + late tape ──
  const orphanOutcome = await closeVisibleOrphans(deps, now(), limit, {
    dispatchStates,
    provenLiveDispatchIds,
    probedDispatchIds,
  })
  counts.visibleOrphans = orphanOutcome.closed
  counts.visibleOrphansSkippedLive = orphanOutcome.skippedLive
  counts.visibleOrphansEvidenceStale = orphanOutcome.staleEvidence

  // ── open>7d 只读告警(永不 GC)─────────────────────────────────────────────
  const openAged = await scanOpenAged(deps.pool, {
    ageMs: DISPATCH_OPEN_ALERT_AGE_MS,
    limit,
    now: now(),
  })
  for (const row of openAged) {
    alertWarn(enqueue, row, `dispatch stuck open (${row.status}) for >7d`, 'open_aged')
    counts.alerts++
  }

  return counts
}

/**
 * INC-20260831-VISIBLE-ORPHAN-FALSE-KILL follow-up: the scan's kill premise
 * (zero frames / no first_visible / frame quiet clock) can go stale between
 * the unlocked scan and this transaction. Re-read the exact evidence the
 * classifier used — MAX(live frame created_at) over the dispatch's stream
 * (same tables as the closeVisibleOrphans scan subquery) and the
 * turn_traces.first_visible_at attribution (same matching rules as
 * prefetchFirstVisibleTraces) — after taking the row lock and before any
 * write. Any advancement ⇒ ROLLBACK, no write, retry next tick.
 */
type OrphanFinalizeResult =
  | { committed: false; evidenceStale: boolean }
  | { committed: true; evidenceStale: false; terminal: TurnDispatchRow }

/**
 * OCV5-1019: Authoritative PG liveness check for active `remote-native-v4` turns
 * (delegate/swarm/main). `remoteDriverTurnBilling` periodically renews `request_finalize_journal.updated_at`
 * while the remote-relay holds a live v4 lane (`remote_agent_bindings.state <> 'released'`,
 * `remote_protocol_version = 4`).
 */
async function hasLiveRemoteV4Turn(
  q: Queryable,
  dispatchId: string,
  nowMs: number,
  reverify = false,
): Promise<boolean> {
  const cutoff = new Date(nowMs - ENGINE_DEAD_QUIET_MS)
  const sql = reverify
    ? `SELECT -- orphanFinalizeRemoteV4Reverify
            EXISTS (
              SELECT 1
                FROM request_finalize_journal j
                JOIN remote_agent_bindings b
                  ON b.operation_id::text = j.ctx#>>'{remoteDriverV4,scope,operationId}'
                 AND b.generation::text = j.ctx#>>'{remoteDriverV4,scope,generation}'
               WHERE j.dispatch_id = $1::uuid
                 AND j.state = 'inflight'
                 AND j.ctx->>'remoteNativeBillingRecovery' = 'remote-native-v4'
                 AND j.updated_at >= $2
                 AND b.state <> 'released'
                 AND b.remote_protocol_version = 4
            ) AS alive`
    : `SELECT -- reconcileRemoteV4Alive
            EXISTS (
              SELECT 1
                FROM request_finalize_journal j
                JOIN remote_agent_bindings b
                  ON b.operation_id::text = j.ctx#>>'{remoteDriverV4,scope,operationId}'
                 AND b.generation::text = j.ctx#>>'{remoteDriverV4,scope,generation}'
               WHERE j.dispatch_id = $1::uuid
                 AND j.state = 'inflight'
                 AND j.ctx->>'remoteNativeBillingRecovery' = 'remote-native-v4'
                 AND j.updated_at >= $2
                 AND b.state <> 'released'
                 AND b.remote_protocol_version = 4
            ) AS alive`
  const r = await q.query<{ alive: boolean }>(sql, [dispatchId, cutoff])
  return r.rows[0]?.alive === true
}

async function finalizeOrphanDispatch(input: {
  deps: TurnDispatchReconcilerDeps
  row: {
    dispatch_id: string
    user_id: string
    session_id: string
    client_message_id: string
    admitted_at: Date
  }
  outcome: 'completed' | 'interrupted'
  nowMs: number
  fence: boolean
  projectFallback: boolean
  fallbackText: string
  fallbackErrorCode?: VisibleFallbackErrorCode
  /** Scan-time evidence snapshot for the in-lock comparison. */
  scanLastFrameAtMs: number | null
  scanFirstVisibleAtMs: number | null
}): Promise<OrphanFinalizeResult> {
  const stale = async (): Promise<OrphanFinalizeResult> => {
    await client.query('ROLLBACK')
    return { committed: false, evidenceStale: true }
  }
  const client = await input.deps.pool.connect()
  try {
    await client.query('BEGIN')
    const locked = await client.query<{ status: string }>(
      `SELECT status FROM turn_dispatches WHERE dispatch_id=$1::uuid FOR UPDATE -- closeVisibleOrphans lock`,
      [input.row.dispatch_id],
    )
    const status = locked.rows[0]?.status
    if (status !== 'admitted' && status !== 'accepted' && status !== 'rejecting') {
      await client.query('ROLLBACK')
      return { committed: false, evidenceStale: false }
    }
    // ── 锁内重验 1/2: producer 是否已落新帧 ──────────────────────────────
    const frames = await client.query<{ last_frame_at: Date | null }>(
      `SELECT -- orphanFinalizeFrameReverify
              MAX(f.created_at) AS last_frame_at
         FROM client_session_live_streams s
         JOIN client_session_live_frames f ON f.stream_key = s.stream_key
        WHERE s.dispatch_id = $1::uuid`,
      [input.row.dispatch_id],
    )
    const freshLastFrameMs = frames.rows[0]?.last_frame_at
      ? frames.rows[0].last_frame_at.getTime()
      : null
    if (
      freshLastFrameMs !== null &&
      (input.scanLastFrameAtMs === null || freshLastFrameMs > input.scanLastFrameAtMs)
    ) {
      // 扫描后落了新帧(或零帧前提被打破):静默时钟/存活判定已过期,宁多等勿误杀。
      return stale()
    }
    // ── 锁内重验 2/2: first_visible 是否已出现 ───────────────────────────
    // 扫描时已持有 first_visible 的行,新增 trace 不会改变任何分类决策,跳过该查询。
    if (input.scanFirstVisibleAtMs === null) {
      const traces = await client.query<{
        dispatch_id: string | null
        user_id: string
        session_key: string
        first_visible_at: Date | null
      }>(
        `SELECT -- orphanFinalizeFirstVisibleReverify
                tr.dispatch_id::text AS dispatch_id,
                tr.user_id::text AS user_id,
                tr.session_key,
                tr.first_visible_at
           FROM turn_traces tr
          WHERE tr.first_visible_at IS NOT NULL
            AND (tr.dispatch_id = $1::uuid
              OR (tr.dispatch_id IS NULL
                AND tr.user_id = $2::bigint
                AND (tr.session_key = $3
                  OR right(tr.session_key, char_length($3) + 1) = ':' || $3)
                AND tr.first_visible_at >= $4))`,
        [input.row.dispatch_id, input.row.user_id, input.row.session_id, input.row.admitted_at],
      )
      const freshFirstVisibleMs = firstVisibleAtMsForDispatch(
        traces.rows.map((row) => ({
          dispatchId: row.dispatch_id,
          userId: row.user_id,
          sessionKey: row.session_key,
          firstVisibleAtMs: row.first_visible_at ? row.first_visible_at.getTime() : null,
        })),
        {
          dispatchId: input.row.dispatch_id,
          userId: input.row.user_id,
          sessionId: input.row.session_id,
          admittedAtMs: input.row.admitted_at.getTime(),
        },
      )
      if (freshFirstVisibleMs !== null) {
        // first_visible 出现 = 引擎曾产出可见内容(persist lag 已补上),中断前提失效。
        return stale()
      }
    }
    // ── 锁内重验 3/3 (OCV5-1019): remote-native-v4 活回合是否仍在续期 ──────
    if (
      input.outcome === 'interrupted' &&
      (await hasLiveRemoteV4Turn(
        client,
        input.row.dispatch_id,
        input.nowMs,
        true,
      ).catch(() => false))
    ) {
      return stale()
    }
    if (input.fence) {
      await client.query(
        `UPDATE turn_dispatches SET producer_fenced_at=COALESCE(producer_fenced_at, NOW())
          WHERE dispatch_id=$1::uuid AND producer_fenced_at IS NULL`,
        [input.row.dispatch_id],
      )
    }
    if (input.projectFallback) {
      await writeOrphanVisibleFallback(client, projectTapelessVisibleSessionSql, {
        dispatchId: input.row.dispatch_id,
        userId: input.row.user_id,
        sessionId: input.row.session_id,
        clientMessageId: input.row.client_message_id,
        fallbackText: input.fallbackText,
        fallbackErrorCode: input.fallbackErrorCode,
        nowMs: input.nowMs,
      })
    }
    const terminal = await casToTerminal(client, {
      dispatchId: input.row.dispatch_id,
      outcome: input.outcome,
      fromStatuses: ['admitted', 'accepted', 'rejecting'],
    })
    if (!terminal) {
      await client.query('ROLLBACK')
      return { committed: false, evidenceStale: false }
    }
    // P0 §2.4 #17-#18: normal 'completed' never revokes async proposals; fence/interrupted
    // transitions atomically record a durable dispatch:<dispatchId> revocation barrier.
    if (input.fence || input.outcome === 'interrupted') {
      await recordRevokedActionScope(client, {
        scopeKey: `dispatch:${input.row.dispatch_id}`,
        reason: input.fence ? 'dispatch_producer_fenced' : 'dispatch_interrupted',
      })
    }
    await client.query('COMMIT')
    if (input.fence) {
      registerProducerFence({
        dispatchId: input.row.dispatch_id,
        sessionId: input.row.session_id,
        clientMessageId: input.row.client_message_id,
      })
    }
    return { committed: true, evidenceStale: false, terminal }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* ignore */
    }
    throw err
  } finally {
    client.release()
  }
}

type VisibleOrphanScanRow = {
  trace_id: string | null
  dispatch_id: string
  attempt_no: number
  agent_container_id: number | null
  runtime_kind: string | null
  user_id: string
  session_id: string
  client_message_id: string
  status: string
  admitted_at: Date
  accepted_at: Date | null
  tape_visible_at: string | null
  tape_part_count: number | null
  tape_id: string | null
  tape_parts_rows: string
  last_frame_at: Date | null
  remote_v4_alive_at?: Date | null
  container_running: boolean
}

/** typed container state 说引擎真在飞(reconciler 主循环同款判定)。 */
function isLiveTypedState(res: ContainerCallResult): boolean {
  return (
    res.kind === 'ok' &&
    (res.state === 'running' || res.state === 'queued' || res.state === 'sink_staged')
  )
}

/** closeVisibleOrphans 的扫描行 → 容器求证 identity(与主循环 idOf 同源字段)。 */
function orphanDispatchIdentity(row: VisibleOrphanScanRow): DispatchIdentity {
  return {
    uid: BigInt(row.user_id),
    dispatchId: row.dispatch_id,
    attemptNo: row.attempt_no,
    sessionId: row.session_id,
    clientMessageId: row.client_message_id,
    agentContainerId: row.agent_container_id ?? null,
    runtimeKind: row.runtime_kind ?? null,
  }
}

interface CloseVisibleOrphansOutcome {
  closed: number
  /** provenLive 短路或提交前 typed-state 复查证明在飞而跳过的行数。 */
  skippedLive: number
  /** 锁内证据重验失败(帧/first_visible 已推进)而回滚的行数。 */
  staleEvidence: number
}

async function closeVisibleOrphans(
  deps: TurnDispatchReconcilerDeps,
  nowMs: number,
  limit: number,
  opts: {
    dispatchStates: Map<string, ContainerCallResult>
    /** Coarse live-id index; exact attempt + age/state checks are still required. */
    provenLiveDispatchIds: ReadonlySet<string>
    /** Coarse probed-id index; only dispatchStates proves an exact cache hit. */
    probedDispatchIds: ReadonlySet<string>
  },
): Promise<CloseVisibleOrphansOutcome> {
  const { dispatchStates } = opts
  const scanLimit = Math.min(200, Math.max(limit * 4, limit))
  const queryVisible = async (offset: number) =>
    deps.pool.query<VisibleOrphanScanRow>(
      `SELECT -- closeVisibleOrphans
            d.dispatch_id, d.trace_id, d.user_id::text AS user_id, d.session_id, d.client_message_id,
            d.status, d.admitted_at, d.accepted_at, d.attempt_no, d.agent_container_id, d.runtime_kind,
            t.visible_at::text AS tape_visible_at,
            t.part_count AS tape_part_count,
            t.tape_id,
            COALESCE((
              SELECT count(*)::text FROM client_session_turn_tape_parts p
               WHERE t.tape_id IS NOT NULL
                 AND p.session_id = t.session_id
                 AND p.user_id = t.user_id
                 AND p.tape_id = t.tape_id
            ), '0') AS tape_parts_rows,
            (
              SELECT MAX(f.created_at)
                FROM client_session_live_streams s
                JOIN client_session_live_frames f ON f.stream_key = s.stream_key
               WHERE s.dispatch_id = d.dispatch_id
            ) AS last_frame_at,
            (
              SELECT MAX(j.updated_at)
                FROM request_finalize_journal j
                JOIN remote_agent_bindings b
                  ON b.operation_id::text = j.ctx#>>'{remoteDriverV4,scope,operationId}'
                 AND b.generation::text = j.ctx#>>'{remoteDriverV4,scope,generation}'
               WHERE j.dispatch_id = d.dispatch_id
                 AND j.state = 'inflight'
                 AND j.ctx->>'remoteNativeBillingRecovery' = 'remote-native-v4'
                 AND b.state <> 'released'
                 AND b.remote_protocol_version = 4
            ) AS remote_v4_alive_at,
            CASE
              WHEN d.agent_container_id IS NOT NULL THEN EXISTS (
                SELECT 1 FROM agent_containers ac
                 WHERE ac.id = d.agent_container_id AND ac.state = 'active'
                   AND (d.runtime_kind IS NULL OR ac.runtime_kind = d.runtime_kind)
              )
              ELSE EXISTS (
                SELECT 1 FROM agent_containers ac
                 WHERE ac.user_id = d.user_id AND ac.state = 'active'
                   AND ac.runtime_kind = 'docker'
              )
            END AS container_running
       FROM turn_dispatches d
       LEFT JOIN client_session_turn_tapes t ON t.dispatch_id = d.dispatch_id
      WHERE d.status IN ('admitted','accepted')
      ORDER BY d.admitted_at, d.dispatch_id
      OFFSET $2 LIMIT $1`,
      [scanLimit, offset],
    )
  let rows = await queryVisible(visibleOrphanScanOffset)
  if (rows.rows.length === 0 && visibleOrphanScanOffset > 0) {
    visibleOrphanScanOffset = 0
    rows = await queryVisible(0)
  }
  if (rows.rows.length < scanLimit) visibleOrphanScanOffset = 0
  else visibleOrphanScanOffset += rows.rows.length
  const traces = await prefetchFirstVisibleTraces(deps.pool, rows.rows)
  if (traces === null) {
    return { closed: 0, skippedLive: 0, staleEvidence: 0 }
  }
  // Raw-id sets are coarse indexes. Only exact attempts can share a GET.
  const exactState = async (id: DispatchIdentity): Promise<ContainerCallResult> => {
    const key = JSON.stringify([id.dispatchId, id.attemptNo])
    const cached = dispatchStates.get(key)
    if (cached) return cached
    const result = await deps.container.getDispatchState(id).catch(
      (): ContainerCallResult => ({
        kind: 'unreachable',
        detail: 'dispatch state query failed',
      }),
    )
    dispatchStates.set(key, result)
    return result
  }
  let closed = 0
  let skippedLive = 0
  let staleEvidence = 0
  for (const row of rows.rows) {
    // INC-20260831 gap 1: 本轮 accepted-stuck 探测已证明在飞的 dispatch,
    // "真在飞禁止收口"(visibleOrphan OCV5-57)在此路径同样成立 —— PG 证据
    // (零帧+无 first_visible+静默)对活引擎只是 persist lag,不构成 kill 信号。
    const age = nowMs - (row.accepted_at ?? row.admitted_at).getTime()
    if (opts.provenLiveDispatchIds.has(row.dispatch_id)) {
      if (!Number.isSafeInteger(row.attempt_no) || row.attempt_no < 1) continue
      const cached = dispatchStates.get(JSON.stringify([row.dispatch_id, row.attempt_no]))
      if (
        cached?.kind === 'ok' &&
        (cached.state === 'sink_staged' ||
          (deps.containerLinkEnabled === true && cached.state === 'running') ||
          ((cached.state === 'queued' || cached.state === 'running') && age < HARD_CAP_AGE_MS))
      ) {
        skippedLive++
        continue
      }
      // A different attempt must be probed; queued/running at 6h must reach
      // their distinct exact-cancel / existing hard-cap paths below.
    }
    const scanFirstVisibleAtMs = firstVisibleAtMsForDispatch(traces, {
      dispatchId: row.dispatch_id,
      userId: row.user_id,
      sessionId: row.session_id,
      admittedAtMs: row.admitted_at.getTime(),
    })
    const scanLastFrameAtMs = row.last_frame_at ? row.last_frame_at.getTime() : null
    const scanRemoteV4AliveAtMs = row.remote_v4_alive_at
      ? new Date(row.remote_v4_alive_at).getTime()
      : null
    const cachedEngine = dispatchStates.get(JSON.stringify([row.dispatch_id, row.attempt_no]))
    const containerEngineAliveAtMs =
      deps.containerLinkEnabled === true &&
      cachedEngine?.kind === 'ok' &&
      (cachedEngine.state === 'running' || cachedEngine.state === 'sink_staged')
        ? nowMs
        : null
    const lastEngineAliveAtMs =
      containerEngineAliveAtMs !== null && scanRemoteV4AliveAtMs !== null
        ? Math.max(containerEngineAliveAtMs, scanRemoteV4AliveAtMs)
        : (containerEngineAliveAtMs ?? scanRemoteV4AliveAtMs)
    const persistBacklogUndetermined = isPersistBacklogProbeEnabled()
      ? (deps.hasPersistBacklogForDispatch
          ? deps.hasPersistBacklogForDispatch(row.dispatch_id)
          : hasRegisteredDispatchPersistBacklog(row.dispatch_id))
      : false
    const action = classifyVisibleOrphan({
      lastEngineAliveAtMs,
      tapeVisibleAt: row.tape_visible_at === null ? null : Number(row.tape_visible_at),
      tapePartCount: row.tape_part_count,
      tapePartsRows: Number(row.tape_parts_rows ?? '0'),
      lastFrameAtMs: scanLastFrameAtMs,
      firstVisibleAtMs: scanFirstVisibleAtMs,
      persistBacklogUndetermined,
      acceptedOrAdmittedAtMs: (row.accepted_at ?? row.admitted_at).getTime(),
      containerRunning: row.container_running === true,
      nowMs,
    })
    if (action === 'skip') {
      if (
        scanRemoteV4AliveAtMs !== null &&
        nowMs - scanRemoteV4AliveAtMs < ENGINE_DEAD_QUIET_MS &&
        age >= ENGINE_DEAD_QUIET_MS
      ) {
        skippedLive++
      }
      continue
    }
    if (action === 'interrupt_tapeless' || action === 'fence_hard_cap') {
      if (!Number.isSafeInteger(row.attempt_no) || row.attempt_no < 1) continue
      const id = orphanDispatchIdentity(row)
      let probe = dispatchStates.get(JSON.stringify([id.dispatchId, id.attemptNo]))
      if (action === 'interrupt_tapeless' && !opts.probedDispatchIds.has(row.dispatch_id)) {
        // Real outside-page probe path, retained by the unchanged deploy gate.
        probe = await exactState(id)
      } else if (!probe) {
        // Covers a raw-id hit whose exact attempt was never queried, and 6h
        // hard-cap rows. exactState never repeats a cached GET.
        probe = await exactState(id)
      }
      if (probe.kind === 'ok' && isLiveTypedState(probe)) {
        if (probe.state === 'queued') {
          if (age >= HARD_CAP_AGE_MS) {
            // No cancellation response is same-tick terminal evidence.
            await deps.container.cancelIfQueued?.(id).catch(() => undefined)
          }
          skippedLive++
          continue
        }
        if (probe.state === 'sink_staged' || age < HARD_CAP_AGE_MS ||
            (deps.containerLinkEnabled === true && probe.state === 'running')) {
          skippedLive++
          continue
        }
        // Flag off retains the legacy running hard cap, never a queued CAS.
      } else if (row.container_running !== false) {
        // Unknown/non-live typed state cannot prove an active carrier dead.
        // Independent carrier-dead evidence keeps its old interrupt path.
        continue
      }
    }
    const hasTape = typeof row.tape_id === 'string' && row.tape_id.length > 0
    const outcome =
      action === 'complete_from_frames' || action === 'converge_only'
        ? ('completed' as const)
        : ('interrupted' as const)
    if (hasTape && action === 'complete_from_frames') {
      const tapeId = row.tape_id
      if (!tapeId || !deps.commitVisibleTape) continue
      try {
        await deps.commitVisibleTape({
          userId: `c:${row.user_id}`,
          sessionId: row.session_id,
          tapeId,
        })
      } catch {
        continue
      }
      closed++
      notifyDispatchTerminal(
        deps,
        {
          userId: row.user_id,
          sessionId: row.session_id,
          clientMessageId: row.client_message_id,
          dispatchId: row.dispatch_id,
          billingRequestId: null,
        },
        'completed',
      )
      maybeNudgeClient(
        deps,
        row.user_id,
        row.session_id,
        row.client_message_id,
        'turn_completed',
      )
      continue
    }
    const headlessInternal = isHeadlessInternalSession(row.session_id)
    const projectFallback = !hasTape && !headlessInternal
    if (
      hasTape &&
      !projectFallback &&
      action !== 'converge_only' &&
      action !== 'interrupt_tapeless' &&
      action !== 'fence_hard_cap'
    ) {
      continue
    }
    const aggregated = projectFallback
      ? await aggregateDispatchLiveText(deps.pool, row.dispatch_id)
      : ''
    const { fallbackText, fallbackErrorCode } = resolveVisibleOrphanFallback({
      outcome,
      action,
      aggregated,
    })
    const ok = await finalizeOrphanDispatch({
      deps,
      row,
      outcome,
      nowMs,
      fence: shouldFenceProducer(action),
      projectFallback,
      fallbackText,
      fallbackErrorCode,
      scanLastFrameAtMs,
      scanFirstVisibleAtMs,
    })
    if (!ok.committed) {
      if (ok.evidenceStale) staleEvidence++
      continue
    }
    closed++
    logTransition(
      deps,
      ok.terminal,
      {
        to: 'terminal',
        outcome: ok.terminal.outcome,
        via: 'visible_orphan',
        action,
        ...(headlessInternal ? { headlessInternal: true } : {}),
      },
      'info',
    )
    notifyDispatchTerminal(
      deps,
      {
        userId: row.user_id,
        sessionId: row.session_id,
        clientMessageId: row.client_message_id,
        dispatchId: row.dispatch_id,
        billingRequestId: ok.terminal.billingRequestId,
      },
      ok.terminal.outcome ?? outcome,
    )
    emitClosedVisibleOrphanSideEffects({
      dispatchId: row.dispatch_id,
      userId: row.user_id,
      sessionId: row.session_id,
      clientMessageId: row.client_message_id,
      outcome,
      action,
      projectFallback,
      headlessInternal,
      writeFriction: deps.recordFriction ?? recordProductFrictionEvent,
      nudgeClient: deps.nudgeClient,
    })
  }
  return { closed, skippedLive, staleEvidence }
}

/**
 * OCV5-1182: 无头非用户会话通道(无 `client_sessions` 用户时间线、受理即写 `anchor_seq = NULL`):
 *   1. `internalDelegateRemoteLane`: `ownerId` 为 `delegate-remote:*`,或无头子会话 `sessionId` 携带 `clientMessageId` `drl-*`
 *   2. `remotePool/verificationLaneHost`: `sessionId` 为 `agent:v4verify:*` / `remote-driver-verify:*`,或携带 `clientMessageId` `rdv-*` 的验证会话
 *   3. `codexCommissioningStore`: `ownerId` 为 `commission-*`,或 `sessionId` 为 `agent:main:webchat:dm:commission_*`
 * 普通用户会话(`anchorSeq === null` 但不匹配上述显式无头身份)严格返回 `false`,fail-closed 进 `missing_anchor_seq`。
 */
export function isHeadlessAnchorlessDispatch(
  row: Pick<TurnDispatchRow, 'anchorSeq' | 'ownerId' | 'clientMessageId' | 'sessionId'>,
): boolean {
  if (row.anchorSeq !== null) return false
  const ownerId = row.ownerId ?? ''
  const clientMessageId = row.clientMessageId ?? ''
  const sessionId = row.sessionId ?? ''
  if (
    ownerId.startsWith('delegate-remote:') ||
    (clientMessageId.startsWith('drl-') && isHeadlessInternalSession(sessionId))
  ) {
    return true
  }
  if (
    sessionId.startsWith('agent:v4verify:') ||
    sessionId.startsWith('remote-driver-verify:') ||
    (clientMessageId.startsWith('rdv-') &&
      (sessionId.startsWith('agent:main:v4v:') || isHeadlessInternalSession(sessionId)))
  ) {
    return true
  }
  if (
    ownerId.startsWith('commission-') ||
    sessionId.startsWith('agent:main:webchat:dm:commission_')
  ) {
    return true
  }
  return false
}

/** A verified user-visible status is a new durable timeline identity attached
 * to an existing user record. Publish the status bit and invalidate every
 * already-issued history cursor in one transaction; otherwise an older loaded
 * page can remain permanently unaware of the new status. */
async function advanceVisibleTimelineIdentity(
  q: Queryable,
  row: Pick<
    TurnDispatchRow,
    'sessionId' | 'userId' | 'anchorSeq' | 'ownerId' | 'clientMessageId'
  >,
): Promise<void> {
  if (isHeadlessInternalSession(row.sessionId) || isHeadlessAnchorlessDispatch(row)) return
  await advanceClientTimelineIdentityInTransaction(q, row.sessionId, `c:${row.userId}`)
}

/**
 * B8:terminal-未通知单行的**单事务**收敛。锁本 dispatch 行(与 tape finalize 互斥),
 * tx 内重验终态未变 + 财务联查同 snapshot,再决定直接状态可见(免单)或 manual_reconcile(歧义)。
 * 告警/计数/实时 nudge 都在 commit 之后做(不在持锁窗口内做 I/O,也不为回滚的决定发告警)。
 */
async function settleTerminalUnnotified(
  deps: TurnDispatchReconcilerDeps,
  scanned: TurnDispatchRow,
  counts: ReconcileTickCounts,
  enqueue: (event: Parameters<typeof safeEnqueueAlert>[0]) => void,
  assess: (q: Queryable, dispatchId: string) => Promise<BillingAssessment>,
  nowMs: number,
): Promise<void> {
  const client = await deps.pool.connect()
  // commit 之后要做的副作用(告警/计数/nudge/释放 reservation)在 tx 外执行:先攒起来。
  type Post =
    | { kind: 'manual'; reason: string; reservations: AbortedJournalRef[] }
    | {
        kind: 'visible'
        notified: boolean
        reservations: AbortedJournalRef[]
        headlessAnchorless: boolean
      }
  let post: Post | null = null
  try {
    await client.query('BEGIN')
    const row = await getDispatchForUpdate(client, scanned.dispatchId)
    if (
      row === null ||
      row.status !== 'terminal' ||
      (row.outcome !== 'not_accepted' && row.outcome !== 'executed_error') ||
      row.clientNotified
    ) {
      // finalize 已在锁前把它收敛(late tape→manual / 或已通知)。放弃本行,无副作用。
      await client.query('ROLLBACK')
      return
    }
    const headlessAnchorless = isHeadlessAnchorlessDispatch(row)
    if (row.anchorSeq === null && !headlessAnchorless) {
      // 没有 anchor 无法把状态排到原用户轮次后;交人工(理论上受理即写 anchor,不该出现)。
      const held = await casToManualReconcile(client, {
        dispatchId: row.dispatchId,
        conflictReason: 'missing_anchor_seq',
        now: nowMs,
      })
      await client.query('COMMIT')
      if (held)
        logTransition(deps, held, {
          to: 'manual_reconcile',
          conflictReason: 'missing_anchor_seq',
          outcome: row.outcome,
        })
      if (held)
        post = {
          kind: 'manual',
          reason: 'missing anchor_seq — cannot place verified failure status',
          reservations: [],
        }
      finalizeSettlePost(post, row, counts, enqueue, deps)
      return
    }
    // B-R1-1(钱安全):not_accepted = 容器 durable rejected proof = 从未执行 → 同一 tx 内先把
    // pre-forward inflight journal CAS 为永久 no-execution waiver aborted(no-usage 守卫内嵌),
    // assess 遂得 not_billed → 状态可见。executed_error(已转发执行后出错,可能有账)不碰。
    let reservations: AbortedJournalRef[] = []
    if (row.outcome === 'not_accepted') {
      reservations = await abortNeverExecutedJournalForDispatch(client, row.dispatchId)
    }
    let assessment: BillingAssessment
    try {
      assessment = await assess(client, row.dispatchId)
    } catch {
      await client.query('ROLLBACK') // DB 抖动,下轮重试;绝不在评估失败时写用户面(abort 亦回滚)
      return
    }
    if (assessment === 'billed') {
      const held = await casToManualReconcile(client, {
        dispatchId: row.dispatchId,
        conflictReason: 'billed_but_failed',
        now: nowMs,
      })
      await client.query('COMMIT')
      if (held)
        logTransition(deps, held, {
          to: 'manual_reconcile',
          conflictReason: 'billed_but_failed',
          outcome: row.outcome,
        })
      if (held) {
        post = {
          kind: 'manual',
          reason: 'terminal failure but billing evidence exists — never mark "not billed"',
          reservations,
        }
      }
      finalizeSettlePost(post, row, counts, enqueue, deps)
      return
    }
    // 未计费 → 直接把 durable dispatch 标记为用户可见(或无头通道结案)。读侧从本行生成 typed
    // status record；不再复制/改写为 assistant message。无头无 anchor 通道无用户时间线,跳过 timeline advance。
    const notified = await markClientNotified(client, row.dispatchId)
    if (notified && !headlessAnchorless) await advanceVisibleTimelineIdentity(client, row)
    await client.query('COMMIT')
    post = { kind: 'visible', notified, reservations, headlessAnchorless }
    finalizeSettlePost(post, row, counts, enqueue, deps)
  } catch {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* connection already broken */
    }
    // best-effort:吞掉,下轮重试(scanTerminalUnnotified 仍会选中它)。
  } finally {
    client.release()
  }
}

/** deps 无 releaseReservation 时,对存在待释放 reservation 只 log 一次(避免每轮刷屏)。 */
let loggedMissingReservationReleaser = false

/** commit 之后的无锁副作用:计数 + 告警 + best-effort 实时 nudge + 释放被 abort 的 reservation。 */
function finalizeSettlePost(
  post:
    | { kind: 'manual'; reason: string; reservations: AbortedJournalRef[] }
    | {
        kind: 'visible'
        notified: boolean
        reservations: AbortedJournalRef[]
        headlessAnchorless?: boolean
      }
    | null,
  row: TurnDispatchRow,
  counts: ReconcileTickCounts,
  enqueue: (event: Parameters<typeof safeEnqueueAlert>[0]) => void,
  deps: TurnDispatchReconcilerDeps,
): void {
  if (post === null) return
  // B-R1-1:被 abort 的 pre-forward journal 对应 preCheck reservation 提前释放(best-effort;
  // reservation 本会过期,失败无害)。无 releaser 注入时对本轮存在的 reservation 记一次 log。
  releaseAbortedReservations(post.reservations, deps)
  if (post.kind === 'manual') {
    counts.manualReconcile++
    alertManual(enqueue, row, post.reason)
    counts.alerts++
    void clearExitMark(deps, row)
    return
  }
  if (post.notified) {
    counts.visibleFailures++
    counts.notified++
    void clearExitMark(deps, row)
    notifyDispatchTerminal(deps, row, row.outcome ?? 'terminal')
  }
  // 状态已持久 → 用户在线则推一条轻量 nudge 触发前端 reconcile(无头无 anchor 通道不发用户会话 nudge)。
  if (post.notified && !post.headlessAnchorless && !isHeadlessAnchorlessDispatch(row)) {
    maybeNudgeClient(deps, row.userId, row.sessionId, row.clientMessageId)
  }
}

function releaseAbortedReservations(
  reservations: AbortedJournalRef[],
  deps: TurnDispatchReconcilerDeps,
): void {
  if (reservations.length === 0) return
  if (!deps.releaseReservation) {
    if (!loggedMissingReservationReleaser) {
      loggedMissingReservationReleaser = true
      // eslint-disable-next-line no-console
      console.warn(
        '[turnDispatchReconciler] aborted pre-forward journal(s) but no releaseReservation wired; ' +
          'preCheck reservations will only free on natural expiry',
        { count: reservations.length },
      )
    }
    return
  }
  for (const ref of reservations) {
    void deps.releaseReservation(ref).catch(() => {
      /* best-effort:reservation 自然过期兜底 */
    })
  }
}

async function resolveRejecting(
  deps: TurnDispatchReconcilerDeps,
  row: TurnDispatchRow,
  counts: ReconcileTickCounts,
  enqueue: (event: Parameters<typeof safeEnqueueAlert>[0]) => void,
  nowMs: number,
): Promise<void> {
  const res = await deps.container.rejectIfAbsent(idOf(row))
  if (res.kind !== 'ok') {
    // 不可达/错误 → 保持 rejecting 重试。超 30min 且不可达 → 告警(不碰用户面)。
    const age = nowMs - row.admittedAt.getTime()
    if (age > REJECTING_UNREACHABLE_ALERT_MS) {
      alertWarn(
        enqueue,
        row,
        `rejecting dispatch: container unreachable for ${Math.round(age / 60000)}min (${res.detail})`,
        'rejecting_unreachable',
      )
      counts.alerts++
    }
    return
  }
  if (res.state === 'rejected') {
    // 显式 tombstone → not_accepted 终态(未通知,交 ③ 分支 fail-visible)。
    const failureCode = rejectedDispatchFailureCode(res)
    const terminal = await casNotAcceptedToTerminalInTx(deps.pool, {
      dispatchId: row.dispatchId,
      failureCode,
      fromStatuses: ['rejecting'],
      now: nowMs,
    })
    if (terminal) {
      counts.rejectedTerminal++
      const deadEvidence = dispatchHasShutdownEvidence(row)
      logTransition(deps, terminal, {
        to: 'terminal',
        outcome: 'not_accepted',
        failureCode,
        rejectReason: classifyNotAcceptedReason(row, res, {
          from: 'rejecting',
          deadEvidence,
        }),
        ...(res.userFailureCode ? { containerUserFailureCode: res.userFailureCode } : {}),
        ...(typeof res.inserted === 'boolean' ? { tombstoneInserted: res.inserted } : {}),
        ...(row.ownerId ? { ownerId: row.ownerId } : {}),
        deadEvidence,
        containerState: res.state,
      })
      notifyDispatchTerminal(deps, row, 'not_accepted')
      await clearExitMark(deps, row)
    }
  } else if (res.state === 'absent') {
    // reject-if-absent 契约下不该回 absent(无行必插 tombstone);保守当错误重试。
  } else {
    // 容器有行(queued/running/…) → 转 accepted 分支。
    const accepted = await casRejectingToAccepted(deps.pool, {
      dispatchId: row.dispatchId,
      now: nowMs,
    })
    if (accepted) counts.accepted++
  }
}

function alertManual(
  enqueue: (event: Parameters<typeof safeEnqueueAlert>[0]) => void,
  row: TurnDispatchRow,
  reason: string,
): void {
  enqueue({
    event_type: EVENTS.OPS_INCIDENT_OPENED,
    severity: 'critical',
    title: 'turn dispatch 需人工核对',
    body:
      `dispatch \`${row.dispatchId}\`(user \`${row.userId}\`, session \`${row.sessionId}\`)` +
      ` 进入 manual_reconcile:${reason}。请核对计费与执行归宿后手工收敛。`,
    payload: {
      source: 'turnDispatchReconciler',
      kind: 'manual_reconcile',
      dispatch_id: row.dispatchId,
      user_id: row.userId.toString(),
      session_id: row.sessionId,
      client_message_id: row.clientMessageId,
    },
    dedupe_key: `${EVENTS.OPS_INCIDENT_OPENED}:turn_dispatch:${row.dispatchId}`,
  })
}

function alertWarn(
  enqueue: (event: Parameters<typeof safeEnqueueAlert>[0]) => void,
  row: TurnDispatchRow,
  reason: string,
  kind: string,
): void {
  const day = new Date().toISOString().slice(0, 10)
  enqueue({
    event_type: EVENTS.OPS_DAILY_ANOMALY,
    severity: 'warning',
    title: 'turn dispatch 异常滞留',
    body: `dispatch \`${row.dispatchId}\`(user \`${row.userId}\`):${reason}。`,
    payload: {
      source: 'turnDispatchReconciler',
      kind,
      dispatch_id: row.dispatchId,
      user_id: row.userId.toString(),
      status: row.status,
    },
    dedupe_key: `${EVENTS.OPS_DAILY_ANOMALY}:turn_dispatch:${kind}:${row.dispatchId}:${day}`,
    dedupe_all_statuses: true,
  })
}

async function closeSessionGoneDispatchInTx(
  pool: Pool,
  input: { dispatchId: string; now: number },
): Promise<{ held: TurnDispatchRow; abortedJournals: AbortedJournalRef[] } | null> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const held = await casToManualReconcile(client, {
      dispatchId: input.dispatchId,
      conflictReason: 'session_deleted',
      fromStatuses: ['admitted', 'accepted', 'rejecting'],
      now: input.now,
    })
    if (held === null) {
      await client.query('ROLLBACK')
      return null
    }
    await resolveManualReconcile(client, {
      dispatchId: input.dispatchId,
      resolution: 'auto_closed:session_deleted',
      now: input.now,
    })
    await recordRevokedActionScope(client, {
      scopeKey: `dispatch:${input.dispatchId}`,
      reason: 'dispatch_session_deleted',
    })
    const abortedJournals = await abortSessionDeletedJournalForDispatchInTx(
      client,
      input.dispatchId,
    )
    await client.query('COMMIT')
    return { held, abortedJournals }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* connection already broken */
    }
    throw err
  } finally {
    client.release()
  }
}

async function casNotAcceptedToTerminalInTx(
  pool: Pool,
  input: {
    dispatchId: string
    failureCode: string
    fromStatuses: ('admitted' | 'accepted' | 'rejecting')[]
    now: number
  },
): Promise<TurnDispatchRow | null> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const terminal = await casToTerminal(client, {
      dispatchId: input.dispatchId,
      outcome: 'not_accepted',
      failureCode: input.failureCode,
      clientNotified: false,
      fromStatuses: input.fromStatuses,
      now: input.now,
    })
    if (!terminal) {
      await client.query('ROLLBACK')
      return null
    }
    await recordRevokedActionScope(client, {
      scopeKey: `dispatch:${input.dispatchId}`,
      reason: 'dispatch_not_accepted',
    })
    await client.query('COMMIT')
    return terminal
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* connection already broken */
    }
    throw err
  } finally {
    client.release()
  }
}

async function closeAcceptedAsExecutedError(
  deps: TurnDispatchReconcilerDeps,
  row: TurnDispatchRow,
  nowMs: number,
  failureCode: 'SERVICE_RESTART' | 'RESULT_RECOVERY_PENDING',
  evidence: Record<string, unknown> = {},
): Promise<TurnDispatchRow | null> {
  const client = await deps.pool.connect()
  let terminal: TurnDispatchRow | null = null
  try {
    await client.query('BEGIN')
    terminal = await casToTerminal(client, {
      dispatchId: row.dispatchId,
      outcome: 'executed_error',
      failureCode,
      clientNotified: true,
      fromStatuses: ['accepted'],
      now: nowMs,
    })
    if (terminal) {
      await recordRevokedActionScope(client, {
        scopeKey: `dispatch:${row.dispatchId}`,
        reason:
          failureCode === 'SERVICE_RESTART'
            ? 'dispatch_service_restart'
            : 'dispatch_executed_error',
      })
      await advanceVisibleTimelineIdentity(client, row)
    }
    await client.query('COMMIT')
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* connection already broken */
    }
    throw error
  } finally {
    client.release()
  }
  if (terminal) {
    logTransition(deps, terminal, {
      to: 'terminal',
      outcome: 'executed_error',
      failureCode,
      ...evidence,
    })
    notifyDispatchTerminal(deps, row, 'executed_error')
  }
  return terminal
}

async function closeAcceptedAsServiceRestart(
  deps: TurnDispatchReconcilerDeps,
  row: TurnDispatchRow,
  nowMs: number,
  evidence: Record<string, unknown> = {},
): Promise<TurnDispatchRow | null> {
  return closeAcceptedAsExecutedError(deps, row, nowMs, 'SERVICE_RESTART', {
    deadEvidence: true,
    ...evidence,
  })
}

async function resolveCarrierDeadDispatchIds(
  deps: TurnDispatchReconcilerDeps,
  rows: Array<Pick<TurnDispatchRow, 'dispatchId' | 'shutdownCtx' | 'agentContainerId' | 'runtimeKind'>>,
): Promise<string[]> {
  const fromRows = rows.filter(dispatchHasShutdownEvidence).map((r) => r.dispatchId)
  const fromFenced = rows
    .filter((r) => r.runtimeKind !== 'desktop' && isContainerStopFenced(r.agentContainerId))
    .map((r) => r.dispatchId)
  if (deps.listCarrierDeadDispatchIds) {
    return [...new Set([...fromRows, ...fromFenced, ...(await deps.listCarrierDeadDispatchIds())])]
  }
  return [...new Set([...fromRows, ...fromFenced, ...(await loadGatewayExitDispatchIds(deps.pool, rows))])]
}

/**
 * 从小集合按 dispatch_id 反查停机标记。一轮 turn 有多条 journal,
 * 标记打在调用级 request_id 上,通常 ≠ billing_request_id。空候选不发查询。
 */
export async function loadGatewayExitDispatchIds(
  pool: Pool,
  rows: Array<{ dispatchId: string }>,
): Promise<string[]> {
  const dispatchIds = [...new Set(rows.map((r) => r.dispatchId).filter((id) => id.length > 0))]
  if (dispatchIds.length === 0) return []
  try {
    const res = await pool.query<{ dispatch_id: string }>(
      `SELECT dispatch_id::text AS dispatch_id
         FROM turn_dispatches
        WHERE dispatch_id = ANY($1::uuid[])
          AND COALESCE(shutdown_ctx->>$2, '') <> ''
       UNION
       SELECT DISTINCT dispatch_id::text AS dispatch_id
         FROM request_finalize_journal
        WHERE dispatch_id = ANY($1::uuid[])
          AND COALESCE(ctx->>$2, '') <> ''`,
      [dispatchIds, GATEWAY_EXITED_AT_CTX_KEY],
    )
    return res.rows.map((r) => r.dispatch_id)
  } catch {
    return []
  }
}

async function clearExitMark(
  deps: TurnDispatchReconcilerDeps,
  row: { dispatchId: string },
): Promise<void> {
  if (!row.dispatchId) return
  try {
    await clearDispatchShutdownEvidence(deps.pool, row.dispatchId)
  } catch {
    /* 终态已落,清标记失败下轮可重试 */
  }
  try {
    await clearGatewayShutdownEvidenceByDispatchIds([row.dispatchId], async (sql, params) => {
      const res = await deps.pool.query(sql, params ?? [])
      return { rows: res.rows as Array<{ request_id: string }>, rowCount: res.rowCount }
    })
  } catch {
    /* 终态已落,清标记失败下轮可重试 */
  }
}

export async function expireAdmittedLeasesOnShutdown(pool: Pool, nowMs?: number): Promise<number> {
  const at = new Date(nowMs ?? Date.now())
  const res = await pool.query(
    `UPDATE turn_dispatches
        SET lease_until = $1
      WHERE status = 'admitted'
        AND lease_until IS NOT NULL
        AND lease_until > $1`,
    [at],
  )
  return res.rowCount ?? 0
}

function withProbeBudget(
  container: TurnDispatchReconcilerDeps['container'],
  timeoutMs: number,
): TurnDispatchReconcilerDeps['container'] {
  const wrap = async (work: Promise<ContainerCallResult>): Promise<ContainerCallResult> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        work,
        new Promise<ContainerCallResult>((resolve) => {
          timer = setTimeout(
            () => resolve({ kind: 'unreachable', detail: 'shutdown_budget' }),
            Math.max(50, timeoutMs),
          )
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  return {
    ...(container.cancelIfQueued
      ? {
          cancelIfQueued: (id: DispatchIdentity) => wrap(container.cancelIfQueued!(id)),
        }
      : {}),
    rejectIfAbsent: (id) => wrap(container.rejectIfAbsent(id)),
    getDispatchState: (id) => wrap(container.getDispatchState(id)),
  }
}

export interface ShutdownHandoffResult {
  markedJournals: number
  markedDispatches: number
  expiredLeases: number
  probed: boolean
  timedOut: boolean
  tick: ReconcileTickCounts | null
}

export interface ShutdownHandoffDeps extends TurnDispatchReconcilerDeps {
  markJournals?: () => Promise<number>
  markOpenDispatches?: () => Promise<number>
  expireLeases?: () => Promise<number>
  budgetMs?: number
}

/**
 * 优雅停机钩子:先落「进程在 T 退出」证据,再在预算内复用容器求证收敛已死的 dispatch。
 * 不盲 finalize——running/queued/sink_staged 清证据;不可达/超时保留证据等下轮。
 * 只有明确非存活(absent / recovery_pending / terminal+crashed)+证据才写 SERVICE_RESTART。
 */
export async function runShutdownDispatchHandoff(
  deps: ShutdownHandoffDeps,
): Promise<ShutdownHandoffResult> {
  const now = deps.now ?? Date.now
  const started = now()
  const budgetMs = deps.budgetMs ?? DEFAULT_SHUTDOWN_HANDOFF_BUDGET_MS
  const markedJournals = await (
    deps.markJournals ?? (() => markGatewayShutdownEvidence({ reason: 'process_shutdown' }))
  )()
  const markedDispatches = await (
    deps.markOpenDispatches ??
    (() => markOpenDispatchShutdownEvidence(deps.pool, { now: now(), reason: 'process_shutdown' }))
  )()
  const expiredLeases = await (
    deps.expireLeases ?? (() => expireAdmittedLeasesOnShutdown(deps.pool, now()))
  )()

  const remain = budgetMs - (now() - started)
  if (remain <= 150) {
    return {
      markedJournals,
      markedDispatches,
      expiredLeases,
      probed: false,
      timedOut: true,
      tick: null,
    }
  }

  const probeTimeout = Math.min(SHUTDOWN_PROBE_TIMEOUT_MS, Math.max(80, remain - 80))
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tickPromise = runReconcileTick({
    ...deps,
    container: withProbeBudget(deps.container, probeTimeout),
    limit: Math.min(deps.limit ?? 8, 8),
  })
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve(null)
    }, remain)
  })
  const tick = await Promise.race([tickPromise, timeoutPromise])
  if (timer !== undefined) clearTimeout(timer)
  return {
    markedJournals,
    markedDispatches,
    expiredLeases,
    probed: tick !== null,
    timedOut,
    tick,
  }
}

// ─── 调度器(leaderBundle shared + trackScheduler)──────────────────────────

export interface TurnDispatchReconcilerHandle {
  stop(): void
  runNow(): Promise<ReconcileTickCounts>
}

export interface StartTurnDispatchReconcilerOptions extends TurnDispatchReconcilerDeps {
  /** Test seam; production pauses refused forwarded recovery jobs each tick. */
  pauseRefusedRecoveryJobs?: (pool: Pool) => Promise<number>
  closeRefusedRecoveryChains?: (pool: Pool) => Promise<number>
  reconcileStaleOcpProcesses?: (pool: Pool) => Promise<unknown>
  intervalMs?: number
  runOnStart?: boolean
  onError?: (err: unknown) => void
}

async function projectTapelessVisibleSessionSql(
  client: { query: Pool['query'] },
  sessionId: string,
  userId: string,
  nowMs: number,
  transform: (rawMessagesJson: string) => Array<Record<string, unknown>> | null,
): Promise<void> {
  const session = await client.query<{ messages: string; next_seq: number | null }>(
    `SELECT messages, next_seq FROM client_sessions
      WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`,
    [sessionId, userId],
  )
  const row = session.rows[0]
  if (!row) return
  const nextMessages = transform(row.messages)
  if (!nextMessages) return
  await client.query(
    `UPDATE client_sessions
        SET messages=$3, message_count=COALESCE(archived_count,0)+$4,
            last_at=$5, updated_at=GREATEST(updated_at+1, $5),
            history_revision=history_revision+1,
            timeline_generation=timeline_generation+1
      WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`,
    [sessionId, userId, JSON.stringify(nextMessages), nextMessages.length, nowMs],
  )
}

function defaultOnError(err: unknown): void {
  // eslint-disable-next-line no-console
  console.warn('[turnDispatchReconciler] tick failed:', err)
}

export function startTurnDispatchReconciler(
  opts: StartTurnDispatchReconcilerOptions,
): TurnDispatchReconcilerHandle {
  const interval = Math.max(MIN_INTERVAL_MS, opts.intervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS)
  const onError = opts.onError ?? defaultOnError
  const runOnStart = opts.runOnStart ?? true
  let stopped = false
  let running = false

  const empty: ReconcileTickCounts = {
    rejectedTerminal: 0,
    accepted: 0,
    manualReconcile: 0,
    visibleFailures: 0,
    notified: 0,
    alerts: 0,
    sessionGoneClosed: 0,
    visibleOrphans: 0,
    visibleOrphansSkippedLive: 0,
    visibleOrphansEvidenceStale: 0,
  }

  async function runOneTick(): Promise<ReconcileTickCounts> {
    if (running) return empty // DB 卡时跳过重叠 tick
    running = true
    try {
      // First let exact-rejection recovery atomically hand off supported
      // intent. Only remaining refused jobs need the legacy visible pause.
      const result = await runReconcileTick(opts)
      await (opts.pauseRefusedRecoveryJobs ?? pauseRecoveryJobsForRefusedDispatches)(opts.pool)
        .catch(onError)
      // OCV5-509: a paused recovery that never ran still ends the session in
      // its unanswered recovery row; close the chain with a visible card.
      if (opts.closeRefusedRecoveryChains) {
        await opts.closeRefusedRecoveryChains(opts.pool).catch(onError)
      }
      await (opts.reconcileStaleOcpProcesses ?? ((p) => reconcileStaleOcpProcesses(p, { limit: 100 })))(opts.pool).catch(onError)
      return result
    } catch (err) {
      onError(err)
      return empty
    } finally {
      running = false
    }
  }

  const jitter = Math.floor(Math.random() * Math.min(5_000, interval))
  const timer = setInterval(() => {
    if (!stopped) void runOneTick()
  }, interval + jitter)
  if (typeof timer.unref === 'function') timer.unref()
  if (runOnStart) void runOneTick()

  return {
    stop() {
      stopped = true
      clearInterval(timer)
    },
    runNow: runOneTick,
  }
}
