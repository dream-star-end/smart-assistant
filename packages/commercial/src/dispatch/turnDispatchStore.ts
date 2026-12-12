// turnDispatchStore —— turn_dispatches 的全 CAS 读写单点(RFC-v5-durable-turn-dispatch §2)。
//
// turn_dispatches 是「逻辑 turn + 租约」的单一权威。本模块只暴露**乐观并发安全**的原子操作:
//   - 受理冲突表(admitDispatch,在 user 行 append 的同一 tx 内跑,单事务原子);
//   - 租约 epoch fence(heartbeat / takeover / rejecting 迁移,防双 master 撕裂);
//   - 终态/人工收敛迁移(与 DDL CHECK 对齐,绝不制造非法终态);
//   - reconciler 扫描面(open 三态 / accepted stuck / terminal 未通知)。
//
// 一切写都是 CAS(WHERE 带 status/epoch/lease 谓词 + rowCount 判定),蓝绿重叠 / 双 master /
// 与真实 finalize 并发时二次执行 no-op。owner_id = 持有 bridge 的连接 id;lease_epoch 每次
// takeover ++,消费侧(heartbeat)严格比对 epoch —— 老 owner 的心跳打在旧 epoch 上必 no-op。

import type { PoolClient } from 'pg'

import { g8TurnEndCheckpointInput, runG8ReplayCheckpoint } from '@openclaude/protocol'

import {
  type AdmitDispatchInput,
  type AdmitDispatchResult,
  type DispatchOutcome,
  type DispatchRuntimeKind,
  type DispatchStatus,
  type Queryable,
  type RawDispatchRow,
  type TransactionalPoolLike,
  type TurnDispatchRow,
  assertValidDispatchRuntimeKind,
  insertAdmittedDispatchRow,
  isTransactionalPool,
  lockActiveContainerForDispatch,
  mapRow,
  takeoverExpiredDispatchRow,
} from './turnDispatchAdmitHelpers.js'

export { assertValidDispatchRuntimeKind }
export type {
  AdmitDispatchInput,
  AdmitDispatchResult,
  DispatchOutcome,
  DispatchRuntimeKind,
  DispatchStatus,
  Queryable,
  TransactionalPoolLike,
  TurnDispatchRow,
}

/** 默认租约 TTL:bridge attach 期间按此续心跳(reconciler 另加 5min age 门才动过期租约)。 */
export const DISPATCH_LEASE_TTL_MS = 90_000
/** 心跳间隔:约 TTL 的 1/3,连丢两拍才判过期。 */
export const DISPATCH_LEASE_HEARTBEAT_MS = 30_000
/**
 * 路由心跳/实时推理续约 TTL(3min = 3 × 60s Antigravity 路由心跳):
 * 既与「连丢两拍才判过期」的 3× 裕度一致(兼容已有容器 60s 心跳与 timer 抖动),
 * 又保持短界(< 5min rejectMinAge),真死进程仍会在 3 分钟内确定性过期回收。
 */
export const DISPATCH_ROUTE_RENEW_LEASE_TTL_MS = 180_000
/** reconciler 接管 admitted∧租约过期行的最小 age(自 admitted_at):max(120s,5min)=5min。 */
export const DISPATCH_REJECT_MIN_AGE_MS = 300_000
/** open 行超龄告警门(RFC §2:open>7d 告警,永不 GC)。 */
export const DISPATCH_OPEN_ALERT_AGE_MS = 7 * 24 * 3_600_000

// Shared dispatch identities include the nullable canonical trace (0323).
const DISPATCH_COLUMNS = `
  dispatch_id, user_id, session_id, client_message_id, agent_id, model,
  request_hash, billing_request_id, attempt_no, status, outcome, failure_code,
  conflict_reason, resolution, resolved_at, client_notified, owner_id,
  lease_epoch, lease_until, anchor_seq, admitted_at, accepted_at, terminal_at,
  last_attempt_at, visible_head, visible_at, producer_fenced_at, shutdown_ctx,
  agent_container_id, runtime_kind, trace_id`

/** join 场景用(scanOpenSessionGone):client_sessions 与 turn_dispatches 同名列须限定表别名 d。 */
const DISPATCH_COLUMNS_QUALIFIED = DISPATCH_COLUMNS.split(',')
  .map((c) => `d.${c.trim()}`)
  .join(', ')

// ─── 受理冲突表(RFC §2.1)──────────────────────────────────────────────────

