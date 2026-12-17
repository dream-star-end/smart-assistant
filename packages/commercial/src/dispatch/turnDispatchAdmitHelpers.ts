/**
 * Types, row mapper, and container-lock / insert / takeover helpers for turnDispatchStore.admitDispatch.
 * Extracted from turnDispatchStore.ts (OCV5-944) to preserve module size and cyclomatic hygiene.
 *
 * SQL strings intentionally use literal column lists (zero template interpolation) for SAST compliance.
 */
import type { Pool, PoolClient } from 'pg'
import {
  clearContainerCrashFence,
  clearContainerStopTaint,
  isContainerCrashFenced,
  isContainerStopFenced,
  markContainerStopTainted,
} from './containerStopFence.js'

/** Pool 或事务内 client 都可作查询面(admit 走 client 与 append 同 tx,或经 Pool 自动包显式事务;reconciler 走 pool)。 */
export type Queryable = Pick<Pool | PoolClient, 'query'>

export interface TransactionalPoolLike extends Queryable {
  connect(): Promise<Queryable & { release: (err?: Error | boolean) => void }>
}

export function isTransactionalPool(q: Queryable): q is TransactionalPoolLike {
  return (
    typeof (q as { connect?: unknown }).connect === 'function'
    && typeof (q as { release?: unknown }).release !== 'function'
  )
}

export type DispatchStatus = 'admitted' | 'accepted' | 'rejecting' | 'terminal' | 'manual_reconcile'
export type DispatchRuntimeKind = 'docker' | 'desktop'

/**
 * Valid `turn_dispatches.runtime_kind` values match `agent_containers.runtime_kind`
 * (`'docker'` | `'desktop'`), NEVER `runtime_channel` (`'v5'`, `'v3'`, etc.).
 * Passing `'v5'` breaks `turnDispatchReconciler` `container_running` matching and
 * dual-slot cutover survivability checks (OCV5-1019).
 */
export function assertValidDispatchRuntimeKind(
  runtimeKind: string | null | undefined,
): DispatchRuntimeKind | null {
  if (runtimeKind === undefined || runtimeKind === null) return null
  if (runtimeKind === 'docker' || runtimeKind === 'desktop') return runtimeKind
  throw new Error(
    `[turnDispatchStore] invalid runtimeKind "${runtimeKind}" (expected "docker" or "desktop"; do not pass runtime_channel)`,
  )
}
export type DispatchOutcome =
  | 'completed'
  | 'interrupted'
  | 'crashed'
  | 'executed_error'
  | 'not_accepted'

export interface TurnDispatchRow {
  traceId: string | null
  dispatchId: string
  userId: bigint
  sessionId: string
  clientMessageId: string
  agentId: string
  model: string | null
  requestHash: string
  billingRequestId: string
  attemptNo: number
  status: DispatchStatus
  outcome: DispatchOutcome | null
  failureCode: string | null
  conflictReason: string | null
  resolution: string | null
  resolvedAt: Date | null
  clientNotified: boolean
  ownerId: string | null
  leaseEpoch: number
  leaseUntil: Date | null
  anchorSeq: bigint | null
  admittedAt: Date
  acceptedAt: Date | null
  terminalAt: Date | null
  lastAttemptAt: Date | null
  visibleHead?: unknown | null
  visibleAt?: number | null
  producerFencedAt?: Date | null
  shutdownCtx?: unknown | null
  agentContainerId?: number | null
  runtimeKind?: string | null
}

export interface RawDispatchRow {
  trace_id: string | null
  dispatch_id: string
  user_id: string
  session_id: string
  client_message_id: string
  agent_id: string
  model: string | null
  request_hash: string
  billing_request_id: string
  attempt_no: number
  status: DispatchStatus
  outcome: DispatchOutcome | null
  failure_code: string | null
  conflict_reason: string | null
  resolution: string | null
  resolved_at: Date | null
  client_notified: boolean
  owner_id: string | null
  lease_epoch: string
  lease_until: Date | null
  anchor_seq: string | null
  admitted_at: Date
  accepted_at: Date | null
  terminal_at: Date | null
  last_attempt_at: Date | null
  visible_head: unknown | null
  visible_at: string | null
  producer_fenced_at: Date | null
  shutdown_ctx: unknown | null
  agent_container_id: string | null
  runtime_kind: string | null
}

