/**
 * HTTP entrypoints (`handleDelegateTask`, `handleDelegateWait`) and taskboard
 * patrol delegation adapter for the Gateway delegate runtime.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { delegateDepth, validDelegateDepth } from '../contracts/delegateDepth.js'
import { fetchIdentityCompatProjection } from '@openclaude/storage'
import {
  ADVISOR_AGENT_ID,
  assertIdentityCompatReady,
  failureClassFromLocalExecutionCode,
  resolveIdentityCompat,
} from '@openclaude/protocol'
import { recordAssistantAcceptance } from '../assistant/operations.js'
import { noteDelegatePoll } from '../engine/turnWait.js'
import { isTeamReviewExecution } from '../agentVisibility.js'
import { preflightExplicitDelegateModel } from '../localExecution.js'
import type { DelegateJobStore, DelegateJobWaitView } from '../delegateJobs.js'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type { SendToAgentIntent } from '../sendToAgentIntentStore.js'
import type { TaskboardRunControl } from '../taskboard/runControl.js'
import type { PatrolDelegateInput, PatrolDelegateResult } from '../taskboard/patrol.js'
import {
  parseDelegateIdempotencyKey,
  readDelegateContextHeader,
  type DelegateRuntimeDeps,
  type DelegateRuntimeHost,
  type DelegateTaskResult,
} from './runtimeTypes.js'
import {
  lookupNamedDelegateBinding,
  normalizeDelegateMemberName,
  normalizeDelegateWorkspaceMode,
  type DelegateWorkspaceMode,
} from './swarmProjection.js'

interface ParsedDelegateBody {
  goal?: unknown
  context?: unknown
  sourceAgent?: unknown
  toolsets?: unknown
  model?: unknown
  async?: unknown
  effort?: unknown
  parentSessionKey?: unknown
  allowSelf?: unknown
  resumeSessionKey?: unknown
  idempotencyKey?: unknown
  idempotency_key?: unknown
  callbackOnComplete?: unknown
  streamProgress?: unknown
  reviewMode?: unknown
  memberName?: unknown
  workspace?: unknown
}

async function parseAndValidateDelegateBody(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  req: IncomingMessage,
  res: ServerResponse,
  targetAgentId: string,
  taskboardControl?: TaskboardRunControl,
): Promise<{
  parsed: ParsedDelegateBody
  goal: string
  model?: string
  memberName?: string
  workspaceMode?: DelegateWorkspaceMode
} | null> {
  const body = await deps.readTaskboardDelegateBody(
    req,
    (request) => host.readBody(request),
    taskboardControl,
  )
  let parsed: ParsedDelegateBody
  try {
    parsed = JSON.parse(body) as ParsedDelegateBody
  } catch (err) {
    void err
    host.sendError(res, 400, 'invalid JSON')
    return null
  }
  if (!deps.isPlatformAgentId(targetAgentId)) {
    host.sendError(
      res,
      400,
      'agentId 只能是平台成员 id(如 coding-assistant)。型号请用 body.model,例如 cursor-grok-4.6-high-fast',
    )
    return null
  }
  if (targetAgentId === ADVISOR_AGENT_ID) {
    host.sendError(res, 403, 'consult_advisor 只能走 /api/agents/advisor/consult，不能用 delegate')
    return null
  }
  if (!parsed.goal) {
    host.sendError(res, 400, deps.DELEGATE_GOAL_REQUIRED_ERROR)
    return null
  }
  const modelNorm = deps.parseDelegateModel(parsed.model)
  if (!modelNorm.ok) {
    host.sendError(res, 400, modelNorm.error)
    return null
  }
  if (modelNorm.model && !isTeamReviewExecution(targetAgentId)) {
    try {
      await preflightExplicitDelegateModel({ model: modelNorm.model, agentId: targetAgentId })
    } catch (err) {
      const mapped = host._mapLocalExecutionError(err)
      if (!mapped) throw err
      host.sendJson(res, mapped.httpStatus, {
        error: mapped.message,
        code: mapped.code,
        failure_class: failureClassFromLocalExecutionCode(mapped.code),
      })
      return null
    }
  }
  const memberNorm = normalizeDelegateMemberName(parsed.memberName)
  if (!memberNorm.ok) { host.sendError(res, 400, memberNorm.error); return null }
  const workspaceNorm = normalizeDelegateWorkspaceMode(parsed.workspace)
  if (!workspaceNorm.ok) { host.sendError(res, 400, workspaceNorm.error); return null }
  return { parsed, goal: String(parsed.goal), model: modelNorm.model, memberName: memberNorm.memberName, workspaceMode: workspaceNorm.workspace }
}

interface ResolvedDelegateAuth {
  depth: number
  effort?: string
  parentSessionKey?: string
  sourceAgentId?: string
  identityProjection: Awaited<ReturnType<typeof fetchIdentityCompatProjection>>
}

function parseAuthRequestFields(
  req: IncomingMessage,
  parsed: ParsedDelegateBody,
  boundContext: ReturnType<DelegateRuntimeDeps['verifyDelegateContextToken']>,
): { depth: number; effort?: string; parentSessionKey?: string; sourceAgentId?: string } {
  const depth = delegateDepth(req.headers['x-delegation-depth'], boundContext)
  const effort =
    typeof parsed.effort === 'string' && ['low', 'medium', 'high', 'xhigh'].includes(parsed.effort)
      ? parsed.effort
      : undefined
  const parentSessionKey = boundContext
    ? boundContext.sessionKey
    : typeof parsed.parentSessionKey === 'string'
      ? parsed.parentSessionKey
      : undefined
  const sourceAgentId = boundContext
    ? boundContext.agentId
    : typeof parsed.sourceAgent === 'string'
      ? parsed.sourceAgent
      : undefined
  return { depth, effort, parentSessionKey, sourceAgentId }
}

async function resolveDelegateTaskAuth(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  req: IncomingMessage,
  res: ServerResponse,
  parsed: ParsedDelegateBody,
  targetAgentId: string,
  contextRaw: string | undefined,
  hasEntryContext: boolean,
  taskboardControl?: TaskboardRunControl,
): Promise<ResolvedDelegateAuth | null> {
  const hasContextHeader = typeof contextRaw === 'string' && contextRaw.trim().length > 0
  const boundContext = hasContextHeader ? deps.verifyDelegateContextToken(contextRaw) : null
  if (hasContextHeader && !boundContext) {
    host.sendError(res, 401, 'invalid delegate context')
    return null
  }
  if (parsed.async === true && !boundContext) {
    host.sendError(res, 401, 'async delegate requires delegate context')
    return null
  }
  const fields = parseAuthRequestFields(req, parsed, boundContext)
  // Reject malformed identities before creating a job. A well-formed
  // depth-3 async request retains its job id + terminal rejection contract;
  // the common core refuses it before starting a model.
  if (!validDelegateDepth(fields.depth)) {
    host.sendError(res, 400, 'invalid delegation depth')
    return null
  }
  if (!hasEntryContext && fields.parentSessionKey && deps.lookupTaskboardRunControl(fields.parentSessionKey)) {
    host.sendError(res, 403, 'taskboard delegation requires signed caller context')
    return null
  }
  const identityProjection = await fetchIdentityCompatProjection()
  taskboardControl?.assertOpen(fields.parentSessionKey)
  const callerExecutionId =
    identityProjection && fields.sourceAgentId
      ? resolveIdentityCompat(fields.sourceAgentId, identityProjection).executionAgentId
      : fields.sourceAgentId
  const targetIdentity = identityProjection
    ? resolveIdentityCompat(targetAgentId, identityProjection)
    : undefined
  if (targetIdentity) assertIdentityCompatReady(targetIdentity)
  const selfCheck = deps.rejectSelfDelegate({
    callerAgentId: callerExecutionId,
    targetAgentId: targetIdentity?.executionAgentId ?? targetAgentId,
    allowSelf: deps.parseDelegateAllowSelf(parsed.allowSelf),
  })
  if (!selfCheck.ok) {
    host.sendError(res, 400, selfCheck.error)
    return null
  }
  return { ...fields, identityProjection }
}

function preflightResumeAndBuildInput(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    targetAgentId: string
    goal: string
    model?: string
    memberName?: string
    workspaceMode?: DelegateWorkspaceMode
    parsed: ParsedDelegateBody
    auth: ResolvedDelegateAuth
    parentTraceId?: string
    taskboardControl?: TaskboardRunControl
  },
): {
  runInput: RunDelegateInput
  resume: { sessionKey: string; minted: boolean }
  callbackOnComplete?: 'origin-inject' | 'none'
  callbackTarget?: { sessionKey: string; userId?: string }
  idempotencyKey?: string
} | null {
  const { targetAgentId, goal, model, memberName, workspaceMode, parsed, auth, parentTraceId, taskboardControl } = opts
  const idempotencyKey = parseDelegateIdempotencyKey(parsed, req.headers)
  const registry = (host._delegateResume ??= deps.createDelegateResumeRegistry())
  const explicitResumeKey = typeof parsed.resumeSessionKey === 'string' && parsed.resumeSessionKey.trim() ? parsed.resumeSessionKey : undefined
  const named = !explicitResumeKey && memberName ? lookupNamedDelegateBinding(auth.parentSessionKey, memberName) : null
  const autoResumeKey =
    named && named.targetAgentId === targetAgentId && (!model || named.model === model) ? named.sessionKey : undefined
  const basePreflight = {
    parentSessionKey: auth.parentSessionKey, targetAgentId,
    sourceAgent: auth.sourceAgentId || 'system', idempotencyKey, identityProjection: auth.identityProjection,
  }
  let resume = registry.preflight({ ...basePreflight, resumeSessionKey: explicitResumeKey ?? autoResumeKey })
  host._forgetEvictedDelegateResumes(resume.evictedKeys)
  if (!resume.ok && !explicitResumeKey && autoResumeKey && resume.httpStatus === 400) {
    resume = registry.preflight(basePreflight)
    host._forgetEvictedDelegateResumes(resume.evictedKeys)
  }
  if (!resume.ok) {
    host.sendError(res, resume.httpStatus, resume.message)
    return null
  }
  if (resume.replay && !resume.dispatchGranted) {
    const existing = resume.jobId ? host._delegateJobs?.snapshotOf(resume.jobId) : undefined
    if (existing) {
      host.sendJson(res, 200, {
        status: deps.isDelegateSmEnabled() && existing.state === 'queued' ? 'queued' : 'running',
        jobId: existing.id,
        agentId: targetAgentId,
        sessionKey: resume.sessionKey,
      })
      return null
    }
    host.sendError(res, 409, deps.DELEGATE_RESUME_OCCUPIED_MESSAGE)
    return null
  }
  const callbackOnComplete = deps.isSendToAgentCallbackComplete(parsed.callbackOnComplete)
    ? ('origin-inject' as const)
    : parsed.callbackOnComplete === 'none'
      ? ('none' as const)
      : undefined
  const callbackTarget = callbackOnComplete === 'origin-inject'
    ? host._resolveDelegateProgressTarget({
        parentSessionKey: auth.parentSessionKey,
        sourceAgent: auth.sourceAgentId,
      })?.target
    : undefined
  const runInput: RunDelegateInput = {
    taskboardControl,
    allowSelf: deps.parseDelegateAllowSelf(parsed.allowSelf),
    targetAgentId,
    goal,
    context: typeof parsed.context === 'string' ? parsed.context : undefined,
    sourceAgent: auth.sourceAgentId,
    toolsets: parsed.toolsets,
    parentSessionKey: auth.parentSessionKey,
    parentTraceId,
    streamProgress: parsed.streamProgress === true,
    depth: auth.depth,
    effort: auth.effort,
    model,
    ...(memberName ? { memberName } : {}),
    ...(workspaceMode ? { workspaceMode } : {}),
    ...(typeof parsed.reviewMode === 'string' ? { reviewMode: parsed.reviewMode } : {}),
    sessionKey: resume.sessionKey,
    resumable: true,
    resumeMinted: resume.minted,
    callbackOnComplete,
    callbackOriginSessionKey: callbackTarget?.sessionKey,
    callbackOriginUserId: callbackTarget?.userId,
    idempotencyKey,
  }
  return { runInput, resume, callbackOnComplete, callbackTarget, idempotencyKey }
}

function settleAsyncDelegateResult(
  host: DelegateRuntimeHost,
  store: DelegateJobStore,
  sm: boolean,
  runInput: RunDelegateInput,
  jobId: string,
  targetAgentId: string,
  goal: string,
  result: DelegateTaskResult,
): void {
  if (runInput._leaseTimer) clearInterval(runInput._leaseTimer)
  const mapped = host._delegateResultToHttp(result, targetAgentId)
  const fence =
    runInput.claimToken && runInput.fencingEpoch !== undefined
      ? { claimToken: runInput.claimToken, fencingEpoch: runInput.fencingEpoch }
      : undefined
  if (result.kind === 'rejected' && result.alreadyDispatched) return
  let winner = false
  if (sm && result.kind === 'rejected' && result.failureClass) {
    const dropped = result.failureClass === 'capacity_queue_full' && store.dropIfUnclaimed(jobId)
    if (dropped) {
      host._dropDelegateInflightSurface(jobId)
    } else {
      winner = store.fail(jobId, {
        failureClass: result.failureClass,
        detail: result.message,
        httpStatus: mapped.httpStatus,
        body: mapped.body,
        claimToken: fence?.claimToken,
        fencingEpoch: fence?.fencingEpoch,
        nextState: result.failureClass === 'cancelled' ? 'cancelled' : 'failed',
      })
    }
  } else if (sm) {
    winner = store.complete(jobId, mapped, fence)
  } else {
    store.complete(jobId, mapped)
    winner = true
  }
  if (!winner) return
  const output = result.kind === 'completed' ? result.output : ''
  const error =
    result.kind === 'rejected' || result.kind === 'error'
      ? result.message
      : result.kind === 'completed'
        ? result.error
        : undefined
  host._queueSendToAgentCallback(runInput, { jobId, agentId: targetAgentId, goal, output, error })
}

function handleAsyncDelegateError(
  host: DelegateRuntimeHost,
  store: DelegateJobStore,
  sm: boolean,
  runInput: RunDelegateInput,
  jobId: string,
  targetAgentId: string,
  goal: string,
  err: unknown,
): void {
  if (runInput._leaseTimer) clearInterval(runInput._leaseTimer)
  const message = (err as Error)?.message ?? String(err)
  const fence =
    runInput.claimToken && runInput.fencingEpoch !== undefined
      ? { claimToken: runInput.claimToken, fencingEpoch: runInput.fencingEpoch }
      : undefined
  if (sm) {
    const winner = store.complete(jobId, { httpStatus: 500, body: { error: message } }, fence)
    if (!winner) return
  } else {
    store.complete(jobId, { httpStatus: 500, body: { error: message } })
  }
  host._queueSendToAgentCallback(runInput, { jobId, agentId: targetAgentId, goal, error: message })
}

function releaseAsyncCreateSlot(
  host: DelegateRuntimeHost,
  sm: boolean,
  runInput: RunDelegateInput,
  sessionKey: string,
  slotOpts: { parentBucketKey?: string; isReview: boolean },
): void {
  if (sm && runInput.capacityReserved) host._releaseDelegateSlot(slotOpts)
  if (sm) host._delegateQueueWaiters?.delete(sessionKey)
}

async function dispatchAsyncDelegateTask(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  res: ServerResponse,
  opts: {
    runInput: RunDelegateInput
    resume: { sessionKey: string; minted: boolean }
    targetAgentId: string
    goal: string
    parentSessionKey?: string
    parentTraceId?: string
    requestUserId?: string
    callbackOnComplete?: 'origin-inject' | 'none'
    callbackTarget?: { sessionKey: string; userId?: string }
    idempotencyKey?: string
  },
): Promise<void> {
  const { runInput, resume, targetAgentId, goal, parentSessionKey, parentTraceId } = opts
  const sm = deps.isDelegateSmEnabled()
  if (sm && deps.isDelegateDurableEffective() && !host._delegateReconcileReady && !host._delegateJobs) {
    host._ensureDelegateJobStore()
  }
  if (sm && deps.isDelegateDurableEffective() && !host._delegateReconcileReady) {
    return host.sendJson(res, 503, { error: 'delegate store reconciling', failure_class: 'internal' })
  }
  const store = host._ensureDelegateJobStore()
  const slotOpts = { parentBucketKey: parentSessionKey, isReview: isTeamReviewExecution(targetAgentId) }
  if (sm) {
    const admit = host._admitDelegateCreate(resume.sessionKey, slotOpts)
    if (admit === 'full') {
      host._delegateResume!.abort(resume.sessionKey, resume.minted)
      return host.sendJson(res, 429, {
        error: host._formatDelegateConcurrencyReject({
          isReview: slotOpts.isReview,
          parentBucketKey: slotOpts.parentBucketKey,
          queueFull: true,
        }),
        failure_class: 'capacity_queue_full',
      })
    }
    runInput.capacityReserved = admit === 'slot'
    runInput.capacitySlotOpts = slotOpts
  }
  const isOriginInject = opts.callbackOnComplete === 'origin-inject'
  const created = store.create(targetAgentId, {
    sessionKey: resume.sessionKey,
    parentSessionKey,
    parentTraceId,
    queued: sm,
    kind: isOriginInject ? 'send_to_agent' : 'delegate',
    callback: isOriginInject ? 'origin-inject' : opts.callbackOnComplete === 'none' ? 'none' : 'stdout-wait',
    idempotencyKey: sm ? opts.idempotencyKey : undefined,
    parentEngine: deps.isDelegateNotifierEffective()
      ? host._resolveDelegateParentEngine(opts.callbackTarget?.sessionKey ?? parentSessionKey)
      : undefined,
    callbackOriginSessionKey: opts.callbackTarget?.sessionKey,
    callbackOriginUserId: opts.callbackTarget?.userId,
  })
  if ('error' in created) {
    host._delegateResume!.abort(resume.sessionKey, resume.minted)
    releaseAsyncCreateSlot(host, sm, runInput, resume.sessionKey, slotOpts)
    return host.sendError(res, 503, 'too many in-flight delegate jobs')
  }
  if (created.reused) {
    host._delegateResume!.bindJob(resume.sessionKey, opts.idempotencyKey, created.jobId)
    releaseAsyncCreateSlot(host, sm, runInput, resume.sessionKey, slotOpts)
    const existing = store.snapshotOf(created.jobId)
    const state = existing?.state === 'queued' ? 'queued' : 'running'
    host._touchDelegateInflightSurface({
      jobId: created.jobId,
      parentSessionKey,
      agentId: targetAgentId,
      goal,
      state,
      userId: opts.callbackTarget?.userId ?? opts.requestUserId,
    })
    return host.sendJson(res, 200, { status: state, jobId: created.jobId, agentId: targetAgentId, sessionKey: resume.sessionKey })
  }
  return startAsyncDelegateJobExecution(host, res, store, sm, slotOpts, created.jobId, opts)
}

async function startAsyncDelegateJobExecution(
  host: DelegateRuntimeHost,
  res: ServerResponse,
  store: DelegateJobStore,
  sm: boolean,
  slotOpts: { parentBucketKey?: string; isReview: boolean },
  jobId: string,
  opts: {
    runInput: RunDelegateInput
    resume: { sessionKey: string; minted: boolean }
    targetAgentId: string
    goal: string
    parentSessionKey?: string
    requestUserId?: string
    callbackOnComplete?: 'origin-inject' | 'none'
    callbackTarget?: { sessionKey: string; userId?: string }
    idempotencyKey?: string
  },
): Promise<void> {
  const { runInput, resume, targetAgentId, goal, parentSessionKey, callbackOnComplete, callbackTarget } = opts
  runInput.backgroundJobId = jobId
  host._touchDelegateInflightSurface({
    jobId,
    parentSessionKey,
    agentId: targetAgentId,
    goal,
    state: sm ? 'queued' : 'running',
    userId: callbackTarget?.userId ?? opts.requestUserId,
  })
  host._delegateResume!.bindJob(resume.sessionKey, opts.idempotencyKey, jobId)
  if (callbackOnComplete === 'origin-inject' && callbackTarget) {
    const intent: SendToAgentIntent = {
      v: 1,
      jobId,
      originSessionKey: callbackTarget.sessionKey,
      userId: callbackTarget.userId,
      agentId: targetAgentId,
      goal,
      createdAt: Date.now(),
    }
    try {
      await host._persistSendToAgentIntent(intent)
      recordAssistantAcceptance(host, runInput, jobId)
    } catch (err) {
      host._delegateResume!.abort(resume.sessionKey, resume.minted)
      store.complete(jobId, { httpStatus: 503, body: { error: 'background callback persistence unavailable' } })
      releaseAsyncCreateSlot(host, sm, runInput, resume.sessionKey, slotOpts)
      host.log.warn('send_to_agent intent persist failed', { jobId }, err as Error)
      return host.sendError(res, 503, 'background callback persistence unavailable')
    }
    host._activeSendToAgentCallbacks.set(jobId, {
      originSessionKey: callbackTarget.sessionKey,
      userId: callbackTarget.userId,
      agentId: targetAgentId,
      goal,
    })
  }
  void host._runDelegateTask(runInput)
    .then((result) => settleAsyncDelegateResult(host, store, sm, runInput, jobId, targetAgentId, goal, result))
    .catch((err) => handleAsyncDelegateError(host, store, sm, runInput, jobId, targetAgentId, goal, err))
  return host.sendJson(res, 200, { status: 'running', jobId, agentId: targetAgentId, sessionKey: resume.sessionKey })
}

export async function handleDelegateTaskOp(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  req: IncomingMessage,
  res: ServerResponse,
  targetAgentId: string,
): Promise<void> {
  if (req.method !== 'POST') return host.sendError(res, 405, 'method not allowed')
  const contextRaw = readDelegateContextHeader(req, deps.DELEGATE_CONTEXT_HEADER)
  const entryContext = typeof contextRaw === 'string' ? deps.verifyDelegateContextToken(contextRaw) : null
  const taskboardBinding = entryContext ? deps.lookupTaskboardRunControl(entryContext.sessionKey) : undefined
  if (taskboardBinding?.closed) {
    return host.sendJson(res, 409, {
      error: 'USER_CANCELLED: task execution has finished',
      code: 'USER_CANCELLED',
      failure_class: 'cancelled',
    })
  }
  const taskboardControl = taskboardBinding?.control ?? undefined
  let leavePending: (() => void) | undefined
  try {
    leavePending = taskboardControl?.enterPending(entryContext!.sessionKey)
    const validated = await parseAndValidateDelegateBody(host, deps, req, res, targetAgentId, taskboardControl)
    if (!validated) return
    const auth = await resolveDelegateTaskAuth(
      host, deps, req, res, validated.parsed, targetAgentId, contextRaw, Boolean(entryContext), taskboardControl,
    )
    if (!auth) return
    const prepared = preflightResumeAndBuildInput(host, deps, req, res, {
      targetAgentId,
      goal: validated.goal,
      model: validated.model,
      memberName: validated.memberName,
      workspaceMode: validated.workspaceMode,
      parsed: validated.parsed,
      auth,
      parentTraceId: entryContext?.traceId,
      taskboardControl,
    })
    if (!prepared) return
    if (validated.parsed.async === true) {
      return await dispatchAsyncDelegateTask(host, deps, res, {
        ...prepared,
        targetAgentId,
        goal: validated.goal,
        parentSessionKey: auth.parentSessionKey,
        parentTraceId: entryContext?.traceId,
        requestUserId: host.getUserId(req),
      })
    }
    const result = await host._runDelegateTask(prepared.runInput)
    const mapped = host._delegateResultToHttp(result, targetAgentId)
    return host.sendJson(res, mapped.httpStatus, mapped.body)
  } catch (err) {
    if (deps.isTaskboardBodyTimeoutError(err)) return host.sendError(res, 408, err.message)
    if (deps.isTaskboardCancelledError(err)) {
      return host.sendJson(res, 409, { error: err.message, code: err.code, failure_class: 'cancelled' })
    }
    throw err
  } finally {
    leavePending?.()
  }
}

function sendDelegateWaitView(
  host: DelegateRuntimeHost,
  res: ServerResponse,
  jobId: string,
  view: DelegateJobWaitView,
): void {
  if (view.status === 'expired') {
    host.sendJson(res, 404, {
      status: 'expired',
      jobId,
      error: 'delegate job not found or expired',
      ...(view.failure_class ? { failure_class: view.failure_class } : {}),
    })
    return
  }
  if (view.status === 'queued') {
    host.sendJson(res, 200, {
      status: 'queued',
      jobId,
      state: 'queued',
      ...(view.sessionKey ? { sessionKey: view.sessionKey } : {}),
    })
    return
  }
  if (view.status === 'running') {
    host.sendJson(res, 200, {
      status: 'running',
      jobId,
      ...(view.sessionKey ? { sessionKey: view.sessionKey } : {}),
    })
    return
  }
  if (view.status === 'failed') {
    const capacity =
      view.failure_class === 'capacity_timeout' || view.failure_class === 'capacity_queue_full'
    host.sendJson(res, capacity ? 429 : 200, {
      ...view.body,
      status: 'failed',
      jobId,
      httpStatus: view.httpStatus,
      failure_class: view.failure_class,
      failure_detail: view.failure_detail,
      state: view.state,
    })
    return
  }
  host.sendJson(res, 200, { ...view.body, status: 'done', jobId, httpStatus: view.httpStatus })
}

export async function handleDelegateWaitOp(
  host: DelegateRuntimeHost,
  deps: DelegateRuntimeDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') return host.sendError(res, 405, 'method not allowed')
  const body = await host.readBody(req)
  let parsed: { jobId?: unknown; waitMs?: unknown; handoffOnRunning?: unknown; goal?: unknown }
  try {
    parsed = JSON.parse(body) as typeof parsed
  } catch (err) {
    void err
    return host.sendError(res, 400, 'invalid JSON')
  }
  const jobId = typeof parsed.jobId === 'string' ? parsed.jobId.trim() : ''
  if (!jobId) return host.sendError(res, 400, 'jobId required')
  const store = host._ensureDelegateJobStore()
  const waitMs = deps.resolveDelegateWaitMs(parsed.waitMs)
  const token = readDelegateContextHeader(req, deps.DELEGATE_CONTEXT_HEADER)
  const caller = token ? deps.verifyDelegateContextToken(token) : undefined
  if (caller?.traceId && !res.destroyed) {
    noteDelegatePoll(host.sessions.getByKey(caller.sessionKey), caller.traceId, jobId, waitMs)
  }
  const view = await store.wait(jobId, waitMs)
  if (res.destroyed) return
  if (parsed.handoffOnRunning === true && (view.status === 'running' || view.status === 'queued')) {
    if (await deps.handoffDelegateWait(host, req, jobId, parsed.goal)) {
      return host.sendJson(res, 200, { status: 'deferred', jobId })
    }
  }
  if (view.status === 'done' || view.status === 'failed') {
    try {
      const live = store.snapshotOf(jobId)
      if (live?.kind === 'delegate' && live.callback === 'origin-inject' && live.callbackOriginSessionKey) {
        return host.sendJson(res, 200, { status: 'deferred', jobId })
      }
      store.markResultConsumed(jobId)
    } catch (err) {
      host.log.warn('delegate wait consume mark failed', { jobId }, err as Error)
    }
  }
  return sendDelegateWaitView(host, res, jobId, view)
}

export async function runTaskboardDelegateOp(
  host: DelegateRuntimeHost,
  input: PatrolDelegateInput,
): Promise<PatrolDelegateResult> {
  const result = await host._runDelegateTask({
    targetAgentId: input.agentId,
    goal: input.goal,
    context: input.context,
    sourceAgent: 'taskboard',
    modelPolicy: 'taskboard-stage-agent-auto',
    delegationGuardOwnerKey: `taskboard-run:${input.sessionKey}`,
    taskboardControl: input.control,
    toolsets: input.toolsets ?? undefined,
    depth: 0,
    effort: input.effort ?? undefined,
    model: input.model,
    sessionKey: input.sessionKey,
    channel: 'taskboard',
    idleTimeoutMs: input.timeoutSec * 1_000,
    projectId: input.projectId,
    workspaceCwd: input.workspaceCwd,
    runContext: input.runContext,
    frozenProjectContext: input.frozenProjectContext,
  })
  await input.control?.waitForDescendants(input.sessionKey)
  const children = input.control?.childResults() ?? []
  const ownOutput = result.kind === 'completed' ? result.output : ''
  const childOutput = children
    .map((child) => [
      `### 子任务 · ${child.agentId}`,
      `执行模型：${child.actualModel ?? '未记录'}${child.cancelled ? ' · 已停止' : child.error ? ' · 失败' : ' · 已完成'}`,
      child.output,
      child.error ? `执行说明：${child.error}` : '',
    ].filter(Boolean).join('\n\n'))
    .join('\n\n')
  const output = childOutput
    ? `## 子任务执行记录\n\n${childOutput}\n\n---\n\n## 主任务结果\n\n${ownOutput}`
    : ownOutput
  if (result.kind !== 'completed') {
    return {
      ok: false,
      output,
      summaryOutput: ownOutput,
      error: result.message,
      cancelled:
        result.kind === 'rejected' && (result.cancelled === true || result.failureClass === 'cancelled'),
      usageIncludesDescendants: children.length > 0,
      costImprecise: true,
    }
  }
  const members = [result, ...children]
  const sumKnown = (field: 'tokensIn' | 'tokensOut' | 'costUsd') =>
    members.every((member) => typeof member[field] === 'number')
      ? members.reduce((sum, member) => sum + (member[field] as number), 0)
      : null
  return {
    ok: result.ok && !result.timedOut,
    summaryOutput: result.output,
    usageIncludesDescendants: children.length > 0,
    output,
    error: result.error,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    tokensIn: sumKnown('tokensIn'),
    tokensOut: sumKnown('tokensOut'),
    costUsd: sumKnown('costUsd'),
    costImprecise:
      members.some((member) => member.costImprecise === true) ||
      members.some((member) => member.costUsd == null),
  }
}