/**
 * 受理事务的 dispatch UPSERT + 冲突表裁定。**必须**在已 append user 行的同一 tx 内调用
 * (传入该 tx 的 client),保证「受理即拥有」单事务原子(I1)。
 *
 * 冲突表(逻辑键 = user_id+session_id+client_message_id):
 *   无行            → INSERT admitted + lease(epoch=1)+ billing_request_id 铸 → admitted(takeover=false)
 *   request_hash 变 → immutable_conflict(不动状态;前端篡改重发)
 *   admitted∧lease 活 → already_owned(bridge 回 busy)
 *   admitted∧lease 过期 → CAS epoch++ 接管(复用 billing_request_id/attempt_no)→ admitted(takeover=true)
 *   accepted / rejecting → in_flight
 *   terminal∧completed  → deduplicated
 *   terminal∧其它 outcome → previously_failed(前端重试铸新 clientMessageId)
 *   manual_reconcile    → manual_hold
 */

async function admitDispatchInTx(
  client: Queryable,
  input: AdmitDispatchInput,
): Promise<AdmitDispatchResult> {
  const runtimeKind = assertValidDispatchRuntimeKind(input.runtimeKind)
  const now = input.now ?? Date.now()
  const leaseTtlMs = input.leaseTtlMs ?? DISPATCH_LEASE_TTL_MS
  const leaseUntil = new Date(now + leaseTtlMs)
  const nowDate = new Date(now)
  const checkedContainer = await lockActiveContainerForDispatch(
    client,
    input.agentContainerId,
    runtimeKind,
  )

  const existing = await client.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches
      WHERE user_id = $1 AND session_id = $2 AND client_message_id = $3
      FOR UPDATE`,
    [input.userId.toString(), input.sessionId, input.clientMessageId],
  )

  if (existing.rows.length === 0) {
    if (checkedContainer.kind === 'retiring') {
      return { kind: 'retiring_container', containerId: checkedContainer.containerId }
    }
    return insertAdmittedDispatchRow(client, input, leaseUntil, nowDate, checkedContainer.id)
  }

  const row = mapRow(existing.rows[0]!)
  if (row.requestHash !== input.requestHash) {
    return { kind: 'immutable_conflict', dispatch: row }
  }

  switch (row.status) {
    case 'admitted': {
      const leaseActive = row.leaseUntil !== null && row.leaseUntil.getTime() > now
      if (leaseActive) return { kind: 'already_owned', dispatch: row }
      if (checkedContainer.kind === 'retiring') {
        return { kind: 'retiring_container', containerId: checkedContainer.containerId }
      }
      return takeoverExpiredDispatchRow(client, row, input, leaseUntil, nowDate, checkedContainer)
    }
    case 'accepted':
    case 'rejecting':
      return { kind: 'in_flight', dispatch: row }
    case 'terminal':
      return row.outcome === 'completed'
        ? { kind: 'deduplicated', dispatch: row }
        : { kind: 'previously_failed', dispatch: row }
    case 'manual_reconcile':
      return { kind: 'manual_hold', dispatch: row }
    default: {
      // 穷尽 —— 新状态未处理时 fail-visible(不静默当作 in_flight)。
      const _exhaustive: never = row.status
      throw new Error(`[turnDispatchStore] admit: unhandled status ${String(_exhaustive)}`)
    }
  }
}

/**
 * 为直接持有 `Pool` 的非会话追加受理入口(如 verificationLaneHost / internalDelegateRemoteLane)
 * 提供显式单事务包装,确保 `lockActiveContainerForDispatch` 的 `FOR KEY SHARE` 行锁与后续
 * `turn_dispatches` 查询及 `INSERT`/接管在同一事务内原子持有至 `COMMIT`。
 */
export async function admitDispatchTx(
  pool: TransactionalPoolLike,
  input: AdmitDispatchInput,
): Promise<AdmitDispatchResult> {
  const txClient = await pool.connect()
  let finished = false
  try {
    await txClient.query('BEGIN')
    const result = await admitDispatchInTx(txClient, input)
    await txClient.query(result.kind === 'retiring_container' ? 'ROLLBACK' : 'COMMIT')
    finished = true
    return result
  } catch (err) {
    if (!finished) {
      await txClient.query('ROLLBACK').catch(() => undefined)
    }
    throw err
  } finally {
    txClient.release()
  }
}

export async function admitDispatch(
  client: Queryable,
  input: AdmitDispatchInput,
): Promise<AdmitDispatchResult> {
  if (isTransactionalPool(client)) {
    return admitDispatchTx(client, input)
  }
  return admitDispatchInTx(client, input)
}

// ─── 租约 epoch fence ───────────────────────────────────────────────────────

export interface HeartbeatLeaseInput {
  dispatchId: string
  ownerId: string
  leaseEpoch: number
  leaseTtlMs?: number
  now?: number
}

/**
 * 续租(bridge attach 长窗口每拍调)。CAS 匹配 dispatch+owner+epoch+status='admitted'。
 * 返回 false = 本 bridge 已非 owner(被接管 / 已离态)→ 调用方停止心跳,勿再当权威。
 */
export async function heartbeatLease(q: Queryable, input: HeartbeatLeaseInput): Promise<boolean> {
  const now = input.now ?? Date.now()
  const leaseUntil = new Date(now + (input.leaseTtlMs ?? DISPATCH_LEASE_TTL_MS))
  const res = await q.query(
    `UPDATE turn_dispatches
        SET lease_until = $3, last_attempt_at = $4
      WHERE dispatch_id = $1 AND owner_id = $2 AND lease_epoch = $5 AND status = 'admitted'`,
    [input.dispatchId, input.ownerId, leaseUntil, new Date(now), String(input.leaseEpoch)],
  )
  return (res.rowCount ?? 0) === 1
}

export interface TouchDispatchLeaseOnLiveFrameInput {
  userId: bigint
  sessionId: string
  clientMessageId: string
  leaseTtlMs?: number
}

/**
 * Live-frame liveness: renew the open dispatch lease when a journal frame
 * actually lands. heartbeatLease only matches status='admitted' + owner/epoch,
 * so a long accepted turn (TTFT > 90s, original WS already gone) would otherwise
 * sit with an expired lease and look stuck to the scanner.
 *
 * Isolation: logical key is user+session+clientMessageId. Rejecting/terminal
 * rows are left alone so takeover/tombstone is not undone. This is liveness
 * evidence from the writer, not a second owner claim — it does not bump epoch.
 */
export async function touchDispatchLeaseOnLiveFrame(
  q: Queryable,
  input: TouchDispatchLeaseOnLiveFrameInput,
): Promise<boolean> {
  const ttl = Math.max(1_000, Math.trunc(input.leaseTtlMs ?? DISPATCH_LEASE_TTL_MS))
  const res = await q.query(
    `UPDATE turn_dispatches
        SET lease_until = GREATEST(
              COALESCE(lease_until, NOW()),
              NOW() + ($4::bigint * INTERVAL '1 millisecond')
            ),
            last_attempt_at = NOW()
      WHERE user_id = $1 AND session_id = $2 AND client_message_id = $3
        AND status IN ('admitted', 'accepted')
        AND terminal_at IS NULL
        AND producer_fenced_at IS NULL`,
    [input.userId.toString(), input.sessionId, input.clientMessageId, ttl],
  )
  return (res.rowCount ?? 0) === 1
}

export interface TouchDispatchLeaseByBillingRequestIdInput {
  billingRequestId: string
  userId: bigint
  containerId: number
  leaseTtlMs?: number
}

/**
 * Executor-proven liveness renewal by unique `billing_request_id` (used by
 * Antigravity route-lease heartbeats and live relay traffic). Strictly scoped to
 * verified `(userId, containerId)` ownership and open, non-terminal, unfenced
 * rows; uses `GREATEST` so a longer lease is never shortened, and never bumps
 * `lease_epoch` or revives `rejecting` / `terminal` / `manual_reconcile` / fenced rows.
 */
export async function touchDispatchLeaseByBillingRequestId(
  q: Queryable,
  input: TouchDispatchLeaseByBillingRequestIdInput,
): Promise<boolean> {
  const ttl = Math.max(1_000, Math.trunc(input.leaseTtlMs ?? DISPATCH_ROUTE_RENEW_LEASE_TTL_MS))
  const res = await q.query(
    `UPDATE turn_dispatches
        SET lease_until = GREATEST(
              COALESCE(lease_until, NOW()),
              NOW() + ($4::bigint * INTERVAL '1 millisecond')
            ),
            last_attempt_at = NOW()
      WHERE billing_request_id = $1
        AND user_id = $2
        AND (agent_container_id IS NULL OR agent_container_id = $3)
        AND status IN ('admitted', 'accepted')
        AND terminal_at IS NULL
        AND producer_fenced_at IS NULL`,
    [input.billingRequestId, input.userId.toString(), input.containerId, ttl],
  )
  return (res.rowCount ?? 0) === 1
}

// ─── 状态迁移(全 CAS)───────────────────────────────────────────────────────

/**
 * admitted → rejecting(reconciler 接管过期租约后向容器求证 tombstone 前)。CAS 匹配 epoch,
 * 顺手 epoch++ 抢占(此后老 owner 心跳 no-op)。仅当 status='admitted' 才动。
 */
export async function casAdmittedToRejecting(
  q: Queryable,
  input: { dispatchId: string; expectedEpoch: number; ownerId: string; now?: number },
): Promise<TurnDispatchRow | null> {
  const now = input.now ?? Date.now()
  const res = await q.query<RawDispatchRow>(
    `UPDATE turn_dispatches
        SET status = 'rejecting', owner_id = $2, lease_epoch = lease_epoch + 1,
            lease_until = NULL, last_attempt_at = $3
      WHERE dispatch_id = $1 AND status = 'admitted' AND lease_epoch = $4
      RETURNING ${DISPATCH_COLUMNS}`,
    [input.dispatchId, input.ownerId, new Date(now), String(input.expectedEpoch)],
  )
  return res.rows.length === 0 ? null : mapRow(res.rows[0]!)
}

/** rejecting → accepted(容器求证回执「已有 queued/running 行」→ 转 accepted 分支)。 */
/**
 * admitted → accepted(bridge 消费容器 turn_dispatch_receipt 时走)。epoch 匹配:
 * 回执属于本 owner 的受理;接管后旧 owner 的迟到回执 rowCount=0 幂等无害。
 */
export async function casAdmittedToAccepted(
  q: Queryable,
  input: {
    dispatchId: string
    expectedEpoch: number
    now?: number
    agentContainerId?: number | null
    runtimeKind?: string | null
  },
): Promise<TurnDispatchRow | null> {
  const runtimeKind = assertValidDispatchRuntimeKind(input.runtimeKind)
  const now = input.now ?? Date.now()
  const res = await q.query<RawDispatchRow>(
    `UPDATE turn_dispatches
        SET status = 'accepted',
            accepted_at = COALESCE(accepted_at, $3),
            last_attempt_at = $3,
            agent_container_id = COALESCE(agent_container_id, $4),
            runtime_kind = COALESCE(runtime_kind, $5)
      WHERE dispatch_id = $1 AND status = 'admitted' AND lease_epoch = $2
      RETURNING ${DISPATCH_COLUMNS}`,
    [
      input.dispatchId,
      input.expectedEpoch,
      new Date(now),
      input.agentContainerId ?? null,
      runtimeKind,
    ],
  )
  return res.rows.length === 0 ? null : mapRow(res.rows[0]!)
}

export async function casRejectingToAccepted(
  q: Queryable,
  input: { dispatchId: string; now?: number },
): Promise<TurnDispatchRow | null> {
  const now = input.now ?? Date.now()
  const res = await q.query<RawDispatchRow>(
    `WITH accepted AS (
       UPDATE turn_dispatches
          SET status = 'accepted', accepted_at = COALESCE(accepted_at, $2), last_attempt_at = $2
        WHERE dispatch_id = $1 AND status = 'rejecting'
        RETURNING ${DISPATCH_COLUMNS}
     ), receipt AS (
       UPDATE turn_recovery_jobs j
          SET status='forwarded',container_receipt_at=COALESCE(container_receipt_at,$2),
              lease_owner=NULL,lease_until=NULL,updated_at=$2
         FROM accepted a
        WHERE j.dispatch_id=a.dispatch_id AND j.dispatch_attempt_no=a.attempt_no
          AND j.status IN ('queued','leased','sent')
        RETURNING j.job_id
     ) SELECT * FROM accepted`,
    [input.dispatchId, new Date(now)],
  )
  return res.rows.length === 0 ? null : mapRow(res.rows[0]!)
}

export interface CasToTerminalInput {
  dispatchId: string
  outcome: DispatchOutcome
  failureCode?: string | null
  /** 送达用户面即 true(pre-forward 失败出口 / fail-visible 通知后)。 */
  clientNotified?: boolean
  /** 允许迁移的来源状态(默认 open 三态);已 terminal/manual 不再改写(幂等)。 */
  fromStatuses?: DispatchStatus[]
  /** 期望的 lease_epoch(接管路径需匹配;不传则不校验 epoch)。 */
  expectedEpoch?: number
  now?: number
}

/**
 * → terminal(CAS)。DDL CHECK 要求 terminal 必带 outcome —— 由入参保证。幂等:已在目标外
 * 状态时 rowCount=0 返 null,调用方据此判「别人先终态了」。
 */
export async function casToTerminal(
  q: Queryable,
  input: CasToTerminalInput,
): Promise<TurnDispatchRow | null> {
  const now = input.now ?? Date.now()
  const from = input.fromStatuses ?? ['admitted', 'accepted', 'rejecting']
  const params: unknown[] = [
    input.dispatchId,
    input.outcome,
    input.failureCode ?? null,
    input.clientNotified ?? false,
    new Date(now),
    from,
  ]
  let epochClause = ''
  if (input.expectedEpoch !== undefined) {
    params.push(String(input.expectedEpoch))
    epochClause = ` AND lease_epoch = $${params.length}`
  }
  const res = await q.query<RawDispatchRow>(
    `UPDATE turn_dispatches
        SET status = 'terminal', outcome = $2, failure_code = $3,
            client_notified = client_notified OR $4,
            terminal_at = COALESCE(terminal_at, $5), last_attempt_at = $5,
            lease_until = NULL
      WHERE dispatch_id = $1 AND status = ANY($6::text[])${epochClause}
      RETURNING ${DISPATCH_COLUMNS}`,
    params,
  )
  const row = res.rows.length === 0 ? null : mapRow(res.rows[0]!)
  // Default-off replay checkpoint. No listener means no log, metric, or alert.
  if (row) runG8ReplayCheckpoint(g8TurnEndCheckpointInput(row))
  return row
}

/**
 * → manual_reconcile(CAS)。DDL CHECK 要求 conflict_reason 非空。财务歧义 / late tape /
 * 接管快照不一致三源。默认可从任意非终解态迁移(含 terminal —— late tape 撤销场景)。
 */
export async function casToManualReconcile(
  q: Queryable,
  input: {
    dispatchId: string
    conflictReason: string
    fromStatuses?: DispatchStatus[]
    now?: number
  },
): Promise<TurnDispatchRow | null> {
  const now = input.now ?? Date.now()
  const from = input.fromStatuses ?? ['admitted', 'accepted', 'rejecting', 'terminal']
  const res = await q.query<RawDispatchRow>(
    `UPDATE turn_dispatches
        SET status = 'manual_reconcile', conflict_reason = $2, last_attempt_at = $3,
            lease_until = NULL
      WHERE dispatch_id = $1 AND status = ANY($4::text[]) AND status <> 'manual_reconcile'
      RETURNING ${DISPATCH_COLUMNS}`,
    [input.dispatchId, input.conflictReason, new Date(now), from],
  )
  return res.rows.length === 0 ? null : mapRow(res.rows[0]!)
}

/** manual_reconcile 人工收敛(admin):落 resolution/resolved_at,此后才计入 90d GC 窗口。 */
export async function resolveManualReconcile(
  q: Queryable,
  input: { dispatchId: string; resolution: string; now?: number },
): Promise<boolean> {
  const now = input.now ?? Date.now()
  const res = await q.query(
    `UPDATE turn_dispatches
        SET resolution = $2, resolved_at = $3
      WHERE dispatch_id = $1 AND status = 'manual_reconcile' AND resolved_at IS NULL`,
    [input.dispatchId, input.resolution, new Date(now)],
  )
  return (res.rowCount ?? 0) === 1
}

/** 标记用户面已被告知终态(reconciler fail-visible 通知成功后)。 */
export async function markClientNotified(q: Queryable, dispatchId: string): Promise<boolean> {
  const res = await q.query(
    `UPDATE turn_dispatches SET client_notified = TRUE WHERE dispatch_id = $1`,
    [dispatchId],
  )
  return (res.rowCount ?? 0) === 1
}

// ─── 读 ─────────────────────────────────────────────────────────────────────

export async function getDispatch(q: Queryable, dispatchId: string): Promise<TurnDispatchRow | null> {
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches WHERE dispatch_id = $1`,
    [dispatchId],
  )
  return res.rows.length === 0 ? null : mapRow(res.rows[0]!)
}

