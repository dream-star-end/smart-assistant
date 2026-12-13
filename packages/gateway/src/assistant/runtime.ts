import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getClientSessionCollabParent,
  listClientSessions,
  patchClientSessionMeta,
  paths,
  readClientTimelinePage,
  upsertClientSession,
} from '@openclaude/storage'
import {
  ASSISTANT_DEFAULT_MODEL_MAP,
  ASSISTANT_SESSIONS_INTERNAL_PATH,
  isAssistantPrimarySessionId,
  isDelegateTerminalState,
  type AssistantArtifactRef,
  type AssistantComplexityTier,
  type AssistantDispatchResponse,
  type AssistantInflightItem,
  type AssistantManagedSessionSummary,
  type AssistantRouteDecision,
} from '@openclaude/protocol'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import { stripSwarmCommandPrefix, type AssistantRoutesIo, type OwnedSession } from '../routes/assistant.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'
import { postCronOriginInject, readV3CronOriginInjectConfig } from '../v3CronOriginInject.js'
import type { V3WechatOutboundConfig } from '../v3WechatOutbound.js'
import { cancelSingleDelegateJob } from '../delegateCancel.js'
import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken, readDelegateContextHeader } from '../delegateContext.js'
import type { DelegateCallbacksHost } from '../delegateCallbacks.js'
import type { DelegateJobSnapshot } from '../delegateJobs.js'
import { getLocalCatalogToken } from '../modelCatalogClient.js'
import { callbackPayloadFromDurableJob } from '../sendToAgentCallback.js'
import { type ArtifactDirs, extractAssistantArtifacts } from './artifacts.js'
import { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantCallbackDelivery, resolveEffectiveNotifyPolicy } from './callbackDelivery.js'
import { DecisionRouter, type PlatformLlmRouterConfig } from './decisionRouter.js'
import { fromSurface, inferWorkerPhase } from './inflight.js'
import { clearAssistantWorkerMilestone, getAssistantWorkerMilestone } from './liveMilestone.js'
import {
  AssistantError,
  AssistantOperations,
  assistantUserIdCandidates,
  sameAssistantUserId,
} from './operations.js'
import { enableAssistantOrchestratorSession, isAssistantOrchestratorSession } from './orchestratorGuard.js'

export { assistantUserIdCandidates, sameAssistantUserId }

export const ORPHAN_OPERATION_TIMEOUT_MS = 2 * 60_000
const MASTER_SESSIONS_TIMEOUT_MS = 5_000

const terminalHooks = new WeakMap<object, (job: DelegateJobSnapshot) => void>()

export function registerAssistantTerminalHook(
  host: object,
  handler: (job: DelegateJobSnapshot) => void,
) {
  terminalHooks.set(host, handler)
}

export function notifyAssistantDelegateTerminal(host: object, job: DelegateJobSnapshot) {
  try {
    terminalHooks.get(host)?.(job)
  } catch (err) {
    void err
  }
}

function parseModelMap(raw: unknown): Partial<Record<AssistantComplexityTier, string>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: Partial<Record<AssistantComplexityTier, string>> = {}
  for (const tier of ['light', 'standard', 'heavy'] as const) {
    const val = src[tier]
    if (typeof val === 'string' && val.trim()) out[tier] = val.trim()
  }
  return out
}

export interface LoadDecisionRouterOptions {
  env?: NodeJS.ProcessEnv
  homeDir?: string
  fetchImpl?: typeof fetch
  localCatalogTokenProvider?: () => Promise<string | undefined>
}

async function readContainerTokenAsync(env: NodeJS.ProcessEnv): Promise<string | null> {
  const file = env.OPENCLAUDE_V3_CONTAINER_TOKEN_FILE?.trim()
  if (file) {
    try {
      const content = (await readFile(file, 'utf8')).trim()
      if (content) return content
    } catch (err) {
      void err
    }
  }
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  return token || null
}

