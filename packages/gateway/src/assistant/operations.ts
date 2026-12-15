import { createHash, randomUUID } from 'node:crypto'
import type { AssistantDispatchRequest, AssistantDispatchResponse, AssistantRouteDecision } from '@openclaude/protocol'
import { isPlatformAgentId, parseDelegateModel } from '../delegateModel.js'
import { type AssistantCallbackInbox, type Operation, OperationConflict } from './callbackInbox.js'

export class AssistantError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

function canonicalNumericUid(id: string | undefined): string | null {
  if (!id) return null
  const m = /^(?:c:)?(\d+)$/.exec(id.trim())
  return m ? m[1] : null
}

/**
 * Container-hosted V5 gateways resolve HTTP bridge callers to bare numeric UIDs (e.g. "2506"),
 * while WS turns, DelegateJobStore, and DelegateInflightSurface stamp commercial "c:2506".
 * Equate exact numeric UIDs with their "c:" commercial alias while keeping strict isolation
 * across distinct users and non-numeric identities.
 */
export function sameAssistantUserId(
  a: string | undefined,
  b: string | undefined,
  containerUid?: string,
): boolean {
  if (!a || !b) return false
  if (a === b) return true
  if (containerUid) {
    const normA = a === 'default' ? containerUid : a
    const normB = b === 'default' ? containerUid : b
    if (normA === normB) return true
    const cna = canonicalNumericUid(normA)
    if (cna !== null && cna === canonicalNumericUid(normB)) return true
  }
  const ca = canonicalNumericUid(a)
  return ca !== null && ca === canonicalNumericUid(b)
}

export function assistantUserIdCandidates(userId: string, containerUid?: string): string[] {
  const num = canonicalNumericUid(userId)
  const base = !num
    ? [userId]
    : userId === `c:${num}`
      ? [`c:${num}`, num]
      : [userId, `c:${num}`]
  if (containerUid && sameAssistantUserId(userId, containerUid) && !base.includes('default')) {
    return [...base, 'default']
  }
  return base
}
export type Body = Record<string, unknown>
export function field(body: Body, key: string, max = 128) {
  const raw = body[key]
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !raw.trim() || raw.length > max || raw.includes('\0'))
    throw new AssistantError(400, `INVALID_${key}`)
  return raw.trim()
}
function pick<T extends string>(body: Body, key: string, allowed: readonly T[]) {
  const value = field(body, key)
  if (!value) return
  const found = allowed.find(v => v === value)
  if (!found) throw new AssistantError(400, `INVALID_${key}`)
  return found
}

export function dispatchInput(body: Body, parentSessionKey: string): AssistantDispatchRequest {
  const goal = field(body, 'goal', 64000)
  if (!goal) throw new AssistantError(400, 'GOAL_REQUIRED')
  const targetAgentId = field(body, 'targetAgentId')
  const model = field(body, 'model')
  if (targetAgentId && !isPlatformAgentId(targetAgentId)) throw new AssistantError(400, 'INVALID_AGENT')
  if (!parseDelegateModel(model).ok) throw new AssistantError(400, 'INVALID_MODEL')
  const confirmedRaw = body.confirmed
  if (confirmedRaw !== undefined && typeof confirmedRaw !== 'boolean') {
    throw new AssistantError(400, 'INVALID_confirmed')
  }
  return {
    goal, parentSessionKey, operationId: field(body, 'operationId') ?? randomUUID(),
    context: field(body, 'context', 64000), targetAgentId, model,
    effort: pick(body, 'effort', ['low','medium','high','xhigh'] as const),
    execMode: pick(body, 'execMode', ['single_worker','swarm_parallel','roundtable_debate'] as const),
    notifyPolicy: pick(body, 'notifyPolicy', ['immediate','quiet_pill','digest'] as const),
    ...(confirmedRaw === true ? { confirmed: true } : {}),
  }
}

type Receipt = Pick<Operation, 'agentId' | 'jobId' | 'sessionKey' | 'status' | 'routeDecision'>
export type OperationStartOutcome = Receipt | { readonly shortCircuit: AssistantDispatchResponse }

export type DelegateInput = {
  goal: string; context?: string; parentSessionKey: string; targetAgentId: string
  model?: string; modelExplicit?: boolean; effort: AssistantRouteDecision['recommendedEffort']
  execMode: AssistantRouteDecision['execMode']
  async: true; callbackOnComplete: 'origin-inject'; idempotencyKey: string
}