/**
 * Lanes admitted before their frame's trace exists (cron origin, prompt queue) link it here
 * (plan §7.4). Keeps an existing trace; display/attribution only, so the caller fires and
 * forgets. Returns whether a row took the trace.
 */
export async function backfillDispatchTraceId(
  q: Queryable,
  input: { dispatchId: string; traceId: string },
): Promise<boolean> {
  const res = await q.query(
    `UPDATE turn_dispatches SET trace_id = $2
      WHERE dispatch_id = $1 AND trace_id IS NULL`,
    [input.dispatchId, input.traceId],
  )
  return (res.rowCount ?? 0) === 1
}

/**
 * 行锁读(SELECT ... FOR UPDATE)。**只能在事务内的 client 上调**(传 pool 会各自成
 * autocommit,锁瞬间释放,失去互斥意义)。B8:reconciler 的「财务判定→durable status→notified」
 * 单事务锁本 dispatch 行,与 tape finalize 的 convergeDispatchOnFinalize(其 casToTerminal
 * UPDATE 同样取本行写锁)共享互斥序,消除「终态 error 卡」与「late tape 完整 materialize」并发。
 */
export async function getDispatchForUpdate(
  client: PoolClient,
  dispatchId: string,
): Promise<TurnDispatchRow | null> {
  const res = await client.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches WHERE dispatch_id = $1 FOR UPDATE`,
    [dispatchId],
  )
  return res.rows.length === 0 ? null : mapRow(res.rows[0]!)
}

/**
 * 按 billing_request_id 反查(CCB egress 结算侧:__oc_model_authority.billingRequestId →
 * dispatch 身份 → usage_records.dispatch_id/attempt_no)。billing_request_id 唯一。
 */
export async function getDispatchByBillingRequestId(
  q: Queryable,
  billingRequestId: string,
): Promise<(Pick<TurnDispatchRow, 'dispatchId' | 'attemptNo' | 'sessionId'> & { traceId: string | null }) | null> {
  const res = await q.query<{
    dispatch_id: string
    attempt_no: number
    session_id: string
    trace_id: string | null
  }>(
    `SELECT dispatch_id, attempt_no, session_id, trace_id FROM turn_dispatches WHERE billing_request_id = $1`,
    [billingRequestId],
  )
  return res.rows.length === 0
    ? null
    : {
        dispatchId: res.rows[0]!.dispatch_id,
        attemptNo: res.rows[0]!.attempt_no,
        sessionId: res.rows[0]!.session_id,
        // Plan §7.4 fallback for egress requests that arrive without a trace header.
        traceId: res.rows[0]!.trace_id,
      }
}

export async function getDispatchByLogicalKey(
  q: Queryable,
  key: { userId: bigint; sessionId: string; clientMessageId: string },
): Promise<TurnDispatchRow | null> {
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches
      WHERE user_id = $1 AND session_id = $2 AND client_message_id = $3`,
    [key.userId.toString(), key.sessionId, key.clientMessageId],
  )
  return res.rows.length === 0 ? null : mapRow(res.rows[0]!)
}