export function mapRow(r: RawDispatchRow): TurnDispatchRow {
  return {
    traceId: r.trace_id ?? null,
    dispatchId: r.dispatch_id,
    userId: BigInt(r.user_id),
    sessionId: r.session_id,
    clientMessageId: r.client_message_id,
    agentId: r.agent_id,
    model: r.model,
    requestHash: r.request_hash,
    billingRequestId: r.billing_request_id,
    attemptNo: r.attempt_no,
    status: r.status,
    outcome: r.outcome,
    failureCode: r.failure_code,
    conflictReason: r.conflict_reason,
    resolution: r.resolution,
    resolvedAt: r.resolved_at,
    clientNotified: r.client_notified,
    ownerId: r.owner_id,
    leaseEpoch: Number(r.lease_epoch),
    leaseUntil: r.lease_until,
    anchorSeq: r.anchor_seq === null ? null : BigInt(r.anchor_seq),
    admittedAt: r.admitted_at,
    acceptedAt: r.accepted_at,
    terminalAt: r.terminal_at,
    lastAttemptAt: r.last_attempt_at,
    visibleHead: r.visible_head ?? null,
    visibleAt: r.visible_at === null || r.visible_at === undefined ? null : Number(r.visible_at),
    producerFencedAt: r.producer_fenced_at ?? null,
    shutdownCtx: r.shutdown_ctx ?? null,
    agentContainerId:
      r.agent_container_id === null || r.agent_container_id === undefined
        ? null
        : Number(r.agent_container_id),
    runtimeKind: r.runtime_kind ?? null,
  }
}

export interface AdmitDispatchInput {
  /** 新行才用的 dispatch_id(fresh uuid)。 */
  dispatchId: string
  userId: bigint
  sessionId: string
  clientMessageId: string
  agentId: string
  model: string | null
  /** sha256(text + sorted media refs)。 */
  requestHash: string
  /** 新行才铸的稳定 billing request id(接管复用旧值,永不重铸)。 */
  billingRequestId: string
  /** 本 bridge 连接 id(lease owner)。 */
  ownerId: string
  /** 受理事务内该 user 行的 _seq(projection 排序键)。 */
  anchorSeq: bigint | null
  leaseTtlMs?: number
  now?: number
  agentContainerId?: number | null
  runtimeKind?: string | null
  /** Master canonical traceId of this frame. Written on insert; a takeover moves the row to
   *  the new owner's trace (that attempt's egress traffic carries it). */
  traceId?: string | null
}

/**
 * 受理结果 kind(RFC §2.1)。bridge 按 kind 决定帧响应,只有 'admitted' 才继续开 IIFE。
 * 'admitted' 覆盖两种:全新受理 与 lease 过期后同 attempt 接管(billingRequestId 复用旧值)。
 */
export type AdmitDispatchResult =
  | { kind: 'admitted'; dispatch: TurnDispatchRow; takeover: boolean }
  | { kind: 'already_owned'; dispatch: TurnDispatchRow }
  | { kind: 'in_flight'; dispatch: TurnDispatchRow }
  | { kind: 'deduplicated'; dispatch: TurnDispatchRow }
  | { kind: 'previously_failed'; dispatch: TurnDispatchRow }
  | { kind: 'manual_hold'; dispatch: TurnDispatchRow }
  | { kind: 'immutable_conflict'; dispatch: TurnDispatchRow }
  | { kind: 'retiring_container'; containerId: number }

export type LockedContainerForDispatch =
  | { kind: 'ready'; id: number | null; vanishedDocker: boolean }
  | { kind: 'retiring'; containerId: number }

