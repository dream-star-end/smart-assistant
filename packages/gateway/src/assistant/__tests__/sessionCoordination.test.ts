import { assistantDelegation } from '../../delegateAssistantBridge.js'
import { snapshotPeekProjection } from './bootPeekProjection.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ASSISTANT_SESSIONS_INTERNAL_PATH } from '@openclaude/protocol'
import type { GatewayRouteBuilderHost } from '../../contracts/gatewayHostPort.js'
import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken, issueParentCallerToken } from '../../delegateContext.js'
import { ASSISTANT_ROUTES } from '../../routes/assistant.js'
import { dispatchRoutes } from '../../routes/routeTable.js'
import { DecisionRouter } from '../decisionRouter.js'
import { peekWithMasterBridge } from '../masterSessionsBridge.js'
import { isAssistantOrchestratorSession } from '../orchestratorGuard.js'
import { buildAssistantRoutesIo } from '../runtime.js'

const source = 'agent:main:webchat:dm:web-root'
const target = 'agent:main:webchat:dm:web-other'
const sendPath = 'sessions/web-other/send-async'
const command = { message: 'continue isolated task', operationId: 'coord-1' }

async function listen(t: TestContext, server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

async function readBody(req: IncomingMessage) {
  let text = ''
  for await (const part of req) text += part
  return text
}

async function fixture(t: TestContext, selfhost = true, history?: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-coordination-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const sent: Record<string, string>[] = []
  const audit: unknown[] = []
  const current = {
    agentId: 'main', channel: 'webchat', sessionKey: source, peerId: 'web-root', userId: 'c:3',
    _runningClientMessageId: 'm-user', _currentTurnTraceId: 'a'.repeat(32),
  }
  const state = { user: 'default', busy: false, fail: false, ownSource: true, masterBusy: false, routeCode: '' }
  const master = await listen(t, createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer fixture-only') return res.writeHead(401).end()
    const body = JSON.parse(await readBody(req))
    if (req.url === ASSISTANT_SESSIONS_INTERNAL_PATH) {
      if (state.fail) return res.writeHead(503).end()
      const sessions = ['web-root', 'web-other'].map(sessionId => ({ sessionId, agentId: 'main' }))
      const session = sessions.find(s => s.sessionId === body.sessionId && (s.sessionId !== 'web-root' || state.ownSource))
      return res.end(JSON.stringify({ ok: true, sessions, session: session ?? null,
        messages: history?.slice(-body.limit) ?? [
          { role: 'assistant', text: 'x'.repeat(400), private: 'hidden', coordinationDelivery: 'completed' },
          { role: 'user', text: 'original', coordinationDelivery: 'not_accepted' },
          { role: 'user', text: 'other', coordinationDelivery: 'hidden' },
        ] }))
    }
    if (req.url !== '/internal/v3/cron-origin-inject') return res.writeHead(404).end()
    if (state.masterBusy) return res.writeHead(409).end()
    if (state.routeCode) return res.writeHead(422).end(JSON.stringify({ error: { code: state.routeCode } }))
    sent.push(body)
    res.end('{}')
  }))
  const gw = {
    getUserId: () => state.user, readBody,
    sendJson(res: ServerResponse, code: number, value: unknown) { res.writeHead(code).end(JSON.stringify(value)) },
    sessions: {
      sessions: new Map(),
      getByKey(k: string) {
        if (k === source) return current
        if (k === target && state.busy) return { _activeClientTurnCount: 1 }
      },
    },
    log: { info(_msg: string, event: unknown) { audit.push(event) }, warn() {} },
    _ensureDelegateInflightSurface: () => ({ writeFailures: 0, listForSessionId: () => ({ items: [] }) }),
    _ensureDelegateJobStore: () => ({ listNonTerminal: () => [], snapshotOf: () => undefined }),
  }
  const original = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
  function build() {
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = selfhost ? '1' : '0'
    try {
      return buildAssistantRoutesIo(gw as unknown as GatewayRouteBuilderHost, {
        delegation: assistantDelegation, snapshotPeekProjection,
        uid: '3', dbPath: join(dir, 'inbox.db'), port: () => 18789,
        router: Promise.resolve(new DecisionRouter({ enabled: false })),
        replay: async () => ({ kind: 'injected' }),
        sendLocal: async () => assert.fail('no local fallback'),
        masterConfigProvider: () => ({ baseUrl: master, bearer: 'fixture-only' }),
      })
    } finally {
      if (original === undefined) Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      else process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = original
    }
  }
  let io = build()
  function close() { io.stop(); io.inbox.close() }
  t.after(close)
  const base = await listen(t, createServer((req, res) => {
    if (!dispatchRoutes(ASSISTANT_ROUTES, io, req, res, new URL(req.url!, 'http://localhost'))) res.writeHead(404).end('{}')
  }))
  const signed = issueDelegateContextToken({ agentId: 'main', sessionKey: source, depth: 0, traceId: current._currentTurnTraceId })
  async function call(path: string, data?: object, token: string | null = signed) {
    const r = await fetch(`${base}/api/assistant/${path}`, {
      headers: token === null ? {} : { [DELEGATE_CONTEXT_HEADER]: token },
      method: data ? (path === 'preferences' ? 'PUT' : 'POST') : 'GET',
      body: data ? JSON.stringify(data) : undefined,
    })
    return { status: r.status, body: await r.json() }
  }
  return { call, state, audit, sent, current, restart() { close(); io = build() } }
}

