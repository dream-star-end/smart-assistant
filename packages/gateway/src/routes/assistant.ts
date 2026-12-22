import { availableProjects, autonomyDispatch, personalRisk, primaryKey, retryRejected } from '../assistant/autonomyDispatch.js'
import { verificationStatus } from '../assistant/autonomyAcceptance.js'
import { personalBoard } from '../assistant/officeQueue.js'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ASSISTANT_DEFAULT_MODEL_MAP,
  ASSISTANT_ORCHESTRATOR_MODE,
  ASSISTANT_PRIMARY_SESSION_PREFIX,
  type AssistantArtifactKind,
  type AssistantComplexityTier,
  type AssistantDispatchRequest,
  type AssistantDispatchResponse,
  type AssistantInflightItem,
  type AssistantInflightPushReason,
  type AssistantLearningResetResponse,
  type AssistantManagedSessionSummary,
  type AssistantMarkReadResponse,
  type AssistantPreferencesResponse,
  type AssistantPrimarySessionResponse,
  type AssistantRouteDecision,
  type AssistantWorkerRetryResponse,
  isAssistantPrimarySessionId,
  isCanonicalSessionId,
} from '@openclaude/protocol'
import {
  type ArtifactDirs,
  DEFAULT_ARTIFACT_SHELF_LIMIT,
  MAX_ARTIFACT_SHELF_LIMIT,
  isAssistantArtifactKind,
  listAssistantArtifactShelf,
  previewAssistantArtifact,
} from '../assistant/artifacts.js'
import type { AssistantCallbackDelivery } from '../assistant/callbackDelivery.js'
import { type AssistantCallbackInbox, OperationConflict } from '../assistant/callbackInbox.js'
import {
  createPendingConfirmationOutcome,
  resolvePendingConfirmation,
} from '../assistant/confirmations.js'
import { type DecisionRouter, hasExplicitWorker } from '../assistant/decisionRouter.js'
import { parsePreferencesPatch } from '../assistant/parsePreferences.js'
import { learnedPractice } from '../assistant/contextBrief.js'
import type { AssistantOffice } from '../assistant/office.js'
import { inflight } from '../assistant/inflight.js'
import { type PersonalCoordination, scopePersonalCoordination } from '../assistant/sessionCoordination.js'
import {
  AssistantError,
  type AssistantOperations,
  type Body,
  type DelegateInput,
  dispatchInput,
  field,
  sameAssistantUserId,
} from '../assistant/operations.js'
import {
  disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession,
  isAssistantOrchestratorSession,
} from '../assistant/orchestratorGuard.js'
import {
  executeWorkerSteer,
  type AssistantNativeSteerResult,
  type AssistantWorkerLiveSnapshot,
} from '../assistant/workerSteer.js'
import type { MasterChatAppsPushInput } from '../assistant/masterSessionsBridge.js'
import {
  parseAssistantSchedulePatch,
  type AssistantSchedulesPort,
} from '../assistant/schedules.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'
import { readDelegateContextHeader, verifyDelegateContextToken } from '../delegateContext.js'
import { isPlatformAgentId } from '../delegateModel.js'
import type { GatewayHttpIo } from './httpIo.js'
import type { HttpRoute, RouteMatch } from './routeTable.js'

export type OwnedSession = { sessionId: string; agentId: string }
type Receipt = Pick<AssistantDispatchResponse, 'jobId' | 'agentId' | 'sessionKey' | 'status'>
export interface AssistantRoutesIo extends GatewayHttpIo {
  office?: Pick<AssistantOffice, 'handle'>
  coordination?: PersonalCoordination
  inbox: AssistantCallbackInbox
  operations: AssistantOperations
  delivery?: AssistantCallbackDelivery
  router: Pick<DecisionRouter, 'route'> & Partial<Pick<DecisionRouter, 'resolveModelForTier'>>
  artifactDirs?: ArtifactDirs
  allowWorkspaceRootArtifacts?: (userId: string) => boolean
  warn(error: unknown): void
  owner(userId: string, id: string): Promise<OwnedSession | null>
  list(userId: string, archived: boolean, limit: number): Promise<AssistantManagedSessionSummary[]>
  peek(userId: string, id: string, limit: number): Promise<unknown[]>
  archive(userId: string, id: string, archived: boolean): Promise<void>
  create(userId: string, id: string, title: string, agentId: string): Promise<void>
  send(userId: string, target: OwnedSession, message: string, operationId: string): Promise<Receipt>
  delegate(req: IncomingMessage, input: DelegateInput): Promise<Receipt>
  workers(userId: string): Promise<{ items: AssistantInflightItem[]; degraded?: boolean }>
  cancel(userId: string, jobId: string, parentKey?: string): Promise<unknown>
  inspectWorker?(
    userId: string,
    jobId: string,
    parentKey?: string,
  ): Promise<AssistantWorkerLiveSnapshot | null>
  tryNativeSteer?(
    userId: string,
    worker: AssistantWorkerLiveSnapshot,
    message: string,
  ): Promise<AssistantNativeSteerResult | null>
  emitInflightPush?(userId: string, reason: AssistantInflightPushReason, jobId?: string): void
  resolvePlatformDecision?(
    userId: string,
    input: {
      decisionId: string
      decision: 'approve' | 'deny'
      reason: string
      idempotencyKey?: string
    },
  ): Promise<{ ok: true; source: string; status: 'approved' | 'denied' }>
  syncChatAppsPrefs?(userId: string, chatAppsSyncEnabled: boolean): void
  pushChatAppsNotification?(userId: string, input: MasterChatAppsPushInput): void
  schedules?: AssistantSchedulesPort
}