async function resolvePlatformLlmConfig(
  opts: LoadDecisionRouterOptions,
): Promise<PlatformLlmRouterConfig | null> {
  const env = opts.env ?? process.env
  const tokenProvider = opts.localCatalogTokenProvider ?? (() => getLocalCatalogToken().catch(() => undefined))
  const directBase = env.ANTHROPIC_BASE_URL?.trim() || env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const directBearer = await readContainerTokenAsync(env)
  if (directBase && directBearer) {
    return {
      baseUrl: directBase.replace(/\/+$/, ''),
      bearer: directBearer,
      localCatalogTokenProvider: tokenProvider,
    }
  }
  const homeDir = opts.homeDir ?? env.OPENCLAUDE_HOME?.trim() ?? paths.home
  try {
    const raw = JSON.parse(await readFile(join(homeDir, 'container-auth.json'), 'utf8')) as Record<string, unknown>
    const masterBaseUrl = typeof raw.masterBaseUrl === 'string' ? raw.masterBaseUrl.trim() : ''
    const containerToken = typeof raw.containerToken === 'string' ? raw.containerToken.trim() : ''
    if (masterBaseUrl && containerToken) {
      return {
        baseUrl: masterBaseUrl.replace(/\/+$/, ''),
        bearer: containerToken,
        localCatalogTokenProvider: tokenProvider,
      }
    }
  } catch (err) {
    void err
  }
  return null
}

export async function loadDecisionRouter(
  path: string,
  baseModelMap: Partial<Record<AssistantComplexityTier, string>> = ASSISTANT_DEFAULT_MODEL_MAP,
  opts: LoadDecisionRouterOptions = {},
): Promise<DecisionRouter> {
  const defaultMap: Partial<Record<AssistantComplexityTier, string>> = {
    ...ASSISTANT_DEFAULT_MODEL_MAP,
    ...baseModelMap,
  }
  let modelMap = defaultMap
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const api_key = parsed.api_key
    const base_url = parsed.base_url
    modelMap = {
      ...defaultMap,
      ...parseModelMap(parsed.model_map ?? parsed.modelMap),
    }
    if (typeof api_key === 'string' && api_key.trim()) {
      const baseUrl = typeof base_url === 'string' && base_url ? base_url : undefined
      if (baseUrl && new URL(baseUrl).protocol !== 'https:') throw Error('Unsafe decisions endpoint')
      return new DecisionRouter({ apiKey: api_key, baseUrl, modelMap, fetchImpl: opts.fetchImpl })
    }
  } catch (err) {
    void err
  }
  const platformLlm = await resolvePlatformLlmConfig(opts)
  if (platformLlm) {
    return new DecisionRouter({ platformLlm, modelMap, fetchImpl: opts.fetchImpl })
  }
  return new DecisionRouter({ enabled: false, modelMap, fetchImpl: opts.fetchImpl })
}

