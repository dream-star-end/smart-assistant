import * as routeContext from '../billing/antigravityRouteContext.js'
/**
 * Antigravity relay (OCV5-415 P2): route binding, method/model allowlists,
 * token injection, per-call metering, budget stop, interim pool policy and
 * settlement math. No live Google traffic.
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/antigravityRelay.test.ts
 */
import assert from 'node:assert/strict'
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { handleV5AntigravityRelayLocal } from '../../../gateway/src/v5AntigravityRelay.js'
import { afterEach, describe, test } from 'node:test'

import {
  type AntigravityPoolOutcome,
  antigravityAccountSupportsModel,
  classifyAntigravityUpstream,
  parseRetryAfterMs,
  toPoolOutcome,
} from '../account-pool/antigravityPool.js'
import { type ContainerIdentityRepo, hashSecret } from '../auth/containerIdentity.js'
import {
  _resetAntigravityRelayRoutesForTests,
  configureAntigravityRelayKv,
  expireAntigravityRelayRoute,
  expireAntigravityRelayRouteForRequest,
  mintAntigravityRelayRoute,
  resolveAntigravityRelayRoute,
} from '../billing/antigravityRouteContext.js'
import {
  ANTIGRAVITY_AUX_FALLBACK_RATES,
  type AntigravityUsageTotals,
  antigravityUsageCost,
  isAntigravityAuxUpstreamModel,
  mapAntigravityUsage,
  planAntigravitySettle,
  resolveAntigravityAuxPricing,
} from '../billing/antigravitySettle.js'
import type { ModelPricing } from '../billing/pricing.js'
import {
  ANTIGRAVITY_AUX_MAX_INFLIGHT_PER_ROUTE,
  ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE,
  ANTIGRAVITY_RELAY_PREFIX,
  ANTIGRAVITY_UPSTREAM_BASE_URL,
  type AntigravityRelayDeps,
  type AntigravityUsageRow,
  AntigravityUsageTap,
  _antigravityAuxInflightForTests,
  _antigravityInflightForTests,
  makeAntigravityRelayHandler,
} from '../http/internalAntigravityRelay.js'
import {
  DISPATCH_ROUTE_RENEW_LEASE_TTL_MS,
} from '../dispatch/turnDispatchStore.js'
import {
  antigravityRelayConcurrencyFromConfig,
  createAntigravityRouteRuntime,
} from '../http/antigravityRouteRuntime.js'

const SECRET = 'b'.repeat(64)
const CONTAINER_TOKEN = `oc-v3.11.${SECRET}`
const CTX = { hostUuid: 'host-self', boundIp: '172.30.0.11' }
const REQUEST_ID = 'd'.repeat(32)
const FULL_TOKEN = 'ya29.full-scope-account-token'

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
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  )
}

async function mintRoute(
  modelId = 'antigravity-gemini-3.8-flash',
  budget = 1_000n,
): Promise<string> {
  _resetAntigravityRelayRoutesForTests()
  const minted = await mintAntigravityRelayRoute({
    containerId: 11,
    userId: 42,
    requestId: REQUEST_ID,
    modelId,
    accountId: 7n,
    budgetCredits: budget,
    relayPort: 18789,
  })
  return minted.token
}

interface Upstream {
  status: number
  headers?: Record<string, string>
  body: string[]
}

interface Captured {
  url?: string
  auth?: string
  headers?: Record<string, string>
  body?: string
  calls: number
  usage: AntigravityUsageRow[]
  outcomes: Array<{ accountId: bigint; outcome: AntigravityPoolOutcome; detail: string | null }>
}

async function relay(
  path: string,
  init: { method?: string; body?: string; auth?: string; headers?: Record<string, string> },
  upstream: Upstream,
  extra: Partial<AntigravityRelayDeps> = {},
): Promise<{ status: number; text: string; captured: Captured }> {
  const captured: Captured = { calls: 0, usage: [], outcomes: [] }
  const handler = makeAntigravityRelayHandler({
    identityRepo: repo(),
    clientSecret: 'GOCSPX-test-secret-not-real-000',
    freshToken: async () => Buffer.from(FULL_TOKEN, 'utf8'),
    reportOutcome: async (accountId, outcome, detail) => {
      captured.outcomes.push({ accountId, outcome, detail })
    },
    recordUsage: async (row) => {
      captured.usage.push(row)
    },
    meteredCost: async () => 0n,
    estimateCost: () => 0n,
    requestFn: (async (url: unknown, opts: { headers?: Record<string, string>; body?: Buffer }) => {
      captured.calls += 1
      captured.url = String(url)
      captured.headers = opts.headers ?? {}
      captured.auth = opts.headers?.authorization
      captured.body = opts.body?.toString('utf8')
      return {
        statusCode: upstream.status,
        headers: upstream.headers ?? { 'content-type': 'text/event-stream' },
        body: Readable.from(upstream.body.map((chunk) => Buffer.from(chunk, 'utf8'))),
      }
    }) as never,
    ...extra,
  })
  const server = createServer((req, res) => {
    void handler(req, res, CTX)
  })
  const port = await listen(server)
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'POST',
      headers: {
        authorization: init.auth ?? `Bearer ${CONTAINER_TOKEN}`,
        'content-type': 'application/json',
        'user-agent': 'antigravity/cli/1.3.4',
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    })
    return { status: res.status, text: await res.text(), captured }
  } finally {
    await close(server)
  }
}

const SSE = [
  'data: {"response":{"candidates":[{"content":{"parts":[{"text":"po"}]}}]}}\n\n',
  'data: {"response":{"candidates":[{"content":{"parts":[{"text":"ng"}]}}],"usageMetadata":{"promptTokenCount":11885,"candid',
  'atesTokenCount":1,"totalTokenCount":11914,"thoughtsTokenCount":28,"cachedContentTokenCount":9000}}}\n\n',
]

function generateBody(model: string, requestType = 'agent'): string {
  return JSON.stringify({
    model,
    project: 'p-1',
    request: { contents: [] },
    requestId: 'r',
    requestType,
    userAgent: 'antigravity',
  })
}

afterEach(() => {
  _resetAntigravityRelayRoutesForTests()
})