const primarySessionInFlight = new WeakMap<AssistantRoutesIo, Map<string, Promise<AssistantPrimarySessionResponse>>>()
const USER_ONLY_ACTIONS = new Set([
  'office',
  'mode',
  'updatePreferences',
  'resetLearning',
])

function key(session: OwnedSession) {
  return `agent:${session.agentId}:webchat:dm:${session.sessionId}`
}
async function owned(io: AssistantRoutesIo, userId: string, id: string) {
  if (!isCanonicalSessionId(id)) throw new AssistantError(400, 'INVALID_SESSION_ID')
  const session = await io.owner(userId, id)
  if (!session) throw new AssistantError(404, 'SESSION_NOT_FOUND')
  return session
}
function limit(url: URL, max: number, fallback = max) {
  const value = Number(url.searchParams.get('limit'))
  return Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback
}
async function bodyOf(io: AssistantRoutesIo, req: IncomingMessage): Promise<Body> {
  if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') return {}
  try {
    const data = JSON.parse((await io.readBody(req, 256 * 1024)) || '{}')
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch (error) {
    void error
    throw new AssistantError(400, 'INVALID_JSON')
  }
  throw new AssistantError(400, 'INVALID_BODY')
}

function prependContext(existing: string | undefined, directive: string): string {
  return existing ? `${directive}\n\n${existing}` : directive
}

export function stripSwarmCommandPrefix(goal: string): string {
  const stripped = goal.replace(/^\/swarm\s+/, '').trim()
  return stripped || goal
}

export function shapeDispatchForExecMode(
  goal: string,
  context: string | undefined,
  decision: AssistantRouteDecision,
): { goal: string; fallbackGoal?: string; context: string | undefined } {
  if (decision.execMode === 'swarm_parallel') {
    const isAgySwarmCapable = /^antigravity-/i.test(decision.recommendedModel ?? '')
    const hasSwarmPrefix = /^\/swarm\s+/.test(goal)
    const shapedGoal = isAgySwarmCapable && !hasSwarmPrefix ? `/swarm ${goal}` : goal
    const shapedContext = prependContext(
      context,
      '[执行模式：swarm_parallel 并行协作] 请将可独立的子任务并行拆解推进，完成后汇总为一份完整结论回报给主助理。',
    )
    const fallbackGoal = /^\/swarm\s+/.test(shapedGoal) ? stripSwarmCommandPrefix(shapedGoal) : undefined
    return {
      goal: shapedGoal,
      ...(fallbackGoal && fallbackGoal !== shapedGoal ? { fallbackGoal } : {}),
      context: shapedContext,
    }
  }
  if (decision.execMode === 'roundtable_debate') {
    const shapedContext = prependContext(
      context,
      '[执行模式：roundtable_debate 多视角交叉评审] 请从多个独立视角（如支持方、反方/风控方、落地执行方）进行充分论证与交叉质询，最后收敛出清晰的综合结论、分歧点与可执行建议并回传主助理。',
    )
    return { goal, context: shapedContext }
  }
  return { goal, context }
}

async function resolvePrimarySession(
  io: AssistantRoutesIo,
  userId: string,
): Promise<AssistantPrimarySessionResponse> {
  let inflightMap = primarySessionInFlight.get(io)
  if (!inflightMap) {
    inflightMap = new Map()
    primarySessionInFlight.set(io, inflightMap)
  }
  const pending = inflightMap.get(userId)
  if (pending) return pending

  const promise = (async (): Promise<AssistantPrimarySessionResponse> => {
    const existing = io.inbox.getPrimarySession(userId)
    if (existing) {
      const alive = await io.owner(userId, existing.sessionId)
      if (alive) {
        const sk = key(alive)
        io.inbox.setMode(userId, sk, true)
        enableAssistantOrchestratorSession(sk)
        return {
          ok: true,
          sessionId: existing.sessionId,
          agentId: alive.agentId,
          title: existing.title,
          mode: ASSISTANT_ORCHESTRATOR_MODE,
          created: false,
        }
      }
    }
    const sessionId = `${ASSISTANT_PRIMARY_SESSION_PREFIX}${randomUUID()}`
    const agentId = 'main'
    const title = '个人助理'
    await io.create(userId, sessionId, title, agentId)
    io.inbox.setPrimarySession({ userId, sessionId, agentId, title })
    const sk = key({ sessionId, agentId })
    io.inbox.setMode(userId, sk, true)
    enableAssistantOrchestratorSession(sk)
    return {
      ok: true,
      sessionId,
      agentId,
      title,
      mode: ASSISTANT_ORCHESTRATOR_MODE,
      created: true,
    }
  })()

  inflightMap.set(userId, promise)
  try {
    return await promise
  } finally {
    inflightMap.delete(userId)
  }
}

function buildPersistableRequest(input: AssistantDispatchRequest, parentKey: string): AssistantDispatchRequest {
  return {
    goal: input.goal,
    ...(input.replacesJobId ? { replacesJobId: input.replacesJobId } : {}),
    parentSessionKey: parentKey,
    ...(input.context ? { context: input.context } : {}),
    ...(input.targetAgentId ? { targetAgentId: input.targetAgentId } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.execMode ? { execMode: input.execMode } : {}),
    ...(input.notifyPolicy ? { notifyPolicy: input.notifyPolicy } : {}),
  }
}

async function executeAssistantDispatch(
  io: AssistantRoutesIo,
  req: IncomingMessage,
  userId: string,
  parentKey: string,
  input: AssistantDispatchRequest,
  opts: {
    retryWorker?: boolean
    precomputedDecision?: AssistantRouteDecision
    pushReason?: AssistantInflightPushReason
  } = {},
): Promise<AssistantDispatchResponse> {
  const operationId = input.operationId ?? randomUUID()
  const persisted = buildPersistableRequest(input, parentKey)
  // Only the claim path below can authorize a stored decision. A model flag is not consent.
  if (input.confirmed && !opts.precomputedDecision) throw new AssistantError(409, 'CONFIRMATION_REQUIRED')
  const resp = await io.operations.run(
    userId,
    operationId,
    ['dispatch', input],
    async () => {
      const prefs = io.inbox.getPreferences(userId)
      const routeInput: AssistantDispatchRequest = input.notifyPolicy
        ? input
        : { ...input, notifyPolicy: prefs.defaultNotifyPolicy }
      const now = Date.now()
      const learning = opts.precomputedDecision ? undefined : io.inbox.getLearningSummary(userId, now)
      let practice = ''
      const personal = io.coordination?.uid === userId
      if (personal && learning?.enabled) {
        try {
          practice = learnedPractice(io.inbox, userId, parentKey, input.goal.slice(0, 360), now, learning)
        } catch (error) {
          io.warn(error)
        }
      }
      const userHint = [practice, learning?.hintSummary].filter(Boolean).join(' ') || undefined
      const routed =
        opts.precomputedDecision ??
        (await io.router.route(routeInput, { userId, personal, userHint }))
      const decision = personal && !opts.precomputedDecision && personalRisk(input)
        ? { ...routed, riskAlert:true, notifyPolicy:'immediate' as const }
        : routed
      const riskOrInjection = Boolean(decision.riskAlert || decision.injectionRisk)
      const needsClarification = io.coordination && decision.routeAction === 'clarify_first' && !riskOrInjection
      const direct = personal && decision.routeAction === 'direct_reply' && !riskOrInjection &&
        !opts.retryWorker && !opts.pushReason && !opts.precomputedDecision && !hasExplicitWorker(input) &&
        decision.execMode === 'single_worker' && decision.complexityTier !== 'heavy'
      const eligible = !direct && !riskOrInjection && !needsClarification && !input.confirmed
      const policy = personal && eligible && !opts.precomputedDecision
        ? autonomyDispatch(io.inbox,userId,parentKey,operationId,input,decision,Date.now()) : undefined
      if (!opts.precomputedDecision) {
        try {
          io.inbox.recordRoutingMetric({
            userId,
            source: decision.source,
            routeAction: decision.routeAction,
            complexityTier: decision.complexityTier,
            latencyMs: decision.latencyMs,
            escalated: decision.escalatedByConfidence,
            riskAlert: riskOrInjection,
            budgetAlert: false,
          })
        } catch (err) {
          io.warn(err)
        }
      }
      if (direct) return { shortCircuit: {
        ok: true, operationId, jobId: '', agentId: '', status: 'direct_reply',
        reused: false, routeDecision: decision, message: '未创建后台任务。请根据当前材料直接回答用户。',
      } }
      // An unclear instruction is not consent and is not necessarily dangerous.
      // Do not turn a clarification request into a high-risk one-click approval.
      if (needsClarification && !input.confirmed) return { shortCircuit: {
        ok: true, operationId, jobId: '', agentId: decision.targetAgentId, status: 'needs_user',
        reused: false, routeDecision: decision, message: '请先补充目标、范围或验收标准，尚未派单。',
      } }
      if ((riskOrInjection || policy?.reason) && !input.confirmed) {
        return createPendingConfirmationOutcome(io, userId, operationId, parentKey, persisted, decision, 'risk',policy?.reason)
      }
      // Deduplicate only a byte-identical echo. Do not truncate an explicit
      // constraint or transfer the assistant's working set to specialists.
      const context = personal && input.context === input.goal ? undefined : input.context
      const shaped = shapeDispatchForExecMode(input.goal, context, decision)
      if (io.coordination) io.inbox.receipts.expectDelegate(userId, operationId, parentKey, decision)
      io.operations.expectDelegate(operationId, parentKey, shaped.goal, decision, shaped.fallbackGoal)
      const receipt = await retryRejected(io.inbox,userId,parentKey,operationId,policy?.version,() => io.delegate(req, {
        async: true,
        goal: shaped.goal,
        context: shaped.context,
        targetAgentId: decision.targetAgentId,
        parentSessionKey: parentKey,
        model: decision.recommendedModel ?? undefined,
        modelExplicit: Boolean(input.model),
        effort: decision.recommendedEffort,
        execMode: decision.execMode,
        callbackOnComplete: 'origin-inject',
        idempotencyKey: operationId,
      }))
      if (policy?.version) {
        try { io.inbox.autonomy.record(userId, `已自主派发 · ${receipt.jobId.slice(0,16)}`, Date.now()) }
        catch (error) { io.warn(error) }
      }
      return { ...receipt, routeDecision: decision }
    },
    persisted,
  )
  if (resp.jobId && resp.status !== 'needs_user' && !resp.reused) {
    io.inbox.recordMetric({ userId, event: 'dispatches', jobId: resp.jobId })
    io.emitInflightPush?.(userId, opts.pushReason ?? 'worker_started', resp.jobId)
  }
  return resp
}

async function handleRetryWorker(
  io: AssistantRoutesIo,
  req: IncomingMessage,
  userId: string,
  jobId: string,
  body: Body,
): Promise<AssistantWorkerRetryResponse> {
  if (body.escalateModel !== undefined && typeof body.escalateModel !== 'boolean') {
    throw new AssistantError(400, 'INVALID_escalateModel')
  }
  const escalateModel = body.escalateModel === true
  const op = io.inbox.byJob(jobId)
  if (!op || !sameAssistantUserId(op.userId, userId)) throw new AssistantError(404, 'JOB_NOT_FOUND')
  if (!op.request) throw new AssistantError(409, 'RETRY_REQUEST_UNAVAILABLE')
  const terminal = io.inbox.callbackForJob(userId, jobId)?.payload
  if (terminal?.unknownReceipt) throw new AssistantError(409, 'WORKER_RECEIPT_UNKNOWN')
  if (op.status !== 'failed' && op.status !== 'cancelled' && !terminal?.error && !terminal?.cancelled) {
    throw new AssistantError(409, 'WORKER_NOT_RETRYABLE')
  }
  const parentKey = op.request.parentSessionKey
  const origin = parentKey ? parseOriginWebchatSessionKey(parentKey) : null
  if (!parentKey || !origin) throw new AssistantError(409, 'PARENT_REQUIRED')
  await owned(io, userId, origin.peerId)

  const currentTier: AssistantComplexityTier = op.routeDecision?.complexityTier ?? 'standard'
  const nextTier: AssistantComplexityTier = currentTier === 'light' ? 'standard' : 'heavy'
  const escalatedModel = escalateModel
    ? (io.router.resolveModelForTier?.(nextTier) ?? ASSISTANT_DEFAULT_MODEL_MAP[nextTier])
    : op.request.model
  const escalatedEffort = escalateModel
    ? (nextTier === 'heavy' ? 'high' : 'medium')
    : op.request.effort

  const retryReq: AssistantDispatchRequest = {
    ...op.request,
    replacesJobId: undefined,
    operationId: `retry-${jobId}`,
    parentSessionKey: parentKey,
    confirmed: false,
    ...(escalatedModel ? { model: escalatedModel } : {}),
    ...(escalatedEffort ? { effort: escalatedEffort } : {}),
  }
  const dispatch = await executeAssistantDispatch(io, req, userId, parentKey, retryReq, { retryWorker: true })
  if (dispatch.reused || dispatch.status === 'needs_user') return dispatch
  const metricJobId = dispatch.jobId || jobId
  io.inbox.recordMetric({ userId, event: 'retries', jobId: metricJobId })
  if (escalateModel) {
    io.inbox.recordMetric({ userId, event: 'escalate_retry', jobId: metricJobId })
  }
  return dispatch
}


function handleMarkRead(io: AssistantRoutesIo, userId: string, body: Body): AssistantMarkReadResponse {
  const allRaw = body.all
  if (allRaw !== undefined && typeof allRaw !== 'boolean') {
    throw new AssistantError(400, 'INVALID_all')
  }
  if (allRaw === true) {
    const markedCount = io.inbox.markAllRead(userId)
    io.emitInflightPush?.(userId, 'mark_read')
    return { ok: true, markedCount }
  }
  const jobId = field(body, 'jobId')
  if (!jobId) throw new AssistantError(400, 'JOB_ID_OR_ALL_REQUIRED')
  const markedCount = io.inbox.markRead(userId, jobId)
  io.emitInflightPush?.(userId, 'mark_read', jobId)
  return { ok: true, markedCount }
}

async function listManagedSessions(io: AssistantRoutesIo, userId: string, url: URL) {
  const includeArchived = url.searchParams.get('includeArchived') === 'true'
  return { ok: true, sessions: await io.list(userId, includeArchived, limit(url, 50)) }
}

async function handleSessionAction(
  action: string,
  io: AssistantRoutesIo,
  userId: string,
  url: URL,
  id: string,
  body: Body,
  parent: OwnedSession | null,
  personalCoordination = false,
) {
  const target = await owned(io, userId, id)
  if (action === 'peek') {
    const n = limit(url, personalCoordination ? 10 : 5, 5)
    const messages = (await io.peek(userId, id, n))
      .filter((value): value is {
        role: 'user' | 'assistant' | 'system'
        text?: string
        content?: string
        ts?: number
        coordinationDelivery?: unknown
        _hiddenRuntimeEvent?: unknown
      } => {
        if (!value || typeof value !== 'object') return false
        const m = value as { role?: unknown; _hiddenRuntimeEvent?: unknown }
        if (m._hiddenRuntimeEvent === true) return false
        return m.role === 'user' || m.role === 'assistant' || m.role === 'system'
      })
      .slice(-n)
      .map(m => {
        const text = m.text ?? m.content
        const delivery = personalCoordination && m.role === 'user' ? m.coordinationDelivery : undefined
        return {
          role: m.role,
          text: typeof text === 'string' ? text.slice(0, 240) : '',
          ts: typeof m.ts === 'number' ? m.ts : undefined,
          ...(typeof delivery === 'string' &&
            ['completed', 'failed', 'interrupted', 'not_accepted', 'pending', 'unknown'].includes(delivery)
            ? { coordinationDelivery: delivery } : {}),
        }
      })
    return { ok: true, sessionId: id, messages }
  }
  if (action === 'send') {
    if (!parent) throw new AssistantError(403, 'PARENT_REQUIRED')
    const message = field(body, 'message', 64000)
    if (!message) throw new AssistantError(400, 'MESSAGE_REQUIRED')
    const operationId = field(body, 'operationId') ?? randomUUID()
    const receipt = await io.operations.run(
      userId,
      operationId,
      ['send', key(parent), id, message, field(body, 'notifyPolicy')],
      () => {
        if (io.coordination) io.inbox.receipts.expectSend(userId, operationId, target)
        return io.send(userId, target, message, operationId)
      },
    )
    // The durable operation tracks injection only. Project after idempotency replay so old
    // receipts are also safe, without leaving synthetic workers in the active operations set.
    if (!personalCoordination || receipt.status !== 'completed') return receipt
    return {
      ...receipt, status: 'submitted' as const,
      message: '仅确认已提交，不代表目标回合已执行或完成。请在原会话摘要中核对 coordinationDelivery。',
    }
  }
  if (action === 'archive') {
    if (isAssistantPrimarySessionId(id)) {
      throw new AssistantError(403, 'PRIMARY_SESSION_PROTECTED')
    }
    const archived = body.archived ?? true
    if (typeof archived !== 'boolean') throw new AssistantError(400, 'INVALID_ARCHIVE_FLAG')
    await io.archive(userId, id, archived)
    return { ok: true, sessionId: id, archived }
  }
  if (action !== 'mode' || typeof body.enabled !== 'boolean') throw new AssistantError(400, 'INVALID_MODE')
  io.inbox.setMode(userId, key(target), body.enabled)
  if (body.enabled) enableAssistantOrchestratorSession(key(target))
  else disableAssistantOrchestratorSession(key(target))
  return { ok: true, sessionId: id, enabled: body.enabled, mode: body.enabled ? ASSISTANT_ORCHESTRATOR_MODE : 'normal' }
}

async function handleSimpleAction(
  action: string,
  io: AssistantRoutesIo,
  req: IncomingMessage,
  userId: string,
  url: URL,
  id: string,
  body: Body,
  parent: OwnedSession | null,
  signed: ReturnType<typeof verifyDelegateContextToken>,
) {
  if (action === 'primarySession') return resolvePrimarySession(io, userId)
  if (action === 'markRead') return handleMarkRead(io, userId, body)
  if (action === 'inflight') return inflight(io, userId, url)
  if (action === 'cancel') {
    const cancelled = await io.cancel(userId, id, parent ? key(parent) : undefined)
    io.emitInflightPush?.(userId, 'worker_cancelled', id)
    return cancelled
  }
  if (action === 'retry') return handleRetryWorker(io, req, userId, id, body)
  if (action === 'steer') {
    return executeWorkerSteer(io, userId, id, body, parent, (parentKey, input, opts) =>
      executeAssistantDispatch(io, req, userId, parentKey, input, opts),
    )
  }
  if (action === 'resolveConfirmation') {
    const decodedId = (() => {
      try {
        return decodeURIComponent(id)
      } catch {
        throw new AssistantError(400, 'INVALID_CONFIRMATION_ID')
      }
    })()
    if (!/^[a-zA-Z0-9_:@.-]{1,256}$/.test(decodedId)) {
      throw new AssistantError(400, 'INVALID_CONFIRMATION_ID')
    }
    const quote = field(body, 'userApprovalQuote', 300)
    const verbalApproval = signed
      ? (() => {
          if (!quote) throw new AssistantError(400, 'USER_APPROVAL_QUOTE_REQUIRED')
          return { quote, sessionKey: signed.sessionKey }
        })()
      : undefined
    if (
      decodedId.startsWith('turn_permission:') ||
      decodedId.startsWith('connector_write:') ||
      decodedId.startsWith('browser_handoff:')
    ) {
      if (decodedId.startsWith('browser_handoff:')) {
        throw new AssistantError(422, 'INTERACTIVE_BROWSER_HANDOFF_REQUIRED')
      }
      if (body.action !== 'confirm' && body.action !== 'cancel') {
        throw new AssistantError(400, 'INVALID_action')
      }
      if (!io.resolvePlatformDecision) {
        throw new AssistantError(503, 'PENDING_DECISIONS_UNAVAILABLE')
      }
      const platform = await io.resolvePlatformDecision(userId, {
        decisionId: decodedId,
        decision: body.action === 'confirm' ? 'approve' : 'deny',
        reason: quote || (body.action === 'confirm' ? '用户确认继续' : '用户取消'),
        idempotencyKey: `assistant-verbal-${decodedId}-${body.action}`,
      })
      io.emitInflightPush?.(userId, 'confirmation', decodedId)
      return {
        ok: true as const,
        confirmationId: decodedId,
        action: body.action,
        resolvedVia: verbalApproval ? ('verbal_approval' as const) : ('ui' as const),
        platformDecision: { source: platform.source, status: platform.status },
      }
    }
    return resolvePendingConfirmation(
      io,
      userId,
      decodedId,
      body,
      (uid, sid) => owned(io, uid, sid),
      (parentKey, input, opts) => executeAssistantDispatch(io, req, userId, parentKey, input, opts),
      verbalApproval,
    )
  }
  if (action === 'listArtifacts') {
    const rawKind = url.searchParams.get('kind')?.trim()
    let kind: AssistantArtifactKind | 'doc' | undefined
    if (rawKind) {
      if (rawKind !== 'doc' && !isAssistantArtifactKind(rawKind)) {
        throw new AssistantError(400, 'INVALID_kind')
      }
      kind = rawKind
    }
    const rawLimit = url.searchParams.get('limit')
    let shelfLimit = DEFAULT_ARTIFACT_SHELF_LIMIT
    if (rawLimit !== null && rawLimit !== '') {
      const parsed = Number(rawLimit)
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new AssistantError(400, 'INVALID_limit')
      }
      shelfLimit = Math.min(parsed, MAX_ARTIFACT_SHELF_LIMIT)
    }
    return listAssistantArtifactShelf(io.inbox, userId, {
      kind,
      cursor: url.searchParams.get('cursor') ?? undefined,
      limit: shelfLimit,
      checkSessionOwner: async (uid, sid) => Boolean(await io.owner(uid, sid)),
      allowWorkspaceRootFiles: io.allowWorkspaceRootArtifacts?.(userId) === true,
      ...io.artifactDirs,
    })
  }
  if (action === 'artifactPreview') {
    const rawPath = url.searchParams.get('path')
    if (!rawPath) throw new AssistantError(400, 'PATH_REQUIRED')
    return previewAssistantArtifact(rawPath, {
      userId,
      checkSessionOwner: async (uid, sid) => Boolean(await io.owner(uid, sid)),
      allowWorkspaceRootFiles: io.allowWorkspaceRootArtifacts?.(userId) === true,
      ...io.artifactDirs,
    })
  }
  if (action === 'office') {
    if (!io.office) throw new AssistantError(404, 'OFFICE_UNAVAILABLE')
    return io.office.handle(userId, req.method === 'PUT' ? body : undefined)
  }
  if (action === 'getPreferences') {
    return preferenceResponse(io, userId, io.inbox.getPreferences(userId))
  }
  if (action === 'updatePreferences') {
    if (body.autonomyChange !== undefined) {
      if (io.coordination?.uid !== userId) throw new AssistantError(403,'AUTONOMY_UNAVAILABLE')
      if (Object.keys(body).length !== 1) throw new AssistantError(400,'INVALID_AUTONOMY')
      io.inbox.autonomy.change(userId,primaryKey(io.inbox,userId),body.autonomyChange,availableProjects(),Date.now())
      return preferenceResponse(io,userId,io.inbox.getPreferences(userId))
    }
    const patch = parsePreferencesPatch(body)
    if (patch.sessionCoordinationEnabled !== undefined && io.coordination?.uid !== userId) {
      throw new AssistantError(403, 'SESSION_COORDINATION_UNAVAILABLE')
    }
    const preferences = io.inbox.updatePreferences(userId, patch)
    if (patch.sessionCoordinationEnabled !== undefined) {
      io.coordination?.audit({ userId, action: patch.sessionCoordinationEnabled ? 'enable' : 'disable' })
    }
    if (patch.chatAppsSyncEnabled !== undefined) {
      try {
        io.syncChatAppsPrefs?.(userId, preferences.chatAppsSyncEnabled)
      } catch (err) {
        io.warn(err)
      }
    }
    return preferenceResponse(io, userId, preferences)
  }
  if (action === 'resetLearning') {
    return {
      ok: true,
      learning: io.inbox.resetLearningSignals(userId),
    } satisfies AssistantLearningResetResponse
  }
  if (action === 'listSchedules') {
    if (!io.schedules) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
    return io.schedules.list(userId)
  }
  if (action === 'patchSchedule') {
    if (!io.schedules) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
    return io.schedules.patch(userId, id, parseAssistantSchedulePatch(body))
  }
  if (action === 'deleteSchedule') {
    if (!io.schedules) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
    return io.schedules.delete(userId, id)
  }
  if (action === 'metrics') {
    const rawHours = url.searchParams.get('windowHours')
    const windowHours = rawHours === null || rawHours === '' ? 24 : Number(rawHours)
    if (!Number.isFinite(windowHours) || windowHours <= 0) {
      throw new AssistantError(400, 'INVALID_windowHours')
    }
    return io.inbox.getMetrics(userId, windowHours)
  }
  return undefined
}