/**
 * reconciler 扫描:admitted∧租约过期∧自 admitted_at 已超 minAgeMs。返回行(reconciler 逐行
 * CAS→rejecting)。ORDER 最旧优先,LIMIT 有界。
 */
export async function scanAdmittedLeaseExpired(
  q: Queryable,
  input: { minAgeMs: number; limit: number; now?: number },
): Promise<TurnDispatchRow[]> {
  const now = input.now ?? Date.now()
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches
      WHERE status = 'admitted'
        AND (lease_until IS NULL OR lease_until <= $1)
        AND admitted_at <= $2
      ORDER BY admitted_at ASC
      LIMIT $3`,
    [new Date(now), new Date(now - Math.max(0, input.minAgeMs)), String(Math.max(1, input.limit))],
  )
  return res.rows.map(mapRow)
}

/** reconciler 扫描:accepted 且自 accepted_at 已超 stuckMs(卡在容器执行/sink)。 */
export async function scanAcceptedStuck(
  q: Queryable,
  input: { stuckMs: number; limit: number; now?: number },
): Promise<TurnDispatchRow[]> {
  const now = input.now ?? Date.now()
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches
      WHERE status = 'accepted'
        AND COALESCE(accepted_at, admitted_at) <= $1
      ORDER BY accepted_at ASC NULLS FIRST
      LIMIT $2`,
    [new Date(now - Math.max(0, input.stuckMs)), String(Math.max(1, input.limit))],
  )
  return res.rows.map(mapRow)
}

