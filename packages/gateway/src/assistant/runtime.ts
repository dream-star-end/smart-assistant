import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getClientSessionCollabParent, listClientSessions, patchClientSessionMeta, paths,
  readClientTimelinePage, upsertClientSession,
} from '@openclaude/storage'
import {
  ASSISTANT_DEFAULT_MODEL_MAP, isAssistantPrimarySessionId, isDelegateTerminalState,
  type AssistantComplexityTier, type AssistantDispatchResponse, type AssistantInflightItem,
  type AssistantRouteDecision,
} from '@openclaude/protocol'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import { stripSwarmCommandPrefix, type AssistantRoutesIo } from '../routes/assistant.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'
import { postCronOriginInject, readV3CronOriginInjectConfig } from '../v3CronOriginInject.js'
import { cancelSingleDelegateJob } from '../delegateCancel.js'
import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken, readDelegateContextHeader } from '../delegateContext.js'
import type { DelegateCallbacksHost } from '../delegateCallbacks.js'
import type { DelegateJobSnapshot } from '../delegateJobs.js'
import { callbackPayloadFromDurableJob } from '../sendToAgentCallback.js'
import { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantCallbackDelivery } from './callbackDelivery.js'
import { DecisionRouter } from './decisionRouter.js'
import { fromSurface, inferWorkerPhase } from './inflight.js'
import { AssistantError, AssistantOperations } from './operations.js'
import { enableAssistantOrchestratorSession, isAssistantOrchestratorSession } from './orchestratorGuard.js'

export const ORPHAN_OPERATION_TIMEOUT_MS = 2 * 60_000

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
export function sameAssistantUserId(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const ca = canonicalNumericUid(a)
  return ca !== null && ca === canonicalNumericUid(b)
}