describe('Antigravity relay handler', () => {
  async function refuseBody(source: Readable, generate: boolean) {
    const token = await mintRoute()
    const req = Object.assign(source, {
      method: 'POST',
      url: `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:${generate ? 'streamGenerateContent?alt=sse' : 'loadCodeAssist'}`,
      headers: { authorization: `Bearer ${CONTAINER_TOKEN}` },
    })
    const res = {
      statusCode: 200, text: '',
      setHeader() {},
      end(text: string) { this.text = text },
    }
    const handler = makeAntigravityRelayHandler({
      identityRepo: repo(), clientSecret: 'test-client-secret',
      freshToken: async () => { assert.fail('body rejection must not fetch account credentials') },
      meteredCost: async () => { assert.fail('body rejection must precede billing admission') },
      recordUsage: async () => { assert.fail('body rejection must not charge') },
      reportOutcome: async () => { assert.fail('body rejection is not an upstream outcome') },
      requestFn: (async () => { assert.fail('body rejection must not forward') }) as never,
    })
    await handler(req as any, res as any, CTX)
    assert.equal(_antigravityInflightForTests().has(token), false)
    return res
  }

  test('OCV5-659 relay stream failures do not become size errors or reserve credits', async () => {
    for (const generate of [false, true]) {
      const req = Readable.from((async function* () {
        yield Buffer.from('{"partial":')
        throw Object.assign(new Error('private payload must not escape'), { code: 'ECONNRESET', status: 413 })
      })())
      const res = await refuseBody(req, generate)
      assert.equal(res.statusCode, 400)
      assert.equal(JSON.parse(res.text).error.code, 'REQUEST_BODY_READ_FAILED')
      assert.doesNotMatch(res.text, /BODY_TOO_LARGE|private payload/)
    }
  })

  test('OCV5-659 relay metadata and generate byte caps still reject before billing', async () => {
    for (const generate of [false, true]) {
      const chunk = Buffer.alloc(64 * 1024)
      const chunks = (generate ? 32 : 1) * 16
      const req = Readable.from((function* () {
        for (let i = 0; i < chunks; i++) yield chunk
        yield Buffer.from('x')
      })())
      const res = await refuseBody(req, generate)
      assert.equal(res.statusCode, 413)
      assert.equal(JSON.parse(res.text).error.code, 'BODY_TOO_LARGE')
    }
  })

  for (const state of ['destroyed', 'aborted', 'aborted-event', 'incomplete-close'] as const) {
    test(`body reader settles on ${state}, clears readers and tolerates a late error`, async () => {
      const source = new Readable({ read() {} })
      if (state === 'destroyed') source.destroy()
      if (state === 'aborted') Object.assign(source, { aborted: true })
      const result = refuseBody(source, true)
      if (state === 'aborted-event' || state === 'incomplete-close') {
        // Wait for identity/route checks and reader attachment, not an arbitrary sleep.
        while (source.listenerCount('data') === 0) await new Promise((r) => setImmediate(r))
        source.emit('data', Buffer.from('partial'))
        source.emit(state === 'aborted-event' ? 'aborted' : 'close')
      }
      const res = await deadline(result, 'body reader stayed pending')
      assert.equal(res.statusCode, 400)
      assert.equal(JSON.parse(res.text).error.code, 'REQUEST_BODY_READ_FAILED')
      for (const event of ['data', 'end', 'aborted', 'close']) assert.equal(source.listenerCount(event), 0, event)
      assert.doesNotThrow(() => source.emit('error', new Error('late private error')))
      source.destroy()
    })
  }

  test('oversize settles once without destroying or retaining body listeners', async () => {
    const source = new Readable({ read() {} })
    const result = refuseBody(source, false)
    while (source.listenerCount('data') === 0) await new Promise((r) => setImmediate(r))
    source.emit('data', Buffer.alloc(1024 * 1024))
    source.emit('data', Buffer.from('x'))
    const res = await deadline(result, 'size rejection waited for end')
    assert.equal(res.statusCode, 413)
    assert.equal(source.destroyed, false, '413 must be sent before closing the HTTP connection')
    for (const event of ['data', 'end', 'aborted', 'close']) assert.equal(source.listenerCount(event), 0, event)
    source.emit('data', Buffer.alloc(1024))
    source.emit('end')
    source.emit('aborted')
    assert.doesNotThrow(() => source.emit('error', new Error('late private error')))
    assert.equal(res.statusCode, 413)
    source.destroy()
  })

  test('JSON/model refusals have distinct payload-free egress stages and no upstream call', async () => {
    for (const [body, status, stage] of [
      ['{"private-body":', 400, 'json_rejected'],
      ['{"model":"private-model","private-body":"secret"}', 403, 'model_rejected'],
    ] as const) {
      const token = await mintRoute()
      const logs: Array<Record<string, unknown>> = []
      const result = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
        { body }, { status: 200, body: SSE },
        { logger: { info: (_message, fields) => { logs.push(fields ?? {}) } } },
      )
      assert.equal(result.status, status)
      assert.equal(result.captured.calls, 0)
      assert.ok(logs.some((row) => row.stage === stage && row.statusCode === status))
      assert.doesNotMatch(JSON.stringify(logs), /private-body|private-model|secret|Bearer|https?:\/\//)
      assert.ok(!JSON.stringify(logs).includes(token))
    }
  })

  test('OCV5-936: emits custom_agent_detected passive stage when allowed model sends requestType=custom_agent without altering forwarding or billing', async () => {
    const token = await mintRoute()
    const customLogs: Array<Record<string, unknown>> = []
    const customRes = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-high', 'custom_agent') },
      { status: 200, body: SSE },
      { logger: { info: (_message, fields) => { customLogs.push(fields ?? {}) } } },
    )
    assert.equal(customRes.status, 200)
    assert.equal(customRes.captured.calls, 1)
    assert.equal(customRes.captured.usage[0]?.requestType, 'custom_agent')
    assert.ok(
      customLogs.some((row) => row.stage === 'custom_agent_detected' && row.requestType === 'custom_agent'),
      `expected custom_agent_detected stage in ${JSON.stringify(customLogs)}`,
    )

    // Standard agent calls and disallowed-model calls must NOT emit custom_agent_detected
    const normalLogs: Array<Record<string, unknown>> = []
    const normalRes = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-high', 'agent') },
      { status: 200, body: SSE },
      { logger: { info: (_message, fields) => { normalLogs.push(fields ?? {}) } } },
    )
    assert.equal(normalRes.status, 200)
    assert.equal(normalLogs.some((row) => row.stage === 'custom_agent_detected'), false)

    const rejectedLogs: Array<Record<string, unknown>> = []
    const rejectedRes = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('claude-opus-4-6-thinking', 'custom_agent') },
      { status: 200, body: SSE },
      { logger: { info: (_message, fields) => { rejectedLogs.push(fields ?? {}) } } },
    )
    assert.equal(rejectedRes.status, 403)
    assert.equal(rejectedLogs.some((row) => row.stage === 'custom_agent_detected'), false)
  })

  test('generate call: injects the account token, streams, and meters usageMetadata', async () => {
    const token = await mintRoute()
    const { status, text, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      {
        body: generateBody('gemini-3.8-flash-high'),
        // the trace header (OCV5-569) must not be among the forwarded keys below
        headers: { 'x-goog-api-key': 'nope', cookie: 'a=b', 'x-openclaude-trace-id': '0a1b2c3d4e5f60718293a4b5c6d7e8f9' },
      },
      { status: 200, body: SSE },
    )
    assert.equal(status, 200)
    assert.equal(text, SSE.join(''))
    assert.equal(
      captured.url,
      `${ANTIGRAVITY_UPSTREAM_BASE_URL}/v1internal:streamGenerateContent?alt=sse`,
    )
    assert.equal(captured.auth, `Bearer ${FULL_TOKEN}`)
    // Only the allowlisted headers survive (fetch adds `accept` itself).
    assert.deepEqual(Object.keys(captured.headers ?? {}).sort(), [
      'accept',
      'authorization',
      'content-type',
      'user-agent',
    ])
    assert.equal(JSON.parse(captured.body ?? '{}').model, 'gemini-3.8-flash-high')
    assert.match(captured.usage[0]?.callId ?? '', /^[0-9a-f-]{36}$/)
    assert.deepEqual(
      captured.usage.map(({ callId: _c, ...rest }) => rest),
      [
        {
          requestId: REQUEST_ID,
          userId: 42n,
          accountId: 7n,
          routeModelId: 'antigravity-gemini-3.8-flash',
          upstreamModel: 'gemini-3.8-flash-high',
          requestType: 'agent',
          statusCode: 200,
          promptTokens: 11885,
          candidatesTokens: 1,
          thoughtsTokens: 28,
          cachedTokens: 9000,
        },
      ],
    )
    assert.deepEqual(captured.outcomes, [{ accountId: 7n, outcome: { kind: 'success' }, detail: null }])
  })

  test('a transient usage-row write failure is retried, not left unbilled', async () => {
    const token = await mintRoute()
    const seen: string[] = []
    let attempts = 0
    const rows: AntigravityUsageRow[] = []
    const { status } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: SSE },
      {
        recordUsage: async (row) => {
          attempts += 1
          seen.push(row.callId)
          if (attempts < 3) throw new Error('pg blip')
          rows.push(row)
        },
      },
    )
    assert.equal(status, 200)
    assert.equal(attempts, 3)
    assert.equal(rows.length, 1)
    // Every retry carries the same call id, so the idempotent insert cannot double-count.
    assert.equal(new Set(seen).size, 1)
  })

  test('title generation model is allowed and metered on the turn', async () => {
    const token = await mintRoute('antigravity-claude-sonnet-5.5')
    const { status, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.5-flash-lite', 'checkpoint') },
      { status: 200, body: SSE },
    )
    assert.equal(status, 200)
    assert.equal(captured.usage[0]?.upstreamModel, 'gemini-3.5-flash-lite')
    assert.equal(captured.usage[0]?.routeModelId, 'antigravity-claude-sonnet-5.5')
  })

  test('web search: non-streaming generateContent is forwarded and metered from its JSON body', async () => {
    const token = await mintRoute()
    const json = JSON.stringify({
      response: {
        candidates: [{ content: { parts: [{ text: 'results' }] } }],
        usageMetadata: {
          promptTokenCount: 900,
          candidatesTokenCount: 120,
          thoughtsTokenCount: 10,
          cachedContentTokenCount: 0,
        },
      },
    })
    const { status, text, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:generateContent`,
      { body: generateBody('gemini-3.5-flash-lite', 'web_search') },
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: [json.slice(0, 40), json.slice(40)],
      },
    )
    assert.equal(status, 200)
    assert.equal(text, json)
    assert.equal(captured.url, `${ANTIGRAVITY_UPSTREAM_BASE_URL}/v1internal:generateContent`)
    assert.equal(captured.usage.length, 1)
    assert.equal(captured.usage[0]?.requestType, 'web_search')
    assert.equal(captured.usage[0]?.upstreamModel, 'gemini-3.5-flash-lite')
    assert.equal(captured.usage[0]?.promptTokens, 900)
    assert.equal(captured.usage[0]?.candidatesTokens, 120)
    assert.equal(captured.usage[0]?.thoughtsTokens, 10)
  })

  test('generateContent takes no query; streamGenerateContent still requires alt=sse', async () => {
    const token = await mintRoute()
    const withQuery = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:generateContent?alt=sse`,
      { body: generateBody('gemini-3.5-flash-lite', 'web_search') },
      { status: 200, body: ['{}'] },
    )
    assert.equal(withQuery.status, 400)
    assert.equal(withQuery.captured.calls, 0)
    const noSse = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent`,
      { body: generateBody('gemini-3.8-flash-high') },
      { status: 200, body: SSE },
    )
    assert.equal(noSse.status, 400)
    assert.equal(noSse.captured.calls, 0)
    const otherModel = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:generateContent`,
      { body: generateBody('claude-opus-4-6-thinking', 'web_search') },
      { status: 200, body: ['{}'] },
    )
    assert.equal(otherModel.status, 403)
  })

  test('refuses a model outside the route allowlist before calling Google', async () => {
    const token = await mintRoute('antigravity-gemini-3.8-flash')
    const { status, text, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('claude-opus-4-6-thinking') },
      { status: 200, body: SSE },
    )
    assert.equal(status, 403)
    assert.match(text, /ANTIGRAVITY_MODEL_NOT_ALLOWED/)
    assert.equal(captured.calls, 0)
  })

  test('stops new generate calls once metered cost reaches the admission budget', async () => {
    const token = await mintRoute('antigravity-gemini-3.8-flash', 50n)
    const { status, text, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: SSE },
      { meteredCost: async () => 50n },
    )
    assert.equal(status, 402)
    assert.match(text, /ANTIGRAVITY_BUDGET_EXHAUSTED/)
    assert.equal(captured.calls, 0)
  })

  test('fails closed when pricing is not loaded (no unmetered calls)', async () => {
    const token = await mintRoute()
    const { status, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: SSE },
      { meteredCost: async () => null },
    )
    assert.equal(status, 503)
    assert.equal(captured.calls, 0)
  })

  test('metadata calls pass through without metering; unknown methods are refused', async () => {
    const token = await mintRoute()
    const ok = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:loadCodeAssist`,
      { body: '{"metadata":{"ideType":"ANTIGRAVITY"}}' },
      {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'x=y' },
        body: ['{"currentTier":{}}'],
      },
    )
    assert.equal(ok.status, 200)
    assert.equal(ok.text, '{"currentTier":{}}')
    assert.equal(ok.captured.usage.length, 0)
    assert.equal(ok.captured.outcomes.length, 0, 'metadata 200 never reports full account success')
    assert.equal(ok.captured.body, '{"metadata":{"ideType":"ANTIGRAVITY"}}')

    const deniedMeta = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:loadCodeAssist`,
      { body: '{"metadata":{"ideType":"ANTIGRAVITY"}}' },
      {
        status: 403,
        headers: { 'content-type': 'application/json' },
        body: [
          JSON.stringify({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'Please verify your account (private-token=ya29.secret)',
              details: [{ reason: 'VALIDATION_REQUIRED' }],
            },
          }),
        ],
      },
    )
    assert.equal(deniedMeta.status, 403)
    assert.equal(deniedMeta.captured.outcomes.length, 1)
    assert.deepEqual(deniedMeta.captured.outcomes[0]?.outcome, { kind: 'auth_invalid' })
    assert.equal(
      deniedMeta.captured.outcomes[0]?.detail,
      'antigravity_http_403:reason=VALIDATION_REQUIRED,rpc=loadCodeAssist,probe=loadCodeAssist+fetchAvailableModels',
    )
    assert.doesNotMatch(deniedMeta.captured.outcomes[0]?.detail ?? '', /ya29|secret|private/)

    for (const method of ['onboardUser', 'generateChat', 'setUserSettings']) {
      const refused = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:${method}`,
        { body: '{}' },
        { status: 200, body: ['{}'] },
      )
      assert.equal(refused.status, 405, method)
      assert.equal(refused.captured.calls, 0, method)
    }
    const query = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:loadCodeAssist?key=x`,
      { body: '{}' },
      { status: 200, body: ['{}'] },
    )
    assert.equal(query.status, 400)
  })

  test('requires container identity and a live route bound to that container', async () => {
    const token = await mintRoute()
    const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:loadCodeAssist`
    const noAuth = await relay(
      path,
      { body: '{}', auth: 'Bearer ya29.limited-cli-token' },
      { status: 200, body: ['{}'] },
    )
    assert.equal(noAuth.status, 401)
    assert.equal(noAuth.captured.calls, 0)
    await expireAntigravityRelayRoute(token)
    const expired = await relay(path, { body: '{}' }, { status: 200, body: ['{}'] })
    assert.equal(expired.status, 404)
    assert.equal(expired.captured.calls, 0)
  })

  test('429 from Google is reported to the pool and passed to the CLI', async () => {
    const token = await mintRoute()
    const { status, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-high') },
      {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '40' },
        body: ['{"error":{"code":429}}'],
      },
    )
    assert.equal(status, 429)
    assert.deepEqual(captured.outcomes, [
      {
        accountId: 7n,
        outcome: { kind: 'rate_limited', retryAfterMs: 40_000 },
        detail: 'antigravity_http_429',
      },
    ])
    assert.equal(captured.usage[0]?.statusCode, 429)
    assert.equal(captured.usage[0]?.promptTokens, 0)
  })

  test('a generate 5xx cools only the route model, never the account (OCV5-415)', async () => {
    const cases: Array<{
      label: string
      model: string
      path: string
      body: string
      status: number
      outcome: AntigravityPoolOutcome['kind']
      modelOutcome: Array<[bigint, string, boolean]>
    }> = [
      {
        label: 'GPT-OSS no capacity',
        model: 'antigravity-gpt-oss-120b',
        path: 'streamGenerateContent?alt=sse',
        body: generateBody('gpt-oss-120b-medium'),
        status: 503,
        outcome: 'model_unavailable',
        modelOutcome: [[7n, 'antigravity-gpt-oss-120b', false]],
      },
      {
        label: 'title model 5xx is not the turn model',
        model: 'antigravity-gpt-oss-120b',
        path: 'streamGenerateContent?alt=sse',
        body: generateBody('gemini-3.5-flash-lite', 'checkpoint'),
        status: 500,
        outcome: 'model_unavailable',
        modelOutcome: [],
      },
      {
        label: 'metadata 5xx stays account-level',
        model: 'antigravity-gpt-oss-120b',
        path: 'loadCodeAssist',
        body: '{}',
        status: 503,
        outcome: 'upstream_error',
        modelOutcome: [],
      },
      {
        label: 'generate success clears the model strikes',
        model: 'antigravity-gemini-3.8-flash',
        path: 'streamGenerateContent?alt=sse',
        body: generateBody('gemini-3.8-flash-high'),
        status: 200,
        outcome: 'success',
        modelOutcome: [[7n, 'antigravity-gemini-3.8-flash', true]],
      },
      {
        label: '429 stays account-level',
        model: 'antigravity-gemini-3.8-flash',
        path: 'streamGenerateContent?alt=sse',
        body: generateBody('gemini-3.8-flash-high'),
        status: 429,
        outcome: 'rate_limited',
        modelOutcome: [],
      },
    ]
    for (const c of cases) {
      const token = await mintRoute(c.model)
      const modelOutcome: Array<[bigint, string, boolean]> = []
      const { status, captured } = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:${c.path}`,
        { body: c.body },
        {
          status: c.status,
          headers: { 'content-type': 'application/json' },
          body: c.status === 200 ? SSE : ['{"error":{"code":%d}}'.replace('%d', String(c.status))],
        },
        {
          reportModelOutcome: async (accountId, modelId, ok) => {
            modelOutcome.push([accountId, modelId, ok])
          },
        },
      )
      assert.equal(status, c.status, c.label)
      assert.deepEqual(
        captured.outcomes.map((o) => o.outcome.kind),
        [c.outcome],
        c.label,
      )
      assert.deepEqual(modelOutcome, c.modelOutcome, c.label)
    }
  })

  test('not configured → 503 without touching Google', async () => {
    const token = await mintRoute()
    const { status, captured } = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:loadCodeAssist`,
      { body: '{}' },
      { status: 200, body: ['{}'] },
      { clientSecret: '' },
    )
    assert.equal(status, 503)
    assert.equal(captured.calls, 0)
  })
})

describe('Antigravity relay concurrent budget (Codex r1 P1)', () => {
  async function concurrent(opts: {
    budget: bigint
    n: number
    extra: Partial<AntigravityRelayDeps>
  }): Promise<{ statuses: number[]; calls: number }> {
    const token = await mintRoute('antigravity-gemini-3.8-flash', opts.budget)
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let earlyDone = 0
    let releaseBarrier!: () => void
    const allAdmittedOrRejected = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const checkBarrier = () => {
      if (calls + earlyDone >= opts.n) releaseBarrier()
    }
    const handler = makeAntigravityRelayHandler({
      identityRepo: repo(),
      clientSecret: 'GOCSPX-test-secret-not-real-000',
      freshToken: async () => Buffer.from(FULL_TOKEN, 'utf8'),
      reportOutcome: async () => {},
      recordUsage: async () => {},
      meteredCost: async () => 0n,
      requestFn: (async () => {
        calls += 1
        checkBarrier()
        await gate
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: Readable.from([Buffer.from(SSE.join(''))]),
        }
      }) as never,
      ...opts.extra,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX)
    })
    const port = await listen(server)
    try {
      const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
      const pending = Array.from({ length: opts.n }, () =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${CONTAINER_TOKEN}`,
            'content-type': 'application/json',
          },
          body: generateBody('gemini-3.8-flash-low'),
        }).then(async (res) => {
          await res.text()
          earlyDone += 1
          checkBarrier()
          return res.status
        }),
      )
      // Wait deterministically until every request has either entered the upstream
      // gate or already received its admission refusal (402/429), immune to CPU load.
      await Promise.race([
        allAdmittedOrRejected,
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ])
      release()
      return { statuses: await Promise.all(pending), calls }
    } finally {
      await close(server)
    }
  }

  test('16 simultaneous calls on a 1-credit route: one runs, the rest are refused before Google', async () => {
    const { statuses, calls } = await concurrent({
      budget: 1n,
      n: 16,
      extra: { estimateCost: () => 10n },
    })
    assert.equal(calls, 1)
    assert.equal(statuses.filter((code) => code === 200).length, 1)
    assert.equal(statuses.filter((code) => code === 402).length, 15)
  })

  test('calls that fit the budget run concurrently up to the per-route cap', async () => {
    const cap = ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE
    const { statuses, calls } = await concurrent({
      budget: 1_000_000n,
      n: cap + 3,
      extra: { estimateCost: () => 1n },
    })
    assert.equal(calls, cap)
    assert.equal(statuses.filter((code) => code === 200).length, cap)
    assert.equal(statuses.filter((code) => code === 429).length, 3)
  })

  test('OCV5-894: maxInflightPerRoute=0 bypasses default 64 cap while preserving atomic budget reservation & config mapper aligns master/egress', async () => {
    assert.deepEqual(antigravityRelayConcurrencyFromConfig({}), {})
    assert.deepEqual(
      antigravityRelayConcurrencyFromConfig({
        OC_ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE: 8,
        OC_ANTIGRAVITY_AUX_MAX_INFLIGHT_PER_ROUTE: 0,
      }),
      { maxInflightPerRoute: 8, maxAuxInflightPerRoute: 0 },
    )

    // Exceed default ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE (64) to prove 0 truly uncapped
    const overDefault = ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE + 6
    const { statuses, calls } = await concurrent({
      budget: 1_000_000n,
      n: overDefault,
      extra: { maxInflightPerRoute: 0, estimateCost: () => 1n },
    })
    assert.equal(calls, overDefault)
    assert.equal(statuses.filter((code) => code === 200).length, overDefault)
    assert.equal(statuses.filter((code) => code === 429).length, 0)

    // Tight explicit cap via shared config mapper rejects cap+1 with 429
    const tight = await concurrent({
      budget: 1_000_000n,
      n: 5,
      extra: {
        ...antigravityRelayConcurrencyFromConfig({ OC_ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE: 3 }),
        estimateCost: () => 1n,
      },
    })
    assert.equal(tight.calls, 3)
    assert.equal(tight.statuses.filter((code) => code === 200).length, 3)
    assert.equal(tight.statuses.filter((code) => code === 429).length, 2)

    const budgetBounded = await concurrent({
      budget: 5n,
      n: 10,
      extra: { maxInflightPerRoute: 0, estimateCost: () => 1n },
    })
    assert.equal(budgetBounded.statuses.filter((code) => code === 200).length, 5)
    assert.equal(budgetBounded.statuses.filter((code) => code === 402).length, 5)
  })

  test("a finished call's cost counts even when the DB total read raced its insert", async () => {
    const token = await mintRoute('antigravity-gemini-3.8-flash', 50n)
    const deps: Partial<AntigravityRelayDeps> = {
      meteredCost: async () => 0n,
      estimateCost: () => 1n,
      totalsCost: (_route, totals) => BigInt(totals.calls) * 100n,
    }
    const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
    // relay() builds a fresh handler each call; the in-flight table is module-level, like production.
    const first = await relay(
      path,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: SSE },
      deps,
    )
    assert.equal(first.status, 200)
    const second = await relay(
      path,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: SSE },
      deps,
    )
    assert.equal(second.status, 402)
    assert.equal(second.captured.calls, 0)
  })
})