/** reconciler 扫描:rejecting(向容器求证中,可能容器不可达需重试)。 */
export async function scanRejecting(
  q: Queryable,
  input: { limit: number },
): Promise<TurnDispatchRow[]> {
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches
      WHERE status = 'rejecting'
      ORDER BY admitted_at ASC
      LIMIT $1`,
    [String(Math.max(1, input.limit))],
  )
  return res.rows.map(mapRow)
}

/** reconciler 扫描:terminal(not_accepted/executed_error)∧未通知用户面 → fail-visible。 */
export async function scanTerminalUnnotified(
  q: Queryable,
  input: { limit: number },
): Promise<TurnDispatchRow[]> {
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches
      WHERE status = 'terminal' AND client_notified = FALSE
        AND outcome IN ('not_accepted', 'executed_error')
      ORDER BY terminal_at ASC NULLS FIRST
      LIMIT $1`,
    [String(Math.max(1, input.limit))],
  )
  return res.rows.map(mapRow)
}

/**
 * reconciler 扫描:open 三态 ∧ 租约已过期 ∧ 会话行已墓碑/不存在(用户面已消失)。
 * 会话归属键 = user_id 'c:<uid>'(web 受理 lane 唯一铸行方);join miss(行亡/异主)与
 * deleted_at 墓碑同判「会话亡」。租约过期 + minAge 双闸:绝不与在飞 bridge 抢行。
 */