function preferenceResponse(
  io: AssistantRoutesIo, userId: string, preferences: AssistantPreferencesResponse['preferences'],
): AssistantPreferencesResponse {
  if (io.coordination?.uid !== userId) return { ok: true, preferences }
  const sessionCoordinationEnabled = io.inbox.sessionCoordinationEnabled(userId)
  const primary = primaryKey(io.inbox,userId)
  const now = Date.now()
  const state = primary ? io.inbox.autonomy.view(userId, primary, availableProjects(), now) : undefined
  const autonomy = state && {
    ...state,
    verificationStatus: verificationStatus(state, primary, io.inbox.officeState(userId).watching, personalBoard, now),
  }
  return { ok: true, preferences: { ...preferences, sessionCoordinationEnabled, ...(autonomy ? {autonomy} : {}) } }
}

function verifyCallerHeaders(action: string, req: IncomingMessage) {
  const raw = readDelegateContextHeader(req.headers)
  const signed = verifyDelegateContextToken(raw)
  if (raw !== undefined && !signed) throw new AssistantError(401, 'INVALID_DELEGATE_CONTEXT')
  if (Number(req.headers['x-delegation-depth'] ?? 0) !== 0 || (signed && signed.depth !== 0)) {
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY')
  }
  if (signed && USER_ONLY_ACTIONS.has(action)) {
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_REQUIRED')
  }
  return signed
}

