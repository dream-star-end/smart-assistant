import { postLocalDelegate } from '../transport/localDelegate.js'
import { isEngineLocalTurnExempt } from '../gatewayRuntimeSettings.js'
import { createLogger } from '../logger.js'
import { sendJobId } from './receiptLedger.js'
import { attachOffice, markOfficeHeartbeat } from './officeControl.js'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { listClientSessions, paths, upsertClientSession } from '@openclaude/storage'
import {
  ASSISTANT_DEFAULT_MODEL_MAP,
  ASSISTANT_PRIMARY_SESSION_PREFIX,
  isAssistantPrimarySessionId,
  isDelegateTerminalState,
  type AssistantArtifactRef,
  type AssistantDispatchRequest,
  type AssistantDispatchResponse,
  type AssistantInflightItem,
  type AssistantInflightPushReason,
  type AssistantRouteDecision,
} from '@openclaude/protocol'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import type { AssistantRoutesIo } from '../routes/assistant.js'
import { stripSwarmCommandPrefix } from '../contracts/assistantDispatch.js'
import type { CronOriginFireResult } from '../cronOriginSession.js'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import type { CronDeliveryContext, CronJob } from '../cronTypes.js'
import { postCronOriginInject, readV3CronOriginInjectConfig } from '../v3CronOriginInject.js'
import type { V3WechatOutboundConfig } from '../v3WechatOutbound.js'
import { executeAssistantAction } from './actions.js'
import type { DelegateCallbacksHost } from '../delegateCallbacks.js'
import type { DelegateJobSnapshot } from '../delegateJobs.js'
import { callbackPayloadFromDurableJob } from '../contracts/delegateCallbackPayload.js'
import { type ArtifactDirs, extractAssistantArtifacts } from './artifacts.js'
import { PERSONAL_MODELS, ROUTINE_MODEL } from './routerLoader.js'
import { installAssistantContext } from './contextBrief.js'
import { AssistantOffice } from './office.js'
import { createClusterBoardLookup, type ClusterBoardLookup } from './clusterBoard.js'
import { AssistantClusterRuntime } from './clusterRuntime.js'
import { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantCallbackDelivery, resolveEffectiveNotifyPolicy } from './callbackDelivery.js'
import { classifyHeuristically, type DecisionRouter } from './decisionRouter.js'
import { personalRisk } from './autonomyDispatch.js'
import { createPendingConfirmationOutcome } from './confirmations.js'
import { fromSurface, inferWorkerPhase } from './inflight.js'
import {
  broadcastAssistantInflightToWsClients,
  createInflightPushEmitter,
  type AssistantInflightPushBroadcaster,
} from './inflightPush.js'
import {
  clearAssistantWorkerMilestone,
  getAssistantWorkerMilestone,
  setAssistantMilestoneListener,
} from './liveMilestone.js'
import {
  archiveWithMasterBridge,
  formatAssistantCallbackChatAppsText,
  listSessionsWithMasterBridge,
  ownerWithMasterBridge,
  peekWithMasterBridge,
  pushMasterChatAppsOutcome,
  readVisibleSurfaceWithMasterBridge,
  resolvePlatformDecisionWithMasterBridge,
  syncMasterChatAppsPrefs,
  type MasterChatAppsPushInput,
  type MasterSessionsBridge, readCoordinationProof,
} from './masterSessionsBridge.js'
import { hydrateColdAssistantParent } from './coldParentHydrate.js'
import { createAssistantSchedulesPort, deliverAssistantCronOrigin } from './schedules.js'
import {
  AssistantError,
  AssistantOperations,
  assistantUserIdCandidates,
  sameAssistantUserId,
} from './operations.js'
import { isSteeredReplacedJob } from './workerSteer.js'
import { enableAssistantOrchestratorSession, isAssistantOrchestratorSession } from './orchestratorGuard.js'
import { createAssistantInspectWorkerFn, createAssistantNativeSteerFn } from './workerSteer.js'

import {
  mapTerminalState,
  notifyAssistantDelegateTerminal,
  registerAssistantTerminalHook,
} from './runtimeHooks.js'

const failureLog = createLogger({ module: 'runtime' })

export {
  assistantUserIdCandidates,
  broadcastAssistantInflightToWsClients,
  notifyAssistantDelegateTerminal,
  registerAssistantTerminalHook,
  sameAssistantUserId,
}
export { loadDecisionRouter, type LoadDecisionRouterOptions } from './routerLoader.js'

export const ORPHAN_OPERATION_TIMEOUT_MS = 2 * 60_000

export function buildModelFallbackDelegatePayload<
  T extends { model?: string; goal: string; execMode?: AssistantRouteDecision['execMode'] },
>(payload: T): Omit<T, 'model'> {
  const { model: _droppedModel, ...rest } = payload
  if (rest.execMode === 'swarm_parallel' && /^\/swarm\s+/.test(rest.goal)) {
    return { ...rest, goal: stripSwarmCommandPrefix(rest.goal) }
  }
  return rest
}

function resolveReconcileError(
  job: DelegateJobSnapshot,
  extractedError: string | undefined,
): string | undefined {
  const bodyErr =
    typeof job.result?.body?.error === 'string' && job.result.body.error.trim()
      ? job.result.body.error.trim()
      : undefined
  if (job.failureDetail) return job.failureDetail
  if (bodyErr) return bodyErr
  if (job.state === 'cancelled') return '后台任务已取消'
  if (job.state === 'killed_by_cutover') return '后台任务因服务重启中断，请重试'
  if (job.state === 'failed') return '后台任务执行失败'
  return extractedError
}

function resolveReconcileUserId(
  inbox: AssistantCallbackInbox,
  op: ReturnType<AssistantCallbackInbox['byJob']>,
  job: DelegateJobSnapshot,
  originKey: string,
  canonicalUid?: string,
): string {
  const raw =
    op?.userId ||
    inbox.modes().find(m => m.sessionKey === originKey)?.userId ||
    job.callbackOriginUserId ||
    'default'
  return canonicalUid && (raw === 'default' || sameAssistantUserId(raw, canonicalUid))
    ? canonicalUid
    : raw
}