const { installAssistantBoardPort } = await import('../../taskboard/hostBindings.js')
installAssistantBoardPort()

test('only a confirmed model refusal is surfaced as a rejected send, not an ambiguous delivery', async t => {
  const f = await fixture(t)
  f.state.routeCode = 'SESSION_MODEL_ROUTE_REJECTED'
  const refused = await f.call(sendPath, command)
  assert.equal(refused.status, 422)
  assert.equal(refused.body.code, 'SESSION_MODEL_ROUTE_REJECTED')
  f.state.routeCode = 'UNKNOWN'
  const ambiguous = await f.call(sendPath, { ...command, operationId: 'coord-unknown' })
  assert.equal(ambiguous.status, 503)
  assert.equal(ambiguous.body.code, 'SESSION_INJECTION_UNCONFIRMED')
  assert.equal(f.sent.length, 0)
})

test('personal send is submission only, including duplicate and restarted sends; peek reports independent outcomes', async t => {
  const f = await fixture(t)
  const initial = await f.call(sendPath, command)
  assert.equal(initial.status, 200)
  assert.equal(initial.body.status, 'submitted')
  assert.match(initial.body.message, /不代表/)
  f.restart()
  const reused = await f.call(sendPath, command)
  assert.equal(reused.body.reused, true)
  assert.equal(reused.body.status, 'submitted')
  assert.equal(f.sent.length, 1)
  const peek = await f.call('sessions/web-other/peek')
  assert.equal(peek.status, 200)
  assert.equal(peek.body.messages[0].coordinationDelivery, undefined)
  assert.equal(peek.body.messages[1].coordinationDelivery, 'not_accepted')
  assert.equal(peek.body.messages[2].coordinationDelivery, undefined)
  assert.equal(peek.body.messages[1].text, 'original')
  assert.ok(!JSON.stringify(peek.body).includes('hidden'))
})

test('personal peek can see receipts beyond the default five without exposing older history', async t => {
  const f = await fixture(t, true, [
    { role: 'user', text: 'outside requested history' },
    { role: 'user', text: 'sent', coordinationDelivery: 'completed' },
    ...Array.from({ length: 9 }, (_, i) => ({ role: 'system', text: String(i) })),
  ])
  const peek = async (query: string) => {
    const response = await f.call('sessions/web-other/peek' + query)
    assert.equal(response.status, 200)
    return response.body.messages
  }
  const ten = await peek('?limit=10')
  assert.equal(ten.length, 10)
  assert.deepEqual(ten[0], { role: 'user', text: 'sent', coordinationDelivery: 'completed' })
  assert.deepEqual(await peek('?limit=999'), ten)
  for (const query of ['', '?limit=0', '?limit=bad', '?limit=1.5']) {
    assert.deepEqual(await peek(query), ten.slice(-5))
  }
  assert.deepEqual(await peek('?limit=1'), ten.slice(-1))
})