function resolveParentIdentifiers(
  signed: ReturnType<typeof verifyDelegateContextToken>,
  body: Body,
) {
  const suppliedKey = field(body, 'parentSessionKey', 256)
  const parentKey = signed?.sessionKey ?? suppliedKey
  const origin = parentKey ? parseOriginWebchatSessionKey(parentKey) : null
  const suppliedId = field(body, 'parentSessionId')
  const parentId = origin?.peerId ?? suppliedId
  const keyMismatch =
    (parentKey && !origin) ||
    (signed && suppliedKey && suppliedKey !== signed.sessionKey) ||
    (origin && suppliedId && origin.peerId !== suppliedId) ||
    (signed && signed.agentId !== origin?.agentId)
  if (keyMismatch) throw new AssistantError(403, 'PARENT_MISMATCH')
  return { parentKey, parentId }
}

async function authorizeAndResolveParent(
  action: string,
  io: AssistantRoutesIo,
  signed: ReturnType<typeof verifyDelegateContextToken>,
  userId: string,
  body: Body,
  id: string,
): Promise<OwnedSession | null> {
  const { parentKey, parentId } = resolveParentIdentifiers(signed, body)
  if (action === 'send' && (id === parentId || id === parentKey || isAssistantOrchestratorSession(id))) {
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY')
  }
  const parent = parentId ? await owned(io, userId, parentId) : null
  if (parentKey && parent && key(parent) !== parentKey) throw new AssistantError(403, 'PARENT_MISMATCH')
  return parent
}

