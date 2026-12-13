import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getClientSessionCollabParent, listClientSessions, patchClientSessionMeta, paths,
  readClientTimelinePage, upsertClientSession,
} from '@openclaude/storage'
import type { AssistantInflightItem } from '@openclaude/protocol'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'
import type { AssistantRoutesIo } from '../routes/assistant.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'
import { postCronOriginInject, readV3CronOriginInjectConfig } from '../v3CronOriginInject.js'
import { cancelSingleDelegateJob } from '../delegateCancel.js'
import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken, readDelegateContextHeader } from '../delegateContext.js'
import type { DelegateCallbacksHost } from '../delegateCallbacks.js'
import { AssistantCallbackInbox } from './callbackInbox.js'
import { AssistantCallbackDelivery } from './callbackDelivery.js'
import { DecisionRouter } from './decisionRouter.js'
import { fromSurface } from './inflight.js'
import { AssistantError, AssistantOperations } from './operations.js'
import { enableAssistantOrchestratorSession } from './orchestratorGuard.js'

export async function loadDecisionRouter(path: string) {
  try {
    const { api_key, base_url } = JSON.parse(await readFile(path, 'utf8'))
    if (typeof api_key === 'string' && api_key.trim()) {
      const baseUrl = typeof base_url === 'string' && base_url ? base_url : undefined
      if (baseUrl && new URL(baseUrl).protocol !== 'https:') throw Error('Unsafe decisions endpoint')
      return new DecisionRouter({ apiKey: api_key, baseUrl })
    }
  } catch {
    // Missing, unreadable or malformed private config: no outbound request, no key material in logs.
    return new DecisionRouter({ enabled: false })
  }
  return new DecisionRouter({ enabled: false })
}

interface RuntimePorts {
  router: Promise<DecisionRouter>
  port(): number | undefined
  uid?: string
  replay: DelegateCallbacksHost['injectSendToAgentCallback']
  sendLocal: DelegateCallbacksHost['trySendToAgentCallbackDispatch']
}

export function buildAssistantRoutesIo(gw: Gateway, ports: RuntimePorts): AssistantRoutesIo {
  mkdirSync(paths.home, { recursive: true, mode: 0o700 })
  const inbox = new AssistantCallbackInbox(join(paths.home, 'assistant-inbox.db'))
  for (const mode of inbox.modes()) enableAssistantOrchestratorSession(mode.sessionKey)
  const warn = (error: unknown) => gw.log.warn('assistant data source unavailable', {
    type: error instanceof Error ? error.name : 'unknown',
  })
  const delivery = new AssistantCallbackDelivery(inbox, key => gw.sessions.getByKey(key), ports.replay, warn)
  delivery.resume()

  const owner: AssistantRoutesIo['owner'] = async (userId, id) => {
    const row = await getClientSessionCollabParent(id, userId)
    if (row) return row
    // Container-originated webchat turns may be live before the sidebar projection lands.
    for (const s of gw.sessions.sessions.values()) {
      if (s.userId === userId && s.peerId === id && s.channel === 'webchat' &&
          parseOriginWebchatSessionKey(s.sessionKey)?.peerId === id)
        return { sessionId: id, agentId: s.agentId }
    }
    return null
  }
  return {
    inbox, delivery, owner, warn, operations: new AssistantOperations(inbox, gw),
    router: { route: async input => (await ports.router).route(input) },
    readBody: (req, max) => gw.readBody(req, max),
    sendJson: (res, status, result) => gw.sendJson(res, status, result),
    getUserId(req) {
      const user = gw.getUserId(req)
      return user === 'default' && ports.uid ? ports.uid : user
    },
    async list(userId, includeArchived, limit) {
      const result = await listClientSessions(userId, { includeArchived, limit })
      return result.sessions.map(s => ({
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
      return { jobId, agentId, sessionKey, status: 'queued' }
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
      const { targetAgentId, ...payload } = input
      const result = await fetch(`http://127.0.0.1:${port}/api/agents/${encodeURIComponent(targetAgentId)}/delegate`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/json', [DELEGATE_CONTEXT_HEADER]: context },
        body: JSON.stringify({ ...payload, allowSelf: targetAgentId === origin.agentId }),
      })
      const receipt = await result.json() as Partial<Awaited<ReturnType<AssistantRoutesIo['delegate']>>>
      if (!result.ok) throw new AssistantError(result.status, 'DELEGATE_REJECTED')
      if (!receipt.jobId || receipt.agentId !== targetAgentId || !receipt.status)
        throw new AssistantError(502, 'INVALID_DELEGATE_RECEIPT')
      return { jobId: receipt.jobId, agentId: targetAgentId, sessionKey: receipt.sessionKey, status: receipt.status }
    },
    async workers(userId) {
      const surface = gw._ensureDelegateInflightSurface()
      const jobs = gw._ensureDelegateJobStore()
      const ids = new Set((await listClientSessions(userId, { includeArchived: true })).sessions.map(s => s.id))
      for (const session of gw.sessions.sessions.values()) {
        if (session.userId === userId && session.channel === 'webchat' && session.peerId) ids.add(session.peerId)
      }
      const rows = new Map<string, AssistantInflightItem>()
      let degraded = surface.writeFailures > 0
      for (const id of ids) {
        const page = surface.listForSessionId(id, { userId, readOnly: true, limit: 50 })
        if (page.truncated || page.nextCursor) degraded = true
        for (const row of page.items) rows.set(row.jobId, fromSurface(row))
      }
      // The surface flag is optional. The job store remains authoritative for live jobs.
      for (const job of jobs.listNonTerminal()) {
        const origin = parseOriginWebchatSessionKey(job.parentSessionKey ?? '')
        if (!origin || !ids.has(origin.peerId) || (job.callbackOriginUserId && job.callbackOriginUserId !== userId)) continue
        const row = rows.get(job.id)
        rows.set(job.id, {
          id: job.id, jobId: job.id, kind: 'worker', agentId: job.agentId, parentSessionId: origin.peerId,
          title: row?.title || job.agentId, liveHint: row?.liveHint ?? '', state: job.state === 'running' ? 'running' : 'queued',
          startedAt: job.createdAt ?? Date.now(), updatedAt: job.lastActivityAt ?? row?.updatedAt ?? Date.now(),
        })
      }
      return { items: [...rows.values()], degraded: degraded || surface.writeFailures > 0 }
    },
    async cancel(userId, jobId, parentKey) {
      const job = gw._ensureDelegateJobStore().snapshotOf(jobId)
      const parent = job?.parentSessionKey ?? gw._ensureDelegateInflightSurface().get(jobId)?.parentSessionKey
      const origin = parseOriginWebchatSessionKey(parent ?? '')
      if (!origin || (parentKey && parentKey !== parent) || (job?.callbackOriginUserId && job.callbackOriginUserId !== userId)
          || !(await owner(userId, origin.peerId))) throw new AssistantError(404, 'JOB_NOT_FOUND')
      const result = cancelSingleDelegateJob(gw._delegateCancelHost(), origin.peerId, jobId)
      if (!result.ok) throw new AssistantError(result.status, result.code)
      return { ...result, jobId }
    },
  }
}