export async function scanOpenSessionGone(
  q: Queryable,
  input: { minAgeMs: number; limit: number; now?: number },
): Promise<TurnDispatchRow[]> {
  const now = input.now ?? Date.now()
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS_QUALIFIED} FROM turn_dispatches d
      LEFT JOIN client_sessions s
        ON s.id = d.session_id AND s.user_id = 'c:' || d.user_id::text
      WHERE d.status IN ('admitted', 'accepted', 'rejecting')
        AND (d.lease_until IS NULL OR d.lease_until <= $1)
        AND d.admitted_at <= $2
        AND (s.id IS NULL OR s.deleted_at IS NOT NULL)
        AND NOT (
          d.anchor_seq IS NULL
          AND (
            d.owner_id LIKE 'delegate-remote:%'
            OR d.owner_id LIKE 'commission-%'
            OR d.session_id LIKE 'agent:v4verify:%'
            OR d.session_id LIKE 'remote-driver-verify:%'
            OR d.session_id LIKE 'agent:main:webchat:dm:commission_%'
            OR (
              d.client_message_id LIKE 'drl-%'
              AND (
                d.session_id LIKE '%:delegate:%'
                OR d.session_id LIKE '%:swarm:%'
                OR d.session_id LIKE '%:cron:%'
                OR d.session_id LIKE '%:task:%'
                OR d.session_id LIKE '%:taskboard:%'
              )
            )
            OR (
              d.client_message_id LIKE 'rdv-%'
              AND (
                d.session_id LIKE 'agent:main:v4v:%'
                OR d.session_id LIKE '%:delegate:%'
                OR d.session_id LIKE '%:swarm:%'
                OR d.session_id LIKE '%:cron:%'
                OR d.session_id LIKE '%:task:%'
                OR d.session_id LIKE '%:taskboard:%'
              )
            )
          )
        )
      ORDER BY d.admitted_at ASC
      LIMIT $3`,
    [new Date(now), new Date(now - Math.max(0, input.minAgeMs)), String(Math.max(1, input.limit))],
  )
  return res.rows.map(mapRow)
}

/** reconciler 只读扫描:open 三态超龄(>7d 告警,永不 GC)。 */
export async function scanOpenAged(
  q: Queryable,
  input: { ageMs: number; limit: number; now?: number },
): Promise<TurnDispatchRow[]> {
  const now = input.now ?? Date.now()
  const res = await q.query<RawDispatchRow>(
    `SELECT ${DISPATCH_COLUMNS} FROM turn_dispatches
      WHERE status IN ('admitted', 'accepted', 'rejecting')
        AND admitted_at <= $1
      ORDER BY admitted_at ASC
      LIMIT $2`,
    [new Date(now - Math.max(0, input.ageMs)), String(Math.max(1, input.limit))],
  )
  return res.rows.map(mapRow)
}

/** jsonb keys — same names as request_finalize_journal.ctx so operators grep one string. */
export const DISPATCH_SHUTDOWN_EXITED_AT_KEY = 'gatewayExitedAt'
export const DISPATCH_SHUTDOWN_EXIT_REASON_KEY = 'gatewayExitReason'

export function dispatchHasShutdownEvidence(
  row: Pick<TurnDispatchRow, 'shutdownCtx'>,
): boolean {
  const ctx = row.shutdownCtx
  if (!ctx || typeof ctx !== 'object') return false
  const v = (ctx as Record<string, unknown>)[DISPATCH_SHUTDOWN_EXITED_AT_KEY]
  return typeof v === 'string' && v.length > 0
}

/**
 * 优雅停机:给所有 open dispatch 打一条 dispatch 级证据。
 * 不改 status / lease(accepted 的 lease 已无活着语义,expireAdmittedLeasesOnShutdown 仍只动 admitted)。
 */
export async function markOpenDispatchShutdownEvidence(
  q: Queryable,
  input: { now?: Date | number; reason?: string } = {},
): Promise<number> {
  const at = input.now === undefined
    ? new Date()
    : input.now instanceof Date
      ? input.now
      : new Date(input.now)
  const exitedAt = at.toISOString()
  const reason = input.reason ?? 'process_shutdown'
  const res = await q.query(
    `UPDATE turn_dispatches
        SET shutdown_ctx = COALESCE(shutdown_ctx, '{}'::jsonb)
          || jsonb_build_object($1::text, $2::text, $3::text, $4::text)
      WHERE status IN ('admitted','accepted','rejecting')
        AND COALESCE(shutdown_ctx->>$1, '') = ''`,
    [DISPATCH_SHUTDOWN_EXITED_AT_KEY, exitedAt, DISPATCH_SHUTDOWN_EXIT_REASON_KEY, reason],
  )
  return res.rowCount ?? 0
}

/** 容器证明 turn 仍在飞时清掉停机证据,避免下一 tick 误收口。 */
export async function clearDispatchShutdownEvidence(
  q: Queryable,
  dispatchId: string,
): Promise<number> {
  if (!dispatchId) return 0
  const res = await q.query(
    `UPDATE turn_dispatches
        SET shutdown_ctx = CASE
              WHEN shutdown_ctx IS NULL THEN NULL
              ELSE shutdown_ctx - $2::text - $3::text
            END
      WHERE dispatch_id = $1::uuid
        AND shutdown_ctx IS NOT NULL
        AND (shutdown_ctx ? $2 OR shutdown_ctx ? $3)`,
    [dispatchId, DISPATCH_SHUTDOWN_EXITED_AT_KEY, DISPATCH_SHUTDOWN_EXIT_REASON_KEY],
  )
  return res.rowCount ?? 0
}

/** Link recovery reads dispatch ownership and the session tombstone in one PG snapshot.
 * Keep these queries with the dispatch authority instead of in transport code. */
export type LinkCarrier = { uid: string; containerId: number }
export type LinkDispatch = {
  sessionId: string; clientMessageId: string; agentId: string
  dispatchId: string; attemptNo: number; leaseEpoch: number
}

export async function scanContainerLinkCarriers(pool: Queryable, channel: string, after: LinkCarrier | null): Promise<LinkCarrier[]> {
  const result = await pool.query<{ user_id: string; container_id: number }>(
    `SELECT DISTINCT d.user_id, d.agent_container_id::int AS container_id
       FROM turn_dispatches d JOIN agent_containers ac ON ac.id=d.agent_container_id AND ac.user_id=d.user_id
       JOIN client_sessions s ON s.id=d.session_id AND s.user_id='c:' || d.user_id::text
      WHERE d.status IN ('admitted','accepted') AND d.terminal_at IS NULL AND s.deleted_at IS NULL
        AND ac.state='active' AND ac.runtime_channel=$1 AND ac.runtime_kind IN ('docker','desktop')
        AND ($2::bigint IS NULL OR (d.user_id,d.agent_container_id)>($2::bigint,$3::bigint))
      ORDER BY d.user_id, d.agent_container_id::int LIMIT 100`,
    [channel, after?.uid ?? null, after?.containerId ?? null],
  )
  return result.rows.map(row => ({ uid: row.user_id, containerId: row.container_id }))
}

export async function readContainerLinkDispatches(pool: Queryable, carrier: LinkCarrier): Promise<LinkDispatch[]> {
  const result = await pool.query<{
    session_id: string; client_message_id: string; agent_id: string
    dispatch_id: string; attempt_no: number; lease_epoch: string
  }>(
    `SELECT d.session_id,d.client_message_id,d.agent_id,d.dispatch_id,d.attempt_no,d.lease_epoch
       FROM turn_dispatches d JOIN client_sessions s ON s.id=d.session_id AND s.user_id='c:' || d.user_id::text
      WHERE d.user_id=$1 AND d.agent_container_id=$2 AND d.status IN ('admitted','accepted')
        AND d.terminal_at IS NULL AND s.deleted_at IS NULL ORDER BY d.admitted_at`,
    [carrier.uid, carrier.containerId],
  )
  return result.rows.map(row => ({ sessionId: row.session_id, clientMessageId: row.client_message_id,
    agentId: row.agent_id, dispatchId: row.dispatch_id, attemptNo: row.attempt_no, leaseEpoch: Number(row.lease_epoch) }))
}

export type ContainerLinkControlTarget = { control_id: string; container_id: number }

/** Select a durable control's carrier under the same session ownership/tombstone fence. */
export async function readContainerLinkControlTargets(
  pool: Queryable, uid: bigint, channel: string, after: string | null,
): Promise<ContainerLinkControlTarget[]> {
  const result = await pool.query<ContainerLinkControlTarget>(
    `SELECT c.control_id,ac.id::int AS container_id
       FROM turn_control_requests c
       JOIN client_sessions s ON s.id=c.session_id AND s.user_id='c:' || c.user_id::text AND s.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT d.agent_container_id FROM turn_dispatches d
          WHERE d.user_id=c.user_id AND d.session_id=c.session_id
          ORDER BY (d.client_message_id=COALESCE(c.payload_json->>'clientMessageId',c.root_client_message_id)) DESC NULLS LAST,
                   d.admitted_at DESC,d.dispatch_id DESC LIMIT 1
       ) d ON true
       JOIN agent_containers ac ON ac.user_id=c.user_id AND ac.state='active' AND ac.runtime_channel=$2
        AND ac.runtime_kind IN ('docker','desktop')
        AND (ac.id=d.agent_container_id OR (d.agent_container_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM agent_containers other WHERE other.user_id=c.user_id AND other.state='active'
            AND other.runtime_channel=$2 AND other.runtime_kind IN ('docker','desktop') AND other.id<>ac.id)))
      WHERE c.user_id=$1 AND c.status IN ('pending','leased') AND c.next_attempt_at<=NOW()
        AND (c.status='pending' OR c.lease_until<NOW())
        AND ($3::text IS NULL OR c.control_id>$3)
      ORDER BY c.control_id LIMIT 100`, [String(uid), channel, after],
  )
  return result.rows
}
