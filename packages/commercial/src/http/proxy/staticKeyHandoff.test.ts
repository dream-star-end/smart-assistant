import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test } from 'node:test'
import { getStaticProvider } from '@openclaude/protocol'
import { selectApiKey } from '../../account-pool/apiKeyPool.js'
import { encrypt } from '../../crypto/aead.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import { rootLogger } from '../../logging/logger.js'
import { scopedApiKeyPoolWiring } from './apiKeyPoolWiring.js'
import { runUpstreamRoundTrip, type RoundTripCtx } from './core.js'
import { pickUpstream, type PickUpstreamDeps } from './upstream.js'

const log = rootLogger.child({ subsys: 'staticKeyHandoff.test' })
const quota = () => new Response('{"error":{"type":"GoUsageLimitError"}}', { status: 429 })
const ok = () => new Response(
  'event: message_start\ndata: {"message":{"usage":{"input_tokens":8,"output_tokens":0}}}\n\n' +
  'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } },
)
type Service = 'claude' | 'opencodego' | 'moonshot' | 'minimax' | 'deepseek'
const models = { claude: 'claude-sonnet-4-6', opencodego: 'deepseek-v4.1-flash', moonshot: 'kimi-k3', minimax: 'MiniMax-M4', deepseek: 'deepseek-flash' }
async function run(service: Service, opts: {
  first?: () => Response
  second?: () => Response
  invalid?: 'same-id' | 'same-key' | 'wrong-provider' | 'missing' | 'abort' | 'error'
  dependent?: boolean
  model?: string
  declared?: boolean
} = {}) {
  const model = opts.model ?? models[service]
  const body = { model, max_tokens: 128, messages: [{ role: 'user', content: 'hello' }],
    ...(opts.dependent ? { system: [{ type: 'input_file', file_id: 'prior' }] } : {}), metadata: { session_id: 'session-7' } }
  const req = Object.assign(new EventEmitter(), { headers: { 'content-type': 'application/json' }, complete: true })
  const res = Object.assign(new EventEmitter(), {
    headersSent: false, statusCode: 0, setHeader() {}, write() { return true }, end() {},
    writeHead(status: number) { this.statusCode = status; this.headersSent = true },
  })
  const keys: string[] = []
  const reports: string[] = []
  const final: string[] = []
  const calls: { headers: Headers; body: string; url: string }[] = []
  let fallbacks = 0
  const wiring = scopedApiKeyPoolWiring([service], service, {
    apiKeyPoolConfigured: () => true, apiKeyPoolHasMembers: () => true,
    selectApiKey: async (provider, sticky, uid, exclude) => {
      keys.push([provider, sticky, uid, exclude].join(':'))
      if (!exclude) return { service, memberId: '111', apiKey: 'fixture-original' }
      if (opts.invalid === 'abort') req.emit('aborted')
      if (opts.invalid === 'missing') return null
      if (opts.invalid === 'error') throw new Error('database offline')
      return {
        service: opts.invalid === 'wrong-provider' ? 'unrelated' : service,
        memberId: opts.invalid === 'same-id' ? '111' : '222',
        apiKey: opts.invalid === 'same-key' ? 'fixture-original' : 'fixture-new',
      }
    },
  })
  const scheduler: PickUpstreamDeps['scheduler'] = {
    pick: async () => { throw new Error('no OAuth') }, release: async () => { throw new Error('no OAuth') },
  }
  const picked = await pickUpstream({ scheduler, ...wiring, listEnabledAccountGroupsForModel: async () => [] },
    body, service === 'claude' ? {kind:'oauth'} : {
    kind: 'static', provider: getStaticProvider(service), upstreamModel: model,
  }, log, 7n)
  if (!picked.ok) throw new Error('could not pick primary')
  const ctx: RoundTripCtx = {
    req: req as unknown as IncomingMessage, res: res as unknown as ServerResponse,
    body, uid: 7n, pgPool: { query: async () => ({ rows: [], rowCount: 0 }) } as never, requestId: 'test', sessionId: 'session-7',
    delegateAgentId: null, parentSessionId: null, quotaProbeProviderId: null, userLog: log,
    session: picked.session, staticKeySelector: wiring.selectApiKey,
    async reportKeyOutcome(id, result) { reports.push(id + ':' + result.kind) },
    ...(opts.declared ? { fallbackSession: async () => { fallbacks++; return null } } : {}),
    async fetchFn(url, init) {
      calls.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body) })
      return calls.length === 1 ? (opts.first ?? quota)() : (opts.second ?? ok)()
    },
    finalize: {
      async commit() { final.push('commit'); return { state: 'committed', debitedCredits: null, finalCredits: 0n,
        attributionCredits: 0n, requestId: 'test', balanceAfter: null } },
      async fail() { final.push('fail'); return { state: 'aborted', debitedCredits: null, finalCredits: 0n,
        attributionCredits: 0n, requestId: 'test', balanceAfter: null } },
      async failClient() { return this.fail({ kind: 'none' }, new Error('client'), 'INVALID_REQUEST') },
    },
  }
  await runUpstreamRoundTrip(ctx)
  return { keys, calls, final, reports, fallbacks, status: res.statusCode }
}

