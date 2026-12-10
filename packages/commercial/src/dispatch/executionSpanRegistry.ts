/**
 * Zero-DDL Master ExecutionSpan Dispatch Registry & Row Classifier (OCV5-1185 P1-1A).
 *
 * Persists structured `ExecutionSpanDescriptor` metadata inside `turn_dispatches.shutdown_ctx`
 * (`shutdown_ctx->'executionSpan'`) without adding any `.sql` DDL migration, and resolves
 * `ExecutionSpan` uniformly across structured rows and legacy prefix-encoded rows.
 *
 * Layer: dispatch (L3).
 */
import { createHash } from 'node:crypto'
import {
  EXECUTION_SPAN_SHUTDOWN_CTX_KEY,
  type ExecutionSpanDescriptor,
  type ResolveExecutionSpanInput,
  type ResolvedExecutionSpan,
  embedExecutionSpanInShutdownCtx,
  extractExecutionSpanFromShutdownCtx,
  hasExtendableHeadlessLease,
  isHeadlessExecutionSpan,
  normalizeSlotGroupId,
  resolveExecutionSpan,
  shouldAutoPromoteHeadlessDispatch,
} from '@openclaude/protocol/collaboration'
import type { Queryable } from './turnDispatchAdmitHelpers.js'

export {
  EXECUTION_SPAN_SHUTDOWN_CTX_KEY,
  embedExecutionSpanInShutdownCtx,
  extractExecutionSpanFromShutdownCtx,
  hasExtendableHeadlessLease,
  isHeadlessExecutionSpan,
  normalizeSlotGroupId,
  resolveExecutionSpan,
  shouldAutoPromoteHeadlessDispatch,
  type ExecutionSpanDescriptor,
  type ResolveExecutionSpanInput,
  type ResolvedExecutionSpan,
}

export interface DispatchSpanRowLike {
  readonly dispatchId?: string | null
  readonly dispatch_id?: string | null
  readonly sessionId?: string | null
  readonly session_id?: string | null
  readonly clientMessageId?: string | null
  readonly client_message_id?: string | null
  readonly billingRequestId?: string | null
  readonly billing_request_id?: string | null
  readonly ownerId?: string | null
  readonly owner_id?: string | null
  readonly turnKey?: string | null
  readonly turn_key?: string | null
  readonly shutdownCtx?: unknown
  readonly shutdown_ctx?: unknown
}

/**
 * Derives the canonical `sg-<16hex>` remote-pool slot group identifier from `(uid, sessionKey)`,
 * or preserves an already-normalized `sg-...` identifier verbatim without double-hashing.
 */
export function deriveRemoteSlotGroupId(
  uid: number | string | bigint,
  slotGroupSessionKeyOrId: string,
): string {
  const explicit = normalizeSlotGroupId(slotGroupSessionKeyOrId)
  if (explicit) return explicit
  const digest = createHash('sha256')
    .update(`remote-slot-group:v1:${String(uid)}:${slotGroupSessionKeyOrId.trim()}`)
    .digest('hex')
    .slice(0, 16)
  return `sg-${digest}`
}

export function resolveDispatchRowExecutionSpan(
  row: DispatchSpanRowLike,
  extra?: Partial<ResolveExecutionSpanInput>,
): ResolvedExecutionSpan {
  const dispatchId = row.dispatchId ?? row.dispatch_id ?? null
  const sessionId = row.sessionId ?? row.session_id ?? null
  const clientMessageId = row.clientMessageId ?? row.client_message_id ?? null
  const billingRequestId = row.billingRequestId ?? row.billing_request_id ?? null
  const ownerId = row.ownerId ?? row.owner_id ?? null
  const turnKey = row.turnKey ?? row.turn_key ?? null
  const shutdownCtx = row.shutdownCtx !== undefined ? row.shutdownCtx : row.shutdown_ctx

  return resolveExecutionSpan({
    ...extra,
    dispatchId: extra?.dispatchId ?? dispatchId,
    sessionId: extra?.sessionId ?? sessionId,
    clientMessageId: extra?.clientMessageId ?? clientMessageId,
    billingRequestId: extra?.billingRequestId ?? billingRequestId,
    ownerId: extra?.ownerId ?? ownerId,
    turnKey: extra?.turnKey ?? turnKey,
    shutdownCtx: extra?.shutdownCtx !== undefined ? extra.shutdownCtx : shutdownCtx,
  })
}

