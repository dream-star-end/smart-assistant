import { createHash, randomUUID } from 'node:crypto'
import type { AssistantDispatchRequest, AssistantDispatchResponse, AssistantRouteDecision } from '@openclaude/protocol'
import { isPlatformAgentId, parseDelegateModel } from '../delegateModel.js'
import { type AssistantCallbackInbox, type Operation, OperationConflict } from './callbackInbox.js'

export class AssistantError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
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
  return {
    goal, parentSessionKey, operationId: field(body, 'operationId') ?? randomUUID(),
    context: field(body, 'context', 64000), targetAgentId, model,
    effort: pick(body, 'effort', ['low','medium','high','xhigh'] as const),
    execMode: pick(body, 'execMode', ['single_worker','swarm_parallel','roundtable_debate'] as const),
    notifyPolicy: pick(body, 'notifyPolicy', ['immediate','quiet_pill','digest'] as const),
  }
}

type Receipt = Pick<Operation, 'agentId' | 'jobId' | 'sessionKey' | 'status' | 'routeDecision'>
export type DelegateInput = {
  goal: string; context?: string; parentSessionKey: string; targetAgentId: string
  model?: string; effort: AssistantRouteDecision['recommendedEffort']; execMode: AssistantRouteDecision['execMode']
  async: true; callbackOnComplete: 'origin-inject'; idempotencyKey: string
}

function response(operation: Operation, reused: boolean): AssistantDispatchResponse {
  const { operationId, jobId, agentId, status, sessionKey, routeDecision } = operation
  return { ok: true, operationId, jobId, agentId, status, sessionKey, reused, routeDecision,
    message: reused ? '已受理，复用原任务。' : '已交给后台处理。' }
}

// Match only the in-process loopback dispatch, never an unrelated delegate that happens
// to use the same operationId. The caller binding is private to one Gateway instance.
type PendingReceipt = {
  parentSessionKey: string
  goal: string
  decision: AssistantRouteDecision
  bind(receipt: Receipt): Operation
}
const accepting = new WeakMap<object, Map<string, PendingReceipt>>()

export function recordAssistantAcceptance(host: object, input: {
  idempotencyKey?: string; parentSessionKey?: string; targetAgentId: string; goal: string; sessionKey?: string
}, jobId: string) {
  if (!input.idempotencyKey) return
  const pending = accepting.get(host)?.get(input.idempotencyKey)
  if (!pending || pending.parentSessionKey !== input.parentSessionKey || pending.goal !== input.goal ||
      pending.decision.targetAgentId !== input.targetAgentId) return
  pending.bind({ jobId, agentId: input.targetAgentId, sessionKey: input.sessionKey,
    status: 'running', routeDecision: pending.decision })
}

// SQLite is authoritative across processes. In-process races share the same receipt, not just
// a best-effort cache. Never redispatch an ambiguous (e.g. connection lost after accept) receipt.
export class AssistantOperations {
  private readonly active = new Map<string, Promise<Operation>>()
  private readonly pending = new Map<string, PendingReceipt>()
  constructor(private readonly inbox: AssistantCallbackInbox, host?: object) {
    if (host) accepting.set(host, this.pending)
  }

  expectDelegate(operationId: string, parentSessionKey: string, goal: string, decision: AssistantRouteDecision) {
    const reserved = this.inbox.getOperation(operationId)
    if (!reserved || reserved.jobId || !this.active.has(operationId)) throw new OperationConflict()
    this.pending.set(operationId, { parentSessionKey, goal, decision,
      bind: receipt => this.inbox.bindOperation({ ...reserved, ...receipt }) })
  }

  async run(userId: string, operationId: string, normalized: unknown, start: () => Promise<Receipt>) {
    const requestHash = createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
    const key = { operationId, userId, requestHash }
    const { operation, reused } = this.inbox.upsertOperation({
      ...key, status: 'queued', jobId: '', agentId: '',
    })
    if (reused) {
      if (operation.jobId) return response(operation, true)
      const inProgress = this.active.get(operationId)
      if (!inProgress) throw new AssistantError(409, 'ASSISTANT_OPERATION_PENDING')
      return response(await inProgress, true)
    }
    const pending = Promise.resolve().then(start).then(receipt => {
      if (!receipt.jobId) throw new OperationConflict()
      const early = this.inbox.getOperation(operationId)
      if (early?.jobId === receipt.jobId) return early
      return this.inbox.bindOperation({ ...key, ...receipt })
    })
    this.active.set(operationId, pending)
    try {
      return response(await pending, false)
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