/**
 * 锁定并核验目标 Docker 容器行是否处于可受理 active 代际(OCV5-944):
 *   - desktop 虚拟容器绝不清空绑定 ID(避免失效 desktop 回落到同用户 Docker 容器);
 *   - docker 容器若仍 active 且 update_required=false 且未置停止围栏:持有 FOR KEY SHARE 行锁直到事务提交;
 *   - docker 容器若 active 但 update_required=true(跨 Master 持久退役代际)或处于停止围栏:拒绝受理并返回 retiring;
 *   - docker 容器若已翻为 vanished:清除残留 taint 并返回 `{ kind: 'ready', id: null, vanishedDocker: true }`。
 */
export async function lockActiveContainerForDispatch(
  client: Queryable,
  agentContainerId: number | null | undefined,
  runtimeKind: string | null | undefined,
): Promise<LockedContainerForDispatch> {
  if (agentContainerId == null || !Number.isInteger(agentContainerId) || agentContainerId <= 0) {
    return { kind: 'ready', id: agentContainerId ?? null, vanishedDocker: false }
  }
  if (runtimeKind === 'desktop') {
    return { kind: 'ready', id: agentContainerId, vanishedDocker: false }
  }
  const r = await client.query<{
    state: string
    runtime_kind: string
    update_required?: boolean
  }>(
    `SELECT state, runtime_kind, update_required FROM agent_containers
      WHERE id = $1::bigint AND runtime_kind IS NOT NULL
      FOR KEY SHARE`,
    [String(agentContainerId)],
  )
  if (r.rows.length === 0) {
    if (isContainerStopFenced(agentContainerId)) {
      return { kind: 'retiring', containerId: agentContainerId }
    }
    return { kind: 'ready', id: agentContainerId, vanishedDocker: false }
  }
  const rec = r.rows[0]!
  if (rec.runtime_kind === 'docker') {
    if (rec.state !== 'active') {
      clearContainerStopTaint(agentContainerId)
      clearContainerCrashFence(agentContainerId)
      return { kind: 'ready', id: null, vanishedDocker: true }
    }
    const updReq: unknown = rec.update_required
    if (updReq === true || updReq === 't' || isContainerStopFenced(agentContainerId)) {
      if (updReq === true || updReq === 't' || !isContainerCrashFenced(agentContainerId)) {
        markContainerStopTainted(agentContainerId)
      }
      return { kind: 'retiring', containerId: agentContainerId }
    }
  }
  return { kind: 'ready', id: agentContainerId, vanishedDocker: false }
}

export async function insertAdmittedDispatchRow(
  client: Queryable,
  input: AdmitDispatchInput,
  leaseUntil: Date,
  nowDate: Date,
  containerId: number | null,
): Promise<AdmitDispatchResult> {
  const runtimeKind = assertValidDispatchRuntimeKind(input.runtimeKind)
  const inserted = await client.query<RawDispatchRow>(
    `INSERT INTO turn_dispatches
       (dispatch_id, user_id, session_id, client_message_id, agent_id, model,
        request_hash, billing_request_id, attempt_no, status,
        owner_id, lease_epoch, lease_until, anchor_seq, admitted_at, last_attempt_at,
        agent_container_id, runtime_kind, trace_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,'admitted',$9,1,$10,$11,$12,$12,$13,$14,$15)
     RETURNING
       dispatch_id, user_id, session_id, client_message_id, agent_id, model,
       request_hash, billing_request_id, attempt_no, status, outcome, failure_code,
       conflict_reason, resolution, resolved_at, client_notified, owner_id,
       lease_epoch, lease_until, anchor_seq, admitted_at, accepted_at, terminal_at,
       last_attempt_at, visible_head, visible_at, producer_fenced_at, shutdown_ctx,
       agent_container_id, runtime_kind, trace_id`,
    [
      input.dispatchId,
      input.userId.toString(),
      input.sessionId,
      input.clientMessageId,
      input.agentId,
      input.model,
      input.requestHash,
      input.billingRequestId,
      input.ownerId,
      leaseUntil,
      input.anchorSeq === null ? null : input.anchorSeq.toString(),
      nowDate,
      containerId,
      runtimeKind,
      input.traceId ?? null,
    ],
  )
  return { kind: 'admitted', dispatch: mapRow(inserted.rows[0]!), takeover: false }
}