describe('Antigravity relay downstream close (OCV5-411 Codex r1 P1)', () => {
  test('a CLI that disconnects under backpressure does not hang the call: usage is metered, the reservation freed', async () => {
    const token = await mintRoute('antigravity-gemini-3.8-flash', 1_000_000n)
    const usage: AntigravityUsageRow[] = []
    const refreshed: string[] = []
    let handlerDone!: () => void
    const finished = new Promise<void>((resolve) => {
      handlerDone = resolve
    })
    // 16 MiB the client never reads: res.write returns false and no drain follows.
    const pad = Buffer.from(`: ${'x'.repeat(16 * 1024 * 1024)}\n\n`, 'utf8')
    async function* upstreamBody() {
      yield pad
      await new Promise((resolve) => setTimeout(resolve, 200))
      for (const chunk of SSE) yield Buffer.from(chunk, 'utf8')
    }
    const handler = makeAntigravityRelayHandler({
      identityRepo: repo(),
      clientSecret: 'GOCSPX-test-secret-not-real-000',
      freshToken: async () => Buffer.from(FULL_TOKEN, 'utf8'),
      reportOutcome: async () => {},
      recordUsage: async (row) => {
        usage.push(row)
      },
      refreshWaived: async (route) => {
        refreshed.push(route.requestId)
      },
      meteredCost: async () => 0n,
      estimateCost: () => 1n,
      requestFn: (async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: Readable.from(upstreamBody()),
      })) as never,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX).finally(handlerDone)
    })
    const port = await listen(server)
    try {
      const abort = new AbortController()
      const res = await fetch(
        `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
          body: generateBody('gemini-3.8-flash-low'),
          signal: abort.signal,
        },
      )
      assert.equal(res.status, 200)
      abort.abort()
      let timer: NodeJS.Timeout | undefined
      const outcome = await Promise.race([
        finished.then(() => 'finished'),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve('hung'), 5000)
        }),
      ])
      clearTimeout(timer)
      assert.equal(outcome, 'finished', 'handler parked on a drain that never comes')
      assert.equal(usage.length, 1, 'the abandoned call is still metered')
      assert.equal(usage[0]?.promptTokens, 11885)
      const slot = _antigravityInflightForTests().get(token)
      assert.equal(slot?.count, 0, 'in-flight slot released')
      assert.equal(slot?.reserved, 0n, 'reservation released')
      assert.equal(slot?.recorded.calls, 1)
      // The Stop may have settled the turn first: the late row is folded into it (OCV5-451).
      assert.equal(refreshed.length, 1)
      assert.equal(refreshed[0], usage[0]?.requestId)
    } finally {
      server.closeAllConnections()
      await close(server)
    }
  })
})

describe('Antigravity relay budget rounding (Codex r2 P1)', () => {
  test('small serial calls are summed before rounding, like settlement', async () => {
    const pricing = {
      model_id: 'antigravity-gemini-3.8-flash',
      display_name: 'x',
      input_per_mtok: 120n,
      output_per_mtok: 150n,
      cache_read_per_mtok: 5n,
      cache_write_per_mtok: 0n,
      multiplier: '1.000',
      enabled: true,
    } as unknown as ModelPricing
    const token = await mintRoute('antigravity-gemini-3.8-flash', 2n)
    const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
    const small = [
      'data: {"response":{"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":10}}}\n\n',
    ]
    const deps: Partial<AntigravityRelayDeps> = {
      pricing: { get: () => pricing },
      meteredCost: async () => 0n,
      estimateCost: undefined,
    }
    // Each call alone rounds up to 1 credit; three together are still 1.
    for (let i = 0; i < 3; i++) {
      const res = await relay(
        path,
        { body: generateBody('gemini-3.8-flash-low') },
        { status: 200, body: small },
        deps,
      )
      assert.equal(res.status, 200, `call ${i + 1}`)
    }
  })

  test('OCV5-897 B2: frozen route pricingOverride enforces higher multiplier cutoff even when live pricing cache is 1x', async () => {
    const livePricing = {
      model_id: 'antigravity-gemini-3.8-flash',
      display_name: 'Gemini 3.8 Flash',
      input_per_mtok: 100_000n,
      output_per_mtok: 1_000_000n,
      cache_read_per_mtok: 0n,
      cache_write_per_mtok: 0n,
      multiplier: '1.000',
      enabled: true,
    } as unknown as ModelPricing
    const { token } = await mintAntigravityRelayRoute({
      containerId: 11,
      userId: 42,
      requestId: REQUEST_ID,
      modelId: 'antigravity-gemini-3.8-flash',
      accountId: 7n,
      budgetCredits: 100n,
      relayPort: 18789,
      pricingOverride: {
        modelId: 'antigravity-gemini-3.8-flash',
        displayName: 'Gemini 3.8 Flash',
        inputPerMtok: '100000',
        outputPerMtok: '1000000',
        cacheReadPerMtok: '0',
        cacheWritePerMtok: '0',
        multiplier: '2.000',
      },
    })
    const resolved = await resolveAntigravityRelayRoute({ token, containerId: 11, userId: 42 })
    assert.equal(resolved?.pricingOverride?.multiplier, '2.000')
    const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
    // 60k output tokens @ 1,000,000/Mtok = 60 fen at 1x, 120 fen at frozen 2x (> 100 fen budget).
    const heavy = [
      'data: {"response":{"usageMetadata":{"promptTokenCount":0,"candidatesTokenCount":60000}}}\n\n',
    ]
    const renewedTokens: string[] = []
    const deps: Partial<AntigravityRelayDeps> = {
      pricing: { get: () => livePricing },
      meteredCost: async () => 0n,
      estimateCost: undefined,
      renewInflightFn: (tok: string) => {
        renewedTokens.push(tok)
        return true
      },
    }
    const first = await relay(
      path,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: heavy },
      deps,
    )
    assert.equal(first.status, 200)
    assert.deepEqual(renewedTokens, [REQUEST_ID], 'active relay call must slide account inflight slot TTL (OCV5-897 B3)')
    const second = await relay(
      path,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: heavy },
      deps,
    )
    assert.equal(second.status, 402, 'frozen 2x multiplier must trip budget exhaustion at 120 > 100')
    assert.equal(second.captured.calls, 0)
  })
})

describe('Antigravity route context', () => {
  test('expire by requestId works in memory and through the shared KV', async () => {
    const token = await mintRoute()
    await expireAntigravityRelayRouteForRequest('e'.repeat(32))
    assert.ok(await resolveAntigravityRelayRoute({ token, containerId: 11, userId: 42 }))
    await expireAntigravityRelayRouteForRequest(REQUEST_ID)
    assert.equal(await resolveAntigravityRelayRoute({ token, containerId: 11, userId: 42 }), null)

    const store = new Map<string, string>()
    configureAntigravityRelayKv({
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => {
        store.set(k, v)
      },
      del: async (k) => {
        store.delete(k)
      },
    })
    const minted = await mintAntigravityRelayRoute({
      containerId: 11,
      userId: 42,
      requestId: REQUEST_ID,
      modelId: 'antigravity-gemini-3.8-flash',
      accountId: 7n,
      budgetCredits: 1_000n,
      relayPort: 18789,
    })
    assert.equal(store.size, 2)
    assert.ok(
      await resolveAntigravityRelayRoute({ token: minted.token, containerId: 11, userId: 42 }),
    )
    await expireAntigravityRelayRouteForRequest(REQUEST_ID)
    // Only the request's expired mark is left (it fences late renewals).
    assert.deepEqual([...store.values()], ['expired'])
    assert.equal(
      await resolveAntigravityRelayRoute({ token: minted.token, containerId: 11, userId: 42 }),
      null,
    )
  })

  // OCV5-556: an 82-minute turn outlived the fixed 60-minute route; the CLI's
  // next call 404'd ROUTE_EXPIRED and the turn ended with no reply.
  test('a route in use slides past the idle window, up to the lifetime cap', async () => {
    _resetAntigravityRelayRoutesForTests()
    const minute = 60_000
    const { token } = await mintAntigravityRelayRoute({
      containerId: 11,
      userId: 42,
      requestId: REQUEST_ID,
      modelId: 'antigravity-gemini-3.8-flash',
      accountId: 7n,
      budgetCredits: 1_000n,
      relayPort: 18789,
      nowMs: 0,
    })
    const at = (m: number) =>
      resolveAntigravityRelayRoute({ token, containerId: 11, userId: 42, nowMs: m * minute })
    assert.equal((await at(20))?.expiresAt, 60 * minute, 'more than half left: no renewal')
    assert.equal((await at(40))?.expiresAt, 100 * minute)
    assert.ok(await at(95), 'past the original 60 minutes while in use')
    for (let m = 130; m < 360; m += 50) assert.ok(await at(m), `minute ${m}`)
    assert.equal((await at(359))?.expiresAt, 360 * minute, 'capped at the lifetime')
    assert.equal(await at(361), null)

    _resetAntigravityRelayRoutesForTests()
    const idle = await mintAntigravityRelayRoute({
      containerId: 11,
      userId: 42,
      requestId: REQUEST_ID,
      modelId: 'antigravity-gemini-3.8-flash',
      accountId: 7n,
      budgetCredits: 1_000n,
      relayPort: 18789,
      nowMs: 0,
    })
    assert.equal(
      await resolveAntigravityRelayRoute({
        token: idle.token,
        containerId: 11,
        userId: 42,
        nowMs: 61 * minute,
      }),
      null,
      'an unused route still expires after the idle window',
    )
  })

  test('KV renewal: refreshes the token key, never revives a route the turn end expired', async () => {
    const minute = 60_000
    const store = new Map<string, { value: string; ttlSec: number }>()
    let beforeTokenRead: (() => Promise<void>) | null = null
    configureAntigravityRelayKv({
      get: async (k) => {
        const hit = store.get(k)?.value ?? null
        if (beforeTokenRead && !k.includes(':req:')) {
          const hook = beforeTokenRead
          beforeTokenRead = null
          await hook()
        }
        return hit
      },
      set: async (k, value, ttlSec) => {
        store.set(k, { value, ttlSec })
      },
      del: async (k) => {
        store.delete(k)
      },
    })
    const { token } = await mintAntigravityRelayRoute({
      containerId: 11,
      userId: 42,
      requestId: REQUEST_ID,
      modelId: 'antigravity-gemini-3.8-flash',
      accountId: 7n,
      budgetCredits: 1_000n,
      relayPort: 18789,
      nowMs: 0,
    })
    const tokenEntry = () => [...store.entries()].find(([k]) => !k.includes(':req:'))?.[1]
    const requestEntry = () => [...store.entries()].find(([k]) => k.includes(':req:'))?.[1]
    assert.equal(tokenEntry()?.ttlSec, 3600)
    assert.equal(requestEntry()?.ttlSec, 6 * 3600, 'request key outlives every renewal')

    const renewed = await resolveAntigravityRelayRoute({
      token,
      containerId: 11,
      userId: 42,
      nowMs: 45 * minute,
    })
    assert.equal(renewed?.expiresAt, 105 * minute)
    assert.equal(tokenEntry()?.ttlSec, 3600)
    assert.equal(JSON.parse(tokenEntry()!.value).expiresAt, 105 * minute)

    const [staleKey, staleEntry] = [...store.entries()].find(([k]) => !k.includes(':req:'))!
    const staleRow = staleEntry.value
    // The turn ends while a call that read the route is about to renew it.
    beforeTokenRead = () => expireAntigravityRelayRouteForRequest(REQUEST_ID)
    assert.equal(
      await resolveAntigravityRelayRoute({
        token,
        containerId: 11,
        userId: 42,
        nowMs: 80 * minute,
      }),
      null,
    )
    assert.equal(tokenEntry(), undefined, 'the racing renewal did not leave the route behind')

    // Codex r1 P1: a second call that lands while a racing renewal has the
    // token key written back must still be refused.
    const raw = JSON.stringify({ ...JSON.parse(staleRow), expiresAt: 200 * minute })
    store.set(staleKey, { value: raw, ttlSec: 3600 })
    assert.equal(
      await resolveAntigravityRelayRoute({
        token,
        containerId: 11,
        userId: 42,
        nowMs: 82 * minute,
      }),
      null,
      'a call during the renewal window is not served after the turn ended',
    )
    assert.equal(store.has(staleKey), false)
    assert.equal(
      await resolveAntigravityRelayRoute({
        token,
        containerId: 11,
        userId: 42,
        nowMs: 81 * minute,
      }),
      null,
    )
  })

  test('binds container, user, account and budget; rejects other containers', async () => {
    const token = await mintRoute('antigravity-gpt-oss-120b', 77n)
    const route = await resolveAntigravityRelayRoute({ token, containerId: 11, userId: 42 })
    assert.equal(route?.accountId, 7n)
    assert.equal(route?.budgetCredits, 77n)
    assert.equal(route?.modelId, 'antigravity-gpt-oss-120b')
    assert.equal(await resolveAntigravityRelayRoute({ token, containerId: 12, userId: 42 }), null)
    assert.equal(await resolveAntigravityRelayRoute({ token, containerId: 11, userId: 43 }), null)
  })

  test('refuses non-Antigravity models and empty budgets', async () => {
    const base = {
      containerId: 11,
      userId: 42,
      requestId: REQUEST_ID,
      accountId: 7n,
      relayPort: 18789,
    }
    await assert.rejects(
      mintAntigravityRelayRoute({ ...base, modelId: 'glm-5.3-zai', budgetCredits: 5n }),
      /not allowlisted/,
    )
    await assert.rejects(
      mintAntigravityRelayRoute({
        ...base,
        modelId: 'antigravity-gemini-3.8-flash',
        budgetCredits: 0n,
      }),
      /budget/,
    )
  })
})

describe('AntigravityUsageTap', () => {
  test('json mode reads usageMetadata from one response body, also when it outgrows the buffer', () => {
    const tap = new AntigravityUsageTap('json')
    tap.push('{"response":{"candidates":[],')
    tap.push('"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2}}}')
    tap.end()
    assert.deepEqual(tap.usage, { prompt: 5, candidates: 2, thoughts: 0, cached: 0 })
    const big = new AntigravityUsageTap('json')
    big.push(
      `{"response":{"candidates":[{"content":{"parts":[{"text":"${'x'.repeat(17 * 1024 * 1024)}"}]}}],`,
    )
    big.push(
      '"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":3,"cachedContentTokenCount":1}}}',
    )
    big.end()
    assert.deepEqual(big.usage, { prompt: 7, candidates: 3, thoughts: 0, cached: 1 })
  })

  test('keeps the last usageMetadata across chunk boundaries and ignores non-data lines', () => {
    const tap = new AntigravityUsageTap()
    for (const chunk of SSE) tap.push(chunk)
    tap.push(': keepalive\n')
    tap.end()
    assert.deepEqual(tap.usage, { prompt: 11885, candidates: 1, thoughts: 28, cached: 9000 })
  })

  test('an unterminated last event is still read at end', () => {
    const tap = new AntigravityUsageTap()
    tap.push('data: {"response":{"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2}}}')
    tap.end()
    assert.deepEqual(tap.usage, { prompt: 5, candidates: 2, thoughts: 0, cached: 0 })
  })
})

describe('Antigravity pool outcomes (shared OCV5-424 policy)', () => {
  const now = 1_000_000

  test('account-level outcomes map onto the shared pool outcome unchanged', () => {
    const resetAt = new Date(now + 3_600_000)
    assert.deepEqual(toPoolOutcome({ kind: 'success' }, null), { kind: 'success' })
    assert.deepEqual(toPoolOutcome({ kind: 'rate_limited', retryAfterMs: 7_000 }, 'x'), {
      kind: 'rate_limited',
      retryAfterMs: 7_000,
    })
    assert.deepEqual(toPoolOutcome({ kind: 'quota_exhausted', resetAt }, 'x'), {
      kind: 'quota_exhausted',
      resetAt,
    })
    assert.deepEqual(toPoolOutcome({ kind: 'auth_invalid' }, 'antigravity_http_401'), {
      kind: 'auth_invalid',
      detail: 'antigravity_http_401',
    })
    assert.deepEqual(toPoolOutcome({ kind: 'upstream_error' }, 'antigravity_http_502'), {
      kind: 'upstream_error',
      detail: 'antigravity_http_502',
    })
    assert.deepEqual(toPoolOutcome({ kind: 'client_error' }, null), { kind: 'client_error', detail: null })
    assert.deepEqual(toPoolOutcome({ kind: 'network' }, null), { kind: 'network', detail: null })
  })

  test('classification and Retry-After parsing', () => {
    assert.deepEqual(classifyAntigravityUpstream(200, {}, now), { kind: 'success' })
    assert.deepEqual(classifyAntigravityUpstream(429, {}, now), {
      kind: 'rate_limited',
      retryAfterMs: null,
    })
    assert.deepEqual(classifyAntigravityUpstream(403, {}, now), { kind: 'auth_invalid' })
    assert.deepEqual(classifyAntigravityUpstream(503, {}, now), { kind: 'upstream_error' })
    assert.deepEqual(classifyAntigravityUpstream(400, {}, now), { kind: 'client_error' })
    assert.equal(parseRetryAfterMs('7', now), 7_000)
    assert.equal(parseRetryAfterMs(new Date(now + 9_000).toUTCString(), now) !== null, true)
    assert.equal(parseRetryAfterMs('soon', now), null)
  })
})

describe('Antigravity settlement math', () => {
  const pricing = {
    model_id: 'antigravity-gemini-3.8-flash',
    display_name: 'Gemini 3.8 Flash (Antigravity)',
    input_per_mtok: 120n,
    output_per_mtok: 150n,
    cache_read_per_mtok: 5n,
    cache_write_per_mtok: 0n,
    multiplier: '1.000',
    enabled: true,
  } as unknown as ModelPricing
  const totals: AntigravityUsageTotals = {
    promptTokens: 12_008n,
    candidatesTokens: 4n,
    thoughtsTokens: 28n,
    cachedTokens: 9_000n,
    calls: 2,
  }

  test('cached tokens come out of prompt; thoughts bill as output', () => {
    assert.deepEqual(mapAntigravityUsage(totals), {
      input_tokens: 3_008n,
      output_tokens: 32n,
      cache_read_tokens: 9_000n,
      cache_write_tokens: 0n,
    })
  })

  test('only a successful turn with output is charged', () => {
    const ok = planAntigravitySettle({ engineStatus: 'success', totals, pricing })
    assert.ok(ok.costCredits > 0n)
    assert.equal(ok.settleStatus, 'success')
    const failed = planAntigravitySettle({
      engineStatus: 'error',
      totals,
      pricing,
      terminalCode: 'ENGINE_ERROR',
    })
    assert.equal(failed.costCredits, 0n)
    assert.match(failed.snapshotJson, /antigravity_engine_not_success/)
    const silent = planAntigravitySettle({
      engineStatus: 'success',
      totals: { ...totals, candidatesTokens: 0n, thoughtsTokens: 0n },
      pricing,
    })
    assert.equal(silent.costCredits, 0n)
    assert.match(silent.snapshotJson, /no_output/)
  })
})


describe('Google retirement banners are errors, never successful paid answers (OCV5-515)', () => {
  const notice = 'Claude Sonnet 4.6 is no longer available. Please switch to Claude Sonnet 5.5.'
  const event = (text: string, complete = false) => `data: ${JSON.stringify({ response: {
    candidates: [{ content: { parts: [{ text }] }, ...(complete ? { finishReason: 'STOP' } : {}) }],
    ...(complete ? { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 } } : {}),
  } })}\n\n`

  test('a banner split between SSE events/chunks becomes 410 before any answer is forwarded', async () => {
    const token = await mintRoute()
    const wire = event(notice.slice(0, 21)) + event(notice.slice(21))
    const result = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-low') },
      { status: 200, body: [wire.slice(0, 17), wire.slice(17, 99), wire.slice(99)] },
    )
    assert.equal(result.status, 410)
    assert.match(result.text, /ANTIGRAVITY_MODEL_RETIRED/)
    assert.ok(!result.text.includes('Please switch'))
    assert.equal(result.captured.usage[0]?.statusCode, 410)
    assert.ok(!result.captured.outcomes.some((x) => x.outcome.kind === 'success'))
  })

  test('a normal completed answer quoting exactly the banner remains successful', async () => {
    const token = await mintRoute()
    const wire = event(notice, true)
    const result = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-low') }, { status: 200, body: [wire] },
    )
    assert.equal(result.status, 200)
    assert.equal(result.text, wire)
    assert.equal(result.captured.usage[0]?.statusCode, 200)
  })

  test('JSON retirement banners are errors too; title usage cannot make the turn billable', async () => {
    const token = await mintRoute()
    const body = JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: notice }] } }] } })
    const result = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:generateContent`,
      { body: generateBody('gemini-3.5-flash-lite', 'web_search') }, { status: 200, body: [body] },
    )
    assert.equal(result.status, 410)
    const plan = planAntigravitySettle({ engineStatus: 'success',
      totals: { promptTokens: 1000n, candidatesTokens: 50n, thoughtsTokens: 0n, cachedTokens: 0n, calls: 2, retired: true },
      pricing: { input_per_mtok: 100n, output_per_mtok: 500n, cache_read_per_mtok: 5n, cache_write_per_mtok: 0n, multiplier: '2' } as ModelPricing,
    })
    assert.equal(plan.costCredits, 0n)
    assert.equal(plan.settleStatus, 'error')
    assert.equal(JSON.parse(plan.snapshotJson).antigravity_terminal_code, 'ANTIGRAVITY_MODEL_RETIRED')
  })
})