async function handle(
  action: string,
  io: AssistantRoutesIo,
  req: IncomingMessage,
  url: URL,
  id: string,
) {
  const userId = io.getUserId(req)
  const body = await bodyOf(io, req)
  const signed = verifyCallerHeaders(action, req)
  if (signed && !isAssistantOrchestratorSession(signed.sessionKey)) {
    const scoped = scopePersonalCoordination(io, signed, userId, action, id)
    const parent = await authorizeAndResolveParent(action, scoped, signed, userId, body, id)
    const result = action === 'list'
      ? await listManagedSessions(scoped, userId, url)
      : await handleSessionAction(action, scoped, userId, url, id, body, parent, true)
    return { ...result, sessionCoordination: true }
  }
  const parent = await authorizeAndResolveParent(action, io, signed, userId, body, id)

  const simpleResult = await handleSimpleAction(action, io, req, userId, url, id, body, parent, signed)
  if (simpleResult !== undefined) return simpleResult

  if (action === 'dispatch') {
    if (!parent) throw new AssistantError(400, 'PARENT_REQUIRED')
    const input = dispatchInput(body, key(parent))
    if (input.confirmed) {
      if (signed) throw new AssistantError(403, 'USER_CONFIRMATION_REQUIRED')
      const stored = io.inbox.listPendingConfirmations(userId).find(c => c.operationId === input.operationId)
      if (!stored || stored.parentSessionKey !== key(parent) ||
          JSON.stringify(stored.request) !== JSON.stringify(buildPersistableRequest(input, key(parent)))) {
        throw new AssistantError(409, 'CONFIRMATION_MISMATCH')
      }
      const resolved = await resolvePendingConfirmation(io, userId, stored.confirmationId,
        { action: 'confirm' }, (uid, sid) => owned(io, uid, sid),
        (pk, original, opts) => executeAssistantDispatch(io, req, userId, pk, original, opts))
      return resolved.dispatch
    }
    return executeAssistantDispatch(io, req, userId, key(parent), input)
  }
  if (action === 'list') return listManagedSessions(io, userId, url)
  if (action === 'create') {
    const sessionId = `web-${randomUUID()}`
    const agentId = field(body, 'agentId') ?? 'main'
    if (!isPlatformAgentId(agentId)) throw new AssistantError(400, 'INVALID_AGENT')
    const title = field(body, 'title', 200) ?? '助理工作会话'
    const initial = field(body, 'initialPrompt', 64000)
    await io.create(userId, sessionId, title, agentId)
    const op = randomUUID()
    const job = !initial ? undefined : !io.coordination
      ? await io.send(userId, {sessionId, agentId}, initial, op)
      : await io.operations.run(userId,op,['initial',sessionId,initial],async () => {
          io.inbox.receipts.expectSend(userId,op,{sessionId,agentId})
          return io.send(userId,{sessionId,agentId},initial,op)
        })
    return { ok: true, sessionId, agentId, title, archived: false, job }
  }
  return handleSessionAction(action, io, userId, url, id, body, parent)
}