function enqueueReconciledCallback(
  inbox: AssistantCallbackInbox,
  op: ReturnType<AssistantCallbackInbox['byJob']>,
  job: DelegateJobSnapshot,
  originKey: string,
  userId: string,
  status: AssistantDispatchResponse['status'],
  opts: {
    goal?: string
    delivery?: Pick<AssistantCallbackDelivery, 'nudge'>
    extractArtifacts?: (userId: string, originSessionKey: string, text: string) => Promise<AssistantArtifactRef[]>
    pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
    now?: () => number
  },
): void {
  const extracted = callbackPayloadFromDurableJob(job)
  const error = resolveReconcileError(job, extracted.error)
  const bodyGoal = typeof job.result?.body?.goal === 'string' ? job.result.body.goal : undefined
  const goal = (opts.goal || bodyGoal || '后台任务').trim()
  const prefs = inbox.getPreferences(userId)
  const highRisk = Boolean(op?.routeDecision?.riskAlert || op?.routeDecision?.injectionRisk)
  const nowMs = opts.now ? opts.now() : Date.now()
  const notifyPolicy = resolveEffectiveNotifyPolicy(
    op?.routeDecision?.notifyPolicy ?? prefs.defaultNotifyPolicy,
    prefs,
    { highRisk, nowMs },
  )
  const { item, reused } = inbox.enqueueCallback({
    userId,
    originSessionKey: originKey,
    jobId: job.id,
    terminalVersion: 1,
    notifyPolicy,
    payload: {
      jobId: job.id,
      agentId: job.agentId,
      goal,
      ...(extracted.output ? { output: extracted.output } : {}),
      ...(error ? { error } : {}),
      ...(job.state === 'cancelled' ? { cancelled: true } : {}),
      _reconciled: true,
    },
  })
  if (!reused) {
    const event = status === 'cancelled' ? 'cancelled' : status === 'failed' ? 'failed' : 'completed'
    inbox.recordMetric({
      userId,
      event,
      jobId: job.id,
      durationMs: op ? Math.max(0, nowMs - op.createdAt) : undefined,
      createdAt: nowMs,
    })
    if (
      status !== 'cancelled' &&
      prefs.chatAppsSyncEnabled &&
      item.notifyPolicy !== 'quiet_pill' &&
      opts.pushChatAppsNotification
    ) {
      try {
        opts.pushChatAppsNotification(userId, {
          outboundId: `cb-${job.id}`,
          kind: 'callback',
          text: formatAssistantCallbackChatAppsText({ goal, output: extracted.output, error }),
        })
      } catch (err) {
        failureLog.warn('reconciled_chat_notification_failed', { errorType: err instanceof Error ? err.name : typeof err })
      }
    }
  }
  if (extracted.output && opts.extractArtifacts) {
    void opts
      .extractArtifacts(userId, originKey, extracted.output)
      .then(artifacts => {
        if (artifacts.length > 0) inbox.patchCallbackArtifacts(item.id, artifacts)
      })
      .catch(err => {
        failureLog.warn('reconciled_artifact_patch_failed', { errorType: err instanceof Error ? err.name : typeof err })
      })
  }
  if (item.state === 'pending') {
    opts.delivery?.nudge(userId, originKey, item.notifyPolicy)
  }
}

export function reconcileDelegateTerminal(
  inbox: AssistantCallbackInbox,
  job: DelegateJobSnapshot,
  opts: {
    goal?: string
    delivery?: Pick<AssistantCallbackDelivery, 'nudge'>
    canonicalUid?: string
    extractArtifacts?: (userId: string, originSessionKey: string, text: string) => Promise<AssistantArtifactRef[]>
    onTerminal?: (userId: string, jobId: string) => void
    pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
    now?: () => number
  } = {},
): boolean {
  if (job.callback === 'cron-origin-inject' || !isDelegateTerminalState(job.state)) return false
  clearAssistantWorkerMilestone(job.id)
  const op = inbox.byJob(job.id)
  const originKey = job.callbackOriginSessionKey ?? job.parentSessionKey
  if (!op && (!originKey || !isAssistantOrchestratorSession(originKey))) return false

  const status = mapTerminalState(job.state)
  if (op) inbox.updateOperationStatus(job.id, status)
  if (!originKey) {
    const fallbackUid = op?.userId ?? job.callbackOriginUserId ?? opts.canonicalUid
    if (fallbackUid) opts.onTerminal?.(fallbackUid, job.id)
    return true
  }

  const userId = resolveReconcileUserId(inbox, op, job, originKey, opts.canonicalUid)
  opts.onTerminal?.(userId, job.id)
  if (status === 'cancelled' && isSteeredReplacedJob(job.id)) return true
  if (inbox.hasCallbackForJob(userId, job.id)) return true
  enqueueReconciledCallback(inbox, op, job, originKey, userId, status, opts)
  return true
}

export function reconcileOrphanOperations(
  inbox: AssistantCallbackInbox,
  opts: {
    userId: string
    liveJobIds: ReadonlySet<string>
    lookupJob?: (jobId: string) => DelegateJobSnapshot | undefined
    delivery?: Pick<AssistantCallbackDelivery, 'nudge'>
    now?: number
    orphanTimeoutMs?: number
  },
): number {
  const now = opts.now ?? Date.now()
  const timeoutMs = opts.orphanTimeoutMs ?? ORPHAN_OPERATION_TIMEOUT_MS
  const activeOps = inbox.listActiveOperations(opts.userId)
  let reconciled = 0
  for (const op of activeOps) {
    if (op.jobId.startsWith('as-')) continue
    if (opts.liveJobIds.has(op.jobId)) {
      inbox.receipts.observeDelegate(opts.userId,op.operationId,true,now)
      continue
    }
    const snap = opts.lookupJob?.(op.jobId)
    if (snap && isDelegateTerminalState(snap.state)) {
      if (reconcileDelegateTerminal(inbox, snap, { delivery: opts.delivery })) reconciled++
      continue
    }
    if (snap) continue
    if (now - op.updatedAt < timeoutMs) continue
    if (inbox.receipts.observeDelegate(opts.userId,op.operationId,false,now)) continue
    clearAssistantWorkerMilestone(op.jobId)
    inbox.updateOperationStatus(op.jobId, 'failed')
    if (!inbox.hasCallbackForJob(opts.userId, op.jobId)) {
      const primary = inbox.getPrimarySession(opts.userId)
      const originKey = primary
        ? `agent:${primary.agentId}:webchat:dm:${primary.sessionId}`
        : inbox.modes().find(m => m.userId === opts.userId)?.sessionKey
      if (originKey) {
        const { item, reused } = inbox.enqueueCallback({
          userId: opts.userId,
          originSessionKey: originKey,
          jobId: op.jobId,
          terminalVersion: 1,
          notifyPolicy: 'quiet_pill',
          payload: {
            jobId: op.jobId,
            agentId: op.agentId || 'main',
            goal: op.request?.goal || '后台任务',
            error: '未能核实执行结果，请先核对原任务，避免重复执行',
            unknownReceipt: true,
            _reconciled: true,
          },
        })
        if (!reused) {
          inbox.recordMetric({
            userId: opts.userId,
            event: 'failed',
            jobId: op.jobId,
            durationMs: Math.max(0, now - op.createdAt),
            createdAt: now,
          })
        }
        if (item.state === 'pending') {
          opts.delivery?.nudge(opts.userId, originKey, item.notifyPolicy)
        }
      }
    }
    reconciled++
  }
  return reconciled
}