function mapTerminalState(state: DelegateJobSnapshot['state']): AssistantDispatchResponse['status'] {
  if (state === 'completed') return 'completed'
  if (state === 'cancelled') return 'cancelled'
  return 'failed'
}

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
  },
): void {
  const extracted = callbackPayloadFromDurableJob(job)
  const error = resolveReconcileError(job, extracted.error)
  const bodyGoal = typeof job.result?.body?.goal === 'string' ? job.result.body.goal : undefined
  const goal = (opts.goal || bodyGoal || '后台任务').trim()
  const prefs = inbox.getPreferences(userId)
  const highRisk = Boolean(op?.routeDecision?.riskAlert || op?.routeDecision?.injectionRisk)
  const nowMs = Date.now()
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
  }
  if (extracted.output && opts.extractArtifacts) {
    void opts
      .extractArtifacts(userId, originKey, extracted.output)
      .then(artifacts => {
        if (artifacts.length > 0) inbox.patchCallbackArtifacts(item.id, artifacts)
      })
      .catch(err => {
        void err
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
  } = {},
): boolean {
  if (!isDelegateTerminalState(job.state)) return false
  clearAssistantWorkerMilestone(job.id)
  const op = inbox.byJob(job.id)
  const originKey = job.callbackOriginSessionKey ?? job.parentSessionKey
  if (!op && (!originKey || !isAssistantOrchestratorSession(originKey))) return false

  const status = mapTerminalState(job.state)
  if (op) inbox.updateOperationStatus(job.id, status)
  if (!originKey) return true

  const userId = resolveReconcileUserId(inbox, op, job, originKey, opts.canonicalUid)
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
    if (opts.liveJobIds.has(op.jobId)) continue
    const snap = opts.lookupJob?.(op.jobId)
    if (snap && isDelegateTerminalState(snap.state)) {
      if (reconcileDelegateTerminal(inbox, snap, { delivery: opts.delivery })) reconciled++
      continue
    }
    if (snap) continue
    if (now - op.updatedAt < timeoutMs) continue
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
            error: '后台任务已失联超时，已自动收口，请重试',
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

async function callMasterAssistantSessions(
  config: V3WechatOutboundConfig,
  payload: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; status: number; data: Record<string, unknown> } | { ok: false; status?: number }> {
  try {
    const res = await fetchImpl(`${config.baseUrl}${ASSISTANT_SESSIONS_INTERNAL_PATH}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(MASTER_SESSIONS_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${config.bearer}`,
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) return { ok: false, status: res.status }
    const data: unknown = await res.json()
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, status: res.status }
    return { ok: true, status: res.status, data: data as Record<string, unknown> }
  } catch (err) {
    void err
    return { ok: false }
  }
}

interface MasterSessionsBridge {
  readConfig: () => V3WechatOutboundConfig | null
  fetchImpl: typeof fetch
  warn: (error: unknown) => void
}

async function listSessionsWithMasterBridge(
  bridge: MasterSessionsBridge,
  userId: string,
  includeArchived: boolean,
  limit: number,
): Promise<AssistantManagedSessionSummary[]> {
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(
      cfg,
      { action: 'list', includeArchived, limit },
      bridge.fetchImpl,
    )
    if (remote.ok && remote.data.ok === true && Array.isArray(remote.data.sessions)) {
      return (remote.data.sessions as AssistantManagedSessionSummary[])
        .filter(s => s && typeof s.sessionId === 'string' && !isAssistantPrimarySessionId(s.sessionId))
        .slice(0, limit)
    }
  }
  const result = await listClientSessions(userId, { includeArchived, limit: limit + 1 })
  return result.sessions
    .filter(s => !isAssistantPrimarySessionId(s.id))
    .slice(0, limit)
    .map(s => ({
      sessionId: s.id,
      agentId: s.agentId,
      title: s.title,
      pinned: s.pinned,
      archived: s.archived,
      messageCount: s.messageCount,
      updatedAt: s.updatedAt,
      lastMessagePreview: s.lastMessagePreview?.slice(0, 200),
    }))
}

async function ownerWithMasterBridge(
  bridge: MasterSessionsBridge,
  gw: Gateway,
  inbox: AssistantCallbackInbox,
  userId: string,
  id: string,
): Promise<OwnedSession | null> {
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(cfg, { action: 'owner', sessionId: id }, bridge.fetchImpl)
    if (remote.ok && remote.data.ok === true && remote.data.session && typeof remote.data.session === 'object') {
      const s = remote.data.session as { sessionId?: unknown; agentId?: unknown }
      if (typeof s.sessionId === 'string' && typeof s.agentId === 'string') {
        return { sessionId: s.sessionId, agentId: s.agentId }
      }
    }
  }
  const row = await getClientSessionCollabParent(id, userId)
  if (row) return row
  const primary = inbox.getPrimarySession(userId)
  if (primary && primary.sessionId === id) {
    return { sessionId: id, agentId: primary.agentId }
  }
  for (const s of gw.sessions.sessions.values()) {
    if (
      sameAssistantUserId(s.userId, userId) &&
      s.peerId === id &&
      s.channel === 'webchat' &&
      parseOriginWebchatSessionKey(s.sessionKey)?.peerId === id
    ) {
      return { sessionId: id, agentId: s.agentId }
    }
  }
  return null
}

async function peekWithMasterBridge(
  bridge: MasterSessionsBridge,
  userId: string,
  id: string,
  limit: number,
): Promise<unknown[]> {
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(
      cfg,
      { action: 'peek', sessionId: id, limit },
      bridge.fetchImpl,
    )
    if (remote.ok && remote.data.ok === true && Array.isArray(remote.data.messages)) {
      return remote.data.messages
    }
  }
  const page = await readClientTimelinePage(id, userId, null, limit)
  if (!page) throw new AssistantError(404, 'SESSION_NOT_FOUND')
  return page.messages
}