/**
 * Zero-DDL stamp of `ExecutionSpanDescriptor` into `turn_dispatches.shutdown_ctx`.
 * Uses `COALESCE(shutdown_ctx, '{}'::jsonb) || jsonb_build_object('executionSpan', $2::jsonb)`
 * so graceful shutdown markers (`gatewayExitedAt`, `gatewayExitReason`) and `clearDispatchShutdownEvidence`
 * (`shutdown_ctx - 'gatewayExitedAt' - 'gatewayExitReason'`) coexist losslessly.
 */
export async function stampDispatchExecutionSpan(
  q: Queryable,
  dispatchId: string,
  span: ExecutionSpanDescriptor,
): Promise<boolean> {
  if (!dispatchId) return false
  const payload = embedExecutionSpanInShutdownCtx(null, span)[EXECUTION_SPAN_SHUTDOWN_CTX_KEY]
  const res = await q.query(
    `/* execution-span:stamp-dispatch */
     UPDATE turn_dispatches
        SET shutdown_ctx = COALESCE(shutdown_ctx, '{}'::jsonb)
          || jsonb_build_object($2::text, $3::jsonb)
      WHERE dispatch_id = $1::uuid`,
    [dispatchId, EXECUTION_SPAN_SHUTDOWN_CTX_KEY, JSON.stringify(payload)],
  )
  return (res.rowCount ?? 0) > 0
}

export class ExecutionSpanRegistry {
  private readonly spansById = new Map<string, ResolvedExecutionSpan>()
  private readonly childrenByParent = new Map<string, Set<string>>()
  private readonly spansByRootTurn = new Map<string, Set<string>>()

  register(input: ExecutionSpanDescriptor | ResolveExecutionSpanInput): ResolvedExecutionSpan {
    const resolved =
      'timelineBinding' in input && 'billingScope' in input && 'leasePolicy' in input
        ? resolveExecutionSpan({ explicit: input, spanId: input.spanId })
        : resolveExecutionSpan(input)
    this.spansById.set(resolved.spanId, resolved)
    if (resolved.parentSpanId) {
      let children = this.childrenByParent.get(resolved.parentSpanId)
      if (!children) {
        children = new Set()
        this.childrenByParent.set(resolved.parentSpanId, children)
      }
      children.add(resolved.spanId)
    }
    let rootSet = this.spansByRootTurn.get(resolved.rootTurnId)
    if (!rootSet) {
      rootSet = new Set()
      this.spansByRootTurn.set(resolved.rootTurnId, rootSet)
    }
    rootSet.add(resolved.spanId)
    return resolved
  }

  get(spanId: string): ResolvedExecutionSpan | undefined {
    return this.spansById.get(spanId)
  }

  listChildren(parentSpanId: string): readonly ResolvedExecutionSpan[] {
    const ids = this.childrenByParent.get(parentSpanId)
    if (!ids) return []
    const out: ResolvedExecutionSpan[] = []
    for (const id of ids) {
      const span = this.spansById.get(id)
      if (span) out.push(span)
    }
    return out
  }

  listByRootTurn(rootTurnId: string): readonly ResolvedExecutionSpan[] {
    const ids = this.spansByRootTurn.get(rootTurnId)
    if (!ids) return []
    const out: ResolvedExecutionSpan[] = []
    for (const id of ids) {
      const span = this.spansById.get(id)
      if (span) out.push(span)
    }
    return out
  }

  remove(spanId: string): boolean {
    const existing = this.spansById.get(spanId)
    if (!existing) return false
    this.spansById.delete(spanId)
    if (existing.parentSpanId) {
      const children = this.childrenByParent.get(existing.parentSpanId)
      children?.delete(spanId)
      if (children && children.size === 0) this.childrenByParent.delete(existing.parentSpanId)
    }
    const rootSet = this.spansByRootTurn.get(existing.rootTurnId)
    rootSet?.delete(spanId)
    if (rootSet && rootSet.size === 0) this.spansByRootTurn.delete(existing.rootTurnId)
    return true
  }
}
