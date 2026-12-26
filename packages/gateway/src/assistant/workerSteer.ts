import { personalRisk } from './autonomyDispatch.js'
import { sha256Hex } from '@openclaude/kernel'
import {
  isDelegateTerminalState,
  type AssistantDispatchRequest,
  type AssistantDispatchResponse,
  type AssistantInflightItem,
  type AssistantInflightPushReason,
  type AssistantRouteDecision,
  type AssistantWorkerSteerResponse,
} from '@openclaude/protocol'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import { isPlatformAgentId } from '../contracts/delegateTarget.js'
import { antigravityRoot } from '../engine/antigravityPlatform.js'
import {
  lookupRemoteSwarmRuntimeForSession,
  remoteSwarmLocationForSession,
} from '../remoteSwarmRuntime.js'
import { getDefaultRoundtableManager } from '../roundtable/roundtableManager.js'
import { createNativeSwarmWakeTarget, injectSwarmDirective } from '../swarmCommand.js'
import type { AssistantRoutesIo, OwnedSession } from '../routes/assistant.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { getAssistantWorkerMilestone } from './liveMilestone.js'
import { AssistantError, type Body, field, sameAssistantUserId } from './operations.js'

const STEERED_REPLACED_JOB_TTL_MS = 5 * 60_000
const MAX_STEERED_REPLACED_JOBS = 512
const steeredReplacedJobs = new Map<string, number>()

function pruneSteeredReplacedJobs(now: number): void {
  for (const [id, expiresAt] of steeredReplacedJobs) {
    if (expiresAt <= now) steeredReplacedJobs.delete(id)
  }
  while (steeredReplacedJobs.size > MAX_STEERED_REPLACED_JOBS) {
    const oldest = steeredReplacedJobs.keys().next().value
    if (!oldest) break
    steeredReplacedJobs.delete(oldest)
  }
}

export function markSteeredReplacedJob(jobId: string, now = Date.now()): void {
  pruneSteeredReplacedJobs(now)
  steeredReplacedJobs.set(jobId, now + STEERED_REPLACED_JOB_TTL_MS)
}

export function unmarkSteeredReplacedJob(jobId: string): void {
  steeredReplacedJobs.delete(jobId)
}

export function isSteeredReplacedJob(jobId: string, now = Date.now()): boolean {
  const expiresAt = steeredReplacedJobs.get(jobId)
  if (expiresAt === undefined) return false
  if (expiresAt <= now) {
    steeredReplacedJobs.delete(jobId)
    return false
  }
  return true
}

export interface AssistantWorkerLiveSnapshot {
  readonly jobId: string
  readonly agentId: string
  readonly state:
    | AssistantDispatchResponse['status']
    | 'killed_by_cutover'
    | 'paused_for_cutover'
  readonly terminal: boolean
  readonly parentSessionKey: string
  readonly childSessionKey?: string
  readonly goal?: string
  readonly liveHint?: string
}

export interface AssistantNativeSteerResult {
  readonly ok: true
  readonly status?: AssistantWorkerSteerResponse['status']
  readonly message?: string
}

type ActiveSwarmTargetRunner = {
  getActiveSwarmTarget?: () => { brainDir: string; conversationId: string } | null
}