async function archiveWithMasterBridge(
  bridge: MasterSessionsBridge,
  userId: string,
  id: string,
  archived: boolean,
): Promise<void> {
  if (isAssistantPrimarySessionId(id)) {
    throw new AssistantError(403, 'PRIMARY_SESSION_PROTECTED')
  }
  const cfg = bridge.readConfig()
  if (cfg) {
    const remote = await callMasterAssistantSessions(
      cfg,
      { action: 'archive', sessionId: id, archived },
      bridge.fetchImpl,
    )
    if (remote.ok && remote.data.ok === true) return
    if (remote.status === 400 || remote.status === 403) {
      throw new AssistantError(
        remote.status,
        remote.status === 403 ? 'PRIMARY_SESSION_PROTECTED' : 'INVALID_ARCHIVE_REQUEST',
      )
    }
  }
  const result = await patchClientSessionMeta(id, userId, { archived })
  if (!result.ok) throw new AssistantError(404, 'SESSION_NOT_FOUND')
}

async function collectUserSessionIds(
  gw: Gateway,
  inbox: AssistantCallbackInbox,
  userId: string,
): Promise<Set<string>> {
  const ids = new Set((await listClientSessions(userId, { includeArchived: true })).sessions.map(s => s.id))
  const primary = inbox.getPrimarySession(userId)
  if (primary) ids.add(primary.sessionId)
  for (const session of gw.sessions.sessions.values()) {
    if (sameAssistantUserId(session.userId, userId) && session.channel === 'webchat' && session.peerId) {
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
): void {
  for (const job of jobs.listNonTerminal()) {
    liveJobIds.add(job.id)
    const origin = parseOriginWebchatSessionKey(job.parentSessionKey ?? '')
    const ownerMismatch = job.callbackOriginUserId && !sameAssistantUserId(job.callbackOriginUserId, userId)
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
): Promise<{ items: AssistantInflightItem[]; degraded: boolean }> {
  const surface = gw._ensureDelegateInflightSurface()
  const jobs = gw._ensureDelegateJobStore()
  const ids = await collectUserSessionIds(gw, inbox, userId)
  const rows = new Map<string, AssistantInflightItem>()
  const liveJobIds = new Set<string>()
  const degraded = mergeSurfaceWorkers(surface, ids, assistantUserIdCandidates(userId), rows, liveJobIds)
  mergeJobStoreWorkers(jobs, ids, userId, rows, liveJobIds)
  reconcileOrphanOperations(inbox, {
    userId,
    liveJobIds,
    lookupJob: jobId => jobs.snapshotOf(jobId),
    delivery,
  })
  return { items: [...rows.values()], degraded: degraded || surface.writeFailures > 0 }
}

interface RuntimePorts {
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
}

export interface AssistantRuntimeBundle extends AssistantRoutesIo {
  onDelegateTerminal(job: DelegateJobSnapshot): void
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
    const jobId = `as-${createHash('sha256').update(JSON.stringify([userId, sessionId, operationId])).digest('hex').slice(0, 32)}`
    const clientMessageId = `sta-cb-${jobId}`
    const config = masterBridge.readConfig()
    const result = config
      ? await postCronOriginInject({ sessionId, agentId, text, clientMessageId }, { config })
      : await ports.sendLocal({ origin, userId, text, clientMessageId, jobId })
    if (result.kind !== 'injected') {
      if (result.kind === 'in_flight' || result.kind === 'gone' || result.kind === 'fallback') {
        throw new AssistantError(409, 'SESSION_NOT_AVAILABLE')
      }
      throw new AssistantError(503, 'SESSION_INJECTION_UNCONFIRMED')
    }
    return { jobId, agentId, sessionKey, status: 'completed' }
  }
}

function createAssistantDelegateFn(
  gw: Gateway,
  ports: RuntimePorts,
): AssistantRoutesIo['delegate'] {
  return async (req, input) => {
    const origin = parseOriginWebchatSessionKey(input.parentSessionKey)
    const port = ports.port()
    if (!origin || !port || !gw.sessions.getByKey(input.parentSessionKey)) {
      throw new AssistantError(409, 'PARENT_NOT_LIVE')
    }
    const context =
      readDelegateContextHeader(req.headers) ??
      issueDelegateContextToken({ agentId: origin.agentId, sessionKey: origin.sessionKey, depth: 0 })
    const { targetAgentId, modelExplicit, ...payload } = input
    const postDelegate = async (body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${port}/api/agents/${encodeURIComponent(targetAgentId)}/delegate`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/json', [DELEGATE_CONTEXT_HEADER]: context },
        body: JSON.stringify({ ...body, allowSelf: targetAgentId === origin.agentId }),
      })
    let result = await postDelegate(payload)
    if (!result.ok && payload.model && !modelExplicit && [400, 403, 422, 503].includes(result.status)) {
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
): AssistantRoutesIo['cancel'] {
  return async (userId, jobId, parentKey) => {
    const job = gw._ensureDelegateJobStore().snapshotOf(jobId)
    const parent = job?.parentSessionKey ?? gw._ensureDelegateInflightSurface().get(jobId)?.parentSessionKey
    const origin = parseOriginWebchatSessionKey(parent ?? '')
    const userMismatch = job?.callbackOriginUserId && !sameAssistantUserId(job.callbackOriginUserId, userId)
    if (!origin || (parentKey && parentKey !== parent) || userMismatch || !(await owner(userId, origin.peerId))) {
      throw new AssistantError(404, 'JOB_NOT_FOUND')
    }
    const result = cancelSingleDelegateJob(gw._delegateCancelHost(), origin.peerId, jobId)
    if (!result.ok) throw new AssistantError(result.status, result.code)
    clearAssistantWorkerMilestone(jobId)
    return { ...result, jobId }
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
  const owner: AssistantRoutesIo['owner'] = (userId, id) =>
    ownerWithMasterBridge(masterBridge, gw, inbox, userId, id)
  const extractForCallback = (userId: string, _originSessionKey: string, text: string) =>
    extractAssistantArtifacts(text, {
      userId,
      checkSessionOwner: async (uid, sid) => Boolean(await owner(uid, sid)),
      ...ports.artifactDirs,
    })
  const normalizeUserId = (user: string): string =>
    ports.uid && (user === 'default' || sameAssistantUserId(user, ports.uid)) ? ports.uid : user
  const delivery = new AssistantCallbackDelivery(
    inbox,
    key => gw.sessions.getByKey(key),
    ports.replay,
    warn,
    { normalizeUserId, extractArtifacts: extractForCallback },
  )
  delivery.resume()

  const onDelegateTerminal = (job: DelegateJobSnapshot) => {
    reconcileDelegateTerminal(inbox, job, {
      goal: ports.resolveGoal?.(job.id),
      delivery,
      canonicalUid: ports.uid,
      extractArtifacts: extractForCallback,
    })
  }
  registerAssistantTerminalHook(gw, onDelegateTerminal)

  let resolvedRouter: DecisionRouter | undefined
  void ports.router
    .then(r => {
      resolvedRouter = r
    })
    .catch(err => {
      void err
    })

  return {
    inbox,
    delivery,
    owner,
    warn,
    onDelegateTerminal,
    artifactDirs: ports.artifactDirs,
    operations: new AssistantOperations(inbox, gw),
    router: {
      route: async input => (await ports.router).route(input),
      resolveModelForTier: tier => resolvedRouter?.resolveModelForTier(tier) ?? ASSISTANT_DEFAULT_MODEL_MAP[tier],
    },
    readBody: (req, max) => gw.readBody(req, max),
    sendJson: (res, status, result) => gw.sendJson(res, status, result),
    getUserId(req) {
      return normalizeUserId(gw.getUserId(req))
    },
    list: (userId, includeArchived, limit) =>
      listSessionsWithMasterBridge(masterBridge, userId, includeArchived, limit),
    peek: (userId, id, limit) => peekWithMasterBridge(masterBridge, userId, id, limit),
    archive: (userId, id, archived) => archiveWithMasterBridge(masterBridge, userId, id, archived),
    async create(userId, id, title, agentId) {
      const now = Date.now()
      const result = await upsertClientSession(
        { id, userId, title, agentId, pinned: false, messages: [], createdAt: now, updatedAt: now, lastAt: now },
        0,
      )
      if (result !== 'applied') throw new AssistantError(409, 'SESSION_CREATE_REJECTED')
    },
    send: createAssistantSendFn(masterBridge, ports),
    delegate: createAssistantDelegateFn(gw, ports),
    workers: userId => collectWorkerSnapshots(gw, inbox, delivery, userId),
    cancel: createAssistantCancelFn(gw, owner),
  }
}