test('personal root can coordinate, but never acquires orchestrator management tools', async t => {
  const f = await fixture(t)
  assert.equal((await f.call('preferences', undefined, null)).body.preferences.sessionCoordinationEnabled, true)
  f.state.busy = true
  assert.equal((await f.call('sessions')).body.sessions[1].runningHere, true)
  const peek = (await f.call('sessions/web-other/peek')).body.messages
  assert.equal(peek[0].text.length, 240)
  assert.equal(peek[0].private, undefined)
  assert.equal((await f.call(sendPath, command)).status, 409)
  f.state.busy = false
  f.state.masterBusy = true
  assert.equal((await f.call(sendPath, command)).status, 409)
  assert.equal(f.sent.length, 0)
  f.state.masterBusy = false
  const both = await Promise.all([f.call(sendPath, command), f.call(sendPath, command)])
  assert.deepEqual(both.map(r => r.status), [200, 200])
  assert.ok(both.every(r => r.body.sessionCoordination === true))
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].sessionId, 'web-other')
  assert.match(f.sent[0].clientMessageId, /^sta-cb-/)
  assert.equal(isAssistantOrchestratorSession(source), false)
  assert.equal((await f.call(sendPath, { ...command, message: 'changed' })).status, 409)
  assert.ok(f.audit.length >= 3)
  assert.ok(!JSON.stringify(f.audit).includes(command.message))
  for (const path of ['sessions', 'sessions/web-other/archive', 'sessions/web-root/orchestrator-mode', 'dispatch', 'preferences']) {
    assert.equal((await f.call(path, { enabled: true })).status, 403, path)
  }
  f.restart()
  assert.equal((await f.call(sendPath, command)).body.reused, true)
  assert.equal(f.sent.length, 1)
})

test('owner, source identity, source turn, target, role and hop fences cannot be bypassed by request data', async t => {
  const f = await fixture(t)
  const claims = { agentId: 'main', sessionKey: source, depth: 0 }
  const restricted = [
    issueDelegateContextToken({ ...claims, depth: 1 }),
    issueParentCallerToken({ ...claims, consultTurn: { turnKey: 'turn', configVersion: 'x', turnIndex: 1 } }),
    issueDelegateContextToken({ ...claims, traceId: 'b'.repeat(32) }),
  ]
  for (const token of restricted) assert.equal((await f.call(sendPath, command, token)).status, 403)
  assert.equal((await f.call(sendPath, command, 'invalid')).status, 401)
  assert.equal((await f.call(sendPath, { ...command, parentSessionKey: target })).status, 403)
  assert.equal((await f.call('sessions/web-root/send-async', command)).status, 403)
  assert.equal((await f.call('sessions/web-foreign/send-async', command)).status, 404)
  f.state.user = 'c:4'
  assert.equal((await f.call('sessions')).status, 403)
  f.state.user = 'c:3'
  f.state.ownSource = false
  assert.equal((await f.call('sessions')).status, 404)
  f.state.ownSource = true
  f.state.fail = true
  assert.notEqual((await f.call(sendPath, command)).status, 200)
  f.state.fail = false
  f.current._runningClientMessageId = 'sta-cb-as-previous'
  assert.equal((await f.call(sendPath, command)).status, 403)
  assert.equal(f.sent.length, 0)
})

test('revocation survives a gateway restart; only user can restore; commercial remains unavailable', async t => {
  const f = await fixture(t)
  const set = (enabled: boolean) => f.call('preferences', { sessionCoordinationEnabled: enabled }, null)
  assert.equal((await set(false)).body.preferences.sessionCoordinationEnabled, false)
  f.restart()
  assert.equal((await f.call('sessions')).status, 403)
  assert.equal((await f.call(sendPath, command)).status, 403)
  assert.equal((await f.call('preferences', { sessionCoordinationEnabled: true })).status, 403)
  assert.equal((await set(true)).status, 200)
  assert.equal((await f.call('sessions')).status, 200)
  const commercial = await fixture(t, false)
  assert.equal((await commercial.call('preferences', undefined, null)).body.preferences.sessionCoordinationEnabled, undefined)
  assert.equal((await commercial.call('preferences', { sessionCoordinationEnabled: true }, null)).status, 403)
  assert.equal((await commercial.call('sessions')).status, 403)
  assert.equal((await commercial.call(sendPath, command)).status, 403)
})