function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

async function deadline<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), 3000) }),
    ])
  } finally { clearTimeout(timer) }
}

describe('P1 real HTTP transport (no Google traffic)', () => {
  test('disconnect during delayed identity lookup settles the handler with upstream=0', async () => {
    const token = await mintRoute()
    const entered = deferred()
    const release = deferred()
    const finished = deferred()
    let incoming!: IncomingMessage
    let upstreamCalls = 0
    let handlerError: unknown
    const realRepo = repo()
    const handler = makeAntigravityRelayHandler({
      identityRepo: {
        async findActiveByHostAndBoundIp(host, ip) {
          entered.resolve()
          await release.promise
          return realRepo.findActiveByHostAndBoundIp(host, ip)
        },
      },
      clientSecret: 'test-secret',
      freshToken: async () => { assert.fail('disconnected body cannot fetch credentials') },
      requestFn: (async () => { upstreamCalls++; assert.fail('cannot forward disconnected body') }) as never,
    })
    const server = createServer((req, res) => {
      incoming = req
      void handler(req, res, CTX).catch((err) => { handlerError = err }).finally(() => finished.resolve())
    })
    const port = await listen(server)
    const client = httpRequest({
      hostname: '127.0.0.1', port, method: 'POST',
      path: `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-length': 1000 },
    })
    client.on('error', () => {}) // intentional client cancellation
    try {
      client.write('{')
      await deadline(entered.promise, 'identity lookup not reached')
      const closed = new Promise<void>((resolve) => incoming.once('close', resolve))
      client.destroy()
      await deadline(closed, 'server did not observe client disconnect')
      assert.ok(incoming.destroyed || incoming.aborted)
      release.resolve()
      await deadline(finished.promise, 'handler hung after delayed identity completed')
      assert.equal(handlerError, undefined)
      assert.equal(upstreamCalls, 0)
      assert.equal(_antigravityInflightForTests().has(token), false)
      console.log('P1 delayed-auth disconnect: handler=settled upstream=0')
    } finally {
      release.resolve()
      client.destroy()
      server.closeAllConnections()
      await close(server)
    }
  })

  for (const twoHops of [false, true]) {
    test(`32MiB+1 receives 413 before upload EOF, then small request succeeds (${twoHops ? 'two hops' : 'egress'})`, async () => {
      const token = await mintRoute()
      let upstreamCalls = 0
      const handler = makeAntigravityRelayHandler({
        identityRepo: repo(), clientSecret: 'test-secret',
        freshToken: async () => Buffer.from(FULL_TOKEN),
        meteredCost: async () => 0n, estimateCost: () => 0n,
        recordUsage: async () => {}, reportOutcome: async () => {}, reportModelOutcome: async () => {},
        requestFn: (async () => {
          upstreamCalls++
          return { statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: Readable.from(SSE.map((chunk) => Buffer.from(chunk))) }
        }) as never,
      })
      const errors: unknown[] = []
      const egress = createServer((req, res) => { void handler(req, res, CTX).catch((err) => errors.push(err)) })
      const egressPort = await listen(egress)
      const local = createServer((req, res) => {
        void handleV5AntigravityRelayLocal(req, res, {
          masterBaseUrl: `http://127.0.0.1:${egressPort}`, containerToken: CONTAINER_TOKEN,
        }).catch((err) => errors.push(err))
      })
      const port = twoHops ? await listen(local) : egressPort
      const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
      let client: ReturnType<typeof httpRequest> | undefined
      try {
        const result = new Promise<{ status: number; connection: string | undefined; text: string }>((resolve, reject) => {
          client = httpRequest({
            hostname: '127.0.0.1', port, path, method: 'POST',
            headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
          }, (res) => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', (chunk) => { text += chunk })
            res.on('error', reject)
            res.on('end', () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, text }))
          })
          client.on('error', reject)
        })
        // Keep the chunked upload OPEN after the cap: rejecting must not wait for drain/end.
        const chunk = Buffer.alloc(64 * 1024, 'x')
        for (let i = 0; i < 512; i++) {
          if (!client!.write(chunk)) await deadline(once(client!, 'drain').then(() => {}), 'upload stalled')
        }
        client!.write('x')
        const oversized = await deadline(result, '413 not delivered before upload end')
        assert.equal(oversized.status, 413)
        assert.equal(oversized.connection, 'close')
        assert.equal(JSON.parse(oversized.text).error.code, 'BODY_TOO_LARGE')
        assert.equal(upstreamCalls, 0)
        client!.destroy()
        const small = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST', headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
          body: generateBody('gemini-3.8-flash-low'),
        })
        assert.equal(small.status, 200)
        assert.equal(await small.text(), SSE.join(''))
        assert.equal(upstreamCalls, 1)
        assert.deepEqual(errors, [])
        console.log(`P1 ${twoHops ? 'two-hop' : 'egress'}: bytes=33554433 status=413 connection=close upstream=0; small=200 upstream=1`)
      } finally {
        client?.destroy()
        local.closeAllConnections()
        if (twoHops) await close(local)
        egress.closeAllConnections()
        await close(egress)
      }
    })
  }
})