async function collectUserSessionIds(
  gw: Gateway,
  inbox: AssistantCallbackInbox,
  userId: string,
  containerUid?: string,
): Promise<Set<string>> {
  const ids = new Set((await listClientSessions(userId, { includeArchived: true })).sessions.map(s => s.id))
  for (const candidate of assistantUserIdCandidates(userId, containerUid)) {
    const primary = inbox.getPrimarySession(candidate)
    if (primary) ids.add(primary.sessionId)
  }
  for (const session of gw.sessions.sessions.values()) {
    if (sameAssistantUserId(session.userId, userId, containerUid) && session.channel === 'webchat' && session.peerId) {
      ids.add(session.peerId)
    }
  }
  return ids
}

function mergeSurfaceWorkers(
  surface: ReturnType<Gateway['_ensureDelegateInflightSurface']>,
  ids: ReadonlySet<string>,
  userCandidates: readonly string[],
  rows: Map<string, AssistantInflightItem>,
  liveJobIds: Set<string>,
): boolean {
  let degraded = surface.writeFailures > 0
  for (const id of ids) {
    for (const candidateUserId of userCandidates) {
      const page = surface.listForSessionId(id, { userId: candidateUserId, readOnly: true, limit: 50 })
      if (page.truncated || page.nextCursor) degraded = true
      for (const row of page.items) {
        const base = fromSurface(row)
        const isActive = base.state === 'running' || base.state === 'queued'
        const milestone = isActive ? getAssistantWorkerMilestone(row.jobId) : undefined
        const item: AssistantInflightItem = milestone
          ? {
              ...base,
              phase: milestone.phase,
              liveHint: milestone.liveHint,
              updatedAt: Math.max(base.updatedAt, milestone.updatedAt),
            }
          : base
        rows.set(row.jobId, item)
        if (isActive) liveJobIds.add(row.jobId)
      }
    }
  }
  return degraded
}

function mergeJobStoreWorkers(
  jobs: ReturnType<Gateway['_ensureDelegateJobStore']>,
  ids: ReadonlySet<string>,
  userId: string,
  rows: Map<string, AssistantInflightItem>,
  liveJobIds: Set<string>,
  containerUid?: string,
): void {
  for (const job of jobs.listNonTerminal()) {
    liveJobIds.add(job.id)
    const origin = parseOriginWebchatSessionKey(job.parentSessionKey ?? '')
    const ownerMismatch =
      job.callbackOriginUserId && !sameAssistantUserId(job.callbackOriginUserId, userId, containerUid)
    if (!origin || !ids.has(origin.peerId) || ownerMismatch) continue
    const row = rows.get(job.id)
    const state = job.state === 'running' ? 'running' : 'queued'
    const milestone = getAssistantWorkerMilestone(job.id)
    const liveHint = milestone?.liveHint || row?.liveHint || ''
    const existingPhase = row?.phase && row.phase !== '处理中' ? row.phase : undefined
    rows.set(job.id, {
      id: job.id,
      jobId: job.id,
      kind: 'worker',
      agentId: job.agentId,
      parentSessionId: origin.peerId,
      title: row?.title || job.agentId,
      liveHint,
      state,
      phase: milestone?.phase ?? existingPhase ?? inferWorkerPhase(job.agentId, liveHint, state),
      startedAt: job.createdAt ?? Date.now(),
      updatedAt: Math.max(job.lastActivityAt ?? 0, row?.updatedAt ?? 0, milestone?.updatedAt ?? 0) || Date.now(),
    })
  }
}

async function collectWorkerSnapshots(
  gw: Gateway,
  inbox: AssistantCallbackInbox,
  delivery: AssistantCallbackDelivery,
  userId: string,
  containerUid?: string,
): Promise<{ items: AssistantInflightItem[]; degraded: boolean }> {
  const surface = gw._ensureDelegateInflightSurface()
  const jobs = gw._ensureDelegateJobStore()
  const ids = await collectUserSessionIds(gw, inbox, userId, containerUid)
  const rows = new Map<string, AssistantInflightItem>()
  const liveJobIds = new Set<string>()
  const degraded = mergeSurfaceWorkers(
    surface,
    ids,
    assistantUserIdCandidates(userId, containerUid),
    rows,
    liveJobIds,
  )
  mergeJobStoreWorkers(jobs, ids, userId, rows, liveJobIds, containerUid)
  reconcileOrphanOperations(inbox, {
    userId,
    liveJobIds,
    lookupJob: jobId => jobs.snapshotOf(jobId),
    delivery,
  })
  return { items: [...rows.values()], degraded: degraded || surface.writeFailures > 0 }
}

