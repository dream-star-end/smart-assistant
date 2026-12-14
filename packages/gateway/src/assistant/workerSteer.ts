import { randomUUID } from 'node:crypto'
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
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'
import { isPlatformAgentId } from '../delegateModel.js'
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
  readonly status?: AssistantDispatchResponse['status']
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

function isCancelledResultTerminal(cancelRes: unknown): boolean {
  const res = cancelRes as { cancelled?: boolean; state?: string } | undefined
  return Boolean(res?.cancelled === false && typeof res.state === 'string' && TERMINAL_CANCEL_STATES.has(res.state))
}

function buildSteeredDispatchRequest(
  worker: AssistantWorkerLiveSnapshot,
  op: ReturnType<AssistantCallbackInbox['byJob']>,
  message: string,
  milestone: ReturnType<typeof getAssistantWorkerMilestone>,
): AssistantDispatchRequest {
  const baseGoal = (op?.request?.goal || worker.goal || '继续完成后台任务').trim().slice(0, 44000)
  const progress = milestone ? `${milestone.phase}（${milestone.liveHint}）` : worker.liveHint?.trim() || ''
  const steeredGoal = progress
    ? `${baseGoal}\n\n【此前执行进度】\n${progress}\n\n【用户最新补充要求】\n${message}`
    : `${baseGoal}\n\n【用户最新补充要求】\n${message}`
  const targetAgentId = op?.request?.targetAgentId ?? op?.routeDecision?.targetAgentId ?? worker.agentId
  const req = op?.request
  return {
    goal: steeredGoal,
    parentSessionKey: worker.parentSessionKey,
    operationId: randomUUID(),
    confirmed: true,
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
  if (worker.terminal) throw new AssistantError(409, 'JOB_ALREADY_TERMINAL')

  const native = await io.tryNativeSteer?.(userId, worker, message)
  if (native?.ok) {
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

  const milestone = getAssistantWorkerMilestone(jobId)
  const op = io.inbox.byJob(jobId)
  markSteeredReplacedJob(jobId)
  let cancelRes: unknown
  try {
    cancelRes = await io.cancel(userId, jobId, worker.parentSessionKey)
  } catch (err) {
    unmarkSteeredReplacedJob(jobId)
    throw err
  }
  if (isCancelledResultTerminal(cancelRes)) {
    unmarkSteeredReplacedJob(jobId)
    throw new AssistantError(409, 'JOB_ALREADY_TERMINAL')
  }
  io.inbox.updateOperationStatus(jobId, 'cancelled')

  const steerReq = buildSteeredDispatchRequest(worker, op, message, milestone)
  const dispatch = await dispatchFn(worker.parentSessionKey, steerReq, {
    ...(op?.routeDecision ? { precomputedDecision: op.routeDecision } : {}),
    pushReason: 'worker_steered',
  })
  return {
    ok: true,
    mode: 'cancel_and_redispatch',
    jobId: dispatch.jobId,
    replacedJobId: jobId,
    agentId: dispatch.agentId,
    status: dispatch.status,
    message: '已按你的最新补充要求调整后台任务并继续执行。',
  }
}
