import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  type AssistantDispatchResponse, type AssistantInflightItem, type AssistantManagedSessionSummary,
  type AssistantMarkReadResponse, type AssistantPrimarySessionResponse, type AssistantRouteDecision,
  ASSISTANT_ORCHESTRATOR_MODE, ASSISTANT_PRIMARY_SESSION_PREFIX, isCanonicalSessionId,
} from '@openclaude/protocol'
import { type AssistantCallbackInbox, OperationConflict } from '../assistant/callbackInbox.js'
import type { AssistantCallbackDelivery } from '../assistant/callbackDelivery.js'
import type { DecisionRouter } from '../assistant/decisionRouter.js'
import { inflight } from '../assistant/inflight.js'
import {
  AssistantError, type AssistantOperations, type Body, type DelegateInput, dispatchInput, field,
} from '../assistant/operations.js'
import {
  enableAssistantOrchestratorSession, disableAssistantOrchestratorSession, isAssistantOrchestratorSession,
} from '../assistant/orchestratorGuard.js'
import { parseOriginWebchatSessionKey } from '../cronOriginSession.js'
import { readDelegateContextHeader, verifyDelegateContextToken } from '../delegateContext.js'
import { isPlatformAgentId } from '../delegateModel.js'
import type { GatewayHttpIo } from './httpIo.js'
import type { HttpRoute, RouteMatch } from './routeTable.js'