interface RuntimePorts {
  delegation: typeof import('../delegateAssistantBridge.js').assistantDelegation
  snapshotPeekProjection: AssistantRoutesIo['snapshotPeekProjection']
  router: Promise<DecisionRouter>
  port(): number | undefined
  uid?: string
  dbPath?: string
  artifactDirs?: ArtifactDirs
  masterConfigProvider?: () => V3WechatOutboundConfig | null
  masterFetchImpl?: typeof fetch
  replay: DelegateCallbacksHost['injectSendToAgentCallback']
  sendLocal: DelegateCallbacksHost['trySendToAgentCallbackDispatch']
  resolveGoal?(jobId: string): string | undefined
  broadcastInflightPush?: AssistantInflightPushBroadcaster
  milestoneThrottleMs?: number
  chatPushRetryDelayMs?: number
  now?: () => number
}

export interface AssistantRuntimeBundle extends AssistantRoutesIo {
  onDelegateTerminal(job: DelegateJobSnapshot): void
  emitInflightPush(userId: string, reason: AssistantInflightPushReason, jobId?: string): void
  wrapCronOriginInject(
    job: CronJob,
    delivery: CronDeliveryContext,
    deliver: () => Promise<CronOriginFireResult>,
  ): Promise<CronOriginFireResult>
  stop(): void
}

function hydrateOrchestratorModes(inbox: AssistantCallbackInbox): void {
  for (const mode of inbox.modes()) {
    const peerId = parseOriginWebchatSessionKey(mode.sessionKey)?.peerId
    if (peerId && isAssistantPrimarySessionId(peerId)) {
      enableAssistantOrchestratorSession(mode.sessionKey)
    } else {
      inbox.setMode(mode.userId, mode.sessionKey, false)
    }
  }
  for (const primary of inbox.listPrimarySessions()) {
    enableAssistantOrchestratorSession(`agent:${primary.agentId}:webchat:dm:${primary.sessionId}`)
  }
}

function createAssistantSendFn(
  masterBridge: MasterSessionsBridge,
  ports: RuntimePorts,
): AssistantRoutesIo['send'] {
  return async (userId, { sessionId, agentId }, text, operationId) => {
    const sessionKey = `agent:${agentId}:webchat:dm:${sessionId}`
    const origin = parseOriginWebchatSessionKey(sessionKey)
    if (!origin) throw new AssistantError(400, 'INVALID_SESSION')
    const jobId = sendJobId(userId, sessionId, operationId)
    const clientMessageId = `sta-cb-${jobId}`
    const config = masterBridge.readConfig()
    if (!config && masterBridge.masterOnly) throw new AssistantError(503, 'SESSION_INJECTION_UNCONFIRMED')
    const result = config
      ? await postCronOriginInject({ sessionId, agentId, text, clientMessageId }, { config })
      : await ports.sendLocal({ origin, userId, text, clientMessageId, jobId })
    if (result.kind !== 'injected') {
      if (result.kind === 'model_rejected') throw new AssistantError(422, result.code)
      if (result.kind === 'in_flight' || result.kind === 'gone' || result.kind === 'fallback') {
        throw new AssistantError(409, 'SESSION_NOT_AVAILABLE')
      }
      throw new AssistantError(503, 'SESSION_INJECTION_UNCONFIRMED')
    }
    return { jobId, agentId, sessionKey, status: 'completed' }
  }
}

type AssistantDelegateWithFallbackFn = (
  req: IncomingMessage,
  input: Parameters<AssistantRoutesIo['delegate']>[1],
  fallbackUserId?: string,
) => ReturnType<AssistantRoutesIo['delegate']>

function createAssistantDelegateFn(
  gw: Gateway,
  ports: RuntimePorts,
): AssistantDelegateWithFallbackFn {
  return async (req, input, fallbackUserId) => {
    const origin = parseOriginWebchatSessionKey(input.parentSessionKey)
    const port = ports.port()
    if (!origin || !port) {
      throw new AssistantError(409, 'PARENT_NOT_LIVE')
    }
    if (!gw.sessions.getByKey(input.parentSessionKey)) {
      const hydrated = await hydrateColdAssistantParent(gw, req, origin, ports.uid, fallbackUserId)
      if (!hydrated) throw new AssistantError(409, 'PARENT_NOT_LIVE')
    }
    const context = ports.delegation.contextHeader(req.headers, origin)
    const { targetAgentId, modelExplicit, ...payload } = input
    const postDelegate = (body: Record<string, unknown>) =>
      postLocalDelegate(port, targetAgentId, context, body, origin.agentId)
    let result = await postDelegate(payload)
    // A rejected or ambiguous personal dispatch must not be retried without
    // its model: the worker default may be weaker or already running.
    if (!isEngineLocalTurnExempt() && !result.ok && payload.model && !modelExplicit && [400, 403, 422, 503].includes(result.status)) {
      result = await postDelegate(buildModelFallbackDelegatePayload(payload))
    }
    const receipt = (await result.json()) as Partial<Awaited<ReturnType<AssistantRoutesIo['delegate']>>>
    if (!result.ok) throw new AssistantError(result.status, 'DELEGATE_REJECTED')
    if (!receipt.jobId || receipt.agentId !== targetAgentId || !receipt.status) {
      throw new AssistantError(502, 'INVALID_DELEGATE_RECEIPT')
    }
    return { jobId: receipt.jobId, agentId: targetAgentId, sessionKey: receipt.sessionKey, status: receipt.status }
  }
}

function createAssistantCancelFn(
  gw: Gateway,
  owner: AssistantRoutesIo['owner'],
  cancelSingleDelegateJob: RuntimePorts['delegation']['cancelSingleDelegateJob'],
  containerUid?: string,
): AssistantRoutesIo['cancel'] {
  return async (userId, jobId, parentKey) => {
    const job = gw._ensureDelegateJobStore().snapshotOf(jobId)
    const parent = job?.parentSessionKey ?? gw._ensureDelegateInflightSurface().get(jobId)?.parentSessionKey
    const origin = parseOriginWebchatSessionKey(parent ?? '')
    const userMismatch =
      job?.callbackOriginUserId && !sameAssistantUserId(job.callbackOriginUserId, userId, containerUid)
    if (!origin || (parentKey && parentKey !== parent) || userMismatch || !(await owner(userId, origin.peerId))) {
      throw new AssistantError(404, 'JOB_NOT_FOUND')
    }
    const result = cancelSingleDelegateJob(gw._delegateCancelHost(), origin.peerId, jobId)
    if (!result.ok) throw new AssistantError(result.status, result.code)
    clearAssistantWorkerMilestone(jobId)
    return { ...result, jobId }
  }
}

