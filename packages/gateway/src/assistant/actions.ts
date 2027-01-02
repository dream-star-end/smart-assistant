import { availableProjects, autonomyDispatch, personalRisk, primaryKey, retryRejected } from './autonomyDispatch.js'
import { verificationStatus } from './autonomyAcceptance.js'
import { personalBoard } from './officeQueue.js'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import {
  ASSISTANT_DEFAULT_MODEL_MAP,
  ASSISTANT_ORCHESTRATOR_MODE,
  ASSISTANT_PRIMARY_SESSION_PREFIX,
  type AssistantArtifactKind,
  type AssistantComplexityTier,
  type AssistantDispatchRequest,
  type AssistantDispatchResponse,
  type AssistantInflightPushReason,
  type AssistantLearningResetResponse,
  type AssistantMarkReadResponse,
  type AssistantPreferencesResponse,
  type AssistantPrimarySessionResponse,
  type AssistantRouteDecision,
  type AssistantWorkerRetryResponse,
  isAssistantPrimarySessionId,
  isCanonicalSessionId,
} from '@openclaude/protocol'
import {
  DEFAULT_ARTIFACT_SHELF_LIMIT,
  MAX_ARTIFACT_SHELF_LIMIT,
  isAssistantArtifactKind,
  listAssistantArtifactShelf,
  previewAssistantArtifact,
} from './artifacts.js'
import {
  createPendingConfirmationOutcome,
  resolvePendingConfirmation,
} from './confirmations.js'
import { hasExplicitWorker } from './decisionRouter.js'
import { parsePreferencesPatch } from './parsePreferences.js'
import { learnedPractice } from './contextBrief.js'
import { inflight } from './inflight.js'
import { scopePersonalCoordination } from './sessionCoordination.js'
import {
  AssistantError,
  type Body,
  dispatchInput,
  field,
  sameAssistantUserId,
} from './operations.js'
import {
  disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession,
  isAssistantOrchestratorSession,
} from './orchestratorGuard.js'
import {
  executeWorkerSteer,
} from './workerSteer.js'
import {
  parseAssistantSchedulePatch,
} from './schedules.js'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import type { DelegateContextClaims } from '../delegateContext.js'
import type { AssistantRoutesIo, OwnedSession } from '../routes/assistant.js'
import { isPlatformAgentId } from '../contracts/delegateTarget.js'

import { shapeDispatchForExecMode } from '../contracts/assistantDispatch.js'

const CLUSTER_ACTIONS = new Set([
  'clusterGet',
  'clusterSeed',
  'clusterCreateNode',
  'clusterPatchNode',
  'clusterDeleteNode',
  'clusterWakeNode',
  'clusterSteerNode',
  'clusterConfigureNodeWebhook',
  'clusterDeleteNodeWebhook',
  'clusterTestNodeWebhook',
  'clusterListNodeRuns',
  'clusterGetNodeRun',
  'clusterCreateEdge',
  'clusterPatchEdge',
  'clusterDeleteEdge',
  'clusterTestEdge',
  'clusterRelayout',
  'clusterCommand',
])

function handleClusterAction(
  action: string,
  io: AssistantRoutesIo,
  req: IncomingMessage,
  url: URL,
  userId: string,
  id: string,
  body: Body,
  parent: OwnedSession | null,
) {
  if (!io.cluster) throw new AssistantError(503, 'CLUSTER_UNAVAILABLE')
  const steerActiveJob =
    action === 'clusterSteerNode' && (io.inspectWorker || io.tryNativeSteer)
      ? async (jobId: string, message: string) => {
          const result = await executeWorkerSteer(io, userId, jobId, { message }, parent, (parentKey, input, opts) =>
            executeAssistantDispatch(io, req, userId, parentKey, input, opts),
          )
          if (result.mode === 'cancel_and_redispatch') {
            return {
              replacedJobId: result.replacedJobId ?? jobId,
              newJobId: result.jobId,
            }
          }
          return undefined
        }
      : undefined
  const runId =
    action === 'clusterGetNodeRun'
      ? url.pathname.match(/^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+\/runs\/([a-zA-Z0-9_-]+)$/)?.[1]
      : undefined
  const rawLimit = action === 'clusterListNodeRuns' ? url.searchParams.get('limit') : null
  const limitVal = rawLimit !== null && rawLimit !== '' ? Number(rawLimit) : undefined
  const purgeArchived = action === 'clusterDeleteNode' && url.searchParams.get('purgeArchived') === '1'
  const helpers =
    purgeArchived || steerActiveJob || runId !== undefined || limitVal !== undefined
      ? {
          ...(purgeArchived ? { purgeArchived } : {}),
          ...(steerActiveJob ? { steerActiveJob } : {}),
          ...(runId !== undefined ? { runId } : {}),
          ...(limitVal !== undefined ? { limit: limitVal } : {}),
        }
      : undefined
  return io.cluster.handleHttp(action, userId, id, body, helpers)
}

const primarySessionInFlight = new WeakMap<AssistantRoutesIo, Map<string, Promise<AssistantPrimarySessionResponse>>>()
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
  const projection = action === 'peek' ? io.snapshotPeekProjection() : undefined
  const target = await owned(io, userId, id)
  if (projection) {
    const n = limit(url, personalCoordination ? 10 : 5, 5)
    const messages = projection.project(await io.peek(userId, id, n, projection), n, personalCoordination)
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
  signed: DelegateContextClaims | null,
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

function resolveParentIdentifiers(
  signed: DelegateContextClaims | null,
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
  signed: DelegateContextClaims | null,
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

export async function executeAssistantAction(
  action: string,
  io: AssistantRoutesIo,
  req: IncomingMessage,
  url: URL,
  id: string,
  userId: string,
  body: Body,
  signed: DelegateContextClaims | null,
): Promise<unknown> {
  // Verification is a user attestation. Never interpret signed agent calls or
  // natural-language commands as permission to mutate an outcome.
  if (signed && action === 'clusterCommand' && Object.hasOwn(body, 'outcome')) {
    throw new AssistantError(403, 'USER_CONFIRMATION_REQUIRED')
  }
  if (signed && !isAssistantOrchestratorSession(signed.sessionKey)) {
    const scoped = scopePersonalCoordination(io, signed, userId, action, id)
    const parent = await authorizeAndResolveParent(action, scoped, signed, userId, body, id)
    const result = action === 'list'
      ? await listManagedSessions(scoped, userId, url)
      : await handleSessionAction(action, scoped, userId, url, id, body, parent, true)
    return { ...result, sessionCoordination: true }
  }
  const parent = await authorizeAndResolveParent(action, io, signed, userId, body, id)
  if (CLUSTER_ACTIONS.has(action)) return handleClusterAction(action, io, req, url, userId, id, body, parent)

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