export async function takeoverExpiredDispatchRow(
  client: Queryable,
  row: TurnDispatchRow,
  input: AdmitDispatchInput,
  leaseUntil: Date,
  nowDate: Date,
  checkedContainer: { kind: 'ready'; id: number | null; vanishedDocker: boolean },
): Promise<AdmitDispatchResult> {
  const runtimeKind = assertValidDispatchRuntimeKind(input.runtimeKind)
  const effectiveKind = runtimeKind ?? row.runtimeKind
  const priorCheck =
    effectiveKind !== 'desktop' &&
    row.agentContainerId != null &&
    row.agentContainerId !== input.agentContainerId
      ? await lockActiveContainerForDispatch(client, row.agentContainerId, effectiveKind)
      : checkedContainer
  if (priorCheck.kind === 'retiring') {
    if (checkedContainer.id == null || checkedContainer.id === priorCheck.containerId) {
      return { kind: 'retiring_container', containerId: priorCheck.containerId }
    }
  }
  const clearVanishedPrior =
    effectiveKind !== 'desktop' &&
    (checkedContainer.vanishedDocker ||
      (priorCheck.kind === 'ready' ? priorCheck.vanishedDocker : true))
  const sql = clearVanishedPrior
    ? `UPDATE turn_dispatches
          SET owner_id = $2, lease_epoch = lease_epoch + 1, lease_until = $3,
              last_attempt_at = $4, trace_id = COALESCE($6, trace_id),
              agent_container_id = $7,
              runtime_kind = COALESCE($8, runtime_kind)
        WHERE dispatch_id = $1 AND lease_epoch = $5 AND status = 'admitted'
        RETURNING
          dispatch_id, user_id, session_id, client_message_id, agent_id, model,
          request_hash, billing_request_id, attempt_no, status, outcome, failure_code,
          conflict_reason, resolution, resolved_at, client_notified, owner_id,
          lease_epoch, lease_until, anchor_seq, admitted_at, accepted_at, terminal_at,
          last_attempt_at, visible_head, visible_at, producer_fenced_at, shutdown_ctx,
          agent_container_id, runtime_kind, trace_id`
    : `UPDATE turn_dispatches
          SET owner_id = $2, lease_epoch = lease_epoch + 1, lease_until = $3,
              last_attempt_at = $4, trace_id = COALESCE($6, trace_id),
              agent_container_id = COALESCE($7, agent_container_id),
              runtime_kind = COALESCE($8, runtime_kind)
        WHERE dispatch_id = $1 AND lease_epoch = $5 AND status = 'admitted'
        RETURNING
          dispatch_id, user_id, session_id, client_message_id, agent_id, model,
          request_hash, billing_request_id, attempt_no, status, outcome, failure_code,
          conflict_reason, resolution, resolved_at, client_notified, owner_id,
          lease_epoch, lease_until, anchor_seq, admitted_at, accepted_at, terminal_at,
          last_attempt_at, visible_head, visible_at, producer_fenced_at, shutdown_ctx,
          agent_container_id, runtime_kind, trace_id`
  const taken = await client.query<RawDispatchRow>(sql, [
    row.dispatchId,
    input.ownerId,
    leaseUntil,
    nowDate,
    String(row.leaseEpoch),
    input.traceId ?? null,
    checkedContainer.id,
    input.runtimeKind ?? null,
  ])
  if (taken.rows.length === 0) {
    const reread = await client.query<RawDispatchRow>(
      `SELECT
         dispatch_id, user_id, session_id, client_message_id, agent_id, model,
         request_hash, billing_request_id, attempt_no, status, outcome, failure_code,
         conflict_reason, resolution, resolved_at, client_notified, owner_id,
         lease_epoch, lease_until, anchor_seq, admitted_at, accepted_at, terminal_at,
         last_attempt_at, visible_head, visible_at, producer_fenced_at, shutdown_ctx,
         agent_container_id, runtime_kind, trace_id
        FROM turn_dispatches
       WHERE dispatch_id = $1`,
      [row.dispatchId],
    )
    return {
      kind: 'already_owned',
      dispatch: reread.rows.length === 0 ? row : mapRow(reread.rows[0]!),
    }
  }
  return { kind: 'admitted', dispatch: mapRow(taken.rows[0]!), takeover: true }
}