function createMilestoneUserIdResolver(
  gw: Gateway,
  inbox: AssistantCallbackInbox,
): (jobId: string) => string | undefined {
  return (jobId: string) => {
    const op = inbox.byJob(jobId)
    if (op?.userId) return op.userId
    const job =
      typeof gw._ensureDelegateJobStore === 'function'
        ? gw._ensureDelegateJobStore().snapshotOf(jobId)
        : undefined
    if (job?.callbackOriginUserId) return job.callbackOriginUserId
    const surface =
      typeof gw._ensureDelegateInflightSurface === 'function'
        ? gw._ensureDelegateInflightSurface().get(jobId)
        : undefined
    const surfaceUserId = (surface as { userId?: string } | undefined)?.userId
    if (surfaceUserId) return surfaceUserId
    const parentKey = job?.parentSessionKey ?? surface?.parentSessionKey
    return parentKey ? inbox.modes().find(m => m.sessionKey === parentKey)?.userId : undefined
  }
}

function createChatAppsNotifier(opts: {
  gw: Gateway
  inbox: AssistantCallbackInbox
  masterBridge: MasterSessionsBridge
  isContainerOwner: (userId: string) => boolean
  normalizeUserId: (userId: string) => string
  retryDelayMs: number
}) {
  const retryTimers = new Set<ReturnType<typeof setTimeout>>()
  let stopped = false
  const push = (userId: string, input: MasterChatAppsPushInput) => {
    if (!opts.isContainerOwner(userId)) return
    const attempt = async (retried: boolean): Promise<void> => {
      if (stopped) return
      if (retried && !opts.inbox.getPreferences(opts.normalizeUserId(userId)).chatAppsSyncEnabled) return
      const outcome = await pushMasterChatAppsOutcome(
        opts.masterBridge.readConfig(),
        input,
        opts.masterBridge.fetchImpl,
      ).catch(() => 'unknown' as const)
      if (outcome === 'unavailable' && !retried && !stopped) {
        const timer = setTimeout(() => {
          retryTimers.delete(timer)
          void attempt(true)
        }, opts.retryDelayMs)
        timer.unref?.()
        retryTimers.add(timer)
        return
      }
      if (outcome === 'failed' || outcome === 'unknown' || outcome === 'unavailable') {
        opts.gw.log.warn('assistant_chat_push_unconfirmed', { kind: input.kind, outcome, retried })
      }
    }
    void attempt(false)
  }
  return {
    push,
    stop() {
      stopped = true
      for (const timer of retryTimers) clearTimeout(timer)
      retryTimers.clear()
    },
  }
}

function createAssistantSessionFn(): AssistantRoutesIo['create'] {
  return async (userId, id, title, agentId) => {
    const now = Date.now()
    const result = await upsertClientSession(
      { id, userId, title, agentId, pinned: false, messages: [], createdAt: now, updatedAt: now, lastAt: now },
      0,
    )
    if (result !== 'applied') throw new AssistantError(409, 'SESSION_CREATE_REJECTED')
  }
}

function buildClusterRiskDecision(
  node: { targetAgentId: string; modelTier: 'fast' | 'balanced' | 'heavy' },
  persisted: AssistantDispatchRequest,
): AssistantRouteDecision {
  const rule = classifyHeuristically(persisted)
  return {
    source: 'heuristic_rules',
    latencyMs: 0,
    routeAction: 'delegate_async',
    routeActionConfidence: 1,
    specialistKey: rule.specialistKey,
    specialistConfidence: rule.specialistConfidence,
    targetAgentId: node.targetAgentId || 'main',
    complexityTier: node.modelTier === 'fast' ? 'light' : node.modelTier === 'heavy' ? 'heavy' : 'standard',
    complexityConfidence: 1,
    execMode: 'single_worker',
    execModeConfidence: 1,
    recommendedModel: null,
    recommendedEffort: 'medium',
    notifyPolicy: 'immediate',
    riskAlert: true,
    riskProbability: Math.max(0.85, rule.riskProbability),
    injectionRisk: rule.injectionProbability >= 0.6,
    injectionProbability: rule.injectionProbability,
    escalatedByConfidence: false,
  }
}

function enqueueClusterMainChatNotification(
  opts: {
    inbox: AssistantCallbackInbox
    delivery: Pick<AssistantCallbackDelivery, 'nudge'>
    pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
    warn: (error: unknown) => void
    now?: () => number
  },
  input: { userId: string; nodeId: string; nodeName: string; summary: string; isError?: boolean; internalOnly?: boolean },
): boolean {
  const primary = opts.inbox.getPrimarySession(input.userId)
  const originKey = primary
    ? `agent:${primary.agentId}:webchat:dm:${primary.sessionId}`
    : opts.inbox.modes().find(m => m.userId === input.userId)?.sessionKey
  if (!originKey) return false
  const prefs = opts.inbox.getPreferences(input.userId)
  const nowMs = opts.now ? opts.now() : Date.now()
  const notifyPolicy = resolveEffectiveNotifyPolicy(
    input.isError ? 'immediate' : prefs.defaultNotifyPolicy,
    prefs,
    { highRisk: Boolean(input.isError), nowMs },
  )
  const jobId = `cluster-notify-${input.nodeId}-${randomUUID().slice(0, 8)}`
  const goal = input.isError ? `常驻集群异常：${input.nodeName}` : `常驻集群汇报：${input.nodeName}`
  const { item, reused } = opts.inbox.enqueueCallback({
    userId: input.userId,
    originSessionKey: originKey,
    jobId,
    terminalVersion: 1,
    notifyPolicy,
    payload: {
      jobId,
      agentId: 'main',
      goal,
      ...(input.isError ? { error: input.summary } : { output: input.summary }),
      _reconciled: true,
    },
  })
  if (!input.internalOnly && !reused && prefs.chatAppsSyncEnabled && item.notifyPolicy !== 'quiet_pill' && opts.pushChatAppsNotification) {
    try {
      opts.pushChatAppsNotification(input.userId, {
        outboundId: `cb-${jobId}`,
        kind: 'callback',
        text: formatAssistantCallbackChatAppsText({
          goal,
          ...(input.isError ? { error: input.summary } : { output: input.summary }),
        }),
      })
    } catch (err) {
      opts.warn(err)
    }
  }
  if (item.state === 'pending') {
    opts.delivery.nudge(input.userId, originKey, item.notifyPolicy)
  }
  return true
}