test('INC-20261112-AGY-ROUTE-LIFETIME: authority outage is 503 and never invokes upstream', async () => {
  const token = await mintRoute()
  const res = await relay(`${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:loadCodeAssist`,
    { body: '{}' }, { status: 200, body: ['{}'] },
    { resolveRoute: async () => { throw new Error('PG unavailable') } })
  assert.equal(res.status, 503)
  assert.match(res.text, /ANTIGRAVITY_AUTHORITY_UNAVAILABLE/)
  assert.equal(res.captured.calls, 0)
})


test('INC-20261112-AGY-ROUTE-LIFETIME: actual resolver keeps an authorized turn beyond the old ceiling', async () => {
  _resetAntigravityRelayRoutesForTests()
  // Optional only so this exact regression can execute on the unfixed parent.
  // The HTTP+PG+Redis integration suite proves the real authorization source.
  routeContext.configureAntigravityRelayAuthority?.(async () => 'active')
  try {
    const minted = await mintAntigravityRelayRoute({ containerId: 11, userId: 42,
      requestId: REQUEST_ID, modelId: 'antigravity-gemini-3.8-flash', accountId: 7n,
      budgetCredits: 1000n, relayPort: 18789, nowMs: 0 })
    for (let minute = 31; minute <= 496; minute += 31) {
      assert.ok(await resolveAntigravityRelayRoute({ token: minted.token, containerId: 11,
        userId: 42, nowMs: minute * 60_000 }), `active route must survive ${minute} minutes`)
    }
  } finally { _resetAntigravityRelayRoutesForTests() }
})

describe('Orchestrator Carbon relay worker allowlist and directory eligibility (OCV5-783)', () => {
  test('antigravity-orchestrator-carbon route forwards planner + gemini-flash-worker-agy + aux while isolating other routes', async () => {
    const orchToken = await mintRoute('antigravity-orchestrator-carbon')
    for (const upstreamModel of [
      'gemini-pro-orchestrator',
      'gemini-flash-worker-agy',
      'gemini-4-carbon-high',
      'gemini-4-neon-high',
      'gemini-3.5-flash-lite',
    ]) {
      const { status, captured } = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${orchToken}/v1internal:streamGenerateContent?alt=sse`,
        { body: generateBody(upstreamModel) },
        { status: 200, body: SSE },
        { totalsCost: () => 0n },
      )
      assert.equal(status, 200, `expected 200 for ${upstreamModel} on orchestrator route`)
      assert.equal(captured.usage[0]?.upstreamModel, upstreamModel)
      assert.equal(captured.usage[0]?.routeModelId, 'antigravity-orchestrator-carbon')
    }

    for (const forbidden of ['gemini-pro-orchestrator-neon', 'claude-opus-5-5-high']) {
      const forbiddenOnOrch = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${orchToken}/v1internal:streamGenerateContent?alt=sse`,
        { body: generateBody(forbidden) },
        { status: 200, body: SSE },
      )
      assert.equal(forbiddenOnOrch.status, 403, `expected 403 for ${forbidden} on orchestrator-carbon route`)
      assert.match(forbiddenOnOrch.text, /ANTIGRAVITY_MODEL_NOT_ALLOWED/)
    }

    const carbonToken = await mintRoute('antigravity-gemini-4-carbon')
    const workerOnCarbon = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${carbonToken}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-flash-worker-agy') },
      { status: 200, body: SSE },
    )
    assert.equal(workerOnCarbon.status, 403)
    assert.match(workerOnCarbon.text, /ANTIGRAVITY_MODEL_NOT_ALLOWED/)
  })

  test('antigravityAccountSupportsModel checks directory gemini-pro-orchestrator without requiring internal worker alias', () => {
    const now = Date.parse('2026-11-17T15:00:00Z')
    const ultraDirectory = {
      'gemini-pro-orchestrator': { remainingFraction: 0.87, resetTime: '2026-11-17T16:06:05Z' },
    }
    assert.equal(antigravityAccountSupportsModel(ultraDirectory, 'antigravity-orchestrator-carbon', now), true)
    assert.equal(antigravityAccountSupportsModel({}, 'antigravity-orchestrator-carbon', now), false)
    assert.equal(antigravityAccountSupportsModel(null, 'antigravity-orchestrator-carbon', now), false)
    assert.equal(
      antigravityAccountSupportsModel(
        { 'gemini-pro-orchestrator': { remainingFraction: 0, resetTime: '2026-11-17T16:06:05Z' } },
        'antigravity-orchestrator-carbon',
        now,
      ),
      false,
    )
    assert.equal(
      antigravityAccountSupportsModel(
        { 'gemini-pro-orchestrator': { remainingFraction: 0, resetTime: '2026-11-17T14:00:00Z' } },
        'antigravity-orchestrator-carbon',
        now,
      ),
      true,
    )
  })
})