/** jsonb keys — same names as request_finalize_journal.ctx so operators grep one string. */
export const DISPATCH_SHUTDOWN_EXITED_AT_KEY = 'gatewayExitedAt'
export const DISPATCH_SHUTDOWN_EXIT_REASON_KEY = 'gatewayExitReason'

export function dispatchHasShutdownEvidence(row: Pick<TurnDispatchRow, 'shutdownCtx'>): boolean {
  const ctx = row.shutdownCtx
  if (!ctx || typeof ctx !== 'object') return false
  const v = (ctx as Record<string, unknown>)[DISPATCH_SHUTDOWN_EXITED_AT_KEY]
  return typeof v === 'string' && v.length > 0
}

/** 容器证明 turn 仍在飞时清掉停机证据,避免下一 tick 误收口。 */
export async function clearDispatchShutdownEvidence(q: Queryable, dispatchId: string): Promise<number> {
  if (!dispatchId) return 0
  const res = await q.query(
    `UPDATE turn_dispatches
        SET shutdown_ctx = CASE WHEN shutdown_ctx IS NULL THEN NULL ELSE shutdown_ctx - $2::text - $3::text END
      WHERE dispatch_id = $1::uuid AND shutdown_ctx IS NOT NULL AND (shutdown_ctx ? $2 OR shutdown_ctx ? $3)`,
    [dispatchId, DISPATCH_SHUTDOWN_EXITED_AT_KEY, DISPATCH_SHUTDOWN_EXIT_REASON_KEY],
  )
  return res.rowCount ?? 0
}

export async function backfillDispatchTraceId(q: Queryable, input: { dispatchId: string; traceId: string }): Promise<boolean> {
  const res = await q.query(`UPDATE turn_dispatches SET trace_id = $2 WHERE dispatch_id = $1 AND trace_id IS NULL`, [input.dispatchId, input.traceId])
  return (res.rowCount ?? 0) === 1
}

export async function getDispatchByBillingRequestId(
  q: Queryable,
  billingRequestId: string,
): Promise<(Pick<TurnDispatchRow, 'dispatchId' | 'attemptNo' | 'sessionId'> & { traceId: string | null }) | null> {
  const res = await q.query<{ dispatch_id: string; attempt_no: number; session_id: string; trace_id: string | null }>(
    `SELECT dispatch_id, attempt_no, session_id, trace_id FROM turn_dispatches WHERE billing_request_id = $1`,
    [billingRequestId],
  )
  const r = res.rows[0]
  return r ? { dispatchId: r.dispatch_id, attemptNo: r.attempt_no, sessionId: r.session_id, traceId: r.trace_id } : null
}

export async function markClientNotified(q: Queryable, dispatchId: string): Promise<boolean> {
  const res = await q.query(`UPDATE turn_dispatches SET client_notified = TRUE WHERE dispatch_id = $1`, [dispatchId])
  return (res.rowCount ?? 0) === 1
}

/** Link recovery reads dispatch ownership and the session tombstone in one PG snapshot. */
export type LinkCarrier = { uid: string; containerId: number }
export type LinkDispatch = {
  sessionId: string; clientMessageId: string; agentId: string
  dispatchId: string; attemptNo: number; leaseEpoch: number
}
export type ContainerLinkControlTarget = { control_id: string; container_id: number }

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