function lookupClusterDelegateJob(gw: Gateway, jobId: string) {
  const snap =
    typeof gw._ensureDelegateJobStore === 'function'
      ? gw._ensureDelegateJobStore().snapshotOf(jobId)
      : undefined
  if (!snap) return undefined
  const extracted = callbackPayloadFromDurableJob(snap)
  const error = resolveReconcileError(snap, extracted.error)
  return {
    state: snap.state,
    ...(extracted.output ? { summary: extracted.output } : {}),
    ...(error ? { error } : {}),
  }
}

async function checkClusterWakeRisk(
  opts: {
    inbox: AssistantCallbackInbox
    emitInflightPush: (userId: string, reason: AssistantInflightPushReason, jobId?: string) => void
    pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
    warn: (error: unknown) => void
    now?: () => number
  },
  ensureParentKey: (userId: string, requested?: string) => Promise<string>,
  input: {
    userId: string
    node: { id: string; name: string; targetAgentId: string; modelTier: 'fast' | 'balanced' | 'heavy' }
    prompt: string
    conversation?: boolean
    trial?: boolean
  },
) {
  const prompt = input.prompt.trim()
  if (!prompt || !personalRisk({ goal: prompt })) return undefined
  const parentSessionKey = await ensureParentKey(input.userId)
  const operationId = `cluster:${input.node.id}:${input.trial ? 'trial:' : input.conversation ? 'talk:' : ''}${randomUUID()}`
  const persisted: AssistantDispatchRequest = {
    goal: prompt,
    parentSessionKey,
    targetAgentId: input.node.targetAgentId || 'main',
    operationId,
  }
  const outcome = createPendingConfirmationOutcome(
    opts,
    input.userId,
    operationId,
    parentSessionKey,
    persisted,
    buildClusterRiskDecision(input.node, persisted),
    'risk',
  )
  const confirmationId = outcome.shortCircuit.confirmationId
  if (!confirmationId) return undefined
  const record = opts.inbox.getConfirmation(confirmationId)
  return {
    confirmationId,
    title: prompt.slice(0, 60) || `唤醒「${input.node.name}」高风险操作`,
    reason: outcome.shortCircuit.confirmationReason ?? record?.reason ?? '高风险唤醒操作需要您确认后再执行。',
    kind: 'risk' as const,
    expiresAt: record?.expiresAt ?? (opts.now ? opts.now() : Date.now()) + 15 * 60_000,
  }
}

async function ensureClusterParentKey(
  opts: { inbox: AssistantCallbackInbox; createSession: AssistantRoutesIo['create'] },
  userId: string,
  requested?: string,
): Promise<string> {
  const trimmed = requested?.trim()
  if (trimmed) {
    const origin = parseOriginWebchatSessionKey(trimmed)
    if (origin && isAssistantPrimarySessionId(origin.peerId)) enableAssistantOrchestratorSession(trimmed)
    return trimmed
  }
  const existing = opts.inbox.getPrimarySession(userId)
  if (existing) {
    const sk = `agent:${existing.agentId}:webchat:dm:${existing.sessionId}`
    enableAssistantOrchestratorSession(sk)
    return sk
  }
  const sessionId = `${ASSISTANT_PRIMARY_SESSION_PREFIX}${randomUUID()}`
  const agentId = 'main'
  const title = '个人助理'
  await opts.createSession(userId, sessionId, title, agentId)
  opts.inbox.setPrimarySession({ userId, sessionId, agentId, title })
  const sk = `agent:${agentId}:webchat:dm:${sessionId}`
  opts.inbox.setMode(userId, sk, true)
  enableAssistantOrchestratorSession(sk)
  return sk
}

function createAssistantClusterBundle(opts: {
  gw: Gateway
  inbox: AssistantCallbackInbox
  lookupTickets?: ClusterBoardLookup
  delivery: Pick<AssistantCallbackDelivery, 'nudge'>
  delegate: AssistantDelegateWithFallbackFn
  createSession: AssistantRoutesIo['create']
  resolveModelForTier: (tier: keyof typeof ASSISTANT_DEFAULT_MODEL_MAP) => string | undefined
  emitInflightPush: (userId: string, reason: AssistantInflightPushReason, jobId?: string) => void
  pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
  warn: (error: unknown) => void
  now?: () => number
}) {
  const ensureParentKey = (userId: string, requested?: string) =>
    ensureClusterParentKey(opts, userId, requested)
  const runtime = new AssistantClusterRuntime({
    store: opts.inbox.cluster,
    inbox: opts.inbox,
    lookupTickets: opts.lookupTickets,
    resolveModelForTier: opts.resolveModelForTier,
    lookupJob: jobId => lookupClusterDelegateJob(opts.gw, jobId),
    checkWakeRisk: input => checkClusterWakeRisk(opts, ensureParentKey, input),
    notifyMainChat: input => enqueueClusterMainChatNotification(opts, input),
    dispatchDelegate: async input => {
      const parentSessionKey = await ensureParentKey(input.userId, input.parentSessionKey)
      const receipt = await opts.delegate(
        { headers: {} } as IncomingMessage,
        {
          async: true,
          goal: input.goal,
          ...(input.context ? { context: input.context } : {}),
          targetAgentId: input.targetAgentId || 'main',
          parentSessionKey,
          ...(input.model ? { model: input.model } : {}),
          modelExplicit: input.modelExplicit === true,
          effort: 'medium',
          execMode: 'single_worker',
          callbackOnComplete: 'none',
          idempotencyKey: input.operationId,
        },
        input.userId,
      )
      return {
        jobId: receipt.jobId,
        ...(receipt.sessionKey ? { sessionKey: receipt.sessionKey } : {}),
      }
    },
    emitPush: (uid, jobId) => opts.emitInflightPush(uid, 'cluster', jobId),
    warn: opts.warn,
    now: opts.now,
  })
  return {
    runtime,
    isClusterJob(jobId: string): boolean {
      try {
        return runtime.isClusterJob(jobId)
      } catch (err) {
        opts.warn(err)
        return false
      }
    },
    notifyMilestone(jobId: string, liveHint: string) {
      try {
        runtime.onMilestone(jobId, liveHint)
      } catch (err) {
        opts.warn(err)
      }
    },
    notifyTerminal(job: DelegateJobSnapshot) {
      if (mapTerminalState(job.state) === 'cancelled' && isSteeredReplacedJob(job.id)) return
      try {
        const extracted = callbackPayloadFromDurableJob(job)
        const error = resolveReconcileError(job, extracted.error)
        void runtime.onJobTerminal(job.id, {
          state: mapTerminalState(job.state),
          ...(extracted.output ? { summary: extracted.output } : {}),
          ...(error ? { error } : {}),
        }).catch(opts.warn)
      } catch (err) {
        opts.warn(err)
      }
    },
  }
}