describe('Gemini 4 Neon & Orchestrator Neon relay allowlist and directory eligibility (OCV5-803)', () => {
  test('antigravity-gemini-4-neon route forwards all four efforts + aux while rejecting worker and orchestrator ids', async () => {
    const neonToken = await mintRoute('antigravity-gemini-4-neon')
    for (const upstreamModel of [
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-3.5-flash-lite',
    ]) {
      const { status, captured } = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${neonToken}/v1internal:streamGenerateContent?alt=sse`,
        { body: generateBody(upstreamModel) },
        { status: 200, body: SSE },
      )
      assert.equal(status, 200, `expected 200 for ${upstreamModel} on gemini-4-neon route`)
      assert.equal(captured.usage[0]?.upstreamModel, upstreamModel)
      assert.equal(captured.usage[0]?.routeModelId, 'antigravity-gemini-4-neon')
    }

    for (const forbidden of ['gemini-flash-worker-agy', 'gemini-pro-orchestrator-neon', 'gemini-4-carbon-high']) {
      const res = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${neonToken}/v1internal:streamGenerateContent?alt=sse`,
        { body: generateBody(forbidden) },
        { status: 200, body: SSE },
      )
      assert.equal(res.status, 403, `expected 403 for ${forbidden} on gemini-4-neon route`)
      assert.match(res.text, /ANTIGRAVITY_MODEL_NOT_ALLOWED/)
    }
  })

  test('antigravity-orchestrator-neon route forwards planner + CLI 1.5.29 subcalls + worker + aux while isolating other orchestrators and unapproved models', async () => {
    const orchNeonToken = await mintRoute('antigravity-orchestrator-neon')
    for (const upstreamModel of [
      'gemini-pro-orchestrator-neon',
      'gemini-flash-worker-agy',
      'gemini-4-neon-high',
      'gemini-3.5-flash-lite',
    ]) {
      const { status, captured } = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${orchNeonToken}/v1internal:streamGenerateContent?alt=sse`,
        { body: generateBody(upstreamModel) },
        { status: 200, body: SSE },
        { totalsCost: () => 0n },
      )
      assert.equal(status, 200, `expected 200 for ${upstreamModel} on orchestrator-neon route`)
      assert.equal(captured.usage[0]?.upstreamModel, upstreamModel)
      assert.equal(captured.usage[0]?.routeModelId, 'antigravity-orchestrator-neon')
    }

    for (const forbidden of ['gemini-pro-orchestrator', 'claude-opus-5-5-high']) {
      const res = await relay(
        `${ANTIGRAVITY_RELAY_PREFIX}/route/${orchNeonToken}/v1internal:streamGenerateContent?alt=sse`,
        { body: generateBody(forbidden) },
        { status: 200, body: SSE },
      )
      assert.equal(res.status, 403, `expected 403 for ${forbidden} on orchestrator-neon route`)
      assert.match(res.text, /ANTIGRAVITY_MODEL_NOT_ALLOWED/)
    }
  })

  test('antigravityAccountSupportsModel checks directory gemini-pro-orchestrator-neon without requiring internal worker alias', () => {
    const now = Date.parse('2026-11-19T02:00:00Z')
    const ultraDirectory = {
      'gemini-pro-orchestrator-neon': { remainingFraction: 0.89, resetTime: '2026-11-19T05:28:33Z' },
    }
    assert.equal(antigravityAccountSupportsModel(ultraDirectory, 'antigravity-orchestrator-neon', now), true)
    assert.equal(antigravityAccountSupportsModel(ultraDirectory, 'antigravity-orchestrator-carbon', now), false)
    assert.equal(antigravityAccountSupportsModel({}, 'antigravity-orchestrator-neon', now), false)
    assert.equal(antigravityAccountSupportsModel(null, 'antigravity-orchestrator-neon', now), false)
    assert.equal(
      antigravityAccountSupportsModel(
        { 'gemini-pro-orchestrator-neon': { remainingFraction: 0, resetTime: '2026-11-19T05:28:33Z' } },
        'antigravity-orchestrator-neon',
        now,
      ),
      false,
    )
    assert.equal(
      antigravityAccountSupportsModel(
        { 'gemini-pro-orchestrator-neon': { remainingFraction: 0, resetTime: '2026-11-19T01:00:00Z' } },
        'antigravity-orchestrator-neon',
        now,
      ),
      true,
    )
  })
})

describe('Antigravity aux/monitoring billing attribution & concurrency slot decoupling (P0-2)', () => {
  const neonPricing = {
    model_id: 'antigravity-gemini-4-neon',
    display_name: 'Gemini 4 Neon (Antigravity)',
    input_per_mtok: 600n,
    output_per_mtok: 3000n,
    cache_read_per_mtok: 15n,
    cache_write_per_mtok: 0n,
    multiplier: '1.000',
    enabled: true,
  } as unknown as ModelPricing

  test('P0-2a / B2 red-green: mixed Neon primary + flash-lite aux (agent_monitoring + web_search) bills aux at light rate (~97% lower than Neon) and never grants free quota from request_type', () => {
    // Primary Neon call: 100k prompt (90k cached -> 10k uncached), 1k output -> 10.35 fen
    // Aux flash-lite calls (5 agent_monitoring + 1 web_search): 10.1M uncached prompt, 6k output
    //   At 20/80/1 fallback rate: (10_100_000*20 + 6_000*80)/1e6 = 202.48 fen
    const mixedTotals: AntigravityUsageTotals = {
      promptTokens: 100_000n,
      candidatesTokens: 1_000n,
      thoughtsTokens: 0n,
      cachedTokens: 90_000n,
      calls: 7,
      aux: {
        promptTokens: 10_100_000n,
        candidatesTokens: 6_000n,
        thoughtsTokens: 0n,
        cachedTokens: 0n,
        calls: 6,
        monitoringCalls: 5,
      },
    }
    // Red baseline: if all rows were collapsed into primary at Neon pricing
    const naivePrimaryOnly: AntigravityUsageTotals = {
      promptTokens: 10_200_000n,
      candidatesTokens: 7_000n,
      thoughtsTokens: 0n,
      cachedTokens: 90_000n,
      calls: 7,
    }
    const naiveCost = antigravityUsageCost(naivePrimaryOnly, neonPricing)
    // ceil((10_110_000*600 + 7_000*3000 + 90_000*15) / 1e6) = ceil(6088.35) = 6089 fen
    assert.equal(naiveCost, 6089n)

    // Green: single-ceiling bucketed settlement = ceil(10.35 + 202.48) = 213 fen (~96.5% savings vs 6089 fen)
    const plan = planAntigravitySettle({
      engineStatus: 'success',
      totals: mixedTotals,
      pricing: neonPricing,
    })
    assert.equal(plan.settleStatus, 'success')
    assert.equal(plan.costCredits, 213n)
    assert.ok(plan.costCredits < naiveCost / 25n)
    // Billable usage_records reflects all real tokens across primary + aux
    assert.deepEqual(plan.usage, {
      input_tokens: 10_110_000n,
      output_tokens: 7_000n,
      cache_read_tokens: 90_000n,
      cache_write_tokens: 0n,
    })
    const snap = JSON.parse(plan.snapshotJson)
    assert.equal(snap.antigravity_calls, 7)
    assert.equal(snap.antigravity_primary.calls, 1)
    assert.equal(snap.antigravity_primary.cost_credits, '11')
    assert.equal(snap.antigravity_aux.calls, 6)
    assert.equal(snap.antigravity_aux.monitoring_calls, 5)
    assert.equal(snap.antigravity_aux.cost_credits, '203')
    assert.equal(snap.antigravity_aux.pricing.source, 'fallback')
    assert.equal(snap.antigravity_aux.pricing.input_per_mtok, String(ANTIGRAVITY_AUX_FALLBACK_RATES.input_per_mtok))
    assert.equal(snap.antigravity_monitoring, undefined)
  })

  test('B2 trust-boundary invariance: same flash-lite model & usage has identical budget reservation and settlement cost for agent_monitoring vs web_search vs empty request_type', async () => {
    const auxPrompt = 500_000n
    const auxOutput = 2_000n
    const makeTotals = (monitoringCalls?: number): AntigravityUsageTotals => ({
      promptTokens: 0n,
      candidatesTokens: 0n,
      thoughtsTokens: 0n,
      cachedTokens: 0n,
      calls: 1,
      aux: {
        promptTokens: auxPrompt,
        candidatesTokens: auxOutput,
        thoughtsTokens: 0n,
        cachedTokens: 0n,
        calls: 1,
        ...(monitoringCalls ? { monitoringCalls } : {}),
      },
    })
    const monPlan = planAntigravitySettle({ engineStatus: 'success', totals: makeTotals(1), pricing: neonPricing })
    const searchPlan = planAntigravitySettle({ engineStatus: 'success', totals: makeTotals(), pricing: neonPricing })
    // ceil((500_000*20 + 2_000*80)/1e6) = ceil(10.16) = 11 fen (vs Neon 306 fen)
    assert.equal(monPlan.costCredits, 11n)
    assert.equal(searchPlan.costCredits, 11n)
    assert.equal(monPlan.costCredits, searchPlan.costCredits)
    assert.deepEqual(monPlan.usage, searchPlan.usage)
    const neonSameTokens = antigravityUsageCost(
      { promptTokens: auxPrompt, candidatesTokens: auxOutput, thoughtsTokens: 0n, cachedTokens: 0n, calls: 1 },
      neonPricing,
    )
    assert.equal(neonSameTokens, 306n)
    assert.ok(monPlan.costCredits < neonSameTokens / 25n)

    // Relay budget precheck & reservation must ALSO be identical for agent_monitoring vs web_search vs omitted requestType.
    const samePadding = 'x'.repeat(200_000)
    const monBody = JSON.stringify({ model: 'gemini-3.5-flash-lite', requestType: 'agent_monitoring', prompt: samePadding })
    const searchBody = JSON.stringify({ model: 'gemini-3.5-flash-lite', requestType: 'web_search', prompt: samePadding })
    const emptyBody = JSON.stringify({ model: 'gemini-3.5-flash-lite', prompt: samePadding })
    // Ensure identical byte lengths so default bodyBytes/4 estimate is directly comparable.
    const maxLen = Math.max(monBody.length, searchBody.length, emptyBody.length)
    const padTo = (raw: string) => `${raw.slice(0, -1)}${' '.repeat(maxLen - raw.length)}}`

    const observedReservations: bigint[] = []
    for (const body of [padTo(monBody), padTo(searchBody), padTo(emptyBody)]) {
      const token = await mintRoute('antigravity-gemini-4-neon', 1_000_000n)
      const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
      let reservedDuringCall = -1n
      const res = await relay(
        path,
        { body },
        { status: 200, body: SSE },
        {
          pricing: { get: (id) => (id === 'antigravity-gemini-4-neon' ? neonPricing : null) },
          meteredCost: async () => 0n,
          estimateCost: undefined,
          requestFn: (async () => {
            reservedDuringCall = _antigravityInflightForTests().get(token)?.reserved ?? -1n
            return {
              statusCode: 200,
              headers: { 'content-type': 'text/event-stream' },
              body: Readable.from([Buffer.from(SSE.join(''))]),
            }
          }) as never,
        },
      )
      assert.equal(res.status, 200)
      assert.ok(reservedDuringCall > 0n, 'aux call must reserve non-zero light-model budget')
      observedReservations.push(reservedDuringCall)
    }
    assert.equal(observedReservations[0], observedReservations[1])
    assert.equal(observedReservations[1], observedReservations[2])
    // Verify aux reservation is strictly much lower than primary Neon reservation for the same payload size.
    const primaryToken = await mintRoute('antigravity-gemini-4-neon', 1_000_000n)
    const primaryBody = padTo(JSON.stringify({ model: 'gemini-4-neon-high', requestType: 'agent', prompt: samePadding }))
    let primaryReserved = -1n
    const primaryRes = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${primaryToken}/v1internal:streamGenerateContent?alt=sse`,
      { body: primaryBody },
      { status: 200, body: SSE },
      {
        pricing: { get: (id) => (id === 'antigravity-gemini-4-neon' ? neonPricing : null) },
        meteredCost: async () => 0n,
        estimateCost: undefined,
        requestFn: (async () => {
          primaryReserved = _antigravityInflightForTests().get(primaryToken)?.reserved ?? -1n
          return {
            statusCode: 200,
            headers: { 'content-type': 'text/event-stream' },
            body: Readable.from([Buffer.from(SSE.join(''))]),
          }
        }) as never,
      },
    )
    assert.equal(primaryRes.status, 200)
    assert.ok(observedReservations[0]! < primaryReserved / 10n)
  })

  test('P0-2a aux pricing resolution: explicit catalog row wins, wildcard stubs are ignored, and aux never exceeds primary', () => {
    const customAux = {
      model_id: 'antigravity-gemini-3.5-flash-lite',
      display_name: 'Flash Lite Catalog',
      input_per_mtok: 10n,
      output_per_mtok: 40n,
      cache_read_per_mtok: 1n,
      cache_write_per_mtok: 0n,
      multiplier: '1.000',
      enabled: true,
    } as unknown as ModelPricing
    const mul2Neon = { ...neonPricing, multiplier: '2.000' } as ModelPricing

    const fromCatalog = resolveAntigravityAuxPricing(mul2Neon, {
      get: (id) => (id === 'antigravity-gemini-3.5-flash-lite' ? customAux : null),
    })
    assert.equal(fromCatalog.source, 'catalog')
    assert.equal(fromCatalog.input_per_mtok, 10n)
    assert.equal(fromCatalog.output_per_mtok, 40n)
    assert.equal(fromCatalog.multiplier, '2.000')

    // Wildcard test stub returning primary pricing for every key must NOT charge aux at Neon rates.
    const fromWildcardStub = resolveAntigravityAuxPricing(neonPricing, { get: () => neonPricing })
    assert.equal(fromWildcardStub.source, 'fallback')
    assert.equal(fromWildcardStub.input_per_mtok, ANTIGRAVITY_AUX_FALLBACK_RATES.input_per_mtok)

    // Ultra-cheap primary caps aux rate so aux never costs more than primary.
    const ultraCheapPrimary = {
      ...neonPricing,
      input_per_mtok: 5n,
      output_per_mtok: 20n,
      cache_read_per_mtok: 0n,
    } as ModelPricing
    const capped = resolveAntigravityAuxPricing(ultraCheapPrimary)
    assert.equal(capped.input_per_mtok, 5n)
    assert.equal(capped.output_per_mtok, 20n)
    assert.equal(capped.cache_read_per_mtok, 0n)
  })

  test('P0-2a classifier & no-output guard: null/empty legacy fallback, hung primary waiver, and 0-output aux waiver', () => {
    assert.equal(isAntigravityAuxUpstreamModel('gemini-3.5-flash-lite'), true)
    assert.equal(isAntigravityAuxUpstreamModel('gemini-4-neon-high'), false)
    assert.equal(isAntigravityAuxUpstreamModel(''), false)
    assert.equal(isAntigravityAuxUpstreamModel(null), false)
    assert.equal(isAntigravityAuxUpstreamModel(undefined), false)

    // Primary produced 0 output tokens; aux output must not make a hung primary turn chargeable.
    const hungPrimary = planAntigravitySettle({
      engineStatus: 'success',
      totals: {
        promptTokens: 50_000n,
        candidatesTokens: 0n,
        thoughtsTokens: 0n,
        cachedTokens: 0n,
        calls: 3,
        aux: {
          promptTokens: 500_500n,
          candidatesTokens: 60n,
          thoughtsTokens: 0n,
          cachedTokens: 0n,
          calls: 2,
          monitoringCalls: 1,
        },
      },
      pricing: neonPricing,
    })
    assert.equal(hungPrimary.costCredits, 0n)
    assert.equal(JSON.parse(hungPrimary.snapshotJson).waived, 'no_output')

    // Aux-only 0-output call (e.g. monitoring call returning 0 output) is still waived by no_output.
    const zeroOutputAux = planAntigravitySettle({
      engineStatus: 'success',
      totals: {
        promptTokens: 0n,
        candidatesTokens: 0n,
        thoughtsTokens: 0n,
        cachedTokens: 0n,
        calls: 1,
        aux: {
          promptTokens: 500_000n,
          candidatesTokens: 0n,
          thoughtsTokens: 0n,
          cachedTokens: 0n,
          calls: 1,
          monitoringCalls: 1,
        },
      },
      pricing: neonPricing,
    })
    assert.equal(zeroOutputAux.costCredits, 0n)
    assert.equal(JSON.parse(zeroOutputAux.snapshotJson).waived, 'no_output')
  })

  test('P0-2a / B2 relay metering: aux traffic meters at light-model rate (no false Neon 402) and still enforces route budget against spoofed agent_monitoring', async () => {
    // Budget 200 fen: 3 flash-lite calls of 1M input + 500 output = 3 * 20.04 = 60.12 -> 61 fen (< 200).
    // Previously at Neon 600/3000 this would have burned 1805 fen and 402'd on call #2!
    const token = await mintRoute('antigravity-gemini-4-neon', 200n)
    const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
    const oneMtokSse = [
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]}}],"usageMetadata":{"promptTokenCount":1000000,"candidatesTokenCount":500,"thoughtsTokenCount":0,"cachedContentTokenCount":0}}}\n\n',
    ]
    const deps: Partial<AntigravityRelayDeps> = {
      pricing: { get: (id) => (id === 'antigravity-gemini-4-neon' ? neonPricing : null) },
      meteredCost: async () => 0n,
      estimateCost: undefined,
    }
    for (let i = 0; i < 3; i++) {
      const res = await relay(
        path,
        { body: generateBody('gemini-3.5-flash-lite', 'agent_monitoring') },
        { status: 200, body: oneMtokSse },
        deps,
      )
      assert.equal(res.status, 200, `aux monitoring call ${i + 1}`)
    }
    const slot = _antigravityInflightForTests().get(token)
    assert.equal(slot?.recorded.promptTokens, 0n)
    assert.equal(slot?.recorded.aux?.calls, 3)
    assert.equal(slot?.recorded.aux?.monitoringCalls, 3)
    assert.equal(slot?.recorded.aux?.promptTokens, 3_000_000n)
    assert.equal(_antigravityAuxInflightForTests().has(token), false)

    // Primary Neon call still passes budget precheck because 61 < 200.
    const primary = await relay(
      path,
      { body: generateBody('gemini-4-neon-high', 'agent') },
      { status: 200, body: SSE },
      deps,
    )
    assert.equal(primary.status, 200)
    assert.equal(primary.captured.calls, 1)

    // B2 negative check: once aux spend reaches budgetCredits, a spoofed agent_monitoring call MUST be 402-blocked!
    const tightToken = await mintRoute('antigravity-gemini-4-neon', 20n)
    const tightPath = `${ANTIGRAVITY_RELAY_PREFIX}/route/${tightToken}/v1internal:streamGenerateContent?alt=sse`
    const first = await relay(
      tightPath,
      { body: generateBody('gemini-3.5-flash-lite', 'agent_monitoring') },
      { status: 200, body: oneMtokSse }, // 20.04 -> 21 fen >= 20 budget
      deps,
    )
    assert.equal(first.status, 200)
    const blocked = await relay(
      tightPath,
      { body: generateBody('gemini-3.5-flash-lite', 'agent_monitoring') },
      { status: 200, body: oneMtokSse },
      deps,
    )
    assert.equal(blocked.status, 402)
    assert.match(blocked.text, /ANTIGRAVITY_BUDGET_EXHAUSTED/)
    assert.equal(blocked.captured.calls, 0)
  })

  test('P0-2b concurrency decoupling: 12 saturated primary slots never 429 aux; spoofed primary agent_monitoring still hits primary 429', async () => {
    const token = await mintRoute('antigravity-gemini-4-neon', 1_000_000n)
    let primaryGateRelease!: () => void
    const primaryGate = new Promise<void>((resolve) => {
      primaryGateRelease = resolve
    })
    let primaryEntered = 0
    let allPrimaryIn!: () => void
    const primaryFull = new Promise<void>((resolve) => {
      allPrimaryIn = resolve
    })
    const handler = makeAntigravityRelayHandler({
      identityRepo: repo(),
      clientSecret: 'GOCSPX-test-secret-not-real-000',
      freshToken: async () => Buffer.from(FULL_TOKEN, 'utf8'),
      reportOutcome: async () => {},
      reportModelOutcome: async () => {},
      recordUsage: async () => {},
      meteredCost: async () => 0n,
      estimateCost: () => 1n,
      requestFn: (async (_url: unknown, opts: { body?: Buffer }) => {
        const parsed = JSON.parse(opts.body?.toString('utf8') ?? '{}') as { model?: string }
        if (parsed.model === 'gemini-4-neon-high') {
          primaryEntered += 1
          if (primaryEntered === ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE) allPrimaryIn()
          await primaryGate
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: Readable.from([Buffer.from(SSE.join(''))]),
        }
      }) as never,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX)
    })
    const port = await listen(server)
    const base = `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${token}`
    const post = (rpcPath: string, body: string) =>
      fetch(`${base}/v1internal:${rpcPath}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
        body,
      }).then(async (r) => ({ status: r.status, text: await r.text() }))
    try {
      const primaries = Array.from({ length: ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE }, () =>
        post('streamGenerateContent?alt=sse', generateBody('gemini-4-neon-high', 'agent')),
      )
      await deadline(primaryFull, `${ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE} primary calls did not saturate route`)
      assert.equal(_antigravityInflightForTests().get(token)?.count, ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE)

      // Next primary call is rejected with 429 ANTIGRAVITY_ROUTE_BUSY.
      const overflowPrimary = await post(
        'streamGenerateContent?alt=sse',
        generateBody('gemini-4-neon-high', 'agent'),
      )
      assert.equal(overflowPrimary.status, 429)
      assert.match(overflowPrimary.text, /ANTIGRAVITY_ROUTE_BUSY/)

      // Spoofed requestType='agent_monitoring' on primary model MUST stay in primary lane and hit 429.
      const spoofedPrimary = await post(
        'streamGenerateContent?alt=sse',
        generateBody('gemini-4-neon-high', 'agent_monitoring'),
      )
      assert.equal(spoofedPrimary.status, 429)
      assert.match(spoofedPrimary.text, /ANTIGRAVITY_ROUTE_BUSY/)

      // Real aux calls (agent_monitoring, checkpoint, web_search) bypass primary cap and return 200!
      const [mon, chk, search] = await Promise.all([
        post('streamGenerateContent?alt=sse', generateBody('gemini-3.5-flash-lite', 'agent_monitoring')),
        post('streamGenerateContent?alt=sse', generateBody('gemini-3.5-flash-lite', 'checkpoint')),
        post('generateContent', generateBody('gemini-3.5-flash-lite', 'web_search')),
      ])
      assert.equal(mon.status, 200)
      assert.equal(chk.status, 200)
      assert.equal(search.status, 200)
      assert.equal(_antigravityInflightForTests().get(token)?.count, ANTIGRAVITY_MAX_INFLIGHT_PER_ROUTE)
      assert.equal(_antigravityAuxInflightForTests().has(token), false)

      primaryGateRelease()
      const settledPrimaries = await Promise.all(primaries)
      assert.ok(settledPrimaries.every((r) => r.status === 200))
      assert.equal(_antigravityInflightForTests().get(token)?.count, 0)
    } finally {
      primaryGateRelease()
      server.closeAllConnections()
      await close(server)
    }
  })

  test('P0-2b aux lane enforces its own cap (ANTIGRAVITY_AUX_MAX_INFLIGHT_PER_ROUTE) without starving primary', async () => {
    const token = await mintRoute('antigravity-gemini-4-neon', 1_000_000n)
    let auxGateRelease!: () => void
    const auxGate = new Promise<void>((resolve) => {
      auxGateRelease = resolve
    })
    let auxEntered = 0
    let allAuxIn!: () => void
    const auxFull = new Promise<void>((resolve) => {
      allAuxIn = resolve
    })
    const handler = makeAntigravityRelayHandler({
      identityRepo: repo(),
      clientSecret: 'GOCSPX-test-secret-not-real-000',
      freshToken: async () => Buffer.from(FULL_TOKEN, 'utf8'),
      reportOutcome: async () => {},
      reportModelOutcome: async () => {},
      recordUsage: async () => {},
      meteredCost: async () => 0n,
      estimateCost: () => 0n,
      requestFn: (async (_url: unknown, opts: { body?: Buffer }) => {
        const parsed = JSON.parse(opts.body?.toString('utf8') ?? '{}') as { model?: string }
        if (parsed.model === 'gemini-3.5-flash-lite') {
          auxEntered += 1
          if (auxEntered === ANTIGRAVITY_AUX_MAX_INFLIGHT_PER_ROUTE) allAuxIn()
          await auxGate
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: Readable.from([Buffer.from(SSE.join(''))]),
        }
      }) as never,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX)
    })
    const port = await listen(server)
    const url = `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
    const post = (body: string) =>
      fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
        body,
      }).then(async (r) => ({ status: r.status, text: await r.text() }))
    try {
      const auxCalls = Array.from({ length: ANTIGRAVITY_AUX_MAX_INFLIGHT_PER_ROUTE }, () =>
        post(generateBody('gemini-3.5-flash-lite', 'agent_monitoring')),
      )
      await deadline(auxFull, 'aux lane did not reach cap')
      assert.equal(
        _antigravityAuxInflightForTests().get(token)?.count,
        ANTIGRAVITY_AUX_MAX_INFLIGHT_PER_ROUTE,
      )
      assert.equal(_antigravityInflightForTests().get(token)?.count, 0)

      // 25th aux call hits independent aux 429 cap.
      const overflowAux = await post(generateBody('gemini-3.5-flash-lite', 'agent_monitoring'))
      assert.equal(overflowAux.status, 429)
      assert.match(overflowAux.text, /ANTIGRAVITY_AUX_ROUTE_BUSY/)

      // Primary model still has all 12 slots free and succeeds immediately!
      const primary = await post(generateBody('gemini-4-neon-high', 'agent'))
      assert.equal(primary.status, 200)

      auxGateRelease()
      const settledAux = await Promise.all(auxCalls)
      assert.ok(settledAux.every((r) => r.status === 200))
      assert.equal(_antigravityAuxInflightForTests().has(token), false)
    } finally {
      auxGateRelease()
      server.closeAllConnections()
      await close(server)
    }
  })

  test('P0-2b aux slot and reservation are always released on auth failure, upstream error, recordUsage failure, and client abort', async () => {
    const token = await mintRoute('antigravity-gemini-4-neon', 1_000_000n)
    const path = `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`

    // 1. Auth token error
    const authFail = await relay(
      path,
      { body: generateBody('gemini-3.5-flash-lite', 'agent_monitoring') },
      { status: 200, body: SSE },
      { freshToken: async () => { throw new Error('oauth unavailable') } },
    )
    assert.equal(authFail.status, 503)
    assert.equal(_antigravityAuxInflightForTests().has(token), false)
    assert.equal(_antigravityInflightForTests().get(token)?.reserved, 0n)

    // 2. Upstream network error
    const netFail = await relay(
      path,
      { body: generateBody('gemini-3.5-flash-lite', 'web_search') },
      { status: 200, body: SSE },
      {
        estimateCost: () => 5n,
        requestFn: (async () => { throw new Error('ECONNRESET') }) as never,
      },
    )
    assert.equal(netFail.status, 503)
    assert.equal(_antigravityAuxInflightForTests().has(token), false)
    assert.equal(_antigravityInflightForTests().get(token)?.reserved, 0n)

    // 3. Upstream stream error mid-response
    let recordAttempts = 0
    let doneResolve!: () => void
    const donePromise = new Promise<void>((r) => { doneResolve = r })
    const handler = makeAntigravityRelayHandler({
      identityRepo: repo(),
      clientSecret: 'GOCSPX-test-secret-not-real-000',
      freshToken: async () => Buffer.from(FULL_TOKEN, 'utf8'),
      reportOutcome: async () => {},
      reportModelOutcome: async () => {},
      recordUsage: async () => {
        recordAttempts += 1
        throw new Error('db down')
      },
      meteredCost: async () => 0n,
      estimateCost: () => 3n,
      requestFn: (async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: Readable.from([Buffer.from(SSE.join(''))]),
      })) as never,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX).finally(doneResolve)
    })
    const port = await listen(server)
    try {
      await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
        body: generateBody('gemini-3.5-flash-lite', 'checkpoint'),
      }).then((r) => r.text()).catch(() => {})
      await deadline(donePromise, 'recordUsage failure handler did not finish')
      assert.equal(recordAttempts, 3)
      assert.equal(_antigravityAuxInflightForTests().has(token), false)
      assert.equal(_antigravityInflightForTests().get(token)?.count, 0)
      assert.equal(_antigravityInflightForTests().get(token)?.reserved, 0n)
    } finally {
      server.closeAllConnections()
      await close(server)
    }
  })

  test('OCV5-1123: resolveDispatcher acceptLanguage injects accept-language into upstream headers', async () => {
    const token = await mintRoute()
    const res = await relay(
      `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
      { body: generateBody('gemini-3.8-flash-high') },
      { status: 200, body: SSE },
      {
        resolveDispatcher: async () => ({
          dispatcher: {} as never,
          acceptLanguage: 'de-DE,de;q=0.9,en;q=0.8',
        }),
      },
    )
    assert.equal(res.status, 200)
    assert.equal(res.captured.headers?.['accept-language'], 'de-DE,de;q=0.9,en;q=0.8')
  })

  test('live streamGenerateContent relay traffic slides turn_dispatches.lease_until with throttling, transient-error retry, and fail-closed expiry', async () => {
    const token = await mintRoute('antigravity-gemini-4-neon')
    let clockMs = Date.parse('2026-12-12T02:04:00.000Z')
    let leaseUntilMs = Date.parse('2026-12-12T02:04:53.978Z')
    let failOnce = false
    const touches: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        touches.push({ sql, params })
        if (failOnce) {
          failOnce = false
          throw new Error('pg_busy')
        }
        const ttl = Number(params[3] ?? 0)
        leaseUntilMs = Math.max(leaseUntilMs, clockMs + ttl)
        return { rows: [], rowCount: 1 }
      },
    }
    const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = []
    const handler = makeAntigravityRelayHandler({
      identityRepo: repo(),
      pool: pool as never,
      now: () => clockMs,
      dispatchLeaseTouchMinIntervalMs: 15_000,
      logger: {
        info: () => {},
        warn: (msg, fields) => warnings.push({ msg, fields }),
      },
      clientSecret: 'GOCSPX-test-secret-not-real-000',
      freshToken: async () => Buffer.from(FULL_TOKEN, 'utf8'),
      reportOutcome: async () => {},
      reportModelOutcome: async () => {},
      recordUsage: async () => {},
      meteredCost: async () => 0n,
      estimateCost: () => 0n,
      requestFn: (async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: Readable.from([Buffer.from(SSE.join(''))]),
      })) as never,
    })
    const server = createServer((req, res) => void handler(req, res, CTX))
    const port = await listen(server)
    const callStream = async () => {
      const r = await fetch(
        `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
          body: generateBody('gemini-4-neon-xhigh'),
        },
      )
      return { status: r.status, text: await r.text() }
    }
    try {
      // 1) First live streamGenerateContent slides lease_until past 02:04:53Z -> +180s.
      const first = await callStream()
      assert.equal(first.status, 200)
      assert.equal(touches.length, 1)
      assert.deepEqual(touches[0]!.params, [REQUEST_ID, '42', 11, DISPATCH_ROUTE_RENEW_LEASE_TTL_MS])
      assert.equal(leaseUntilMs, clockMs + DISPATCH_ROUTE_RENEW_LEASE_TTL_MS)

      // 2) Rapid burst within 15s throttle window does not amplify PG UPDATEs.
      clockMs += 5_000
      const burst = await callStream()
      assert.equal(burst.status, 200)
      assert.equal(touches.length, 1, 'calls inside throttle interval skip duplicate PG touch')

      // 3) After throttle interval, transient PG error logs warning, does NOT fail 200 OK,
      //    and does NOT poison the throttle so the immediate next call retries and succeeds.
      clockMs += 15_000
      failOnce = true
      const duringErr = await callStream()
      assert.equal(duringErr.status, 200)
      assert.equal(touches.length, 2)
      assert.equal(warnings.length, 1)
      assert.equal(warnings[0]!.msg, 'antigravity_relay_dispatch_lease_renew_failed')

      clockMs += 1_000
      const retryAfterErr = await callStream()
      assert.equal(retryAfterErr.status, 200)
      assert.equal(touches.length, 3, 'failed touch must not poison throttle window')
      assert.equal(leaseUntilMs, clockMs + DISPATCH_ROUTE_RENEW_LEASE_TTL_MS)

      // 4) Expired/revoked route returns 404 and never touches turn_dispatches.
      await expireAntigravityRelayRoute(token)
      clockMs += 20_000
      const expired = await callStream()
      assert.equal(expired.status, 404)
      assert.equal(touches.length, 3, 'revoked route must not touch turn_dispatches')
    } finally {
      await close(server)
    }
  })

  test('createAntigravityRouteRuntime wires pool into relayHandler for dispatch lease renewal', async () => {
    const token = await mintRoute('antigravity-gemini-4-neon')
    let touched = 0
    const pool = {
      async query(sql: string) {
        if (sql.includes('UPDATE turn_dispatches') && sql.includes('billing_request_id = $1')) {
          touched += 1
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      },
    }
    const runtime = createAntigravityRouteRuntime({
      identityRepo: repo(),
      pool: pool as never,
      relayPort: 18789,
      clientSecret: '',
      readBalance: async () => 1_000n,
      rootLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } as never,
      pricing: { get: () => null } as never,
    })
    const server = createServer((req, res) => void runtime.relayHandler(req, res, CTX))
    const port = await listen(server)
    try {
      // clientSecret is empty so handler returns 503 after route verification + lease touch,
      // proving createAntigravityRouteRuntime wired `pool` into makeAntigravityRelayHandler.
      const r = await fetch(
        `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
          body: generateBody('gemini-4-neon-xhigh'),
        },
      )
      assert.equal(r.status, 503)
      assert.equal(touched, 1)
    } finally {
      await close(server)
    }
  })
})

describe('Antigravity explicit quota handoff', () => {
  const refusal = JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ reason: 'QUOTA_EXHAUSTED' }] } })
  const contents = [{ role: 'user', parts: [{ text: 'message' }] }]
  const payload = { ...JSON.parse(generateBody('gemini-3.8-flash-high')), request: { contents } }
  const routePath = (token: string) => `${ANTIGRAVITY_RELAY_PREFIX}/route/${token}/v1internal:streamGenerateContent?alt=sse`
  const fixture = async (opts: {
    noProject?: boolean; revoked?: boolean; secondRefusal?: boolean; noSpare?: boolean; third?: boolean
  } = {}) => {
    const token = await mintRoute()
    const calls: Array<{ id: string; project: string; data: unknown; lang: string }> = []
    const tokens: Buffer[] = []
    const picks: string[] = []
    const projects: string[] = []
    const dep: Partial<AntigravityRelayDeps> = {
      pickReplacement: async args => {
        if (!args?.reserveToken || !args.handoff || args.modelId !== 'antigravity-gemini-3.8-flash' ||
            args.userId !== 42n || !await args.skip?.(7n)) throw new Error('invalid handoff')
        picks.push(args.reserveToken)
        if (opts.noSpare) return null
        const { acquireInflight } = await import('../account-pool/policy/affinity.js')
        const id = opts.third && await args.skip?.(8n) ? 9n : 8n
        if (await args.skip?.(id)) throw new Error('invalid replacement')
        acquireInflight('antigravity', String(id), args.reserveToken)
        return { accountId: id, email: 'fixture@example.invalid' }
      },
      modelCoolingUntil: async () => null,
      freshToken: async id => {
        const value = Buffer.from('fixture-' + id)
        tokens.push(value)
        return value
      },
      resolveDispatcher: async id => ({ dispatcher: { id: String(id) } as never, acceptLanguage: 'lang-' + id }),
      requestFn: (async (url: string, init: {
        headers: Record<string, string>; dispatcher: { id: string }; body: string | Buffer
      }) => {
        const id = init.dispatcher.id
        assert.equal(init.headers.authorization, 'Bearer fixture-' + id)
        if (url.endsWith(':loadCodeAssist')) {
          projects.push(id)
          assert.equal(init.headers['accept-language'], 'lang-' + id)
          if (opts.revoked) await expireAntigravityRelayRoute(token)
          const meta = opts.noProject ? {} : { cloudaicompanionProject: { id: id === '8' ? 'p-2' : 'p-3' } }
          return { statusCode: 200, headers: {}, body: { text: async () => JSON.stringify(meta) } }
        }
        const data = JSON.parse(init.body.toString())
        calls.push({ id, project: data.project, data, lang: init.headers['accept-language'] })
        const reject = id === '7' || opts.secondRefusal || (opts.third && calls.length === 3)
        return {
          statusCode: reject ? 429 : 200,
          headers: { 'content-type': reject ? 'application/json' : 'text/event-stream' },
          body: Readable.from((reject ? [refusal] : SSE).map(v => Buffer.from(v))),
        }
      }) as never,
    }
    return {
      token, calls, picks, tokens, projects,
      send: (wire = payload) => relay(routePath(token), { body: JSON.stringify(wire) }, { status: 503, body: [] }, dep),
    }
  }

  test('same model and turn, switch project, grant and egress once; subsequent call follows B with one metered stream', async () => {
    const f = await fixture()
    const result = await f.send()
    assert.equal(result.status, 200)
    assert.equal(result.text, SSE.join(''))
    assert.deepEqual(result.captured.outcomes.map(o => [o.accountId, o.outcome.kind]), [[7n, 'quota_exhausted'], [8n, 'success']])
    assert.deepEqual(result.captured.usage.map(u => [u.accountId, u.requestId, u.promptTokens]), [[8n, REQUEST_ID, 11885]])
    assert.equal((await f.send()).status, 200)
    assert.deepEqual(f.calls.map(c => [c.id, c.project, c.lang]), [['7', 'p-1', 'lang-7'], ['8', 'p-2', 'lang-8'], ['8', 'p-2', 'lang-8']])
    assert.deepEqual(f.calls[1].data, { ...payload, project: 'p-2' })
    assert.deepEqual(f.projects, ['8'])
    assert.equal(new Set(f.picks).size, 2)
    assert.ok(f.tokens.every(buf => buf.every(b => !b)))
    const { inflightCount } = await import('../account-pool/policy/affinity.js')
    assert.equal(inflightCount('antigravity', '8'), 0)
    assert.equal(_antigravityInflightForTests().get(f.token)?.count, 0)
  })

  test('only a request-level trajectory UUID can be rebuilt, scoped to the new project', async () => {
    for (const field of ['sessionId', 'session_id']) {
      const f = await fixture()
      const original = '10000000-1234-4abc-898b-340024015023'
      const wire = { ...payload, request: { contents, [field]: original } }
      assert.equal((await f.send(wire)).status, 200)
      assert.equal((await f.send(wire)).status, 200)
      const ids = f.calls.map(c => (c.data as typeof wire).request[field])
      assert.equal(ids[0], original)
      assert.notEqual(ids[1], original)
      assert.match(ids[1], /^[a-f0-9-]{36}$/)
      assert.equal(ids[2], ids[1])
    }
  })

  test('another request later in the same turn has its own budget of one handoff', async () => {
    const f = await fixture({ third: true })
    assert.equal((await f.send()).status, 200)
    const result = await f.send()
    assert.equal(result.status, 200)
    assert.deepEqual(f.calls.map(c => c.id), ['7', '8', '8', '9'])
    assert.deepEqual(f.projects, ['8', '9'])
    assert.deepEqual(result.captured.usage.map(u => u.accountId), [9n])
    const { inflightCount } = await import('../account-pool/policy/affinity.js')
    for (const id of ['8', '9']) assert.equal(inflightCount('antigravity', id), 0)
  })

  test('expired authority, missing fresh project or no alternate leaves original rejection intact and releases leases', async () => {
    for (const opts of [{ noProject: true }, { revoked: true }, { noSpare: true }]) {
      const f = await fixture(opts)
      const result = await f.send()
      assert.equal(result.status, 429)
      assert.equal(result.text, refusal)
      assert.equal(f.calls.length, 1)
      assert.equal(f.picks.length, 1)
      assert.ok(f.tokens.every(buf => buf.every(b => !b)))
      const { inflightCount } = await import('../account-pool/policy/affinity.js')
      assert.equal(inflightCount('antigravity', '8'), 0)
    }
  })

  test('second quota stops at B with no third send or double usage', async () => {
    const f = await fixture({ secondRefusal: true })
    const result = await f.send()
    assert.equal(result.status, 429)
    assert.equal(f.calls.length, 2)
    assert.equal(f.picks.length, 1)
    assert.deepEqual(result.captured.usage.map(u => u.accountId), [8n])
    assert.deepEqual(result.captured.outcomes.map(o => [o.accountId, o.outcome.kind]), [[7n, 'quota_exhausted'], [8n, 'quota_exhausted']])
  })

  test('ordinary burst limiting, stateful bodies, or already streamed errors never select a spare', async () => {
    for (const [status, reply, extra] of [
      [429, '{"error":{"status":"RESOURCE_EXHAUSTED"}}', {}],
      [429, JSON.stringify({ ...JSON.parse(refusal), usageMetadata: { promptTokenCount: 1 } }), {}],
      [429, refusal, { sessionId: 'account-scoped-opaque-handle' }],
      [429, refusal, { sessionId: '10000000-1234-4abc-898b-340024015023', cachedContent: 'p-1/hidden' }],
      [429, refusal, { cachedContent: 'projects/p-1/cachedContents/1' }],
      [429, refusal, { contents: [{ parts: [{ fileData: { fileUri: 'gs://p-1/file' } }] }] }],
      [200, 'data: ' + refusal + '\n\n', {}],
    ] as const) {
      const token = await mintRoute()
      let picks = 0
      const result = await relay(routePath(token),
        { body: JSON.stringify({ ...payload, request: { contents, ...extra } }) },
        { status, headers: { 'content-type': 'application/json' }, body: [reply] },
        { pickReplacement: async () => { picks++; return null } })
      assert.equal(result.status, status)
      assert.equal(result.text, reply)
      assert.equal(picks, 0)
    }
  })
})