function response(operation: Operation, reused: boolean): AssistantDispatchResponse {
  const { operationId, jobId, agentId, status, sessionKey, routeDecision } = operation
  return {
    ok: true, operationId, jobId, agentId, status, sessionKey, reused,
    ...(routeDecision?.execMode ? { execMode: routeDecision.execMode } : {}),
    routeDecision,
    message: jobId.startsWith('as-') ? '消息已送达目标会话，不代表任务已完成。'
      : reused ? '已受理，复用原任务。' : '已交给后台处理。',
  }
}

type RunResult =
  | { kind: 'operation'; operation: Operation }
  | { kind: 'short_circuit'; response: AssistantDispatchResponse }

// Match only the in-process loopback dispatch, never an unrelated delegate that happens
// to use the same operationId. The caller binding is private to one Gateway instance.
type PendingReceipt = {
  parentSessionKey: string
  goal: string
  fallbackGoal?: string
  decision: AssistantRouteDecision
  bind(receipt: Receipt): Operation
}
const accepting = new WeakMap<object, Map<string, PendingReceipt>>()

export function recordAssistantAcceptance(host: object, input: {
  idempotencyKey?: string; parentSessionKey?: string; targetAgentId: string; goal: string; sessionKey?: string
}, jobId: string) {
  if (!input.idempotencyKey) return
  const pending = accepting.get(host)?.get(input.idempotencyKey)
  const goalMatches =
    pending !== undefined &&
    (pending.goal === input.goal ||
      (pending.fallbackGoal !== undefined && pending.fallbackGoal === input.goal))
  if (!pending || pending.parentSessionKey !== input.parentSessionKey || !goalMatches ||
      pending.decision.targetAgentId !== input.targetAgentId) return
  pending.bind({ jobId, agentId: input.targetAgentId, sessionKey: input.sessionKey,
    status: 'running', routeDecision: pending.decision })
}

// SQLite is authoritative across processes. In-process races share the same receipt, not just
// a best-effort cache. Never redispatch an ambiguous (e.g. connection lost after accept) receipt.
export class AssistantOperations {
  private readonly active = new Map<string, Promise<RunResult>>()
  private readonly pending = new Map<string, PendingReceipt>()
  constructor(private readonly inbox: AssistantCallbackInbox, host?: object) {
    if (host) accepting.set(host, this.pending)
  }

  isActive(operationId: string) { return this.active.has(operationId) }

  expectDelegate(
    operationId: string,
    parentSessionKey: string,
    goal: string,
    decision: AssistantRouteDecision,
    fallbackGoal?: string,
  ) {
    const reserved = this.inbox.getOperation(operationId)
    if (!reserved || reserved.jobId || !this.active.has(operationId)) throw new OperationConflict()
    this.pending.set(operationId, { parentSessionKey, goal, fallbackGoal, decision,
      bind: receipt => this.inbox.bindOperation({ ...reserved, ...receipt }) })
  }

  async run(
    userId: string,
    operationId: string,
    normalized: unknown,
    start: () => Promise<OperationStartOutcome>,
    request?: AssistantDispatchRequest,
  ): Promise<AssistantDispatchResponse> {
    const requestHash = createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
    const key = { operationId, userId, requestHash }
    const { operation, reused } = this.inbox.upsertOperation({
      ...key, status: 'queued', jobId: '', agentId: '', ...(request ? { request } : {}),
    })
    if (reused) {
      if (operation.jobId) return response(operation, true)
      const inProgress = this.active.get(operationId)
      if (!inProgress) throw new AssistantError(409, 'ASSISTANT_OPERATION_PENDING')
      const outcome = await inProgress
      return outcome.kind === 'short_circuit' ? outcome.response : response(outcome.operation, true)
    }
    const pending: Promise<RunResult> = Promise.resolve().then(start).then(receipt => {
      if ('shortCircuit' in receipt) {
        this.inbox.releaseRejected(key)
        return { kind: 'short_circuit' as const, response: receipt.shortCircuit }
      }
      if (!receipt.jobId) throw new OperationConflict()
      const early = this.inbox.getOperation(operationId)
      if (early?.jobId === receipt.jobId) return { kind: 'operation' as const, operation: early }
      return { kind: 'operation' as const, operation: this.inbox.bindOperation({ ...key, ...receipt }) }
    })
    this.active.set(operationId, pending)
    try {
      const outcome = await pending
      return outcome.kind === 'short_circuit' ? outcome.response : response(outcome.operation, false)
    } catch (error) {
      const accepted = this.inbox.getOperation(operationId)
      if (accepted?.jobId) return response(accepted, false)
      if (error instanceof AssistantError && error.status < 500) this.inbox.releaseRejected(key)
      throw error
    } finally {
      this.pending.delete(operationId)
      this.active.delete(operationId)
    }
  }
}