export function buildAssistantRoutesIo(gw: Gateway, ports: RuntimePorts): AssistantRuntimeBundle {
  if (!ports.dbPath) mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  const inbox = new AssistantCallbackInbox(ports.dbPath ?? join(paths.home, 'assistant-inbox.db'))
  hydrateOrchestratorModes(inbox)
  const warn = (error: unknown) =>
    gw.log.warn('assistant data source unavailable', {
      type: error instanceof Error ? error.name : 'unknown',
    })
  const masterBridge: MasterSessionsBridge = {
    readConfig: ports.masterConfigProvider ?? readV3CronOriginInjectConfig,
    fetchImpl: ports.masterFetchImpl ?? fetch,
    warn,
  }
  const strictBridge = { ...masterBridge, masterOnly: true }
  const coordination: AssistantRoutesIo['coordination'] =
    isEngineLocalTurnExempt() && ports.uid && /^\d+$/.test(ports.uid)
      ? {
          uid: ports.uid,
          lookup: key => gw.sessions.getByKey(key),
          audit: event => gw.log.info('personal session coordination', event),
          owner: (uid, id) => ownerWithMasterBridge(strictBridge, gw, inbox, uid, id),
          list: (uid, archived, limit) => listSessionsWithMasterBridge(strictBridge, uid, archived, limit),
          peek: (uid, id, limit, projection) => peekWithMasterBridge(strictBridge, uid, id, limit, projection ?? ports.snapshotPeekProjection()),
          send: createAssistantSendFn(strictBridge, ports),
        }
      : undefined
  if (coordination) inbox.cluster.enableExperienceReview(coordination.uid)
  const owner: AssistantRoutesIo['owner'] = (userId, id) =>
    ownerWithMasterBridge(masterBridge, gw, inbox, userId, id)
  const allowWorkspaceRootArtifacts = (userId: string) =>
    Boolean(ports.uid) && sameAssistantUserId(userId, ports.uid, ports.uid)
  const extractForCallback = (userId: string, _originSessionKey: string, text: string) =>
    extractAssistantArtifacts(text, {
      userId,
      checkSessionOwner: async (uid, sid) => Boolean(await owner(uid, sid)),
      allowWorkspaceRootFiles: allowWorkspaceRootArtifacts(userId),
      ...ports.artifactDirs,
    })
  const normalizeUserId = (user: string): string =>
    ports.uid && (user === 'default' || sameAssistantUserId(user, ports.uid)) ? ports.uid : user
  const pushEmitter = createInflightPushEmitter({
    broadcast: ports.broadcastInflightPush,
    normalizeUserId,
    milestoneThrottleMs: ports.milestoneThrottleMs,
  })
  const emitInflightPush = (userId: string, reason: AssistantInflightPushReason, jobId?: string) => {
    pushEmitter.emit(userId, reason, jobId)
  }
  const isContainerOwner = (userId: string) => !ports.uid || sameAssistantUserId(userId, ports.uid)
  const syncChatAppsPrefs = (userId: string, chatAppsSyncEnabled: boolean) => {
    if (!isContainerOwner(userId)) return
    void syncMasterChatAppsPrefs(masterBridge.readConfig(), chatAppsSyncEnabled, masterBridge.fetchImpl)
  }
  const chatAppsNotifier = createChatAppsNotifier({
    gw, inbox, masterBridge, isContainerOwner, normalizeUserId,
    retryDelayMs: Math.max(0, ports.chatPushRetryDelayMs ?? 3_500),
  })
  const pushChatAppsNotification = chatAppsNotifier.push
  const delivery = new AssistantCallbackDelivery(inbox, key => gw.sessions.getByKey(key), ports.replay, warn, {
    now: ports.now,
    normalizeUserId,
    extractArtifacts: extractForCallback,
    onCallbackEnqueued: (userId, jobId) => emitInflightPush(userId, 'callback', jobId),
    pushChatAppsNotification,
  })
  delivery.resume()
  const operations = new AssistantOperations(inbox, gw)
  const office = coordination ? new AssistantOffice({
    routineModel: ROUTINE_MODEL,
    heartbeat: ports.dbPath ? undefined : enabled => markOfficeHeartbeat(paths.home,enabled),
    reconcileProofs: (now, stop) => inbox.receipts.reconcile(coordination.uid, now, {
      active: op => operations.isActive(op), stop,
      read: (session, job) => readCoordinationProof(strictBridge, session, job),
      lookup: op => gw._ensureDelegateJobStore().findByIdempotencyKey(op),
    }),
    checkQuotaAnomaly: async () => (await readVisibleSurfaceWithMasterBridge(masterBridge))?.quotaAnomaly ?? null,
    onImmediateAlert: (id, title, text, originSessionKey) => {
      delivery.nudge(coordination.uid, originSessionKey, 'immediate')
      if (inbox.getPreferences(coordination.uid).chatAppsSyncEnabled) {
        pushChatAppsNotification(coordination.uid, {
          outboundId: `alert-${id}`,
          kind: 'callback',
          text: `⚠️ ${title}\n${text}`,
        })
      }
    },
    uid: coordination.uid, inbox, clock: () => gw.cron, now: ports.now, warn,
    wake: id => emitInflightPush(coordination.uid, 'callback', id),
    healthy: () => gw.cron?.isScanHealthy() ?? false,
    reconcile: () => {
      try { inbox.context.expire(coordination.uid,ports.now?.() ?? Date.now()) }
      catch (error) { warn(error) }
      // No conversation enumeration and no speculative replay: adopt proven durable receipts only.
      for (const op of inbox.listActiveOperations(coordination.uid)) {
        if (op.jobId.startsWith('as-')) continue
        const job = gw._ensureDelegateJobStore().snapshotOf(op.jobId)
        if (job && isDelegateTerminalState(job.state)) onDelegateTerminal(job)
        else if (job || Date.now() - op.updatedAt >= ORPHAN_OPERATION_TIMEOUT_MS) {
          inbox.receipts.observeDelegate(coordination.uid,op.operationId,!!job,Date.now())
        }
      }
    },
  }) : undefined

  let resolvedRouter: DecisionRouter | undefined
  void ports.router.then(r => { resolvedRouter = r }).catch(warn)

  const resolveModelForTier = (tier: keyof typeof ASSISTANT_DEFAULT_MODEL_MAP) =>
    resolvedRouter?.resolveModelForTier(tier) ?? (coordination ? PERSONAL_MODELS : ASSISTANT_DEFAULT_MODEL_MAP)[tier]
  const delegate = createAssistantDelegateFn(gw, ports)
  const createSession = createAssistantSessionFn()
  const clusterBundle = createAssistantClusterBundle({
    gw,
    inbox,
    lookupTickets: coordination ? createClusterBoardLookup(coordination.uid) : undefined,
    delivery,
    delegate,
    createSession,
    resolveModelForTier,
    emitInflightPush,
    pushChatAppsNotification,
    warn,
    now: ports.now,
  })

  const resolveMilestoneUserId = createMilestoneUserIdResolver(gw, inbox)
  const unsubscribeMilestone = setAssistantMilestoneListener((jobId, milestone) => {
    if (ports.broadcastInflightPush) {
      const uid = resolveMilestoneUserId(jobId)
      if (uid) emitInflightPush(uid, 'milestone', jobId)
    }
    clusterBundle.notifyMilestone(jobId, milestone.liveHint)
  })

  const onDelegateTerminal = (job: DelegateJobSnapshot) => {
    if (clusterBundle.isClusterJob(job.id)) {
      clearAssistantWorkerMilestone(job.id)
      if (mapTerminalState(job.state) === 'cancelled' && isSteeredReplacedJob(job.id)) return
      clusterBundle.notifyTerminal(job)
      return
    }
    reconcileDelegateTerminal(inbox, job, {
      goal: ports.resolveGoal?.(job.id),
      delivery,
      canonicalUid: ports.uid,
      extractArtifacts: extractForCallback,
      onTerminal: (userId, jobId) => emitInflightPush(userId, 'worker_terminal', jobId),
      pushChatAppsNotification,
      now: ports.now,
    })
  }
  registerAssistantTerminalHook(gw, onDelegateTerminal)
  if (office && coordination) attachOffice(gw, {
    uid: coordination.uid, control: inbox.control,
    watching: () => Boolean(inbox.getPrimarySession(coordination.uid) && inbox.officeState(coordination.uid).watching),
    react: () => office.react(),
    notifyDecisionChange: () => {
      office.react()
      emitInflightPush(coordination.uid, 'confirmation')
    },
  })
  const removeContext = coordination && gw.sessions ? installAssistantContext(gw.sessions,{
    uid:coordination.uid, inbox, warn, now:ports.now,
    visibleSurface: () => readVisibleSurfaceWithMasterBridge(masterBridge),
    report: stats => gw.log.debug?.('assistant_context_budget', stats),
  }) : undefined
  office?.start()
  clusterBundle.runtime.start()

  return {
    executeAction: executeAssistantAction,
    readCaller: ports.delegation.readCaller,
    snapshotPeekProjection: ports.snapshotPeekProjection,
    inbox,
    delivery,
    owner,
    warn,
    onDelegateTerminal,
    emitInflightPush,
    resolvePlatformDecision: (userId, input) => {
      if (!isContainerOwner(userId)) throw new AssistantError(403, 'FORBIDDEN')
      return resolvePlatformDecisionWithMasterBridge(masterBridge, input)
    },
    syncChatAppsPrefs,
    pushChatAppsNotification,
    office,
    cluster: clusterBundle.runtime,
    schedules: createAssistantSchedulesPort(() => gw.cron),
    wrapCronOriginInject: (job, cronDelivery, deliver) =>
      deliverAssistantCronOrigin(
        {
          inbox,
          normalizeUserId,
          emitInflightPush,
          pushChatAppsNotification,
          now: ports.now,
          fallbackUserId: ports.uid,
        },
        job,
        cronDelivery,
        deliver,
      ),
    stop() {
      chatAppsNotifier.stop()
      removeContext?.()
      office?.stop()
      clusterBundle.runtime.stop()
      unsubscribeMilestone()
      pushEmitter.stop()
      delivery.stop()
    },
    artifactDirs: ports.artifactDirs,
    coordination,
    allowWorkspaceRootArtifacts,
    operations,
    router: {
      route: async (input, opts) => (await ports.router).route(input, opts),
      resolveModelForTier,
    },
    readBody: (req, max) => gw.readBody(req, max),
    sendJson: (res, status, result) => gw.sendJson(res, status, result),
    getUserId: req => normalizeUserId(gw.getUserId(req)),
    list: (userId, includeArchived, limit) => listSessionsWithMasterBridge(masterBridge, userId, includeArchived, limit),
    peek: (userId, id, limit, projection) => peekWithMasterBridge(masterBridge, userId, id, limit, projection ?? ports.snapshotPeekProjection()),
    archive: (userId, id, archived) => archiveWithMasterBridge(masterBridge, userId, id, archived),
    create: createSession,
    send: createAssistantSendFn(masterBridge, ports),
    delegate,
    workers: userId => collectWorkerSnapshots(gw, inbox, delivery, userId, ports.uid),
    cancel: createAssistantCancelFn(gw, owner, ports.delegation.cancelSingleDelegateJob, ports.uid),
    inspectWorker: createAssistantInspectWorkerFn(gw, inbox, owner, ports.uid),
    tryNativeSteer: createAssistantNativeSteerFn(gw),
  }
}
