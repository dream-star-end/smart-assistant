/**
 * V5 official Grok relay: route/identity/account/egress binding and header
 * ownership. No live xAI traffic is used.
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/internalGrokRelay.test.ts
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'

import { hashSecret, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import {
  GROK_OFFICIAL_UPSTREAM_BASE_URL,
  GROK_RELAY_PREFIX,
  classifyGrokRelayStatus,
  makeGrokRelayHandler,
  makeGrokRelayHealthRecorder,
} from '../http/internalGrokRelay.js'
import { directEgressDispatcher } from '../account-pool/egressDispatcher.js'

const SECRET = 'b'.repeat(64)
const CONTAINER_TOKEN = `oc-v3.11.${SECRET}`
const ROUTE_TOKEN = 'a'.repeat(64)
const CTX = { hostUuid: 'host-self', boundIp: '172.30.0.11' }
const DISPATCHER = { name: 'grok-account-proxy' } as never

function repo(): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid, boundIp) {
      if (hostUuid !== CTX.hostUuid || boundIp !== CTX.boundIp) return null
      return {
        id: 11,
        user_id: 42,
        bound_ip: CTX.boundIp,
        host_uuid: CTX.hostUuid,
        secret_hash: hashSecret(SECRET),
      }
    },
  }
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
}

async function bodyText(body: unknown): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of body as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

describe('internal Grok relay', () => {
  test('injects the selected subscription bearer and uses only that account egress dispatcher', async () => {
    const captured: { url?: string; headers?: Headers; dispatcher?: unknown; body?: string } = {}
    const statusCalls: Array<[bigint, number]> = []
    const stages: Array<Record<string, unknown>> = []
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      logger: { info: (_message, fields) => { stages.push(fields!) } },
      resolveContext: async ({ token, containerId, userId }) => {
        assert.equal(token, ROUTE_TOKEN)
        assert.equal(containerId, 11)
        assert.equal(userId, 42n)
        return { modelId: 'grok-build', accountId: 53n, slotId: 'slot-53' }
      },
      freshToken: async (accountId) => {
        assert.equal(accountId, 53n)
        return Buffer.from('real-xai-oauth-token', 'utf8')
      },
      resolveDispatcher: async (accountId) => {
        assert.equal(accountId, 53n)
        return { dispatcher: DISPATCHER }
      },
      requestFn: (async (
        url: Parameters<typeof import('undici').request>[0],
        init: Parameters<typeof import('undici').request>[1],
      ) => {
        assert.ok(init)
        captured.url = String(url)
        captured.headers = new Headers(init.headers as HeadersInit)
        captured.dispatcher = init.dispatcher
        captured.body = await bodyText(init.body)
        return {
          statusCode: 201,
          headers: { 'content-type': 'text/plain', connection: 'close' },
          body: Readable.from(['relay-ok']),
        }
      }) as never,
      recordStatus: async (accountId, statusCode) => { statusCalls.push([accountId, statusCode]) },
      renewSlot: (accountId, slotId) => {
        assert.equal(accountId, 53n)
        assert.equal(slotId, 'slot-53')
        return true
      },
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/chat/completions?stream=true`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${CONTAINER_TOKEN}`,
          'content-type': 'application/json',
          'x-grok-client-version': '1.0.5',
          'x-grok-client-mode': 'attacker-mode',
          'x-authenticateresponse': 'attacker-response',
          'x-grok-model-override': 'attacker-model',
          'x-xai-token-auth': 'attacker-mode',
          'x-grok-conv-id': 'conv-12345',
          'x-grok-req-id': 'req-67890',
          'x-grok-session-id': 'session-abcdef',
          'x-grok-agent-id': 'agent-abcdef',
          'x-grok-turn-idx': '2',
          traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
          'x-openclaude-trace-id': '0a1b2c3d4e5f60718293a4b5c6d7e8f9',
        },
        body: '{"model":"grok-build"}',
      })
      assert.equal(response.status, 201)
      assert.equal(await response.text(), 'relay-ok')
      assert.deepEqual(stages.map(s => s.stage), ['proxy_received', 'route_ready', 'upstream_prepare_started', 'upstream_prepare_complete', 'fetch_started', 'headers_received', 'stream_complete'])
      for (const s of stages) {
        assert.equal(s.method, 'POST')
        assert.equal(s.upstreamPath, '/chat/completions')
      }
      const logged = JSON.stringify(stages)
      assert.ok(!logged.includes(ROUTE_TOKEN), 'route token never logged')
      assert.ok(!logged.includes('stream=true'), 'query never logged')
      assert.equal(captured.url, `${GROK_OFFICIAL_UPSTREAM_BASE_URL}/chat/completions?stream=true`)
      assert.equal(captured.headers?.get('authorization'), 'Bearer real-xai-oauth-token')
      assert.equal(captured.headers?.get('content-type'), 'application/json')
      assert.equal(captured.headers?.get('x-grok-client-version'), '1.0.5')
      assert.equal(captured.headers?.get('x-grok-model-override'), 'grok-build')
      assert.equal(captured.headers?.get('x-xai-token-auth'), 'xai-grok-cli')
      assert.equal(captured.headers?.get('x-authenticateresponse'), 'authenticate-response')
      assert.equal(captured.headers?.get('x-grok-client-mode'), 'headless')
      assert.equal(captured.headers?.get('x-grok-conv-id'), 'conv-12345')
      assert.equal(captured.headers?.get('x-grok-req-id'), 'req-67890')
      assert.equal(captured.headers?.get('x-grok-session-id'), 'session-abcdef')
      assert.equal(captured.headers?.get('x-grok-agent-id'), 'agent-abcdef')
      assert.equal(captured.headers?.get('x-grok-turn-idx'), '2')
      assert.equal(captured.headers?.get('traceparent'), '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01')
      // OCV5-569 (§7.4): the internal trace header never goes to the provider
      assert.equal(captured.headers?.get('x-openclaude-trace-id'), null)
      assert.strictEqual(captured.dispatcher, DISPATCHER)
      assert.equal(captured.body, '{"model":"grok-build"}')
      assert.deepEqual(statusCalls, [[53n, 201]])
    } finally {
      await close(server)
    }
  })

  test('fails closed before upstream traffic when the selected account slot lease is gone', async () => {
    let upstreamCalls = 0
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      resolveContext: async () => ({ modelId: 'grok-build', accountId: 53n, slotId: 'slot-53' }),
      renewSlot: () => false,
      requestFn: (async () => { upstreamCalls += 1; throw new Error('must not call') }) as never,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(response.status, 409)
      assert.equal(upstreamCalls, 0)
    } finally {
      await close(server)
    }
  })

  test('OCV5-477: a delegate route with no admitted billing is refused before upstream traffic', async () => {
    for (const billed of [false, true]) {
      let upstreamCalls = 0
      const billingChecks: Array<{ token: string; containerId: number; userId: bigint }> = []
      const handler = makeGrokRelayHandler({
        identityRepo: repo(),
        resolveContext: async () => ({ modelId: 'grok-build', accountId: 53n, slotId: 'slot-53', kind: 'delegate' }),
        hasDelegateBilling: async (args) => { billingChecks.push(args); return billed },
        // Billed requests then stop at the slot check, which proves they passed the billing gate.
        renewSlot: () => false,
        requestFn: (async () => { upstreamCalls += 1; throw new Error('must not call') }) as never,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
          body: '{}',
        })
        assert.equal(response.status, billed ? 409 : 403)
        if (!billed) {
          const payload = await response.json() as { error?: { code?: string } }
          assert.equal(payload.error?.code, 'GROK_DELEGATE_NOT_BILLED')
        }
        assert.deepEqual(billingChecks, [{ token: ROUTE_TOKEN, containerId: 11, userId: 42n }])
        assert.equal(upstreamCalls, 0)
      } finally {
        await close(server)
      }
    }
  })

  test('bridge routes do not consult delegate billing', async () => {
    let billingChecks = 0
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      resolveContext: async () => ({ modelId: 'grok-build', accountId: 53n, slotId: 'slot-53', kind: 'bridge' }),
      hasDelegateBilling: async () => { billingChecks += 1; return false },
      renewSlot: () => false,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(response.status, 409)
      assert.equal(billingChecks, 0)
    } finally {
      await close(server)
    }
  })

  test('fails closed for an unapproved upstream endpoint before account lookup', async () => {
    let contextCalls = 0
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      resolveContext: async () => { contextCalls += 1; return { modelId: 'grok-build', accountId: 53n, slotId: 'slot-53' } },
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/files`, {
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}` },
      })
      assert.equal(response.status, 405)
      const payload = await response.json() as { error?: { code?: string; message?: string } }
      assert.equal(payload.error?.code, 'METHOD_NOT_ALLOWED')
      assert.equal(payload.error?.message, 'grok relay method not allowed')
      assert.notEqual(payload.error?.message, 'grok relay unavailable')
      assert.equal(contextCalls, 0)
    } finally {
      await close(server)
    }
  })

  test('relays official CLI Imagine generation and edit, still fail-closed for other image paths', async () => {
    const captured: string[] = []
    let contextCalls = 0
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      resolveContext: async () => {
        contextCalls += 1
        return { modelId: 'grok-build', accountId: 53n, slotId: 'slot-53' }
      },
      freshToken: async () => Buffer.from('real-xai-oauth-token', 'utf8'),
      resolveDispatcher: async () => ({ dispatcher: DISPATCHER }),
      requestFn: (async (url: unknown) => {
        captured.push(String(url))
        return { statusCode: 201, headers: { 'content-type': 'application/json' }, body: Readable.from(['{"ok":true}']) }
      }) as never,
      recordStatus: async () => {},
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    const headers = { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' }
    try {
      for (const suffix of ['/images/generations', '/images/edits']) {
        const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1${suffix}`, {
          method: 'POST',
          headers,
          body: '{"prompt":"cat"}',
        })
        assert.equal(response.status, 201, suffix)
      }
      assert.deepEqual(captured, [
        `${GROK_OFFICIAL_UPSTREAM_BASE_URL}/images/generations`,
        `${GROK_OFFICIAL_UPSTREAM_BASE_URL}/images/edits`,
      ])
      assert.equal(contextCalls, 2)

      const blocked = [
        fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/images/generations`, {
          headers: { authorization: `Bearer ${CONTAINER_TOKEN}` },
        }),
        fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/images/variations`, {
          method: 'POST',
          headers,
          body: '{}',
        }),
      ]
      const blockedResponses = await Promise.all(blocked)
      assert.equal(blockedResponses[0]?.status, 405)
      assert.equal(blockedResponses[1]?.status, 405)
      assert.equal(contextCalls, 2)
    } finally {
      await close(server)
    }
  })

  test('allows the official CLI API-key probe while still replacing its fake bearer', async () => {
    let capturedUrl = ''
    let capturedAuth = ''
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      resolveContext: async () => ({ modelId: 'grok-build', accountId: 53n, slotId: 'slot-53' }),
      freshToken: async () => Buffer.from('real-xai-oauth-token', 'utf8'),
      resolveDispatcher: async () => ({ dispatcher: DISPATCHER }),
      requestFn: (async (url: unknown, init: { headers?: HeadersInit }) => {
        capturedUrl = String(url)
        capturedAuth = new Headers(init.headers).get('authorization') ?? ''
        return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: Readable.from(['{}']) }
      }) as never,
      recordStatus: async () => {},
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/api-key`, {
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}` },
      })
      assert.equal(response.status, 200)
      assert.equal(capturedUrl, `${GROK_OFFICIAL_UPSTREAM_BASE_URL}/api-key`)
      assert.equal(capturedAuth, 'Bearer real-xai-oauth-token')
    } finally {
      await close(server)
    }
  })

  test('relays official CLI GET /billing (usage) while still fail-closed for other billing paths', async () => {
    const captured: string[] = []
    const stages: Array<Record<string, unknown>> = []
    let contextCalls = 0
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      logger: { info: (_message, fields) => { stages.push(fields!) } },
      resolveContext: async () => {
        contextCalls += 1
        return { modelId: 'grok-build', accountId: 53n, slotId: 'slot-53' }
      },
      freshToken: async () => Buffer.from('real-xai-oauth-token', 'utf8'),
      resolveDispatcher: async () => ({ dispatcher: DISPATCHER }),
      requestFn: (async (url: unknown) => {
        captured.push(String(url))
        return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: Readable.from(['{"ok":true}']) }
      }) as never,
      recordStatus: async () => {},
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const ok = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/billing?format=credits`, {
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}` },
      })
      assert.equal(ok.status, 200)
      assert.deepEqual(captured, [`${GROK_OFFICIAL_UPSTREAM_BASE_URL}/billing?format=credits`])
      assert.equal(contextCalls, 1)
      assert.ok(stages.length > 0)
      for (const s of stages) {
        assert.equal(s.method, 'GET')
        assert.equal(s.upstreamPath, '/billing')
      }
      assert.ok(!JSON.stringify(stages).includes('format=credits'), 'query never logged')

      const blocked = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/billing`, {
        method: 'POST',
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(blocked.status, 405)
      assert.equal(contextCalls, 1)
    } finally {
      await close(server)
    }
  })

  test('defaults to the process-direct dispatcher instead of the bound account egress', async () => {
    let capturedDispatcher: unknown
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      resolveContext: async () => ({ modelId: 'grok-build', accountId: 53n, slotId: 'slot-53' }),
      freshToken: async () => Buffer.from('real-xai-oauth-token', 'utf8'),
      requestFn: (async (
        _url: Parameters<typeof import('undici').request>[0],
        init: Parameters<typeof import('undici').request>[1],
      ) => {
        capturedDispatcher = init?.dispatcher
        return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: Readable.from(['{}']) }
      }) as never,
      recordStatus: async () => {},
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/api-key`, {
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}` },
      })
      assert.equal(response.status, 200)
      assert.strictEqual(capturedDispatcher, directEgressDispatcher())
    } finally {
      await close(server)
    }
  })
})

describe('grok relay account health feedback', () => {
  test('classifyGrokRelayStatus: 2xx/3xx success, account-attributable 4xx failure, 5xx upstream, request-shape 4xx client_error', () => {
    assert.equal(classifyGrokRelayStatus(200), 'success')
    assert.equal(classifyGrokRelayStatus(201), 'success')
    assert.equal(classifyGrokRelayStatus(304), 'success')
    for (const s of [401, 402, 403, 429]) {
      assert.equal(classifyGrokRelayStatus(s), 'failure', `status ${s}`)
    }
    for (const s of [500, 502, 503, 529]) {
      assert.equal(classifyGrokRelayStatus(s), 'upstream', `status ${s}`)
    }
    for (const s of [400, 404, 405, 413, 422]) {
      assert.equal(classifyGrokRelayStatus(s), 'client_error', `status ${s}`)
    }
  })

  // OCV5-424: 429 / 402 go to the shared policy as an immediate rate_limited /
  // quota cooldown (applyOutcome) instead of a 3-strike failure; 401/403 stay strikes.
  test('recorder routes success/failure through the shared health tracker and ignores client errors', async () => {
    const calls: string[] = []
    const sql: Array<[string, unknown[]]> = []
    const recorder = makeGrokRelayHealthRecorder({
      health: {
        onSuccess: async (id) => { calls.push(`ok:${id}`); return null },
        onFailure: async (id, msg) => { calls.push(`fail:${id}:${msg}`); return null },
        applyOutcome: async (id, outcome, opts) => { calls.push(`outcome:${id}:${outcome.kind}:${opts?.errorMsg}`); return null },
      },
      query: (async (text: string, params: unknown[]) => { sql.push([text, params]); return { rows: [], rowCount: 0 } }) as never,
    })
    await recorder(53n, 200)
    await recorder(53n, 400)
    await recorder(53n, 429)
    await recorder(53n, 429, true)
    await recorder(53n, 402)
    await recorder(53n, 403)
    assert.deepEqual(calls, [
      'ok:53',
      'outcome:53:rate_limited:grok_http_429',
      'outcome:53:quota_exhausted:grok_http_429',
      'outcome:53:quota_exhausted:grok_http_402',
      'fail:53:grok_http_403',
    ])
    assert.equal(sql.length, 0, 'no direct SQL unless 401 / 5xx')
  })

  test('recorder treats 5xx as an upstream outage: visible on the row, never a health strike', async () => {
    const calls: string[] = []
    const sql: Array<[string, unknown[]]> = []
    const recorder = makeGrokRelayHealthRecorder({
      health: {
        onSuccess: async (id) => { calls.push(`ok:${id}`); return null },
        onFailure: async (id, msg) => { calls.push(`fail:${id}:${msg}`); return null },
        applyOutcome: async (id, outcome) => { calls.push(`outcome:${id}:${outcome.kind}`); return null },
      },
      query: (async (text: string, params: unknown[]) => { sql.push([text, params]); return { rows: [], rowCount: 1 } }) as never,
    })
    await recorder(53n, 503)
    await recorder(53n, 529)
    assert.deepEqual(calls, [], 'a global xAI outage must not cool every Grok account')
    assert.equal(sql.length, 2)
    for (const [text, params] of sql) {
      assert.match(text, /fail_count = fail_count \+ 1/)
      assert.match(text, /last_error = \$2/)
      assert.doesNotMatch(text, /health_score|status =|cooldown_until/)
      assert.equal(params[0], '53')
    }
    assert.deepEqual(sql.map(([, p]) => p[1]), ['grok_http_503', 'grok_http_529'])
  })

  test('recorder on 401 forces oauth_expires_at=NOW() before counting the failure', async () => {
    const order: string[] = []
    const recorder = makeGrokRelayHealthRecorder({
      health: {
        onSuccess: async () => null,
        onFailure: async (id, msg) => { order.push(`fail:${id}:${msg}`); return null },
        applyOutcome: async () => null,
      },
      query: (async (text: string, params: unknown[]) => {
        assert.match(text, /oauth_expires_at = NOW\(\)/)
        assert.match(text, /provider = 'grok'/)
        assert.deepEqual(params, ['53'])
        order.push('expire')
        return { rows: [], rowCount: 1 }
      }) as never,
    })
    await recorder(53n, 401)
    assert.deepEqual(order, ['expire', 'fail:53:grok_http_401'])
  })
})

describe('internal Grok relay model allowlist', () => {
  async function relay(modelId: string) {
    const captured: { headers?: Headers; calls: number } = { calls: 0 }
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      resolveContext: async () => ({ modelId, accountId: 53n, slotId: 'slot-53' }),
      freshToken: async () => Buffer.from('real-xai-oauth-token', 'utf8'),
      resolveDispatcher: async () => ({ dispatcher: DISPATCHER }),
      requestFn: (async (_url: unknown, init: { headers?: HeadersInit }) => {
        captured.calls += 1
        captured.headers = new Headers(init.headers as HeadersInit)
        return { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: Readable.from(['ok']) }
      }) as never,
      renewSlot: () => true,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${CONTAINER_TOKEN}`,
          'content-type': 'application/json',
          'x-grok-model-override': 'attacker-model',
        },
        body: '{}',
      })
      return { status: response.status, body: await response.text(), captured }
    } finally {
      await close(server)
    }
  }

  test('grok-build-fast keeps its own model override', async () => {
    const result = await relay('grok-build-fast')
    assert.equal(result.status, 200)
    assert.equal(result.captured.calls, 1)
    assert.equal(result.captured.headers?.get('x-grok-model-override'), 'grok-build-fast')
  })

  test('an unknown route model expires before upstream traffic', async () => {
    const result = await relay('grok-4.6')
    assert.equal(result.status, 404)
    assert.equal(result.captured.calls, 0)
    assert.match(result.body, /grok route expired/)
  })
})

describe('Grok quota handoff', () => {
  const quota = '{"error":{"code":"quota_exhausted"}}'
  const chat = JSON.stringify({ messages: [
    { role: 'user', content: 'do it' },
    { role: 'assistant', tool_calls: [{ id: 'x', type: 'function', function: { name: 'run', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'x', content: 'done' },
  ] })

  async function run(opts: {
    body?: string; code?: number; refusal?: string; path?: string
    secondQuota?: boolean; exhausted?: boolean; revoked?: boolean; expired?: boolean
  } = {}) {
    const events: string[] = []
    const tokens: Buffer[] = []
    let billed = true
    let route = { accountId: 11n, modelId: 'grok-build-fast', kind: 'delegate' as const, slotId: 's' }
    const handler = makeGrokRelayHandler({
      identityRepo: repo(),
      scheduler: {} as never,
      resolveContext: async () => opts.expired && route.accountId === 22n ? null : route,
      hasDelegateBilling: async () => billed,
      handoffRoute: async ({ current }) => {
        events.push('move:' + current.accountId)
        if (opts.exhausted) return null
        route = { ...route, accountId: 22n, slotId: 'hop:11:s' }
        if (opts.revoked) billed = false
        return route
      },
      resolveDispatcher: async id => ({ dispatcher: { id } as never }),
      freshToken: async id => {
        const token = Buffer.from('fixture-' + id)
        tokens.push(token)
        return token
      },
      recordStatus: async (id, status) => { events.push('status:' + id + ':' + status) },
      requestFn: (async (_url: unknown, init: { headers: Record<string, string>; dispatcher: { id: bigint }; body: unknown }) => {
        const id = init.dispatcher.id
        events.push('fetch:' + id)
        assert.equal(init.headers.authorization, 'Bearer fixture-' + id)
        assert.equal(init.headers['x-grok-model-override'], 'grok-build-fast')
        const bytes = Buffer.isBuffer(init.body) ? init.body.toString() : await bodyText(init.body)
        assert.equal(bytes, opts.body ?? chat)
        if (id === 11n) return {
          statusCode: opts.code ?? 429, headers: { 'x-only-a': 'yes', 'content-type': 'application/json' },
          body: Readable.from([opts.refusal ?? quota]),
        }
        return {
          statusCode: opts.secondQuota ? 429 : 200,
          headers: { 'x-only-b': 'yes' }, body: Readable.from([opts.secondQuota ? quota : 'ok']),
        }
      }) as never,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const path = opts.path ?? 'chat/completions'
      const response = await fetch(`http://127.0.0.1:${port}${GROK_RELAY_PREFIX}/route/${ROUTE_TOKEN}/v1/${path}`, {
        method: 'POST', headers: { authorization: 'Bearer ' + CONTAINER_TOKEN, 'content-type': 'application/json' },
        body: opts.body ?? chat,
      })
      const result = await response.text()
      assert.ok(tokens.every(t => t.every(b => b === 0)))
      return { events, result, status: response.status, headers: response.headers }
    } finally { await close(server) }
  }

  test('only the rejected request moves; B auth, model, egress and result are consistent', async () => {
    for (const opts of [{}, { code: 402, path: 'responses', body: '{"input":"hi"}' }]) {
      const r = await run(opts)
      assert.equal(r.result, 'ok')
      assert.equal(r.status, 200)
      assert.equal(r.headers.get('x-only-a'), null)
      assert.equal(r.headers.get('x-only-b'), 'yes')
      assert.deepEqual(r.events, ['fetch:11', 'status:11:' + (opts.code ?? 429), 'move:11', 'fetch:22', 'status:22:200'])
    }
    const r = await run({secondQuota: true})
    assert.equal(r.status, 429)
    assert.equal(r.headers.get('x-only-b'), 'yes')
    assert.deepEqual(r.events, ['fetch:11','status:11:429','move:11','fetch:22','status:22:429'])
  })

  test('pass through unsafe, ambiguous, unauthorized and exhausted cases without a second dispatch', async () => {
    for (const opts of [
      { refusal: '{"error":{"code":"rate_limit_exceeded"}}' }, {code: 401}, {code: 500},
      { body: '{"previous_response_id":"a","input":"hi"}', path: 'responses' },
      { body: '{"messages":[{"role":"tool","tool_call_id":"orphan","content":"done"}]}' },
      { path: 'images/generations' }, { exhausted: true }, { revoked: true }, { expired: true },
    ]) {
      const r = await run(opts)
      assert.equal(r.status, opts.code ?? 429)
      assert.equal(r.result, opts.refusal ?? quota)
      assert.equal(r.headers.get('x-only-a'), 'yes')
      assert.deepEqual(r.events.filter(e => e.startsWith('fetch:')), ['fetch:11'])
      assert.equal(r.events.filter(e => e.startsWith('status:')).length, 1)
    }
  })
})