function isOperationTerminalStatus(status: AssistantDispatchResponse['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function createAssistantInspectWorkerFn(
  gw: Gateway,
  inbox: AssistantCallbackInbox,
  owner: (userId: string, id: string) => Promise<OwnedSession | null>,
  containerUid?: string,
) {
  return async (
    userId: string,
    jobId: string,
    parentKey?: string,
  ): Promise<AssistantWorkerLiveSnapshot | null> => {
    const job = gw._ensureDelegateJobStore().snapshotOf(jobId)
    const surface = gw._ensureDelegateInflightSurface().get(jobId)
    const op = inbox.byJob(jobId)
    if (!job && !surface && !op) return null

    if (job?.callbackOriginUserId && !sameAssistantUserId(job.callbackOriginUserId, userId, containerUid)) {
      return null
    }
    const surfaceUserId = (surface as { userId?: string } | undefined)?.userId
    if (surfaceUserId && !sameAssistantUserId(surfaceUserId, userId, containerUid)) {
      return null
    }
    if (op?.userId && !sameAssistantUserId(op.userId, userId, containerUid)) {
      return null
    }

    const parentSessionKey =
      job?.parentSessionKey ?? surface?.parentSessionKey ?? op?.request?.parentSessionKey ?? ''
    const origin = parseOriginWebchatSessionKey(parentSessionKey)
    if (!origin) return null
    if (parentKey && parentKey !== parentSessionKey) return null
    if (!(await owner(userId, origin.peerId))) return null

    const state = job
      ? job.state
      : surface
        ? surface.state
        : op!.status
    const terminal = job
      ? isDelegateTerminalState(job.state)
      : surface
        ? isDelegateTerminalState(surface.state)
        : isOperationTerminalStatus(op!.status) || inbox.hasCallbackForJob(userId, jobId)

    return {
      jobId,
      agentId: job?.agentId ?? surface?.agentId ?? op?.agentId ?? 'main',
      state,
      terminal,
      parentSessionKey,
      childSessionKey: job?.sessionKey ?? op?.sessionKey,
      goal: op?.request?.goal ?? surface?.goal,
      liveHint: surface?.liveHint,
    }
  }
}

async function trySteerActiveRoundtable(
  childSessionKey: string,
  message: string,
): Promise<AssistantNativeSteerResult | null> {
  const manager = getDefaultRoundtableManager()
  if (!manager) return null
  const peerId = childSessionKey.split(':').pop() ?? ''
  const session =
    manager.getBySessionKey(childSessionKey) ??
    (peerId ? manager.getBySessionId(peerId) : undefined)
  if (!session || session.getStage() === 'concluded') return null
  const result = session.steer({ target: 'all', message })
  if (!result.ok) return null
  return {
    ok: true,
    status: 'running',
    message: '已将最新补充要求实时传达给当前圆桌讨论。',
  }
}

async function trySteerActiveSwarm(
  gw: Gateway,
  userId: string,
  childSessionKey: string,
  message: string,
): Promise<AssistantNativeSteerResult | null> {
  const childSession = gw.sessions.getByKey(childSessionKey)
  const activeNative = (childSession?.runner as ActiveSwarmTargetRunner | undefined)?.getActiveSwarmTarget?.()
  if (activeNative?.brainDir && activeNative.conversationId) {
    const res = await injectSwarmDirective({
      brainDir: activeNative.brainDir,
      conversationId: activeNative.conversationId,
      target: 'coordinator',
      message,
      sender: `user:${userId}`,
      wakeTarget: createNativeSwarmWakeTarget(activeNative.brainDir, activeNative.conversationId),
    })
    if (res.ok) {
      return {
        ok: true,
        status: 'running',
        message: '已将最新补充要求实时传达给并行协作团队。',
      }
    }
  }

  const remoteRuntime = lookupRemoteSwarmRuntimeForSession(childSessionKey)
  if (!remoteRuntime) return null
  const remoteLoc = remoteSwarmLocationForSession(childSessionKey, antigravityRoot())
  const res = await injectSwarmDirective({
    brainDir: remoteLoc.brainDir,
    conversationId: remoteLoc.swarmId,
    target: 'coordinator',
    message,
    sender: `user:${userId}`,
    wakeTarget: ctx => {
      const outcome = remoteRuntime.onExternalBoardWrite(childSessionKey, {
        seq: ctx.seq,
        target: ctx.target,
      })
      return outcome?.woke
        ? { status: 'woken', detail: 'remote_swarm_runtime' }
        : { status: 'board_only_unwoken', detail: 'remote_swarm_no_active_receiver' }
    },
  })
  if (!res.ok) return null
  return {
    ok: true,
    status: 'running',
    message: '已将最新补充要求实时传达给并行协作团队。',
  }
}

export function createAssistantNativeSteerFn(gw: Gateway) {
  return async (
    userId: string,
    worker: AssistantWorkerLiveSnapshot,
    message: string,
  ): Promise<AssistantNativeSteerResult | null> => {
    const childKey = worker.childSessionKey?.trim()
    if (!childKey) return null
    const roundtable = await trySteerActiveRoundtable(childKey, message)
    if (roundtable) return roundtable
    return trySteerActiveSwarm(gw, userId, childKey, message)
  }
}

function sessionKeyOf(session: OwnedSession): string {
  return `agent:${session.agentId}:webchat:dm:${session.sessionId}`
}

const TERMINAL_CANCEL_STATES = new Set(['completed', 'failed', 'cancelled', 'killed_by_cutover'])

// A source job can have only one outstanding handoff, even across HTTP retries,
// changing progress hints or a gateway restart. The dispatch ledger retains an
// empty reservation on ambiguous acceptance; never bypass it with a fresh UUID.
function steerOperationId(
  inbox: AssistantCallbackInbox,
  worker: AssistantWorkerLiveSnapshot,
  userId: string,
): string {
  const seed = JSON.stringify([worker.parentSessionKey, worker.jobId])
  let operationId = `steer-${sha256Hex(seed)}`
  let previous = inbox.getOperation(operationId)
  while (previous) {
    if (!previous.jobId || (previous.status !== 'cancelled' && previous.status !== 'failed')) {
      throw new AssistantError(409, 'STEER_REPLACEMENT_PENDING')
    }
    // Only a definitively failed or rolled-back replacement permits a new attempt.
    operationId = `steer-${sha256Hex(operationId)}`
    previous = inbox.getOperation(operationId)
  }
  if (inbox.listPendingConfirmations(userId).some(c => c.operationId === operationId)) {
    throw new AssistantError(409, 'STEER_CONFIRMATION_REQUIRED')
  }
  return operationId
}

async function cancelForHandoff(io: AssistantRoutesIo, userId: string, jobId: string, parentKey: string) {
  markSteeredReplacedJob(jobId)
  try {
    const result = (await io.cancel(userId, jobId, parentKey)) as {
      ok?: boolean
      cancelled?: boolean
      state?: string
    } | undefined
    if (result?.cancelled === false && result.state && TERMINAL_CANCEL_STATES.has(result.state)) {
      throw new AssistantError(409, 'JOB_ALREADY_TERMINAL')
    }
    if (result?.cancelled !== true || result.ok === false || (result.state && result.state !== 'cancelled')) {
      throw new AssistantError(409, 'STEER_CANCEL_UNCONFIRMED')
    }
  } catch (error) {
    unmarkSteeredReplacedJob(jobId)
    throw error
  }
}

function buildSteeredDispatchRequest(
  worker: AssistantWorkerLiveSnapshot,
  op: ReturnType<AssistantCallbackInbox['byJob']>,
  message: string,
  milestone: ReturnType<typeof getAssistantWorkerMilestone>,
  operationId: string,
): AssistantDispatchRequest {
  const baseGoal = (op?.request?.goal || worker.goal || '继续完成后台任务').trim()
  const progress = milestone ? `${milestone.phase}（${milestone.liveHint}）` : worker.liveHint?.trim() || ''
  // Confirmation titles show only the beginning of the goal. The new instruction
  // must be visible even when the original brief is long.
  const steeredGoal = [
    `【用户最新补充要求】\n${message}`,
    `【原任务】\n${baseGoal}`,
    ...(progress ? [`【此前执行进度】\n${progress}`] : []),
  ].join('\n\n')
  if (steeredGoal.length > 64000) throw new AssistantError(400, 'STEER_GOAL_TOO_LONG')
  const targetAgentId = op?.request?.targetAgentId ?? op?.routeDecision?.targetAgentId ?? worker.agentId
  const req = op?.request
  return {
    goal: steeredGoal,
    replacesJobId: worker.jobId,
    parentSessionKey: worker.parentSessionKey,
    operationId,
    ...(req?.context ? { context: req.context } : {}),
    ...(isPlatformAgentId(targetAgentId) ? { targetAgentId } : {}),
    ...(req?.model ? { model: req.model } : {}),
    ...(req?.effort ? { effort: req.effort } : {}),
    ...(req?.execMode ? { execMode: req.execMode } : {}),
    ...(req?.notifyPolicy ? { notifyPolicy: req.notifyPolicy } : {}),
  }
}

async function resolveFallbackParentKey(
  io: AssistantRoutesIo,
  userId: string,
  op: ReturnType<AssistantCallbackInbox['byJob']>,
  item: AssistantInflightItem | undefined,
  parentKey: string | undefined,
): Promise<string | null> {
  const itemOwner = item?.parentSessionId ? await io.owner(userId, item.parentSessionId) : null
  const resolved = op?.request?.parentSessionKey ?? (itemOwner ? sessionKeyOf(itemOwner) : parentKey ?? '')
  const origin = parseOriginWebchatSessionKey(resolved)
  if (!origin || (parentKey && parentKey !== resolved)) return null
  return (await io.owner(userId, origin.peerId)) ? resolved : null
}

async function resolveWorkerForSteer(
  io: AssistantRoutesIo,
  userId: string,
  jobId: string,
  parent: OwnedSession | null,
): Promise<AssistantWorkerLiveSnapshot | null> {
  const parentKey = parent ? sessionKeyOf(parent) : undefined
  if (io.inspectWorker) return io.inspectWorker(userId, jobId, parentKey)
  const op = io.inbox.byJob(jobId)
  if (op && !sameAssistantUserId(op.userId, userId)) return null
  const workersRes = await io.workers(userId).catch(() => ({ items: [] as AssistantInflightItem[] }))
  const item = workersRes.items.find(w => w.jobId === jobId || w.id === jobId)
  if (!op && !item) return null
  const resolvedParentKey = await resolveFallbackParentKey(io, userId, op, item, parentKey)
  if (!resolvedParentKey) return null
  const rawState = item?.state ?? op!.status
  return {
    jobId,
    agentId: item?.agentId ?? op?.agentId ?? 'main',
    state: rawState,
    terminal: isOperationTerminalStatus(rawState),
    parentSessionKey: resolvedParentKey,
    childSessionKey: op?.sessionKey,
    goal: op?.request?.goal ?? item?.title,
    liveHint: item?.liveHint,
  }
}

const activeSteers = new WeakMap<AssistantCallbackInbox, Set<string>>()

export async function executeWorkerSteer(
  io: AssistantRoutesIo,
  userId: string,
  jobId: string,
  body: Body,
  parent: OwnedSession | null,
  dispatchFn: (
    parentKey: string,
    input: AssistantDispatchRequest,
    opts: { precomputedDecision?: AssistantRouteDecision; pushReason?: AssistantInflightPushReason },
  ) => Promise<AssistantDispatchResponse>,
): Promise<AssistantWorkerSteerResponse> {
  const message = field(body, 'message', 16000)
  if (!message) throw new AssistantError(400, 'MESSAGE_REQUIRED')
  const worker = await resolveWorkerForSteer(io, userId, jobId, parent)
  if (!worker) throw new AssistantError(404, 'JOB_NOT_FOUND')
  const op = io.inbox.byJob(jobId)
  if (worker.terminal || (op && isOperationTerminalStatus(op.status)) || isSteeredReplacedJob(jobId)) {
    throw new AssistantError(409, 'JOB_ALREADY_TERMINAL')
  }

  const active = activeSteers.get(io.inbox) ?? new Set<string>()
  if (active.has(jobId)) throw new AssistantError(409, 'STEER_IN_PROGRESS')
  activeSteers.set(io.inbox, active)
  active.add(jobId)
  try {
    // A new outward or destructive instruction is never covered by the
    // original task. Go through the same confirmation path as a fresh request.
    const mustReview = io.coordination?.uid === userId && personalRisk({goal:message})
    const native = mustReview ? undefined : await io.tryNativeSteer?.(userId, worker, message)
    if (native?.ok) {
      if (io.coordination?.uid === userId) {
        try { io.inbox.context.amended(userId,worker.parentSessionKey,jobId,message,Date.now()) }
        catch (error) { io.warn(error) } // already accepted, never re-steer on bookkeeping failure
      }
      io.emitInflightPush?.(userId, 'worker_steered', jobId)
      return {
        ok: true,
        mode: 'native_steer',
        jobId,
        agentId: worker.agentId,
        status: native.status ?? (worker.state === 'queued' ? 'queued' : 'running'),
        message: native.message ?? '已将最新补充要求实时传达给后台任务。',
      }
    }

    const operationId = steerOperationId(io.inbox, worker, userId)
    const milestone = getAssistantWorkerMilestone(jobId)
    const steerReq = buildSteeredDispatchRequest(worker, op, message, milestone, operationId)
    // The amended goal is a new instruction: use normal routing and confirmation,
    // never the original decision or its approval.
    const dispatch = await dispatchFn(worker.parentSessionKey, steerReq, { pushReason: 'worker_steered' })
    if (dispatch.status === 'direct_reply') throw new AssistantError(409, 'STEER_REPLACEMENT_NOT_ACCEPTED')
    if (dispatch.status === 'needs_user' || dispatch.requiresConfirmation) {
      throw new AssistantError(409, 'STEER_CONFIRMATION_REQUIRED')
    }
    await completeSteerHandoff(io, userId, jobId, worker.parentSessionKey, dispatch)
    return {
      ok: true,
      mode: 'cancel_and_redispatch',
      jobId: dispatch.jobId,
      replacedJobId: jobId,
      agentId: dispatch.agentId,
      status: dispatch.status,
      message: '已按你的最新补充要求调整后台任务并继续执行。',
    }
  } finally {
    active.delete(jobId)
  }
}

export async function completeSteerHandoff(
  io: AssistantRoutesIo, userId: string, jobId: string, parentKey: string, dispatch: AssistantDispatchResponse,
) {
  if (
    !dispatch.ok ||
    !dispatch.jobId?.trim() ||
    dispatch.jobId.trim() === jobId ||
    dispatch.reused ||
    !['queued', 'running', 'completed'].includes(dispatch.status)
  ) {
    throw new AssistantError(409, 'STEER_REPLACEMENT_NOT_ACCEPTED')
  }

  // A terminal callback may have overtaken the acceptance response.
  const current = io.inbox.byJob(dispatch.jobId)?.status
  if (current === 'failed' || current === 'cancelled') {
    throw new AssistantError(409, 'STEER_REPLACEMENT_NOT_ACCEPTED')
  }

  try {
    await cancelForHandoff(io, userId, jobId, parentKey)
  } catch (error) {
    // The source may have finished while routing. Do not leave a second
    // worker running, or convert a real completion into a cancellation.
    if (dispatch.status !== 'completed' && current !== 'completed') {
      try {
        await cancelForHandoff(io, userId, dispatch.jobId, parentKey)
        io.inbox.updateOperationStatus(dispatch.jobId, 'cancelled')
        io.emitInflightPush?.(userId, 'worker_cancelled', dispatch.jobId)
      } catch (rollbackError) {
        io.warn(rollbackError)
        throw new AssistantError(409, 'STEER_HANDOFF_UNCONFIRMED')
      }
    }
    throw error
  }
  // A projection failure after confirmed cancellation must NOT roll back
  // the only remaining worker.
  io.inbox.updateOperationStatus(jobId, 'cancelled')
  io.emitInflightPush?.(userId, 'worker_cancelled', jobId)
}