test('personal peek filters tool/thinking/runtime events instead of mapping them to empty system rows', async t => {
  const f = await fixture(t, true, [
    { role: 'user', text: 'coord request', coordinationDelivery: 'completed', ts: 100 },
    { role: 'assistant', text: 'running tools', ts: 101 },
    ...Array.from({ length: 8 }, (_, i) => ({ role: 'tool', text: `tool-${i}`, ts: 110 + i })),
    { role: 'thinking', text: 'internal reasoning', ts: 120 },
    { role: 'runtime-event', text: 'runtime frame', ts: 121 },
    { role: 'system', text: 'hidden runtime', _hiddenRuntimeEvent: true, ts: 122 },
    { role: 'assistant', text: 'final answer', ts: 123 },
  ])
  // Simulate an older/unfiltered master or local payload returning >limit mixed events
  const res = await f.call('sessions/web-other/peek?limit=10')
  assert.equal(res.status, 200)
  // Note: fixture slices by body.limit=10 on mock master, so test specifically with <=10 mixed items
  assert.ok(
    res.body.messages.every(
      (m: { role: string; text: string }) =>
        ['user', 'assistant', 'system'].includes(m.role) &&
        !m.text.startsWith('tool-') &&
        m.text !== 'internal reasoning' &&
        m.text !== 'runtime frame' &&
        m.text !== 'hidden runtime',
    ),
  )

  const compact = await fixture(t, true, [
    { role: 'user', text: 'coord request', coordinationDelivery: 'completed', ts: 100 },
    { role: 'tool', ts: 101 },
    { role: 'thinking', ts: 102 },
    { role: 'runtime-event', ts: 103 },
    { role: 'system', text: 'hidden', _hiddenRuntimeEvent: true, ts: 104 },
    { role: 'assistant', text: 'final answer', ts: 105 },
  ])
  const peek = await compact.call('sessions/web-other/peek?limit=10')
  assert.equal(peek.status, 200)
  assert.deepEqual(peek.body.messages, [
    { role: 'user', text: 'coord request', ts: 100, coordinationDelivery: 'completed' },
    { role: 'assistant', text: 'final answer', ts: 105 },
  ])
})

test('peekWithMasterBridge local fallback oversamples and filters non-conversational records before slicing', async () => {
  const fetchedLimits: number[] = []
  const timeline = [
    { id: 'u-old', role: 'user', text: 'older message' },
    { id: 'u-coord', role: 'user', text: 'coordination message' },
    ...Array.from({ length: 15 }, (_, i) => ({ id: `tool-${i}`, role: 'tool', text: `t-${i}` })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `think-${i}`, role: 'thinking', text: `th-${i}` })),
    { id: 'rt-1', role: 'runtime-event', text: 'ev' },
    { id: 'sys-hidden', role: 'system', text: 'hidden', _hiddenRuntimeEvent: true },
    { id: 'a-final', role: 'assistant', text: 'done' },
  ]
  const messages = await peekWithMasterBridge(
    {
      readConfig: () => null,
      fetchImpl: fetch,
      warn() {},
      readTimelinePage: async (_sid, _uid, _cursor, limit = 100) => {
        fetchedLimits.push(limit)
        return {
          messages: timeline.slice(-limit),
          nextCursor: null,
          hasMore: false,
          timelineGeneration: 1,
          historyRevision: 1,
          snapshotMaxSeq: timeline.length,
        }
      },
    },
    'c:3',
    'web-other',
    10,
    snapshotPeekProjection(),
  )
  assert.deepEqual(fetchedLimits, [60])
  assert.deepEqual(
    messages.map((m) => (m as { id: string }).id),
    ['u-old', 'u-coord', 'a-final'],
  )
})