export function assistantUserIdCandidates(userId: string): string[] {
  const num = canonicalNumericUid(userId)
  if (!num) return [userId]
  const commercial = `c:${num}`
  return userId === commercial ? [commercial, num] : [userId, commercial]
}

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
  } catch {
    // Never let assistant reconciliation break delegate job store terminal transitions.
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

export async function loadDecisionRouter(
  path: string,
  baseModelMap: Partial<Record<AssistantComplexityTier, string>> = ASSISTANT_DEFAULT_MODEL_MAP,
) {
  const defaultMap: Partial<Record<AssistantComplexityTier, string>> = {
    ...ASSISTANT_DEFAULT_MODEL_MAP,
    ...baseModelMap,
  }
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const api_key = parsed.api_key
    const base_url = parsed.base_url
    const modelMap = {
      ...defaultMap,
      ...parseModelMap(parsed.model_map ?? parsed.modelMap),
    }
    if (typeof api_key === 'string' && api_key.trim()) {
      const baseUrl = typeof base_url === 'string' && base_url ? base_url : undefined
      if (baseUrl && new URL(baseUrl).protocol !== 'https:') throw Error('Unsafe decisions endpoint')
      return new DecisionRouter({ apiKey: api_key, baseUrl, modelMap })
    }
    return new DecisionRouter({ enabled: false, modelMap })
  } catch {
    // Missing, unreadable or malformed private config: no outbound request, no key material in logs.
    return new DecisionRouter({ enabled: false, modelMap: defaultMap })
  }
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

export function reconcileDelegateTerminal(
  inbox: AssistantCallbackInbox,
  job: DelegateJobSnapshot,
  opts: { goal?: string; delivery?: Pick<AssistantCallbackDelivery, 'nudge'> } = {},
): boolean {
  if (!isDelegateTerminalState(job.state)) return false
  const op = inbox.byJob(job.id)
  const originKey = job.callbackOriginSessionKey ?? job.parentSessionKey
  if (!op && (!originKey || !isAssistantOrchestratorSession(originKey))) return false

  const status = mapTerminalState(job.state)
  if (op) inbox.updateOperationStatus(job.id, status)

  if (!originKey) return true
  const userId =
    op?.userId ||
    job.callbackOriginUserId ||
    inbox.modes().find(m => m.sessionKey === originKey)?.userId ||
    'default'
  if (inbox.hasCallbackForJob(userId, job.id)) return true

  const extracted = callbackPayloadFromDurableJob(job)
  const explicitError =
    job.failureDetail ||
    (typeof job.result?.body?.error === 'string' && job.result.body.error.trim()
      ? job.result.body.error.trim()
      : undefined)
  const error =
    explicitError ??
    (job.state === 'cancelled'
      ? '后台任务已取消'
      : job.state === 'killed_by_cutover'
        ? '后台任务因服务重启中断，请重试'
        : job.state === 'failed'
          ? '后台任务执行失败'
          : extracted.error)
  const bodyGoal = typeof job.result?.body?.goal === 'string' ? job.result.body.goal : undefined
  const goal = (opts.goal || bodyGoal || '后台任务').trim()
  const { item } = inbox.enqueueCallback({
    userId,
    originSessionKey: originKey,
    jobId: job.id,
    terminalVersion: 1,
    notifyPolicy: op?.routeDecision?.notifyPolicy ?? 'immediate',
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
  if (item.state === 'pending') {
    opts.delivery?.nudge(userId, originKey, item.notifyPolicy)
  }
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
    inbox.updateOperationStatus(op.jobId, 'failed')
    if (!inbox.hasCallbackForJob(opts.userId, op.jobId)) {
      const primary = inbox.getPrimarySession(opts.userId)
      const originKey = primary
        ? `agent:${primary.agentId}:webchat:dm:${primary.sessionId}`
        : inbox.modes().find(m => m.userId === opts.userId)?.sessionKey
      if (originKey) {
        const { item } = inbox.enqueueCallback({
          userId: opts.userId,
          originSessionKey: originKey,
          jobId: op.jobId,
          terminalVersion: 1,
          notifyPolicy: 'quiet_pill',
          payload: {
            jobId: op.jobId,
            agentId: op.agentId || 'main',
            goal: '后台任务',
            error: '后台任务已失联超时，已自动收口，请重试',
            _reconciled: true,
          },
        })
        if (item.state === 'pending') {
          opts.delivery?.nudge(opts.userId, originKey, item.notifyPolicy)
        }
      }
    }
    reconciled++
  }
  return reconciled
}

interface RuntimePorts {
  router: Promise<DecisionRouter>
  port(): number | undefined
  uid?: string
  dbPath?: string
  replay: DelegateCallbacksHost['injectSendToAgentCallback']
  sendLocal: DelegateCallbacksHost['trySendToAgentCallbackDispatch']
  resolveGoal?(jobId: string): string | undefined
}

export interface AssistantRuntimeBundle extends AssistantRoutesIo {
  onDelegateTerminal(job: DelegateJobSnapshot): void
}

export function buildAssistantRoutesIo(gw: Gateway, ports: RuntimePorts): AssistantRuntimeBundle {
  if (!ports.dbPath) mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  const inbox = new AssistantCallbackInbox(ports.dbPath ?? join(paths.home, 'assistant-inbox.db'))
  // Phase 2A migration (P1-7): only dedicated web-assistant-* primary sessions stay in orchestrator mode
  // across restarts; prune legacy Phase 1 normal sessions so users are never stuck with stripped tools.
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
  const warn = (error: unknown) => gw.log.warn('assistant data source unavailable', {
    type: error instanceof Error ? error.name : 'unknown',
  })
  const delivery = new AssistantCallbackDelivery(inbox, key => gw.sessions.getByKey(key), ports.replay, warn)
  delivery.resume()

  const onDelegateTerminal = (job: DelegateJobSnapshot) => {
    reconcileDelegateTerminal(inbox, job, { goal: ports.resolveGoal?.(job.id), delivery })
  }
  registerAssistantTerminalHook(gw, onDelegateTerminal)

  const owner: AssistantRoutesIo['owner'] = async (userId, id) => {
    const row = await getClientSessionCollabParent(id, userId)
    if (row) return row
    const primary = inbox.getPrimarySession(userId)
    if (primary && primary.sessionId === id) {
      return { sessionId: id, agentId: primary.agentId }
    }
    // Container-originated webchat turns may be live before the sidebar projection lands.
    for (const s of gw.sessions.sessions.values()) {
      if (sameAssistantUserId(s.userId, userId) && s.peerId === id && s.channel === 'webchat' &&
          parseOriginWebchatSessionKey(s.sessionKey)?.peerId === id)
        return { sessionId: id, agentId: s.agentId }
    }
    return null
  }
  return {
    inbox, delivery, owner, warn, onDelegateTerminal, operations: new AssistantOperations(inbox, gw),
    router: { route: async input => (await ports.router).route(input) },
    readBody: (req, max) => gw.readBody(req, max),
    sendJson: (res, status, result) => gw.sendJson(res, status, result),
    getUserId(req) {
      const user = gw.getUserId(req)
      return user === 'default' && ports.uid ? ports.uid : user
    },
    async list(userId, includeArchived, limit) {
      const result = await listClientSessions(userId, { includeArchived, limit: limit + 1 })
      return result.sessions
        .filter(s => !isAssistantPrimarySessionId(s.id))
        .slice(0, limit)
        .map(s => ({
          sessionId: s.id, agentId: s.agentId, title: s.title, pinned: s.pinned, archived: s.archived,
          messageCount: s.messageCount, updatedAt: s.updatedAt, lastMessagePreview: s.lastMessagePreview?.slice(0, 200),
        }))
    },
    async peek(userId, id, limit) {
      const page = await readClientTimelinePage(id, userId, null, limit)
      if (!page) throw new AssistantError(404, 'SESSION_NOT_FOUND')
      return page.messages
    },
    async archive(userId, id, archived) {
      const result = await patchClientSessionMeta(id, userId, { archived })
      if (!result.ok) throw new AssistantError(404, 'SESSION_NOT_FOUND')
    },
    async create(userId, id, title, agentId) {
      const now = Date.now()
      const result = await upsertClientSession({
        id, userId, title, agentId, pinned: false, messages: [], createdAt: now, updatedAt: now, lastAt: now,
      }, 0)
      if (result !== 'applied') throw new AssistantError(409, 'SESSION_CREATE_REJECTED')
    },
    async send(userId, { sessionId, agentId }, text, operationId) {
      const sessionKey = `agent:${agentId}:webchat:dm:${sessionId}`
      const origin = parseOriginWebchatSessionKey(sessionKey)
      if (!origin) throw new AssistantError(400, 'INVALID_SESSION')
      const jobId = `as-${createHash('sha256').update(JSON.stringify([userId, sessionId, operationId])).digest('hex').slice(0,32)}`
      const clientMessageId = `sta-cb-${jobId}`
      const config = readV3CronOriginInjectConfig()
      const result = config
        ? await postCronOriginInject({ sessionId, agentId, text, clientMessageId }, { config })
        : await ports.sendLocal({ origin, userId, text, clientMessageId, jobId })
      if (result.kind !== 'injected') {
        if (result.kind === 'in_flight' || result.kind === 'gone' || result.kind === 'fallback')
          throw new AssistantError(409, 'SESSION_NOT_AVAILABLE')
        throw new AssistantError(503, 'SESSION_INJECTION_UNCONFIRMED')
      }
      return { jobId, agentId, sessionKey, status: 'completed' }
    },
    async delegate(req, input) {
      const origin = parseOriginWebchatSessionKey(input.parentSessionKey)
      const port = ports.port()
      if (!origin || !port || !gw.sessions.getByKey(input.parentSessionKey))
        throw new AssistantError(409, 'PARENT_NOT_LIVE')
      // Preserve the original signed caller. A web request has already passed auth and ownership.
      const context = readDelegateContextHeader(req.headers) ?? issueDelegateContextToken({
        agentId: origin.agentId, sessionKey: origin.sessionKey, depth: 0,
      })
      const { targetAgentId, modelExplicit, ...payload } = input
      const postDelegate = async (body: Record<string, unknown>) =>
        fetch(`http://127.0.0.1:${port}/api/agents/${encodeURIComponent(targetAgentId)}/delegate`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
          headers: { 'content-type': 'application/json', [DELEGATE_CONTEXT_HEADER]: context },
          body: JSON.stringify({ ...body, allowSelf: targetAgentId === origin.agentId }),
        })
      let result = await postDelegate(payload)
      if (!result.ok && payload.model && !modelExplicit && [400, 403, 422, 503].includes(result.status)) {
        result = await postDelegate(buildModelFallbackDelegatePayload(payload))
      }
      const receipt = await result.json() as Partial<Awaited<ReturnType<AssistantRoutesIo['delegate']>>>
      if (!result.ok) throw new AssistantError(result.status, 'DELEGATE_REJECTED')
      if (!receipt.jobId || receipt.agentId !== targetAgentId || !receipt.status)
        throw new AssistantError(502, 'INVALID_DELEGATE_RECEIPT')
      return { jobId: receipt.jobId, agentId: targetAgentId, sessionKey: receipt.sessionKey, status: receipt.status }
    },
    async workers(userId) {
      const surface = gw._ensureDelegateInflightSurface()
      const jobs = gw._ensureDelegateJobStore()
      const userCandidates = assistantUserIdCandidates(userId)
      const ids = new Set((await listClientSessions(userId, { includeArchived: true })).sessions.map(s => s.id))
      const primary = inbox.getPrimarySession(userId)
      if (primary) ids.add(primary.sessionId)
      for (const session of gw.sessions.sessions.values()) {
        if (sameAssistantUserId(session.userId, userId) && session.channel === 'webchat' && session.peerId) ids.add(session.peerId)
      }
      const rows = new Map<string, AssistantInflightItem>()
      const liveJobIds = new Set<string>()
      let degraded = surface.writeFailures > 0
      for (const id of ids) {
        for (const candidateUserId of userCandidates) {
          const page = surface.listForSessionId(id, { userId: candidateUserId, readOnly: true, limit: 50 })
          if (page.truncated || page.nextCursor) degraded = true
          for (const row of page.items) {
            const item = fromSurface(row)
            rows.set(row.jobId, item)
            if (item.state === 'running' || item.state === 'queued') liveJobIds.add(row.jobId)
          }
        }
      }
      // The surface flag is optional. The job store remains authoritative for live jobs.
      for (const job of jobs.listNonTerminal()) {
        liveJobIds.add(job.id)
        const origin = parseOriginWebchatSessionKey(job.parentSessionKey ?? '')
        if (!origin || !ids.has(origin.peerId) || (job.callbackOriginUserId && !sameAssistantUserId(job.callbackOriginUserId, userId))) continue
        const row = rows.get(job.id)
        const state = job.state === 'running' ? 'running' : 'queued'
        const liveHint = row?.liveHint ?? ''
        rows.set(job.id, {
          id: job.id, jobId: job.id, kind: 'worker', agentId: job.agentId, parentSessionId: origin.peerId,
          title: row?.title || job.agentId, liveHint, state,
          phase: row?.phase ?? inferWorkerPhase(job.agentId, liveHint, state),
          startedAt: job.createdAt ?? Date.now(), updatedAt: job.lastActivityAt ?? row?.updatedAt ?? Date.now(),
        })
      }
      reconcileOrphanOperations(inbox, {
        userId,
        liveJobIds,
        lookupJob: jobId => jobs.snapshotOf(jobId),
        delivery,
      })
      return { items: [...rows.values()], degraded: degraded || surface.writeFailures > 0 }
    },
    async cancel(userId, jobId, parentKey) {
      const job = gw._ensureDelegateJobStore().snapshotOf(jobId)
      const parent = job?.parentSessionKey ?? gw._ensureDelegateInflightSurface().get(jobId)?.parentSessionKey
      const origin = parseOriginWebchatSessionKey(parent ?? '')
      if (!origin || (parentKey && parentKey !== parent) || (job?.callbackOriginUserId && !sameAssistantUserId(job.callbackOriginUserId, userId))
          || !(await owner(userId, origin.peerId))) throw new AssistantError(404, 'JOB_NOT_FOUND')
      const result = cancelSingleDelegateJob(gw._delegateCancelHost(), origin.peerId, jobId)
      if (!result.ok) throw new AssistantError(result.status, result.code)
      return { ...result, jobId }
    },
  }
}