test('quota handoff reuses the exact request with another scoped key and one settlement', async () => {
  for (const service of ['opencodego', 'moonshot', 'minimax', 'deepseek', 'claude'] as const) {
    const result = await run(service, {
      declared: service === 'opencodego',
      first: service === 'moonshot'
        ? () => new Response(JSON.stringify({ error: { message: "You've reached your usage limit for this billing cycle" } }), { status: 403 })
        : service === 'deepseek' ? () => new Response('{"error":{"code":"insufficient_balance"}}', { status: 402 })
        : quota,
    })
    assert.deepEqual(result.keys, [service + ':session-7:7:', service + ':session-7:7:111'])
    assert.equal(result.calls.length, 2)
    const [first, second] = result.calls
    assert.equal(first.url, second.url)
    assert.equal(first.body, second.body)
    const key = first.headers.has('x-api-key') ? 'x-api-key' : 'authorization'
    assert.match(first.headers.get(key)!, /fixture-original$/)
    assert.match(second.headers.get(key)!, /fixture-new$/)
    assert.equal(first.headers.get('x-opencode-session'), second.headers.get('x-opencode-session'))
    assert.equal(result.status, 200)
    assert.deepEqual(result.reports, ['111:quota_exhausted', '222:success'])
    assert.deepEqual(result.final, ['commit'])
    assert.equal(result.fallbacks, 0)
  }
})

test('Go Responses reads raw quota before translation; replacement failure never tries a third key or declared fallback', async () => {
  const result = await run('opencodego', { model: 'gpt-6-luna', second: quota, declared: true })
  assert.equal(result.calls.length, 2)
  for (const call of result.calls) assert.match(call.url, /\/responses$/)
  assert.equal(result.calls[0].body, result.calls[1].body)
  assert.equal(result.calls[1].headers.get('authorization'), 'Bearer fixture-new')
  assert.deepEqual(result.reports, ['111:quota_exhausted', '222:quota_exhausted'])
  assert.deepEqual(result.final, ['fail'])
  assert.equal(result.fallbacks, 0)
})

test('no same-key retry, unrelated provider, missing key, late dispatch after stop, or higher-level retry', async () => {
  for (const invalid of ['same-key', 'same-id', 'wrong-provider', 'missing', 'abort', 'error'] as const) {
    const result = await run('minimax', { invalid })
    assert.equal(result.calls.length, 1)
    assert.deepEqual(result.final, ['fail'])
    assert.deepEqual(result.reports, ['111:quota_exhausted'])
  }
  for (const status of [403, 401, 429, 502]) {
    const result = await run('minimax', { first: () => new Response('busy', { status }) })
    assert.equal(result.keys.length, 1)
    assert.equal(result.calls.length, 1)
  }
  const stateful = await run('opencodego', { dependent: true, declared: true })
  assert.equal(stateful.calls.length, 1)
  assert.equal(stateful.fallbacks, 0)
})

test('fresh alternate selection excludes the old key even before cooldown and confines credentials to active same-service rows', async () => {
  const key = () => Buffer.alloc(32, 42)
  const fixture = encrypt('fixture-B', key())
  const row = {
    id: '222', service: 'minimax', status: 'active', cooldown_until: null, health_score: 100, tier: 1, weight: 5,
    key_enc: fixture.ciphertext, key_nonce: fixture.nonce,
  }
  const candidates = [
    { ...row, id: '111' }, { ...row, service: 'deepseek' }, { ...row, status: 'disabled' },
    { ...row, cooldown_until: new Date(Date.now() + 900_000) },
  ]
  let reads = 0
  setPoolOverride({
    async query(sql: string, params: unknown[]) {
      assert.match(sql, /service = \$1 AND status = 'active' AND id <> \$2/)
      assert.deepEqual(params, ['minimax', '111'])
      return { rows: reads++ ? candidates : [row, ...candidates] }
    },
    async end() {},
  } as never)
  try {
    const pick = () => selectApiKey('minimax', 'unit', key, { excludeMemberId: '111' })
    assert.deepEqual(await pick(), { service: 'minimax', memberId: '222', apiKey: 'fixture-B' })
    assert.equal(await pick(), null)
    assert.equal(reads, 2)
  } finally {
    await resetPool()
  }
})