export type OwnedSession = { sessionId: string; agentId: string }
type Receipt = Pick<AssistantDispatchResponse, 'jobId' | 'agentId' | 'sessionKey' | 'status'>
export interface AssistantRoutesIo extends GatewayHttpIo {
  inbox: AssistantCallbackInbox
  operations: AssistantOperations
  delivery?: AssistantCallbackDelivery
  router: Pick<DecisionRouter, 'route'>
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
function limit(url: URL, max: number) {
  const value = Number(url.searchParams.get('limit'))
  return Number.isInteger(value) && value > 0 ? Math.min(value, max) : max
}
async function bodyOf(io: AssistantRoutesIo, req: IncomingMessage): Promise<Body> {
  if (req.method !== 'POST') return {}
  try {
    const data = JSON.parse(await io.readBody(req, 256 * 1024) || '{}')
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch (error) {
    throw new AssistantError(400, 'INVALID_JSON')
  }
  throw new AssistantError(400, 'INVALID_BODY')
}

function buildConfirmationReason(decision: AssistantRouteDecision): string {
  if (decision.injectionRisk && decision.riskAlert) {
    return '检测到潜在高风险外部操作或越权指令，为保护数据与账号安全，需要您明确确认后再执行。'
  }
  if (decision.injectionRisk) {
    return '检测到请求包含潜在越权或异常指令特征，为确保安全，需要您确认是否按原意继续执行。'
  }
  return '该任务涉及不可逆或高风险外部操作（如删除、计费、公开外发或密钥变更），需要您确认后再派发执行。'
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

async function handle(
  action: string, io: AssistantRoutesIo, req: IncomingMessage, url: URL, id: string,
) {
  const userId = io.getUserId(req)
  const raw = readDelegateContextHeader(req.headers)
  const signed = verifyDelegateContextToken(raw)
  if (raw !== undefined && !signed) throw new AssistantError(401, 'INVALID_DELEGATE_CONTEXT')
  if (Number(req.headers['x-delegation-depth'] ?? 0) !== 0 || (signed && signed.depth !== 0))
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY')
  if (signed && (!isAssistantOrchestratorSession(signed.sessionKey) || action === 'mode'))
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_REQUIRED')
  const body = await bodyOf(io, req)
  const suppliedKey = field(body, 'parentSessionKey', 256)
  const parentKey = signed?.sessionKey ?? suppliedKey
  const origin = parentKey ? parseOriginWebchatSessionKey(parentKey) : null
  const suppliedId = field(body, 'parentSessionId')
  const parentId = origin?.peerId ?? suppliedId
  if ((parentKey && !origin) || (signed && suppliedKey && suppliedKey !== signed.sessionKey) ||
      (origin && suppliedId && origin.peerId !== suppliedId) || (signed && signed.agentId !== origin?.agentId))
    throw new AssistantError(403, 'PARENT_MISMATCH')
  if (action === 'send' && (id === parentId || id === parentKey || isAssistantOrchestratorSession(id)))
    throw new AssistantError(403, 'ASSISTANT_ORCHESTRATOR_SINGLE_HOP_ONLY')
  const parent = parentId ? await owned(io, userId, parentId) : null
  if (parentKey && parent && key(parent) !== parentKey) throw new AssistantError(403, 'PARENT_MISMATCH')

  if (action === 'primarySession') return resolvePrimarySession(io, userId)
  if (action === 'markRead') {
    const allRaw = body.all
    if (allRaw !== undefined && typeof allRaw !== 'boolean') {
      throw new AssistantError(400, 'INVALID_all')
    }
    if (allRaw === true) {
      const markedCount = io.inbox.markAllRead(userId)
      return { ok: true, markedCount } satisfies AssistantMarkReadResponse
    }
    const jobId = field(body, 'jobId')
    if (!jobId) throw new AssistantError(400, 'JOB_ID_OR_ALL_REQUIRED')
    const markedCount = io.inbox.markRead(userId, jobId)
    return { ok: true, markedCount } satisfies AssistantMarkReadResponse
  }
  if (action === 'inflight') return inflight(io, userId, url)
  if (action === 'cancel') return io.cancel(userId, id, parent ? key(parent) : undefined)
  if (action === 'dispatch') {
    if (!parent) throw new AssistantError(400, 'PARENT_REQUIRED')
    const input = dispatchInput(body, key(parent))
    const operationId = input.operationId!
    return io.operations.run(userId, operationId, ['dispatch', input], async () => {
      const decision = await io.router.route(input)
      if ((decision.riskAlert || decision.injectionRisk) && !input.confirmed) {
        return {
          shortCircuit: {
            ok: true,
            operationId,
            reused: false,
            jobId: '',
            agentId: decision.targetAgentId,
            status: 'needs_user',
            execMode: decision.execMode,
            requiresConfirmation: true,
            confirmationReason: buildConfirmationReason(decision),
            routeDecision: decision,
            message: '该操作存在潜在风险，需您确认后再继续执行。',
          },
        }
      }
      const shaped = shapeDispatchForExecMode(input.goal, input.context, decision)
      io.operations.expectDelegate(operationId, key(parent), shaped.goal, decision, shaped.fallbackGoal)
      const receipt = await io.delegate(req, {
        async: true, goal: shaped.goal, context: shaped.context, targetAgentId: decision.targetAgentId,
        parentSessionKey: key(parent), model: decision.recommendedModel ?? undefined,
        modelExplicit: Boolean(input.model),
        effort: decision.recommendedEffort, execMode: decision.execMode,
        callbackOnComplete: 'origin-inject', idempotencyKey: operationId,
      })
      return { ...receipt, routeDecision: decision }
    })
  }
  if (action === 'list') return {
    ok: true, sessions: await io.list(userId, url.searchParams.get('includeArchived') === 'true', limit(url, 50)),
  }
  if (action === 'create') {
    const sessionId = `web-${randomUUID()}`
    const agentId = field(body, 'agentId') ?? 'main'
    if (!isPlatformAgentId(agentId)) throw new AssistantError(400, 'INVALID_AGENT')
    const title = field(body, 'title', 200) ?? '助理工作会话'
    const initial = field(body, 'initialPrompt', 64000)
    await io.create(userId, sessionId, title, agentId)
    const job = initial ? await io.send(userId, { sessionId, agentId }, initial, randomUUID()) : undefined
    return { ok: true, sessionId, agentId, title, archived: false, job }
  }

  const target = await owned(io, userId, id)
  if (action === 'peek') {
    const n = limit(url, 5)
    const messages = (await io.peek(userId, id, n)).slice(-n).map(value => {
      const m = value as { role?: string; text?: string; content?: string; ts?: number } | null
      const text = m?.text ?? m?.content
      return { role: ['user','assistant','system'].includes(m?.role ?? '') ? m?.role : 'system',
        text: typeof text === 'string' ? text.slice(0, 240) : '', ts: typeof m?.ts === 'number' ? m.ts : undefined }
    })
    return { ok: true, sessionId: id, messages }
  }
  if (action === 'send') {
    if (!parent) throw new AssistantError(403, 'PARENT_REQUIRED')
    const message = field(body, 'message', 64000)
    if (!message) throw new AssistantError(400, 'MESSAGE_REQUIRED')
    const operationId = field(body, 'operationId') ?? randomUUID()
    return io.operations.run(userId, operationId, ['send', key(parent), id, message, field(body,'notifyPolicy')],
      () => io.send(userId, target, message, operationId))
  }
  if (action === 'archive') {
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

function route(id: string, action: string, match: (url: URL) => RouteMatch | false | null): HttpRoute<AssistantRoutesIo> {
  return {
    id, match: (req, url) => req.method === id.split(' ')[0] && match(url),
    handle(io, req, res: ServerResponse, url, m) {
      void handle(action, io, req, url, m === true ? '' : m[1]).then(
        result => io.sendJson(res, 200, result),
        error => {
          const status = error instanceof AssistantError ? error.status : error instanceof OperationConflict ? 409 : 503
          const code = error instanceof AssistantError || error instanceof OperationConflict ? error.message : 'ASSISTANT_UNAVAILABLE'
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
  route('POST /api/assistant/workers/:jobId/cancel', 'cancel', url => url.pathname.match(/^\/api\/assistant\/workers\/([a-zA-Z0-9_-]+)\/cancel$/)),
  route('GET /api/assistant/sessions', 'list', url => url.pathname === '/api/assistant/sessions'),
  route('GET /api/assistant/sessions/:id/peek', 'peek', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/peek$/)),
  route('POST /api/assistant/sessions', 'create', url => url.pathname === '/api/assistant/sessions'),
  route('POST /api/assistant/sessions/:id/send-async', 'send', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/send-async$/)),
  route('POST /api/assistant/sessions/:id/archive', 'archive', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/archive$/)),
  route('POST /api/assistant/sessions/:id/orchestrator-mode', 'mode', url => url.pathname.match(/^\/api\/assistant\/sessions\/([a-zA-Z0-9_-]+)\/orchestrator-mode$/)),
] as const
