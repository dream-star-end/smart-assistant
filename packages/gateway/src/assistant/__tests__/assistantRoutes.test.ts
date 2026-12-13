import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { matchBridgeApiAllowlist } from '../../bridgeApiAllowlist.js'
import { DELEGATE_CONTEXT_HEADER, issueDelegateContextToken } from '../../delegateContext.js'
import { ASSISTANT_ROUTES, type AssistantRoutesIo } from '../../routes/assistant.js'
import { dispatchRoutes } from '../../routes/routeTable.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { DecisionRouter } from '../decisionRouter.js'
import { AssistantOperations, recordAssistantAcceptance, type DelegateInput } from '../operations.js'
import { disableAssistantOrchestratorSession, isAssistantOrchestratorSession } from '../orchestratorGuard.js'

const parent = 'agent:main:webchat:dm:web-root'
async function fixture(t: TestContext) {
  const inbox = new AssistantCallbackInbox(':memory:')
  const delegates: DelegateInput[] = []
  const archived = new Map([['web-root', false], ['web-other', false]])
  let sends = 0
  let routes = 0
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
    async create(_user, id) { archived.set(id, false) },
    async archive(_user, id, flag) { archived.set(id, flag) },
    async send() { sends++; return { jobId: 'message', agentId: 'main', status: 'queued' } },
    async workers() {
      return { items: [{ id: 'dlgjob-a', jobId: 'dlgjob-a', agentId: 'a', kind: 'worker', state: 'running',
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
    inbox.close()
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const port = addr.port
  async function call(path: string, body?: object, headers: Record<string,string> = {}) {
    const response = await fetch(`http://127.0.0.1:${port}/api/assistant/${path}`, {
      method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, body: await response.json() }
  }
  return { io, call, delegates, archived, sends: () => sends, routes: () => routes }
}

test('HTTP concurrent dispatch coalesces before routing; changed request conflicts, durable receipt replays', async t => {
  const f = await fixture(t)
  const body = { operationId: 'op', goal: '检查代码', targetAgentId: 'coding-assistant', parentSessionKey: parent, effort: 'xhigh' }
  const requests = await Promise.all([f.call('dispatch', body), f.call('dispatch', body)])
  assert.deepEqual(requests.map(r => r.status), [200,200])
  assert.deepEqual(requests.map(r => r.body.reused).sort(), [false,true])
  assert.equal(f.routes(), 1)
  assert.equal(f.delegates.length, 1)
  const input = f.delegates[0]
  assert.equal(input.async, true)
  assert.equal(input.callbackOnComplete, 'origin-inject')
  assert.equal(input.idempotencyKey, 'op')
  assert.equal(input.effort, 'xhigh')
  f.io.operations = new AssistantOperations(f.io.inbox)
  assert.equal((await f.call('dispatch', body)).body.jobId, 'dlgjob-a')
  assert.equal((await f.call('dispatch', { ...body, goal: 'changed' })).status, 409)
  assert.equal(f.delegates.length, 1)
  assert.equal((await f.call('dispatch', { ...body, parentSessionKey: 'agent:other:webchat:dm:web-root' })).status, 403)
  assert.equal((await f.call('dispatch', { ...body, parentSessionKey: undefined, parentSessionId: 'unowned' })).status, 404)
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

test('inflight merges terminals and live rows, degrades without losing inbox, targets precise cancellation', async t => {
  const f = await fixture(t)
  const path = 'workers/dlgjob-a/cancel'
  assert.deepEqual((await f.call(path, { parentSessionKey: parent })).body,
    { ok: true, user: 'u', jobId: 'dlgjob-a', key: parent })
  assert.equal((await f.call(path)).status, 404)
  assert.equal((await f.call('inflight')).body.runningCount, 1)
  f.io.inbox.enqueueCallback({ userId: 'u', jobId: 'dlgjob-a', terminalVersion: 1, originSessionKey: parent,
    notifyPolicy: 'quiet_pill', payload: { output: 'done' } })
  const result = (await f.call('inflight')).body
  assert.equal(result.health, 'ok')
  assert.equal(result.runningCount, 0)
  assert.equal(result.items.length, 1)
  assert.equal(result.unreadCompletedCount, 1)
  f.io.workers = async () => { throw Error('surface unavailable') }
  const degraded = (await f.call('inflight')).body
  assert.equal(degraded.health, 'degraded')
  assert.equal(degraded.items[0].liveHint, 'done')
})
