import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import { test, type TestContext } from 'node:test'
import { ASSISTANT_DEFAULT_MODEL_MAP, ASSISTANT_ORCHESTRATOR_MODE, ASSISTANT_PRIMARY_SESSION_PREFIX } from '@openclaude/protocol'
import { matchBridgeApiAllowlist } from '../../bridgeApiAllowlist.js'
import type { GatewayRouteBuilderHost } from '../../contracts/gatewayHostPort.js'
import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken } from '../../delegateContext.js'
import { ASSISTANT_ROUTES, shapeDispatchForExecMode, type AssistantRoutesIo } from '../../routes/assistant.js'
import { dispatchRoutes } from '../../routes/routeTable.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { DecisionRouter } from '../decisionRouter.js'
import { AssistantOperations, recordAssistantAcceptance, type DelegateInput } from '../operations.js'
import { disableAssistantOrchestratorSession, isAssistantOrchestratorSession } from '../orchestratorGuard.js'
import { buildAssistantRoutesIo, buildModelFallbackDelegatePayload } from '../runtime.js'

const parent = 'agent:main:webchat:dm:web-root'
async function fixture(t: TestContext) {
  const inbox = new AssistantCallbackInbox(':memory:')
  const delegates: DelegateInput[] = []
  const archived = new Map([['web-root', false], ['web-other', false]])
  let sends = 0
  let routes = 0
  let creates = 0
  const io: AssistantRoutesIo = {
    getUserId: () => 'u', inbox, operations: new AssistantOperations(inbox),
    warn() {},
    async readBody(req) {
      let body = ''
      for await (const chunk of req) body += chunk
      return body
    },
    sendJson(res, status, data) { res.writeHead(status); res.end(JSON.stringify(data)) },
    router: { async route(input) {
      routes++
      return new DecisionRouter().route(input)
    } },
    async delegate(_req, input) {
      delegates.push(input)
      await new Promise(resolve => setTimeout(resolve, 20))
      return { jobId: 'dlgjob-a', agentId: input.targetAgentId, status: 'running' }
    },
    async list(_user, include) {
      return [...archived].filter(([, flag]) => include || !flag).map(([sessionId, flag]) => ({
        sessionId, agentId: 'main', archived: flag, pinned: false, title: 'title', updatedAt: 1, messageCount: 9,
      }))
    },
    async owner(user, sessionId) { return user === 'u' && archived.has(sessionId) ? { sessionId, agentId: 'main' } : null },
    async peek() { return Array.from({ length: 10 }, (_,i) => ({ role: 'user', text: String(i) + 'x'.repeat(500), secret: 'private' })) },
    async create(_user, id) { creates++; archived.set(id, false) },
    async archive(_user, id, flag) { archived.set(id, flag) },
    async send() { sends++; return { jobId: 'message', agentId: 'main', status: 'queued' } },
    async workers() {
      return { items: [{ id: 'dlgjob-a', jobId: 'dlgjob-a', agentId: 'coding-assistant', kind: 'worker', state: 'running',
        title: 'title', liveHint: 'coding', startedAt: 1, updatedAt: 2 }] }
    },
    async cancel(user, jobId, key) { return { ok: true, user, jobId, key } },
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    if (!matchBridgeApiAllowlist(url.pathname, req.method!)?.proxyFromCommercial ||
        !dispatchRoutes(ASSISTANT_ROUTES, io, req, res, url)) res.writeHead(404).end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    disableAssistantOrchestratorSession(parent)
    const primary = inbox.getPrimarySession('u')
    if (primary) disableAssistantOrchestratorSession(`agent:${primary.agentId}:webchat:dm:${primary.sessionId}`)
    inbox.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const port = addr.port
  async function call(path: string, body?: object, headers: Record<string,string> = {}, method?: 'GET' | 'POST') {
    const response = await fetch(`http://127.0.0.1:${port}/api/assistant/${path}`, {
      method: method ?? (body ? 'POST' : 'GET'), headers, body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, body: await response.json() }
  }
  return { io, call, delegates, archived, sends: () => sends, routes: () => routes, creates: () => creates }
}

test('HTTP concurrent dispatch coalesces before routing; changed request conflicts, durable receipt replays', async t => {
  const f = await fixture(t)
  const body = { operationId: 'op', goal: '检查代码', targetAgentId: 'coding-assistant', parentSessionKey: parent, effort: 'xhigh' }
  const requests = await Promise.all([f.call('dispatch', body), f.call('dispatch', body)])
  assert.deepEqual(requests.map(r => r.status), [200,200])
  assert.deepEqual(requests.map(r => r.body.reused).sort(), [false,true])
  assert.equal(requests[0].body.execMode, 'single_worker')
  assert.equal(f.routes(), 1)
  assert.equal(f.delegates.length, 1)
  const input = f.delegates[0]
  assert.equal(input.async, true)
  assert.equal(input.callbackOnComplete, 'origin-inject')
  assert.equal(input.idempotencyKey, 'op')
  assert.equal(input.effort, 'xhigh')
  assert.equal(input.model, ASSISTANT_DEFAULT_MODEL_MAP.standard)
  f.io.operations = new AssistantOperations(f.io.inbox)
  assert.equal((await f.call('dispatch', body)).body.jobId, 'dlgjob-a')
  assert.equal((await f.call('dispatch', { ...body, goal: 'changed' })).status, 409)
  assert.equal(f.delegates.length, 1)
  assert.equal((await f.call('dispatch', { ...body, parentSessionKey: 'agent:other:webchat:dm:web-root' })).status, 403)
  assert.equal((await f.call('dispatch', { ...body, parentSessionKey: undefined, parentSessionId: 'unowned' })).status, 404)
})

test('riskAlert/injectionRisk short-circuits without polluting operations, then dispatches cleanly with confirmed=true', async t => {
  const f = await fixture(t)
  f.io.router = {
    async route(input) {
      const base = await new DecisionRouter().route(input)
      return { ...base, riskAlert: true, riskProbability: 0.92, execMode: 'single_worker' }
    },
  }
  const body = { operationId: 'op-risk', goal: '删除生产表', parentSessionKey: parent }
  const blocked = await f.call('dispatch', body)
  assert.equal(blocked.status, 200)
  assert.equal(blocked.body.status, 'needs_user')
  assert.equal(blocked.body.requiresConfirmation, true)
  assert.equal(blocked.body.jobId, '')
  assert.equal(blocked.body.execMode, 'single_worker')
  assert.ok(blocked.body.confirmationReason)
  assert.equal(f.delegates.length, 0)
  assert.equal(f.io.inbox.getOperation('op-risk'), undefined)

  // Confirmed with the exact same operationId now dispatches cleanly
  const allowed = await f.call('dispatch', { ...body, confirmed: true })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.status, 'running')
  assert.equal(allowed.body.jobId, 'dlgjob-a')
  assert.equal(f.delegates.length, 1)
})

test('dispatch shapes swarm_parallel and roundtable_debate execModes and exposes execMode in response', async t => {
  const f = await fixture(t)
  const swarm = await f.call('dispatch', {
    operationId: 'op-swarm', goal: '并行调研三个竞品', parentSessionKey: parent, execMode: 'swarm_parallel',
  })
  assert.equal(swarm.status, 200)
  assert.equal(swarm.body.execMode, 'swarm_parallel')
  assert.equal(f.delegates[0].execMode, 'swarm_parallel')
  assert.match(f.delegates[0].goal, /^\/swarm /)
  assert.match(f.delegates[0].context ?? '', /swarm_parallel/)

  const roundtable = await f.call('dispatch', {
    operationId: 'op-rt', goal: '评审新架构利弊', parentSessionKey: parent, execMode: 'roundtable_debate',
  })
  assert.equal(roundtable.status, 200)
  assert.equal(roundtable.body.execMode, 'roundtable_debate')
  assert.equal(f.delegates[1].execMode, 'roundtable_debate')
  assert.equal(f.delegates[1].callbackOnComplete, 'origin-inject')
  assert.match(f.delegates[1].context ?? '', /roundtable_debate/)
})

test('primary-session GET/POST is idempotent, enables orchestrator mode, and recovers if backing session is missing', async t => {
  const f = await fixture(t)
  const [r1, r2] = await Promise.all([
    f.call('primary-session', undefined, {}, 'GET'),
    f.call('primary-session', {}, {}, 'POST'),
  ])
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(r1.body.sessionId, r2.body.sessionId)
  assert.ok(r1.body.sessionId.startsWith(ASSISTANT_PRIMARY_SESSION_PREFIX))
  assert.equal(r1.body.mode, ASSISTANT_ORCHESTRATOR_MODE)
  assert.equal(r1.body.title, '个人助理')
  assert.equal(f.creates(), 1)
  assert.equal(isAssistantOrchestratorSession(`agent:main:webchat:dm:${r1.body.sessionId}`), true)

  const r3 = await f.call('primary-session', undefined, {}, 'GET')
  assert.equal(r3.body.sessionId, r1.body.sessionId)
  assert.equal(r3.body.created, false)
  assert.equal(f.creates(), 1)

  // Simulate backing session deleted -> recreated cleanly
  f.archived.delete(r1.body.sessionId)
  const r4 = await f.call('primary-session', {}, {}, 'POST')
  assert.equal(r4.body.created, true)
  assert.notEqual(r4.body.sessionId, r1.body.sessionId)
  assert.equal(f.creates(), 2)
})

test('fast worker sees quiet policy before completion; lost HTTP response does not orphan or redeliver job', async t => {
  const f = await fixture(t)
  const host = {}
  f.io.operations = new AssistantOperations(f.io.inbox, host)
  let calls = 0
  let policy: string | undefined
  f.io.delegate = async (_req, input) => {
    calls++
    recordAssistantAcceptance(host, { ...input, parentSessionKey: 'unrelated' }, 'wrong-job')
    recordAssistantAcceptance(host, { ...input, sessionKey: 'worker' }, 'fast-job')
    policy = f.io.inbox.byJob('fast-job')?.routeDecision?.notifyPolicy
    throw Error('transport disconnected after admission')
  }
  const body = { operationId: 'op-fast', goal: 'quick', parentSessionKey: parent, notifyPolicy: 'quiet_pill' }
  assert.equal((await f.call('dispatch', body)).body.jobId, 'fast-job')
  assert.equal(policy, 'quiet_pill')
  assert.equal(f.io.inbox.byJob('wrong-job'), undefined)
  assert.equal((await f.call('dispatch', body)).body.reused, true)
  assert.equal(calls, 1)
})

test('sessions are owner-bound, reversible, summary-only; signed depth and self-loop fail closed', async t => {
  const f = await fixture(t)
  const created = await f.call('sessions', { sessionId: 'spoof', title: '工作' })
  const id = created.body.sessionId
  assert.match(id, /^web-/)
  assert.ok(f.archived.has(id))
  const peek = await f.call(`sessions/${id}/peek?limit=500`)
  assert.equal(peek.body.messages.length, 5)
  assert.equal(peek.body.messages[0].text[0], '5')
  assert.equal(peek.body.messages[0].text.length, 240)
  assert.equal(peek.body.messages[0].secret, undefined)
  assert.equal((await f.call('sessions/foreign/peek')).status, 404)
  const archive = `sessions/${id}/archive`
  assert.equal((await f.call(archive, {})).body.archived, true)
  assert.equal((await f.call('sessions')).body.sessions.length, 2)
  assert.equal((await f.call('sessions?includeArchived=true')).body.sessions.length, 3)
  assert.equal((await f.call(archive, { archived: false })).body.archived, false)
  const mode = 'sessions/web-root/orchestrator-mode'
  assert.equal((await f.call(mode, { enabled: true })).status, 200)
  assert.ok(isAssistantOrchestratorSession(parent))
  const body = { message: 'hello', parentSessionKey: parent, operationId: 'send-1' }
  const send = `sessions/${id}/send-async`
  assert.equal((await f.call('sessions/web-root/send-async', body)).status, 403)
  assert.equal((await f.call(send, body, { 'x-delegation-depth': '1' })).status, 403)
  const token = (depth: number) => ({ [DELEGATE_CONTEXT_HEADER]: issueDelegateContextToken({
    sessionKey: parent, agentId: 'main', depth,
  }) })
  assert.equal((await f.call(send, body, token(1))).status, 403)
  assert.equal((await f.call(send, body, token(0))).status, 200)
  assert.equal((await f.call(send, body)).body.reused, true)
  assert.equal(f.sends(), 1)
  assert.equal((await f.call(mode, { enabled: false }, token(0))).status, 403)
  assert.equal((await f.call(mode, { enabled: false })).status, 200)
  assert.equal(isAssistantOrchestratorSession(parent), false)
})

test('inflight merges unread completed items with phase/summary, degrades safely, and inbox/mark-read clears unread count', async t => {
  const f = await fixture(t)
  const path = 'workers/dlgjob-a/cancel'
  assert.deepEqual((await f.call(path, { parentSessionKey: parent })).body,
    { ok: true, user: 'u', jobId: 'dlgjob-a', key: parent })
  assert.equal((await f.call(path)).status, 404)
  const liveInflight = (await f.call('inflight')).body
  assert.equal(liveInflight.runningCount, 1)
  assert.equal(liveInflight.items[0].phase, '编写实现中')

  f.io.inbox.enqueueCallback({
    userId: 'u', jobId: 'dlgjob-a', terminalVersion: 1, originSessionKey: parent,
    notifyPolicy: 'quiet_pill', payload: { agentId: 'coding-assistant', goal: '写代码', output: '已完成实现' },
  })
  f.io.inbox.enqueueCallback({
    userId: 'u', jobId: 'dlgjob-b', terminalVersion: 1, originSessionKey: parent,
    notifyPolicy: 'quiet_pill', payload: { agentId: 'research-assistant', goal: '查资料', output: '资料已齐' },
  })
  const result = (await f.call('inflight')).body
  assert.equal(result.health, 'ok')
  assert.equal(result.runningCount, 0)
  assert.equal(result.items.length, 2)
  assert.equal(result.unreadCompletedCount, 2)
  const itemA = result.items.find((i: { jobId: string }) => i.jobId === 'dlgjob-a')
  assert.equal(itemA.unread, true)
  assert.equal(itemA.resultSummary, '已完成实现')
  assert.equal(itemA.phase, '已完成')
  assert.ok(typeof itemA.completedAt === 'number')

  // Mark one read
  const markOne = await f.call('inbox/mark-read', { jobId: 'dlgjob-a' })
  assert.equal(markOne.status, 200)
  assert.deepEqual(markOne.body, { ok: true, markedCount: 1 })
  assert.equal((await f.call('inflight')).body.unreadCompletedCount, 1)

  // Mark all read
  const markAll = await f.call('inbox/mark-read', { all: true })
  assert.equal(markAll.status, 200)
  assert.deepEqual(markAll.body, { ok: true, markedCount: 1 })
  const afterRead = (await f.call('inflight')).body
  assert.equal(afterRead.unreadCompletedCount, 0)
  assert.equal(afterRead.items.every((i: { unread?: boolean }) => i.unread === false), true)

  f.io.workers = async () => { throw Error('surface unavailable') }
  const degraded = (await f.call('inflight')).body
  assert.equal(degraded.health, 'degraded')
  assert.equal(degraded.items.some((i: { liveHint: string }) => i.liveHint === '已完成实现'), true)
})

test('P1-2: swarm_parallel model fallback strips /swarm prefix while preserving parallel context and early acceptance binding', async t => {
  // 1. Pure payload helper check
  const decision = await new DecisionRouter().route({
    goal: '并行调研三个竞品',
    execMode: 'swarm_parallel',
  })
  assert.match(decision.recommendedModel ?? '', /^antigravity-/i)
  const shaped = shapeDispatchForExecMode('并行调研三个竞品', '用户附加上下文', decision)
  assert.equal(shaped.goal, '/swarm 并行调研三个竞品')
  assert.equal(shaped.fallbackGoal, '并行调研三个竞品')
  assert.match(shaped.context ?? '', /swarm_parallel/)
  assert.match(shaped.context ?? '', /用户附加上下文/)

  const fallback = buildModelFallbackDelegatePayload({
    goal: shaped.goal,
    context: shaped.context,
    model: decision.recommendedModel ?? undefined,
    execMode: 'swarm_parallel' as const,
  })
  assert.equal('model' in fallback, false)
  assert.equal(fallback.goal, '并行调研三个竞品')
  assert.equal(fallback.context, shaped.context)

  // Non-swarm_parallel preserves literal /swarm text
  const singleFallback = buildModelFallbackDelegatePayload({
    goal: '/swarm 命令怎么用',
    context: undefined,
    model: 'antigravity-gemini-4-carbon',
    execMode: 'single_worker' as const,
  })
  assert.equal(singleFallback.goal, '/swarm 命令怎么用')

  // 2. Real buildAssistantRoutesIo().delegate() HTTP fallback + early recordAssistantAcceptance
  const receivedBodies: Array<Record<string, unknown>> = []
  const gwBox: { current?: GatewayRouteBuilderHost } = {}
  const mockDelegateServer = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const parsed = JSON.parse(raw) as Record<string, unknown>
    receivedBodies.push(parsed)
    if (receivedBodies.length === 1) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED' }))
      return
    }
    if (gwBox.current) {
      recordAssistantAcceptance(gwBox.current, {
        idempotencyKey: String(parsed.idempotencyKey ?? ''),
        parentSessionKey: String(parsed.parentSessionKey ?? ''),
        targetAgentId: 'research-assistant',
        goal: String(parsed.goal ?? ''),
        sessionKey: 'agent:research-assistant:delegate:job-fb',
      }, 'dlgjob-fallback')
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      jobId: 'dlgjob-fallback',
      agentId: 'research-assistant',
      sessionKey: 'agent:research-assistant:delegate:job-fb',
      status: 'running',
    }))
  })
  await new Promise<void>(resolve => mockDelegateServer.listen(0, '127.0.0.1', resolve))
  const addr = mockDelegateServer.address()
  assert.ok(addr && typeof addr !== 'string')
  const delegatePort = addr.port

  const gw = {
    log: { warn() {} },
    sessions: {
      getByKey: (k: string) => (k === parent ? { sessionKey: parent, userId: 'u', agentId: 'main' } : undefined),
      sessions: new Map(),
    },
  } as unknown as GatewayRouteBuilderHost
  gwBox.current = gw
  const io = buildAssistantRoutesIo(gw, {
    dbPath: ':memory:',
    router: Promise.resolve(new DecisionRouter({ enabled: false })),
    port: () => delegatePort,
    replay: async () => ({ kind: 'injected' }),
    sendLocal: async () => ({ kind: 'injected' }),
  })
  t.after(() => {
    mockDelegateServer.close()
    io.delivery?.stop()
    io.inbox.close()
  })

  const swarmDecision = { ...decision, targetAgentId: 'research-assistant' }
  const fakeReq = { headers: {} } as IncomingMessage
  const result = await io.operations.run('u', 'op-swarm-fb', ['dispatch', 'op-swarm-fb'], async () => {
    io.operations.expectDelegate('op-swarm-fb', parent, shaped.goal, swarmDecision, shaped.fallbackGoal)
    const receipt = await io.delegate(fakeReq, {
      async: true,
      goal: shaped.goal,
      context: shaped.context,
      targetAgentId: 'research-assistant',
      parentSessionKey: parent,
      model: swarmDecision.recommendedModel ?? undefined,
      modelExplicit: false,
      effort: swarmDecision.recommendedEffort,
      execMode: 'swarm_parallel',
      callbackOnComplete: 'origin-inject',
      idempotencyKey: 'op-swarm-fb',
    })
    return { ...receipt, routeDecision: swarmDecision }
  })

  assert.equal(receivedBodies.length, 2)
  assert.equal(receivedBodies[0].model, swarmDecision.recommendedModel)
  assert.equal(receivedBodies[0].goal, '/swarm 并行调研三个竞品')
  assert.equal(receivedBodies[1].model, undefined)
  assert.equal(receivedBodies[1].goal, '并行调研三个竞品')
  assert.equal(receivedBodies[1].context, shaped.context)
  assert.equal(result.jobId, 'dlgjob-fallback')
  assert.equal(io.inbox.byJob('dlgjob-fallback')?.operationId, 'op-swarm-fb')
})