function route(id: string, action: string, match: (url: URL) => RouteMatch | false | null): HttpRoute<AssistantRoutesIo> {
  return {
    id,
    match: (req, url) => req.method === id.split(' ')[0] && match(url),
    handle(io, req, res: ServerResponse, url, m) {
      if (action === 'artifactPreview') {
        res.setHeader('X-Content-Type-Options', 'nosniff')
      }
      void handle(action, io, req, url, m === true ? '' : m[1]).then(
        result => io.sendJson(res, 200, result),
        error => {
          const status = error instanceof AssistantError ? error.status : error instanceof OperationConflict ? 409 : 503
          const code =
            error instanceof AssistantError || error instanceof OperationConflict ? error.message : 'ASSISTANT_UNAVAILABLE'
          if (status >= 500) io.warn(error)
          io.sendJson(res, status, { ok: false, code, error: code })
        },
      )
      return true
    },
  }
}

export const ASSISTANT_ROUTES = [
  route('GET /api/assistant/primary-session', 'primarySession', url => url.pathname === '/api/assistant/primary-session'),
  route('POST /api/assistant/primary-session', 'primarySession', url => url.pathname === '/api/assistant/primary-session'),
  route('POST /api/assistant/inbox/mark-read', 'markRead', url => url.pathname === '/api/assistant/inbox/mark-read'),
  route('GET /api/assistant/inflight', 'inflight', url => url.pathname === '/api/assistant/inflight'),
  route('POST /api/assistant/dispatch', 'dispatch', url => url.pathname === '/api/assistant/dispatch'),
  route(
    'POST /api/assistant/confirmations/:id/resolve',
    'resolveConfirmation',
    url => url.pathname.match(/^\/api\/assistant\/confirmations\/([^/]+)\/resolve$/),
  ),
  route(
    'POST /api/assistant/workers/:jobId/cancel',
    'cancel',
    url => url.pathname.match(/^\/api\/assistant\/workers\/([a-zA-Z0-9_-]+)\/cancel$/),
  ),
  route(
    'POST /api/assistant/workers/:jobId/retry',
    'retry',
    url => url.pathname.match(/^\/api\/assistant\/workers\/([a-zA-Z0-9_-]+)\/retry$/),
  ),
  route(
    'POST /api/assistant/workers/:jobId/steer',
    'steer',
    url => url.pathname.match(/^\/api\/assistant\/workers\/([a-zA-Z0-9_-]+)\/steer$/),
  ),
  route('GET /api/assistant/artifacts', 'listArtifacts', url => url.pathname === '/api/assistant/artifacts'),
  route('GET /api/assistant/artifacts/preview', 'artifactPreview', url => url.pathname === '/api/assistant/artifacts/preview'),
  route('GET /api/assistant/office', 'office', url => url.pathname === '/api/assistant/office'),
  route('PUT /api/assistant/office', 'office', url => url.pathname === '/api/assistant/office'),
  route('GET /api/assistant/preferences', 'getPreferences', url => url.pathname === '/api/assistant/preferences'),
  route('PUT /api/assistant/preferences', 'updatePreferences', url => url.pathname === '/api/assistant/preferences'),
  route(
    'POST /api/assistant/preferences/reset-learning',
    'resetLearning',
    url => url.pathname === '/api/assistant/preferences/reset-learning',
  ),
  route('GET /api/assistant/schedules', 'listSchedules', url => url.pathname === '/api/assistant/schedules'),
  route(
    'PATCH /api/assistant/schedules/:id',
    'patchSchedule',
    url => url.pathname.match(/^\/api\/assistant\/schedules\/([a-zA-Z0-9_-]+)$/),
  ),
  route(
    'DELETE /api/assistant/schedules/:id',
    'deleteSchedule',
    url => url.pathname.match(/^\/api\/assistant\/schedules\/([a-zA-Z0-9_-]+)$/),
  ),
  route('GET /api/assistant/metrics', 'metrics', url => url.pathname === '/api/assistant/metrics'),
  route('GET /api/assistant/sessions', 'list', url => url.pathname === '/api/assistant/sessions'),
  route('GET /api/assistant/sessions/:id/peek', 'peek', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/peek$/)),
  route('POST /api/assistant/sessions', 'create', url => url.pathname === '/api/assistant/sessions'),
  route('POST /api/assistant/sessions/:id/send-async', 'send', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/send-async$/)),
  route('POST /api/assistant/sessions/:id/archive', 'archive', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/archive$/)),
  route('POST /api/assistant/sessions/:id/orchestrator-mode', 'mode', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/orchestrator-mode$/)),
] as const
