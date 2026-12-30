import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { SYSTEM_HELP_CAPABILITY_V2 } from '@openclaude/protocol'
import { createServer } from 'node:http'
import { handleSystemHelpLocal } from '../systemHelpHttp.js'
import { SystemHelpRelay, SystemHelpRelayError, makeSystemHelpMasterClient } from '../systemHelpRelay.js'
import { issueMcpCallerToken, type McpCallerScope, withinMcpCallerScope } from '../delegateContext.js'
function failure(code: string) { return (e: unknown) => e instanceof SystemHelpRelayError && e.code === code }
function binding(relay: SystemHelpRelay, session: object, key = 'synthetic-session', current = () => true) {
  const close = relay.openAttempt(session, key, current)
  const attemptFile = relay.activeAttemptContextFile(key)
  assert.ok(attemptFile, 'openAttempt must materialize an attempt-exclusive context file')
  assert.notEqual(attemptFile, relay.contextFile(key), 'attempt file must never alias legacy shared contextFile')
  const shared = JSON.parse(readFileSync(relay.contextFile(key), 'utf8')) as Record<string, unknown>
  assert.equal(shared.available, false, 'legacy shared contextFile must never carry live credentials')
  assert.equal('context' in shared, false)
  assert.equal('nonce' in shared, false)
  const context = JSON.parse(readFileSync(attemptFile, 'utf8')) as { nonce: string; context: string }
  return { close, attemptFile, request: (command: unknown) => relay.request({ nonce: context.nonce, context: context.context, command }), context }
}
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((r, j) => { resolve = r; reject = j }); return { promise, resolve, reject } }
test('a stable context path refreshes per attempt; all model commands stay read/prepare/result only', async () => {
  let now = 1000000; const calls: Record<string, unknown>[] = []
  const relay = new SystemHelpRelay(async raw => { const body = raw as Record<string, unknown>; calls.push(body); return body.kind === 'refresh' ? { token: 'synthetic-short', expiresAt: now + 60000 } : { enabled: true } }, () => now)
  const session = {}; const end = relay.begin(session, 'synthetic-bootstrap')
  const path = relay.contextFile('synthetic-session')
  const first = binding(relay, session)
  assert.deepEqual(await first.request({ kind: 'read', operationId: 'fixture.read' }), { enabled: true })
  assert.equal(calls[0]?.kind, 'refresh'); assert.equal(calls[1]?.grant, 'synthetic-short')
  assert.deepEqual(await first.request({ kind: 'apply', operationId: 'fixture.low', args: { theme: 'dark' }, idempotencyKey: 'req-low-1' }), { enabled: true })
  assert.equal(calls[2]?.kind, 'apply'); assert.equal(calls[2]?.idempotencyKey, 'req-low-1')
  for (const kind of ['confirm', 'execute', 'deny', 'refresh']) await assert.rejects(first.request({ kind }), failure('INVALID_INPUT'))
  const second = binding(relay, session)
  assert.equal(relay.contextFile('synthetic-session'), path)
  assert.notEqual(first.context.nonce, second.context.nonce)
  first.close()
  await assert.rejects(first.request({ kind: 'catalog' }), failure('INVALID_CONTEXT'))
  await second.request({ kind: 'catalog' })
  assert.equal(calls.filter(x => x.kind === 'refresh').length, 1)
  now += 60000; await second.request({ kind: 'catalog' })
  assert.equal(calls.filter(x => x.kind === 'refresh').length, 2)
  end(); await assert.rejects(second.request({ kind: 'catalog' }), failure('INVALID_CONTEXT'))
})
test('late refresh and business results never revive a closed attempt; old cleanup cannot close its successor', async () => {
  const refresh = deferred<unknown>(); const business = deferred<unknown>(); let refreshes = 0
  const relay = new SystemHelpRelay(async raw => {
    if ((raw as { kind: string }).kind === 'refresh') { refreshes++; return refresh.promise }
    return business.promise
  }, () => 1000000)
  const session = {}; const end = relay.begin(session, 'synthetic-bootstrap')
  const first = binding(relay, session)
  const old = first.request({ kind: 'catalog' }); const oldRejected = assert.rejects(old, failure('INVALID_CONTEXT'))
  first.close()
  refresh.resolve({ token: 'synthetic-short', expiresAt: 1060000 }); await oldRejected
  const second = binding(relay, session)
  const pending = second.request({ kind: 'read', operationId: 'fixture.read' }); const pendingRejected = assert.rejects(pending, failure('INVALID_CONTEXT'))
  await Promise.resolve(); second.close(); business.resolve({ enabled: true }); await pendingRejected
  const third = binding(relay, session); first.close(); second.close()
  assert.deepEqual(await third.request({ kind: 'catalog' }), { enabled: true })
  assert.equal(refreshes, 1)
  const closeOldLogical = end
  relay.begin(session, 'synthetic-next-bootstrap')
  const fourth = binding(relay, session); closeOldLogical()
  assert.deepEqual(await fourth.request({ kind: 'catalog' }), { enabled: true })
})
test('current session/runner/turn fences reject before transport and shared refresh remains single flight', async () => {
  const refresh = deferred<unknown>(); let refreshes = 0; let current = true
  const relay = new SystemHelpRelay(async raw => {
    if ((raw as { kind: string }).kind === 'refresh') { refreshes++; return refresh.promise }
    return { visible: true }
  }, () => 1000000)
  const session = {}; relay.begin(session, 'synthetic-bootstrap')
  const active = binding(relay, session, 'synthetic-session', () => current)
  const a = active.request({ kind: 'catalog' }); const b = active.request({ kind: 'catalog' })
  assert.equal(refreshes, 1)
  refresh.resolve({ token: 'synthetic-short', expiresAt: 1060000 })
  assert.deepEqual(await a, { visible: true }); assert.deepEqual(await b, { visible: true })
  current = false
  await assert.rejects(active.request({ kind: 'catalog' }), failure('INVALID_CONTEXT'))
  assert.equal(refreshes, 1)
})
test('a late old-grant failure cannot discard the fresh successor grant and never retries a preparation', async () => {
  let now = 1000000; let refreshes = 0; let preparations = 0
  const oldEffect = deferred<unknown>()
  const relay = new SystemHelpRelay(async raw => {
    const body = raw as { kind: string; grant?: string }
    if (body.kind === 'refresh') return { token: `synthetic-${++refreshes}`, expiresAt: now + 60000 }
    if (body.kind === 'prepare') { preparations++; if (body.grant === 'synthetic-1') return oldEffect.promise }
    return { id: randomUUID(), state: 'prepared' }
  }, () => now)
  const session = {}; relay.begin(session, 'synthetic-bootstrap')
  const active = binding(relay, session)
  const old = active.request({ kind: 'prepare', operationId: 'fixture.write', idempotencyKey: 'synthetic-original' })
  const rejected = assert.rejects(old)
  await new Promise<void>(resolve => setImmediate(resolve))
  now += 60000
  await active.request({ kind: 'catalog' })
  oldEffect.reject(new SystemHelpRelayError('UPSTREAM_REJECTED')); await rejected
  await active.request({ kind: 'catalog' })
  assert.equal(refreshes, 2); assert.equal(preparations, 1)
})
test('master transport fixes its endpoint and identity, rejects redirects and size limits before I/O', async () => {
  let calls = 0
  const client = makeSystemHelpMasterClient({ OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:1234/ignored', OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-container-proof' }, async (url, init) => {
    calls++; assert.equal(url, 'http://127.0.0.1:1234/internal/v3/system-actions'); assert.equal(init?.redirect, 'error')
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer synthetic-container-proof')
    return new Response(JSON.stringify({ ok: true }))
  })!
  assert.deepEqual(await client({ kind: 'catalog' }), { ok: true })
  await assert.rejects(client({ args: 'a'.repeat(4 * 1024 * 1024) }), failure('INVALID_INPUT'))
  assert.equal(calls, 1)
  assert.equal(makeSystemHelpMasterClient({}), undefined)
  assert.equal(makeSystemHelpMasterClient({ OPENCLAUDE_V3_MASTER_BASE_URL: 'https://user:secret@invalid.example', OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic' }), undefined)
  const oversized = makeSystemHelpMasterClient({ OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1', OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic' }, async () => new Response('a'.repeat(4 * 1024 * 1024 + 1)))!
  await assert.rejects(oversized({ kind: 'catalog' }), failure('UNAVAILABLE'))
})

test('catalog forwards topic/effect/query and clientProtocolVersion=2 on V2 master while stripping protocol version on V1', async () => {
  const v2Calls: Record<string, unknown>[] = []
  const v2Relay = new SystemHelpRelay(async raw => {
    const body = raw as Record<string, unknown>
    v2Calls.push(body)
    if (body.kind === 'refresh') return { token: 'v2-grant', expiresAt: Date.now() + 60000 }
    if (body.kind === 'capabilities') return { protocolVersion: 2, capabilities: [SYSTEM_HELP_CAPABILITY_V2] }
    return { items: [], next: null, nextCursor: 'opaque-cursor-2' }
  })
  const s2 = {}
  v2Relay.begin(s2, 'boot-v2')
  const b2 = binding(v2Relay, s2, 'sess-v2')
  const page = await b2.request({
    kind: 'catalog',
    topic: 'preferences',
    effect: 'write',
    query: 'theme',
    clientProtocolVersion: 2,
  }) as { nextCursor: string }
  assert.equal(page.nextCursor, 'opaque-cursor-2')
  const v2Cat = v2Calls.find(c => c.kind === 'catalog')
  assert.equal(v2Cat?.topic, 'preferences')
  assert.equal(v2Cat?.effect, 'write')
  assert.equal(v2Cat?.query, 'theme')
  assert.equal(v2Cat?.clientProtocolVersion, 2)
  b2.close()

  const v1Calls: Record<string, unknown>[] = []
  const v1Relay = new SystemHelpRelay(async raw => {
    const body = raw as Record<string, unknown>
    v1Calls.push(body)
    if (body.kind === 'refresh') return { token: 'v1-grant', expiresAt: Date.now() + 60000 }
    if (body.kind === 'capabilities') throw new SystemHelpRelayError('UPSTREAM_REJECTED', { httpStatus: 400 })
    return { items: [], next: null }
  })
  const s1 = {}
  v1Relay.begin(s1, 'boot-v1')
  const b1 = binding(v1Relay, s1, 'sess-v1')
  await b1.request({ kind: 'catalog', clientProtocolVersion: 2 })
  const v1Cat = v1Calls.find(c => c.kind === 'catalog')
  assert.equal('clientProtocolVersion' in (v1Cat ?? {}), false)
  b1.close()
})

test('readOnly attempt binds MCP read-only kinds without CLI context file and rejects prepare/apply with FORBIDDEN', async () => {
  const calls: Record<string, unknown>[] = []
  const relay = new SystemHelpRelay(async raw => {
    const body = raw as Record<string, unknown>
    calls.push(body)
    if (body.kind === 'refresh') return { token: 'ro-grant', expiresAt: Date.now() + 60000 }
    if (body.kind === 'capabilities') return { protocolVersion: 2, capabilities: [SYSTEM_HELP_CAPABILITY_V2] }
    if (body.kind === 'catalog') return { items: [{ id: 'preferences.get' }], next: null }
    if (body.kind === 'read') return { theme: 'light' }
    return { id: randomUUID(), state: 'prepared' }
  })
  const session = {}
  const end = relay.begin(session, 'boot-ro')
  const scope: McpCallerScope = { agentId: 'main', sessionKey: 'sess-ro', traceId: 'b'.repeat(32), callers: new Set() }
  const close = relay.openAttempt(session, scope.sessionKey, () => true, scope, { readOnly: true })
  assert.equal(relay.activeAttemptBinding(scope.sessionKey), undefined)
  assert.equal(relay.activeAttemptContextFile(scope.sessionKey), undefined)
  assert.equal(relay.hasActiveMcpAttempt(scope.sessionKey), true)

  const caller = withinMcpCallerScope(scope, () =>
    issueMcpCallerToken({ agentId: scope.agentId, sessionKey: scope.sessionKey, depth: 0, traceId: scope.traceId! }),
  )
  const cat = await relay.requestMcp(caller, { command: { kind: 'catalog' } }) as { turnRef: string; catalog: { items: unknown[] } }
  assert.equal(cat.catalog.items.length, 1)
  assert.deepEqual(
    await relay.requestMcp(caller, { command: { kind: 'read', operationId: 'preferences.get' }, turnRef: cat.turnRef }),
    { theme: 'light' },
  )
  for (const writeKind of ['prepare', 'apply'] as const) {
    await assert.rejects(
      relay.requestMcp(caller, {
        command: { kind: writeKind, operationId: 'preferences.update', idempotencyKey: 'ro-key-1' },
        turnRef: cat.turnRef,
      }),
      (e: unknown) => e instanceof SystemHelpRelayError && e.details?.upstreamCode === 'FORBIDDEN',
    )
  }
  assert.equal(calls.some(c => c.kind === 'prepare' || c.kind === 'apply'), false)
  close()
  end()
})

test('400 INVALID_INPUT preserves sanitized fields end-to-end through relay and local HTTP while stripping leaks', async t => {
  const client = makeSystemHelpMasterClient(
    { OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:9999', OPENCLAUDE_V3_CONTAINER_TOKEN: 'tok' },
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { kind: string }
      if (body.kind === 'refresh') return new Response(JSON.stringify({ token: 'g', expiresAt: Date.now() + 60000 }))
      return new Response(
        JSON.stringify({
          error: {
            code: 'INVALID_INPUT',
            message: 'SELECT * FROM secrets WHERE token = 1',
            fields: [
              { path: 'theme', hint: 'expected "light" | "dark"' },
              { path: 'leak', hint: 'SELECT * FROM users WHERE id=1' },
              { path: 'url', hint: 'http://10.0.0.1/internal' },
            ],
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    },
  )!
  const relay = new SystemHelpRelay(client)
  const session = {}
  const end = relay.begin(session, 'boot-err')
  const b = binding(relay, session, 'sess-err')
  const server = createServer((req, res) => void handleSystemHelpLocal(req, res, relay))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  t.after(() => { b.close(); end(); server.closeAllConnections(); server.close() })

  const resp = await fetch(`http://127.0.0.1:${port}/api/internal/system-help`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nonce: b.context.nonce, context: b.context.context, command: { kind: 'read', operationId: 'fixture.read' } }),
  })
  assert.equal(resp.status, 400)
  const payload = await resp.json() as { error: { code: string; message: string; fields?: Array<{ path: string; hint: string }> } }
  assert.equal(payload.error.code, 'INVALID_INPUT')
  assert.equal(JSON.stringify(payload).includes('SELECT * FROM'), false)
  assert.equal(JSON.stringify(payload).includes('10.0.0.1'), false)
  assert.deepEqual(payload.error.fields, [{ path: 'theme', hint: 'expected "light" | "dark"' }])
})
