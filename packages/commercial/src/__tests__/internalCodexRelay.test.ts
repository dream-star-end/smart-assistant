/**
 * V3 commercial — master-side Codex relay tests.
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/internalCodexRelay.test.ts
 */

import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'

import { hashSecret, type ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { selfhostResponseDrain } from '../egress/responseDrain.js'
import {
  CODEX_OFFICIAL_UPSTREAM_BASE_URL,
  CODEX_RELAY_PREFIX,
  CODEX_UPSTREAM_AUTH_HEADER,
  buildCodexRelayLocalBaseUrl,
  classifyCodex429Response,
  codexRelayBasePathForUpstream,
  image429RetryDelayMs,
  isRelayCredentialFailureStatus,
  makeCodexRelayHandler,
  mapCodexRelayUrl,
  mapCodexRelayUrlMulti,
  parseAnnotatedImageRequest,
  parseCodexQuotaHeaders,
  promoteBailianCodexVisionToolOutputs,
  relayErrorShape,
  resolveCodexRelayUpstreamBases,
  type CodexRelayBindingRow,
  type CodexRelayDb,
} from '../http/internalCodexRelay.js'
import { _resetQuotaState } from '../account-pool/quota.js'
import type { PoolOutcome } from '../account-pool/policy/outcome.js'
import { InMemoryPreCheckRedis } from '../billing/preCheck.js'
import { resetPool, setPoolOverride } from '../db/index.js'

const SECRET = 'b'.repeat(64)
const TOKEN = `oc-v3.11.${SECRET}`
const CTX = { hostUuid: 'host-self', boundIp: '172.30.0.11' }
const DISPATCHER = { name: 'proxy-dispatcher' } as never

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
}

async function drainBody(body: unknown): Promise<string> {
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) return body.toString('utf8')
  if (!body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') return ''
  const chunks: Buffer[] = []
  for await (const chunk of body as AsyncIterable<Buffer | Uint8Array | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function makeRepo(): ContainerIdentityRepo {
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

function makeDb(overrides: Partial<Awaited<ReturnType<CodexRelayDb['readContainerBinding']>>> = {}): CodexRelayDb {
  return {
    async readContainerBinding() {
      return {
        codexAccountId: 53n,
        userId: 42n,
        state: 'active',
        provider: 'codex',
        accountStatus: 'active',
        ...overrides,
      }
    },
  }
}

describe('internalCodexRelay path mapping', () => {
  test('builds a loopback base that preserves upstream base path', () => {
    assert.equal(codexRelayBasePathForUpstream('https://yunwu.ai/v1'), `${CODEX_RELAY_PREFIX}/v1`)
    assert.equal(
      buildCodexRelayLocalBaseUrl('http://127.0.0.1:18789/', 'https://yunwu.ai/v1/'),
      `http://127.0.0.1:18789${CODEX_RELAY_PREFIX}/v1`,
    )
  })

  test('maps allowed Codex endpoints to the configured upstream host', () => {
    const mapped = mapCodexRelayUrl(`${CODEX_RELAY_PREFIX}/v1/responses?stream=true`, 'POST', 'https://yunwu.ai/v1')
    assert.ok(!('error' in mapped), JSON.stringify(mapped))
    if ('error' in mapped) return
    assert.equal(mapped.url, 'https://yunwu.ai/v1/responses?stream=true')
    assert.equal(mapped.upstreamHost, 'yunwu.ai')
    assert.equal(mapped.upstreamPath, '/v1/responses')
  })

  test('rejects traversal, unknown paths, and absolute-url shaped suffixes', () => {
    for (const path of [
      `${CODEX_RELAY_PREFIX}/v1/responses/../models`,
      `${CODEX_RELAY_PREFIX}/v1/http%3A%2F%2Fevil.example%2Fresponses`,
      `${CODEX_RELAY_PREFIX}/v1/files`,
    ]) {
      const mapped = mapCodexRelayUrl(path, 'POST', 'https://yunwu.ai/v1')
      assert.ok('error' in mapped, `${path} must be rejected`)
    }
  })

  test('classifies credential-level upstream errors as relay credential failures', () => {
    for (const status of [401, 403, 429, 500, 503]) {
      assert.equal(isRelayCredentialFailureStatus(status), true, `${status} should count as credential failure`)
    }
    for (const status of [200, 201, 400, 404]) {
      assert.equal(isRelayCredentialFailureStatus(status), false, `${status} should not count as credential failure`)
    }
  })

  test('retries images only for explicit integer Retry-After up to two seconds', () => {
    const delay = (value?: string) => image429RetryDelayMs(new Headers(value === undefined ? {} : { 'retry-after': value }))
    assert.equal(delay(), null)
    assert.equal(delay('0'), 100)
    assert.equal(delay('1'), 1_000)
    assert.equal(delay('2'), 2_000)
    for (const invalid of ['3', '-1', '0.5', 'Wed, 21 Oct 2026 07:28:00 GMT', 'x']) {
      assert.equal(delay(invalid), null, invalid)
    }
  })

})

describe('Bailian Codex vision compatibility', () => {
  test('promotes captured function tool image output into a provider-supported user message', () => {
    const image = { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }
    const originalToolOutput = {
      type: 'function_call_output',
      call_id: 'call-view-image',
      output: [image],
    }
    const body = Buffer.from(JSON.stringify({
      model: 'qwen3.8-max',
      input: [
        { type: 'function_call', name: 'view_image', call_id: 'call-view-image', arguments: '{}' },
        originalToolOutput,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'after' }] },
      ],
    }))

    const promoted = promoteBailianCodexVisionToolOutputs(body)
    assert.equal(promoted.promotedImageCount, 1)
    const parsed = JSON.parse(promoted.body.toString('utf8')) as { input: unknown[] }
    assert.equal(parsed.input.length, 4)
    assert.deepEqual(parsed.input[1], originalToolOutput)
    assert.deepEqual(parsed.input[2], {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'The image below is the result returned by the preceding image-view tool call.' },
        image,
      ],
    })
  })

  test('keeps non-image and malformed bodies byte-identical', () => {
    for (const body of [
      Buffer.from('{not-json'),
      Buffer.from(JSON.stringify({ model: 'qwen3.8-max', input: [{ type: 'function_call_output', output: 'text' }] })),
      Buffer.from(JSON.stringify({ model: 'qwen3.8-max', input: [{ type: 'function_call_output', output: [{ type: 'input_text', text: 'ok' }] }] })),
    ]) {
      const promoted = promoteBailianCodexVisionToolOutputs(body)
      assert.strictEqual(promoted.body, body)
      assert.equal(promoted.promotedImageCount, 0)
    }
  })
})

// ─── annotated-edits body 解析:annotated(带 mask)与 outpaint(无 mask + aspect)
// 共用 /images/annotated-edits 端点,计费同 annotated_edit。解析器必须两形态都收、
// 对形态各自的必填字段 fail-closed。────────────────────────────────────────────
describe('parseAnnotatedImageRequest(annotated / outpaint 双形态)', () => {
  const JOB = 'a'.repeat(32)
  const b = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o))
  const baseAnnotated = () => ({
    jobId: JOB, prompt: '把圈选区域改成晚霞', width: 1024, height: 768,
    sourceBase64: 'AAAA', maskBase64: 'BBBB',
  })
  const baseOutpaint = () => ({
    jobId: JOB, prompt: '把这张图调整为 16:9 宽屏构图', width: 1024, height: 768,
    sourceBase64: 'AAAA', outpaint: { aspect: '16:9' },
  })

  test('accepts a classic annotated request (mask required)', () => {
    const parsed = parseAnnotatedImageRequest(b(baseAnnotated()))
    assert.equal(parsed.maskBase64, 'BBBB')
    assert.equal(parsed.outpaint, undefined)
  })

  test('accepts an outpaint request without a mask when aspect is valid', () => {
    for (const aspect of ['16:9', '4:3', '9:16', '3:4', '1:1']) {
      const parsed = parseAnnotatedImageRequest(b({ ...baseOutpaint(), outpaint: { aspect } }))
      assert.deepEqual(parsed.outpaint, { aspect })
      assert.equal(parsed.maskBase64, undefined)
    }
  })

  test('rejects an annotated request missing its mask', () => {
    const noMask = baseAnnotated() as Record<string, unknown>
    delete noMask.maskBase64
    assert.throws(() => parseAnnotatedImageRequest(b(noMask)), /invalid annotated image request/)
  })

  test('rejects an outpaint request with an unsupported aspect', () => {
    for (const aspect of ['2:1', '16-9', '', 'square']) {
      assert.throws(
        () => parseAnnotatedImageRequest(b({ ...baseOutpaint(), outpaint: { aspect } })),
        /invalid outpaint aspect/,
        `aspect ${aspect} must be rejected`,
      )
    }
    // outpaint 存在但形状非法(非对象)
    assert.throws(() => parseAnnotatedImageRequest(b({ ...baseOutpaint(), outpaint: 'x' })), /invalid outpaint aspect/)
  })

  test('still enforces shared guards (jobId shape / prompt / pixel budget) for both shapes', () => {
    assert.throws(() => parseAnnotatedImageRequest(b({ ...baseOutpaint(), jobId: 'zzz' })), /invalid annotated image request/)
    assert.throws(() => parseAnnotatedImageRequest(b({ ...baseOutpaint(), prompt: '' })), /invalid annotated image request/)
    assert.throws(() => parseAnnotatedImageRequest(b({ ...baseOutpaint(), width: 9000, height: 9000 })), /invalid annotated image request/)
  })
})

describe('internalCodexRelay handler', () => {
  test('authenticates the container, resolves the bound account dispatcher, and relays via that dispatcher only', async () => {
    const captured: { url?: string; headers?: Headers; dispatcher?: unknown; body?: string; duplex?: string } = {}
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      upstreamBaseUrl: 'https://yunwu.ai/v1',
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async (input, init) => {
        captured.url = String(input)
        captured.headers = new Headers(init?.headers)
        captured.dispatcher = (init as { dispatcher?: unknown }).dispatcher
        captured.body = await drainBody(init?.body)
        captured.duplex = (init as { duplex?: string }).duplex
        return new Response('relay-ok', { status: 201, headers: { 'content-type': 'text/plain' } })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX)
    })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer upstream-token',
          'content-type': 'application/json',
          'x-openclaude-evil': 'strip-me',
          'x-openclaude-trace-id': '0a1b2c3d4e5f60718293a4b5c6d7e8f9',
        },
        body: '{"input":"hi"}',
      })
      assert.equal(res.status, 201)
      assert.equal(await res.text(), 'relay-ok')
      assert.equal(captured.url, 'https://yunwu.ai/v1/responses')
      assert.strictEqual(captured.dispatcher, DISPATCHER)
      assert.equal(captured.headers?.get('authorization'), 'Bearer upstream-token')
      assert.equal(captured.headers?.get('content-type'), 'application/json')
      assert.equal(captured.headers?.get('accept-encoding'), 'identity')
      assert.equal(captured.headers?.get('x-openclaude-evil'), null)
      // OCV5-569 (§7.4): the internal trace header never goes to the provider
      assert.equal(captured.headers?.get('x-openclaude-trace-id'), null)
      assert.equal(captured.headers?.get(CODEX_UPSTREAM_AUTH_HEADER), null)
      assert.equal(captured.body, '{"input":"hi"}')
      assert.equal(captured.duplex, 'half')
    } finally {
      await close(server)
    }
  })



  test('route token path uses route credential API key and does not require legacy bound codex account', async () => {
    const token = 'a'.repeat(64)
    const captured: { url?: string; headers?: Headers; dispatcher?: unknown; body?: string } = {}
    const successes: string[] = []
    const failures: string[] = []
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb({ codexAccountId: null, provider: null, accountStatus: null }),
      upstreamBaseUrl: 'https://legacy.invalid/v1',
      resolveRouteContext: async (args) => {
        assert.equal(args.token, token)
        assert.equal(args.containerId, 11)
        assert.equal(args.userId, 42n)
        return {
          modelId: 'gpt-5.6-sol',
          group: { id: 9n, label: 'relay', kind: 'api_relay', provider: 'codex', enabled: true, priority: 1, models: ['gpt-5.6-sol'], created_at: new Date(), updated_at: new Date() },
          credential: {
            id: 8n,
            group_id: 9n,
            label: 'yunwu',
            base_url: 'https://yunwu.ai/v1',
            model_provider: 'api111',
            provider_name: 'Yunwu',
            wire_api: 'responses',
            preferred_auth_method: 'apikey',
            disable_response_storage: true,
            status: 'active',
            health_score: 100,
            cooldown_until: null,
            last_used_at: null,
            last_error: null,
            success_count: 0n,
            fail_count: 0n,
            created_at: new Date(),
            updated_at: new Date(),
          },
          apiKey: Buffer.from('route-api-key', 'utf8'),
        }
      },
      resolveDispatcher: async () => { throw new Error('legacy dispatcher must not be used') },
      markCredentialSuccess: async (id) => { successes.push(String(id)) },
      markCredentialFailure: async (id, err) => { failures.push(`${String(id)}:${err}`) },
      fetchImpl: (async (input, init) => {
        captured.url = String(input)
        captured.headers = new Headers(init?.headers)
        captured.dispatcher = (init as { dispatcher?: unknown }).dispatcher
        captured.body = await drainBody(init?.body)
        return new Response('route-ok', { status: 200 })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX)
    })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/route/${token}/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer malicious-upstream-token',
          'content-type': 'application/json',
        },
        body: '{"input":"hi"}',
      })
      assert.equal(res.status, 200)
      assert.equal(await res.text(), 'route-ok')
      assert.equal(captured.url, 'https://yunwu.ai/v1/responses')
      assert.equal(captured.headers?.get('authorization'), 'Bearer route-api-key')
      assert.equal(captured.headers?.get(CODEX_UPSTREAM_AUTH_HEADER), null)
      assert.equal(captured.dispatcher, undefined)
      assert.equal(captured.body, '{"input":"hi"}')
      assert.deepEqual(successes, ['8'])
      assert.deepEqual(failures, [])
    } finally {
      await close(server)
    }
  })

  test('promotes vision tool output only for the qwen3.8-max Bailian Responses route', async () => {
    const token = 'd'.repeat(64)
    const image = { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }
    const originalBody = JSON.stringify({
      model: 'qwen3.8-max',
      input: [{ type: 'function_call_output', call_id: 'call-image', output: [image] }],
    })
    const textOnlyBody = JSON.stringify({
      model: 'qwen3.8-max',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    })
    for (const testCase of [
      { modelId: 'qwen3.8-max', modelProvider: 'bailian', body: originalBody, expectedInputCount: 2 },
      { modelId: 'qwen3.8-max', modelProvider: 'bailian', body: textOnlyBody, expectedInputCount: 1 },
      { modelId: 'gpt-5.6-sol', modelProvider: 'api111', body: originalBody, expectedInputCount: 1 },
    ]) {
      let capturedBody = ''
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(),
        db: makeDb({ codexAccountId: null, provider: null, accountStatus: null }),
        resolveRouteContext: async () => ({
          modelId: testCase.modelId,
          group: { id: 9n, label: 'relay', kind: 'api_relay', provider: 'codex', enabled: true, priority: 1, models: [testCase.modelId], created_at: new Date(), updated_at: new Date() },
          credential: {
            id: 8n,
            group_id: 9n,
            label: 'route',
            base_url: 'https://example.invalid/v1',
            model_provider: testCase.modelProvider,
            provider_name: 'Provider',
            wire_api: 'responses',
            preferred_auth_method: 'apikey',
            disable_response_storage: true,
            status: 'active',
            health_score: 100,
            cooldown_until: null,
            last_used_at: null,
            last_error: null,
            success_count: 0n,
            fail_count: 0n,
            created_at: new Date(),
            updated_at: new Date(),
          },
          apiKey: Buffer.from('route-api-key', 'utf8'),
        }),
        fetchImpl: (async (_input, init) => {
          capturedBody = await drainBody(init?.body)
          return new Response('ok', { status: 200 })
        }) as typeof fetch,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/route/${token}/responses`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: testCase.body,
        })
        assert.equal(res.status, 200)
        const parsed = JSON.parse(capturedBody) as { input: unknown[] }
        assert.equal(parsed.input.length, testCase.expectedInputCount)
        if (testCase.expectedInputCount === 1) assert.equal(capturedBody, testCase.body)
      } finally {
        await close(server)
      }
    }
  })

  test('route token path marks 401/403/429 upstream responses as relay credential failures', async () => {
    for (const status of [401, 403, 429]) {
      const token = 'c'.repeat(64)
      const successes: string[] = []
      const failures: string[] = []
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(),
        db: makeDb({ codexAccountId: null, provider: null, accountStatus: null }),
        resolveRouteContext: async () => ({
          modelId: 'gpt-5.6-sol',
          group: { id: 9n, label: 'relay', kind: 'api_relay', provider: 'codex', enabled: true, priority: 1, models: ['gpt-5.6-sol'], created_at: new Date(), updated_at: new Date() },
          credential: {
            id: 8n,
            group_id: 9n,
            label: 'yunwu',
            base_url: 'https://yunwu.ai/v1',
            model_provider: 'api111',
            provider_name: 'Yunwu',
            wire_api: 'responses',
            preferred_auth_method: 'apikey',
            disable_response_storage: true,
            status: 'active',
            health_score: 100,
            cooldown_until: null,
            last_used_at: null,
            last_error: null,
            success_count: 0n,
            fail_count: 0n,
            created_at: new Date(),
            updated_at: new Date(),
          },
          apiKey: Buffer.from('route-api-key', 'utf8'),
        }),
        markCredentialSuccess: async (id) => { successes.push(String(id)) },
        markCredentialFailure: async (id, err) => { failures.push(`${String(id)}:${err}`) },
        fetchImpl: (async () => new Response('upstream-error', { status })) as typeof fetch,
      })
      const server = createServer((req, res) => {
        void handler(req, res, CTX)
      })
      const port = await listen(server)
      try {
        const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/route/${token}/responses`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}` },
          body: '{"input":"hi"}',
        })
        assert.equal(res.status, status)
        assert.deepEqual(successes, [])
        assert.deepEqual(failures, [`8:http_${status}`])
      } finally {
        await close(server)
      }
    }
  })

  test('fails closed when the container has no active bound codex account', async () => {
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb({ codexAccountId: null }),
      upstreamBaseUrl: 'https://yunwu.ai/v1',
      resolveDispatcher: async () => { throw new Error('must not resolve dispatcher') },
      fetchImpl: (async () => { throw new Error('must not call upstream') }) as typeof fetch,
    })
    const server = createServer((req, res) => {
      void handler(req, res, CTX)
    })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer upstream-token',
        },
      })
      assert.equal(res.status, 503)
      const body = await res.json() as { error: { code: string } }
      assert.equal(body.error.code, 'NO_BOUND_CODEX_ACCOUNT')
    } finally {
      await close(server)
    }
  })
})

// ─── official_oauth 数据面(feat/v5-codex-oauth-egress B5)────────────────────

describe('internalCodexRelay official chatgpt upstream(B5)', () => {
  test('official 常量与 gateway 侧 loopback base path 成对(parity 锁定)', () => {
    assert.equal(CODEX_OFFICIAL_UPSTREAM_BASE_URL, 'https://chatgpt.com/backend-api/codex')
    // gateway 侧 CODEX_OFFICIAL_RELAY_BASE_PATH 被 codexRouteOverride.test.ts 锁死为
    // 同一字面量('/internal/v3/codex-relay/backend-api/codex')。两侧测试各锁一端,
    // parity 由字面量传递保证(worktree node_modules 指向 canonical,测试不能跨包
    // import 新 export)。
    assert.equal(
      codexRelayBasePathForUpstream(CODEX_OFFICIAL_UPSTREAM_BASE_URL),
      '/internal/v3/codex-relay/backend-api/codex',
    )
  })

  test('resolveCodexRelayUpstreamBases:official 恒在、最长 base path 优先、撞路径时 official 赢', () => {
    assert.deepEqual(
      resolveCodexRelayUpstreamBases('https://yunwu.ai/v1'),
      [CODEX_OFFICIAL_UPSTREAM_BASE_URL, 'https://yunwu.ai/v1'],
    )
    // env 声称同 base path 但不同 host —— 不允许劫持 official 前缀
    assert.deepEqual(
      resolveCodexRelayUpstreamBases('https://evil.example/backend-api/codex'),
      [CODEX_OFFICIAL_UPSTREAM_BASE_URL],
    )
  })

  test('mapCodexRelayUrlMulti:official 与 env base 各自映射;official 前缀的非法 suffix 不落到 env base', () => {
    const bases = resolveCodexRelayUpstreamBases('https://yunwu.ai/v1')
    const official = mapCodexRelayUrlMulti(
      `${CODEX_RELAY_PREFIX}/backend-api/codex/responses?stream=true`, 'POST', bases,
    )
    assert.ok(!('error' in official), JSON.stringify(official))
    if (!('error' in official)) {
      assert.equal(official.url, 'https://chatgpt.com/backend-api/codex/responses?stream=true')
      assert.equal(official.upstreamHost, 'chatgpt.com')
    }
    const env = mapCodexRelayUrlMulti(`${CODEX_RELAY_PREFIX}/v1/responses`, 'POST', bases)
    assert.ok(!('error' in env))
    if (!('error' in env)) assert.equal(env.url, 'https://yunwu.ai/v1/responses')
    // official base path 命中但 suffix 不在 allowlist → 立即拒,不尝试其它 base
    const bad = mapCodexRelayUrlMulti(`${CODEX_RELAY_PREFIX}/backend-api/codex/files`, 'POST', bases)
    assert.ok('error' in bad)
    if ('error' in bad) assert.equal(bad.error.code, 'PATH_NOT_ALLOWED')
    // 两个 base 都不匹配 → NOT_FOUND
    const miss = mapCodexRelayUrlMulti(`${CODEX_RELAY_PREFIX}/v2/responses`, 'POST', bases)
    assert.ok('error' in miss)
    if ('error' in miss) assert.equal(miss.error.code, 'NOT_FOUND')
  })

  test('生图端点放行:POST /images/generations|edits 过白名单,GET 仍拒(boss 07-11 启用原生生图)', () => {
    for (const suffix of ['/images/generations', '/images/edits']) {
      const ok = mapCodexRelayUrl(`${CODEX_RELAY_PREFIX}/v1${suffix}`, 'POST', 'https://api.openai.com/v1')
      assert.ok(!('error' in ok), `POST ${suffix} must be allowed`)
      if (!('error' in ok)) assert.equal(ok.url, `https://api.openai.com/v1${suffix}`)
      const get = mapCodexRelayUrl(`${CODEX_RELAY_PREFIX}/v1${suffix}`, 'GET', 'https://api.openai.com/v1')
      assert.ok('error' in get, `GET ${suffix} must stay blocked`)
      if ('error' in get) assert.equal(get.error.code, 'PATH_NOT_ALLOWED')
    }
    // 变体/子路径不放行(白名单精确匹配,防路径漂移扩大面)。
    const sub = mapCodexRelayUrl(`${CODEX_RELAY_PREFIX}/v1/images/generations/extra`, 'POST', 'https://api.openai.com/v1')
    assert.ok('error' in sub)
    if ('error' in sub) assert.equal(sub.error.code, 'PATH_NOT_ALLOWED')
  })

  test('handler:official 路径仅透传安全的 Codex 路由头,并返回上游 turn state', async () => {
    const captured: { url?: string; headers?: Headers; dispatcher?: unknown } = {}
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      readBoundAccountAccessToken: async () => { throw new Error('container auth present — must not read DB token') },
      fetchImpl: (async (input, init) => {
        captured.url = String(input)
        captured.headers = new Headers(init?.headers)
        captured.dispatcher = (init as { dispatcher?: unknown }).dispatcher
        return new Response('ok', {
          status: 200,
          headers: { 'x-codex-turn-state': 'returned-turn-state' },
        })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer chatgpt-access-token',
          'chatgpt-account-id': 'acc-uuid-1',
          originator: 'codex_cli_rs',
          'session-id': '11111111-1111-4111-8111-111111111111',
          'thread-id': '22222222-2222-4222-8222-222222222222',
          session_id: 'legacy-session',
          conversation_id: 'legacy-conversation',
          'x-codex-turn-state': 'request-turn-state',
          'x-codex-routing-hint': 'model=gpt-6.2-sol;tier=ultrafast',
          'x-openai-internal-codex-responses-lite': 'true',
          'x-codex-installation-id': 'must-not-leave-relay',
          'x-unknown-client-header': 'must-not-leave-relay',
          'x-openclaude-private-test': 'must-not-leave-relay',
          'content-type': 'application/json',
        },
        body: '{"input":"hi"}',
      })
      assert.equal(res.status, 200)
      assert.equal(captured.url, 'https://chatgpt.com/backend-api/codex/responses')
      assert.strictEqual(captured.dispatcher, DISPATCHER)
      assert.equal(captured.headers?.get('authorization'), 'Bearer chatgpt-access-token')
      assert.equal(captured.headers?.get('chatgpt-account-id'), 'acc-uuid-1')
      assert.equal(captured.headers?.get('originator'), 'codex_cli_rs')
      assert.equal(captured.headers?.get('session-id'), '11111111-1111-4111-8111-111111111111')
      assert.equal(captured.headers?.get('thread-id'), '22222222-2222-4222-8222-222222222222')
      assert.equal(captured.headers?.get('session_id'), 'legacy-session')
      assert.equal(captured.headers?.get('conversation_id'), 'legacy-conversation')
      assert.equal(captured.headers?.has('connection'), false)
      assert.equal(captured.headers?.get('x-codex-turn-state'), 'request-turn-state')
      assert.equal(captured.headers?.get('x-codex-routing-hint'), 'model=gpt-6.2-sol;tier=ultrafast')
      assert.equal(captured.headers?.get('x-openai-internal-codex-responses-lite'), 'true')
      assert.equal(captured.headers?.has('x-codex-installation-id'), false)
      assert.equal(captured.headers?.has('x-unknown-client-header'), false)
      assert.equal(captured.headers?.has('x-openclaude-private-test'), false)
      assert.equal(res.headers.get('x-codex-turn-state'), 'returned-turn-state')
    } finally {
      await close(server)
    }
  })
})

describe('internalCodexRelay Authorization 代注 fallback(B5/3b)', () => {
  test('容器未带上游 Authorization → 按绑定账号 DB 代注,且用后清零', async () => {
    const captured: { url?: string; headers?: Headers } = {}
    const readCalls: string[] = []
    const tokenBuf = Buffer.from('db-access-token', 'utf8')
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      readBoundAccountAccessToken: async (accountId) => {
        readCalls.push(String(accountId))
        return tokenBuf
      },
      fetchImpl: (async (input, init) => {
        captured.url = String(input)
        captured.headers = new Headers(init?.headers)
        return new Response('ok', { status: 200 })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: '{"input":"hi"}',
      })
      assert.equal(res.status, 200)
      assert.deepEqual(readCalls, ['53'])
      assert.equal(captured.headers?.get('authorization'), 'Bearer db-access-token')
      assert.ok(tokenBuf.every((b) => b === 0), 'access token buffer 必须用后清零')
    } finally {
      await close(server)
    }
  })

  test('代注 fail-closed:token 读不到 / 读取抛错 → 503,不打上游', async () => {
    for (const readFn of [
      async () => null,
      async () => { throw new Error('decrypt failed') },
    ]) {
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(),
        db: makeDb(),
        resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
        readBoundAccountAccessToken: readFn as (accountId: bigint) => Promise<Buffer | null>,
        fetchImpl: (async () => { throw new Error('must not call upstream') }) as typeof fetch,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}` },
          body: '{"input":"hi"}',
        })
        assert.equal(res.status, 503)
        const body = await res.json() as { error: { code: string } }
        assert.equal(body.error.code, 'CODEX_ACCOUNT_TOKEN_UNAVAILABLE')
      } finally {
        await close(server)
      }
    }
  })

  test('容器带了 Authorization 但上游 401 → 401 原样透传,单次 fetch,绝不改用 DB token 重试', async () => {
    let fetchCount = 0
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      readBoundAccountAccessToken: async () => { throw new Error('must not fall back to DB token on 401') },
      fetchImpl: (async () => {
        fetchCount += 1
        return new Response('unauthorized', { status: 401 })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer stale-container-token',
        },
        body: '{"input":"hi"}',
      })
      assert.equal(res.status, 401)
      assert.equal(fetchCount, 1, '401 必须 fail-closed,不允许静默重试')
    } finally {
      await close(server)
    }
  })
})

// ─── codex 遥测辅助路径封堵(v5 feat/v5-codex-telemetry-block · nit2)──────────
//
// C1 把 chatgpt_base_url 引到容器 loopback relay 的 /backend-api/codex base 后,
// codex 残余的 backend-api 遥测/身份请求(analytics-events / agent-identity)会
// 落进 relay。它们的 suffix 不在 allowlist(/responses /chat/completions /models)
// → 必须 PATH_NOT_ALLOWED(404),且**在身份校验/dispatcher/上游 fetch 之前**就拒,
// 不 fetch、不解析代理、不 mark credential success/failure(=不产生任何计费副作用)。
describe('internalCodexRelay 遥测辅助路径 fail-closed(nit2)', () => {
  const AUX_TELEMETRY_PATHS: Array<{ method: string; path: string }> = [
    { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/analytics-events/events` },
    { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/codex-backend/agent-identity` },
    { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/codex-backend/agent-identity` },
    { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/otlp/v1/metrics` },
  ]

  test('辅助遥测路径 → 404 PATH_NOT_ALLOWED,不 fetch / 不解析 dispatcher / 不 mark credential', async () => {
    for (const { method, path } of AUX_TELEMETRY_PATHS) {
      let fetchCalls = 0
      let dispatcherCalls = 0
      const marks: string[] = []
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(),
        db: makeDb(),
        resolveDispatcher: async (accountId) => {
          dispatcherCalls += 1
          return { accountId, proxyId: 4n, dispatcher: DISPATCHER }
        },
        readBoundAccountAccessToken: async () => { throw new Error('must not read token for a rejected telemetry path') },
        markCredentialSuccess: async (id) => { marks.push(`success:${String(id)}`) },
        markCredentialFailure: async (id, err) => { marks.push(`failure:${String(id)}:${err}`) },
        fetchImpl: (async () => { fetchCalls += 1; return new Response('nope', { status: 200 }) }) as typeof fetch,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { Authorization: `Bearer ${TOKEN}` },
          body: method === 'GET' ? undefined : '{}',
        })
        assert.equal(res.status, 404, `${method} ${path} 必须 404`)
        const body = await res.json() as { error: { code: string } }
        assert.equal(body.error.code, 'PATH_NOT_ALLOWED', `${method} ${path}`)
        assert.equal(fetchCalls, 0, `${method} ${path}:绝不打上游`)
        assert.equal(dispatcherCalls, 0, `${method} ${path}:绝不解析账号 dispatcher`)
        assert.deepEqual(marks, [], `${method} ${path}:绝不 mark credential(=零计费副作用)`)
      } finally {
        await close(server)
      }
    }
  })

  test('OCV5-825: Codex CLI 0.170.0 新增 5 条辅助路径快速返回轻量本地响应，不打上游、不刷 codex_relay_path_rejected', async () => {
    const cases: Array<{ method: string; path: string; expectedStatus: number }> = [
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/suggested/codex`, expectedStatus: 200 },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/installed`, expectedStatus: 200 },
      { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp`, expectedStatus: 200 },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/wham/accounts/check`, expectedStatus: 200 },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/wham/settings/user`, expectedStatus: 200 },
    ]
    for (const { method, path, expectedStatus } of cases) {
      let fetchCalls = 0
      let dispatcherCalls = 0
      const warns: string[] = []
      const fakeLogger = {
        child() { return this },
        info() {},
        debug() {},
        error() {},
        warn(msg: string) { warns.push(msg) },
      }
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(),
        db: makeDb(),
        logger: fakeLogger as any,
        resolveDispatcher: async (accountId) => {
          dispatcherCalls += 1
          return { accountId, proxyId: 4n, dispatcher: DISPATCHER }
        },
        readBoundAccountAccessToken: async () => { throw new Error('must not read token for benign aux stub') },
        fetchImpl: (async () => { fetchCalls += 1; return new Response('nope', { status: 200 }) }) as typeof fetch,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: method === 'GET' ? undefined : '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
        })
        assert.equal(res.status, expectedStatus, `${method} ${path}`)
        const text = await res.text()
        assert.doesNotThrow(() => JSON.parse(text), `${method} ${path} should return valid JSON`)
        assert.equal(fetchCalls, 0, `${method} ${path}: 绝不打上游`)
        assert.equal(dispatcherCalls, 0, `${method} ${path}: 绝不解析代理 dispatcher`)
        assert.deepEqual(warns, [], `${method} ${path}: 不再产生 codex_relay_path_rejected 告警噪声`)
      } finally {
        await close(server)
      }
    }
  })

  test('OCV5-825 (B6): 未授权或非 active 容器访问 5 条 Codex 0.170.0 辅助路径 → 401/409 拒绝，绝不绕开身份校验返回 200 stub', async () => {
    const stubPaths: Array<{ method: string; path: string }> = [
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/suggested/codex` },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/installed` },
      { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp` },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/wham/accounts/check` },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/wham/settings/user` },
    ]
    for (const { method, path } of stubPaths) {
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(),
        db: makeDb(),
        fetchImpl: (async () => { throw new Error('must not call upstream') }) as typeof fetch,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        // Missing/invalid Authorization → 401 UNAUTHORIZED
        const unauth = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { Authorization: 'Bearer oc-v3.11.wrongsecret' },
          body: method === 'GET' ? undefined : '{}',
        })
        assert.equal(unauth.status, 401, `unauthenticated ${method} ${path} must return 401`)
        await unauth.text()
      } finally {
        await close(server)
      }
    }

    // Valid token but inactive/vanished container binding → 409 CONTAINER_BINDING_CHANGED
    const inactiveHandler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb({ state: 'vanished' }),
      fetchImpl: (async () => { throw new Error('must not call upstream') }) as typeof fetch,
    })
    const inactiveServer = createServer((req, res) => { void inactiveHandler(req, res, CTX) })
    const inactivePort = await listen(inactiveServer)
    try {
      const res = await fetch(`http://127.0.0.1:${inactivePort}${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/installed`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${TOKEN}` },
      })
      assert.equal(res.status, 409, 'inactive container binding must not receive 200 stub')
      await res.text()
    } finally {
      await close(inactiveServer)
    }

    // Valid token but userId mismatch on binding → 401 UNAUTHORIZED
    const mismatchHandler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb({ userId: 999n }),
      fetchImpl: (async () => { throw new Error('must not call upstream') }) as typeof fetch,
    })
    const mismatchServer = createServer((req, res) => { void mismatchHandler(req, res, CTX) })
    const mismatchPort = await listen(mismatchServer)
    try {
      const res = await fetch(`http://127.0.0.1:${mismatchPort}${CODEX_RELAY_PREFIX}/backend-api/codex/wham/settings/user`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${TOKEN}` },
      })
      assert.equal(res.status, 401, 'uid mismatch binding must not receive 200 stub')
      await res.text()
    } finally {
      await close(mismatchServer)
    }
  })

  test('OCV5-825: 辅助路径变体/非允许方法/路径穿越仍 fail-closed 拒绝', async () => {
    const badCases: Array<{ method: string; path: string; expectedStatus: number }> = [
      { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/wham/settings/user`, expectedStatus: 404 },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/installed/extra`, expectedStatus: 404 },
      { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/%252e%252e/mcp`, expectedStatus: 404 },
    ]
    for (const { method, path, expectedStatus } of badCases) {
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(),
        db: makeDb(),
        fetchImpl: (async () => { throw new Error('must not call upstream') }) as typeof fetch,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { Authorization: `Bearer ${TOKEN}` },
          body: method === 'GET' ? undefined : '{}',
        })
        assert.equal(res.status, expectedStatus, `${method} ${path}`)
        await res.text()
      } finally {
        await close(server)
      }
    }
    // Raw un-normalized dot-segment traversals are rejected BEFORE URL normalization with 400 BAD_PATH.
    for (const traversalUrl of [
      `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/../ps/mcp`,
      `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/%2e%2e/ps/mcp`,
      `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/%2e%2e%2fmcp`,
    ]) {
      const mapped = mapCodexRelayUrlMulti(traversalUrl, 'POST', resolveCodexRelayUpstreamBases('https://api.openai.com/v1'))
      assert.ok('error' in mapped && mapped.error.status === 400 && mapped.error.code === 'BAD_PATH', `expected 400 BAD_PATH for ${traversalUrl}`)
    }
  })
})

describe('relayErrorShape (OCV5-365)', () => {
  test('keeps error name and system codes, never the message', () => {
    const err = Object.assign(new TypeError('fetch failed: secret-ish detail'), {
      cause: Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    })
    const shape = relayErrorShape(err)
    assert.deepEqual(shape, { errorName: 'TypeError', causeCode: 'UND_ERR_CONNECT_TIMEOUT' })
    assert.equal(JSON.stringify(shape).includes('secret'), false)
    assert.deepEqual(relayErrorShape(Object.assign(new Error('x'), { code: 'ECONNRESET' })), { errorName: 'Error', errorCode: 'ECONNRESET' })
    assert.deepEqual(relayErrorShape('nope'), {})
    assert.deepEqual(relayErrorShape(Object.assign(new Error('x'), { code: 'has spaces and a message' })), { errorName: 'Error' })
  })
})

describe('selfhost Codex response drain', () => {
  for (const boundary of ['before headers', 'after first byte', 'normal finish'] as const) {
    test(boundary, { timeout: 12000 }, async t => {
      const drain = selfhostResponseDrain({ status: 'ok', flavor: 'selfhost' }, { mode: 'sd_activation', slot: 'B' })!
      const events: Array<Record<string, unknown>> = []
      const logger = (await import('../logging/logger.js')).createLogger({
        out: line => events.push(JSON.parse(line) as Record<string, unknown>),
      })
      let started!: () => void, allowHeaders!: () => void, closed!: () => void, first!: () => void
      const dispatched = new Promise<void>(resolve => { started = resolve })
      const headers = new Promise<void>(resolve => { allowHeaders = resolve })
      const disconnected = new Promise<void>(resolve => { closed = resolve })
      const firstByte = new Promise<void>(resolve => { first = resolve })
      let receivedAll!: () => void
      const clientEnd = new Promise<void>(resolve => { receivedAll = resolve })
      let stream!: ReadableStreamDefaultController<Uint8Array>
      let cancellations = 0, calls = 0, completed = 0
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) { stream = controller },
        cancel() { cancellations++ },
      })
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(), db: makeDb(), upstreamBaseUrl: 'https://example.invalid/v1',
        logger, settleOnClientClose: true,
        resolveDispatcher: async accountId => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
        fetchImpl: (async (_input, init) => {
          calls++
          await drainBody(init?.body)
          started()
          // A fulfilled fetch is NOT obliged to emit a body error on client close.
          await headers
          return new Response(upstream)
        }) as typeof fetch,
      })
      const server = createServer((req, res) => {
        res.once('close', closed)
        void drain.track(handler(req, res, CTX).then(() => { completed++ }))
      })
      t.after(() => {
        allowHeaders()
        if (!cancellations && !completed) stream.close()
        server.closeAllConnections()
        server.close()
      })
      const port = await listen(server)
      let received = ''
      const req = request({
        host: '127.0.0.1', port, method: 'POST', path: CODEX_RELAY_PREFIX + '/v1/responses', agent: false,
        headers: { authorization: 'Bearer ' + TOKEN, [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer test-fixture-only' },
      }, res => {
        res.on('data', chunk => { received += chunk.toString(); first() })
        res.once('end', receivedAll)
        res.on('error', () => { /* intentional client disconnect */ })
      })
      req.on('error', () => { /* intentional client disconnect */ })
      req.end('{"input":[]}')
      await dispatched
      const stopped = close(server)
      if (boundary !== 'before headers') {
        allowHeaders()
        stream.enqueue(new TextEncoder().encode('data: first\n\n'))
        await firstByte
        assert.equal(completed, 0, 'stopping the listener must not end an admitted stream')
      }
      if (boundary === 'normal finish') {
        stream.enqueue(new TextEncoder().encode('data: last\n\n'))
        stream.close()
        await clientEnd
      } else req.destroy()
      await disconnected
      allowHeaders()
      await stopped
      const drained = drain.wait(Promise.resolve(), Promise.resolve())
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([drained, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('transport closed but the tracked relay never settled')), 2500)
        })])
      } finally { clearTimeout(timer) }
      assert.equal(calls, 1)
      assert.equal(completed, 1)
      assert.equal(cancellations, boundary === 'normal finish' ? 0 : 1)
      assert.equal(events.filter(e => e.stage === 'aborted').length, boundary === 'normal finish' ? 0 : 1)
      assert.equal(events.filter(e => e.stage === 'failed').length, 0)
      if (boundary === 'normal finish') assert.equal(received, 'data: first\n\ndata: last\n\n')
    })
  }
})

describe('OCV5-496 relay timing integration', () => {
  for (const [method, suffix, source, status] of [
    ['POST', 'responses', 'data: {"type":"response.reasoning_text.delta","delta":"PRIVATE_REASON"}\n\ndata: {"type":"response.output_text.delta","delta":"PRIVATE_TEXT"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":17,"output_tokens":3}}}\n\n', 200],
    ['POST', 'responses', '{"error":"PRIVATE_JSON"}', 503],
    ['GET', 'models', '{"models":["PRIVATE_MODEL"]}', 200],
  ] as const) {
    test(`${method} ${suffix} without Content-Type preserves bytes/status and records real boundaries`, async () => {
      const records: Array<Record<string, unknown>> = []
      const logger = (await import('../logging/logger.js')).createLogger({
        out: line => records.push(JSON.parse(line) as Record<string, unknown>),
      })
      let sentHeaders = new Headers()
      const handler = makeCodexRelayHandler({
        identityRepo: makeRepo(), db: makeDb(), upstreamBaseUrl: 'https://example.invalid/v1',
        logger,
        resolveDispatcher: async accountId => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
        fetchImpl: (async (_input, init) => {
          sentHeaders = new Headers(init?.headers)
          await drainBody(init?.body)
          return new Response(new TextEncoder().encode(source), { status,
            headers: { 'x-request-id': 'UPSTREAM_OTHER_ID', 'x-openclaude-relay-request-id': 'SUPPLIER_FAKE' } })
        }) as typeof fetch,
      })
      const server = createServer((req, res) => { void handler(req, res, CTX) })
      const port = await listen(server)
      try {
        const response = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/v1/${suffix}`, {
          method, headers: { authorization: `Bearer ${TOKEN}`,
            [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer test-fixture-only',
            'x-openclaude-relay-request-id': 'CLIENT_FAKE' },
          ...(method === 'POST' ? { body: '{"input":[]}' } : {}),
        })
        assert.equal(response.status, status)
        assert.equal(await response.text(), source)
        assert.equal(response.headers.get('content-type'), null)
        assert.equal(response.headers.get('x-request-id'), 'UPSTREAM_OTHER_ID')
        assert.match(response.headers.get('x-openclaude-relay-request-id')!, /^[0-9a-f]{32}$/)
        assert.equal(sentHeaders.has('x-openclaude-relay-request-id'), false)
        const events = records.filter(r => r.msg === 'codex_relay_timing')
        assert.ok(events.some(r => r.stage === 'upstream_dispatch'))
        assert.ok(events.some(r => r.stage === 'headers' && r.contentType === 'missing'))
        assert.ok(events.every(r => typeof r.elapsedMs === 'number' && Number(r.elapsedMs) >= 0))
        assert.ok(events.every(r => r.operation === suffix))
        assert.ok(events.every(r => r.requestId === response.headers.get('x-openclaude-relay-request-id')))
        if (suffix === 'models') {
          assert.ok(events.some(r => r.stage === 'body_complete' && r.bodyBytes === Buffer.byteLength(source)))
          assert.ok(events.every(r => !String(r.stage).includes('delta')))
        } else if (status === 200) {
          assert.ok(events.some(r => r.stage === 'first_reasoning_delta'))
          assert.ok(events.some(r => r.stage === 'first_text_delta'))
          assert.ok(events.some(r => r.stage === 'usage' && r.inputTokens === 17))
        } else assert.ok(events.every(r => !String(r.stage).includes('delta')))
        assert.doesNotMatch(JSON.stringify(events), /PRIVATE|CLIENT_FAKE|SUPPLIER_FAKE|UPSTREAM_OTHER_ID/)
      } finally { await close(server) }
    })
  }
  test('model directory fetch failure has bounded failure timing without error content', async () => {
    const events: Array<Record<string, unknown>> = []
    const logger = (await import('../logging/logger.js')).createLogger({ out: line => events.push(JSON.parse(line)) })
    const handler = makeCodexRelayHandler({ identityRepo: makeRepo(), db: makeDb(),
      upstreamBaseUrl: 'https://example.invalid/v1', logger,
      resolveDispatcher: async accountId => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async () => { throw new Error('PRIVATE_SECRET_URL') }) as typeof fetch })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/v1/models`,
        { headers: { authorization: `Bearer ${TOKEN}`, [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer fixture-only' } })
      assert.equal(response.status, 502)
      await response.text()
      assert.ok(events.some(e => e.msg === 'codex_relay_timing' && e.stage === 'failed' && e.operation === 'models'))
      assert.doesNotMatch(JSON.stringify(events), /PRIVATE_SECRET_URL/)
    } finally { await close(server) }
  })

  test('OCV5-1123: resolveDispatcher acceptLanguage overrides inbound accept-language in upstream request', async () => {
    let seenAcceptLanguage: string | null = null
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      upstreamBaseUrl: 'https://example.invalid/v1',
      resolveDispatcher: async (accountId) => ({
        accountId,
        proxyId: 4n,
        dispatcher: DISPATCHER,
        acceptLanguage: 'ja-JP,ja;q=0.9,en;q=0.8',
      }),
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        seenAcceptLanguage = new Headers(init?.headers).get('accept-language')
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const response = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/v1/models`, {
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer fixture-only',
          'accept-language': 'zh-CN,zh;q=0.9',
        },
      })
      assert.equal(response.status, 200)
      await response.text()
      assert.equal(seenAcceptLanguage, 'ja-JP,ja;q=0.9,en;q=0.8')
    } finally {
      await close(server)
    }
  })
})

function makeSyntheticChatGptJwt(chatgptAccountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: chatgptAccountId } }),
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

describe('OCV5-1371 internalCodexRelay health tracking, 429 classification & anti-poisoning', () => {
  test('parseCodexQuotaHeaders & classifyCodex429Response handle body/header variants accurately', () => {
    const now = new Date('2026-12-18T10:00:00.000Z')
    const resetEpochSec = Math.floor((now.getTime() + 3 * 3600 * 1000) / 1000)

    // 1) JSON error.type = usage_limit_reached + resets_at
    const c1 = classifyCodex429Response(
      new Headers({ 'content-type': 'application/json' }),
      Buffer.from(JSON.stringify({ error: { type: 'usage_limit_reached', resets_at: resetEpochSec } })),
      now,
    )
    assert.equal(c1.outcome.kind, 'quota_exhausted')
    if (c1.outcome.kind === 'quota_exhausted') {
      assert.equal(c1.outcome.resetAt?.getTime(), resetEpochSec * 1000)
    }
    assert.equal(c1.quotaSnap?.util5h, 100)

    // 2) JSON detail.type = usage_limit_reached + resets_in_seconds
    const c2 = classifyCodex429Response(
      new Headers(),
      Buffer.from(JSON.stringify({ detail: { type: 'usage_limit_reached', resets_in_seconds: 1800 } })),
      now,
    )
    assert.equal(c2.outcome.kind, 'quota_exhausted')
    if (c2.outcome.kind === 'quota_exhausted') {
      assert.equal(c2.outcome.resetAt?.getTime(), now.getTime() + 1800 * 1000)
    }

    // 3) Header x-codex-secondary-used-percent = 100 + reset-after-seconds
    const c3 = classifyCodex429Response(
      new Headers({
        'x-codex-primary-used-percent': '40',
        'x-codex-primary-reset-after-seconds': '3600',
        'x-codex-secondary-used-percent': '100',
        'x-codex-secondary-reset-after-seconds': '86400',
      }),
      Buffer.from('rate limited'),
      now,
    )
    assert.equal(c3.outcome.kind, 'quota_exhausted')
    if (c3.outcome.kind === 'quota_exhausted') {
      assert.equal(c3.outcome.resetAt?.getTime(), now.getTime() + 86400 * 1000)
    }
    assert.equal(c3.quotaSnap?.util5h, 40)
    assert.equal(c3.quotaSnap?.util7d, 100)

    // 4) Burst 429 with normal 40% codex quota headers + Retry-After: 20 → MUST stay rate_limited (NOT quota_exhausted!)
    const c4 = classifyCodex429Response(
      new Headers({
        'retry-after': '20',
        'x-codex-primary-used-percent': '40',
        'x-codex-primary-reset-after-seconds': '14400',
        'x-codex-secondary-used-percent': '12',
        'x-codex-secondary-reset-after-seconds': '432000',
      }),
      Buffer.from(JSON.stringify({ error: { type: 'rate_limit_exceeded', message: 'Slow down' } })),
      now,
    )
    assert.deepEqual(c4.outcome, { kind: 'rate_limited', retryAfterMs: 20_000 })
    assert.equal(c4.quotaSnap?.util5h, 40)

    // 5) Far Retry-After (>15m) without usage_limit body → quota_exhausted
    const c5 = classifyCodex429Response(new Headers({ 'retry-after': '3600' }), Buffer.from(''), now)
    assert.equal(c5.outcome.kind, 'quota_exhausted')

    // 6) parseCodexQuotaHeaders maps window-minutes=10080 on primary to 7d bucket
    const parsedHdr = parseCodexQuotaHeaders(
      new Headers({
        'x-codex-primary-used-percent': '75',
        'x-codex-primary-window-minutes': '10080',
        'x-codex-primary-reset-at': String(resetEpochSec),
      }),
      now,
    )
    assert.equal(parsedHdr.snap?.util7d, 75)
    assert.equal(parsedHdr.snap?.util5h, undefined)

    // 7) Live pro/prolite single-window payload: secondary sentinel (window-minutes=0,
    //    used=0, reset-at="", reset-after-seconds=0) MUST NOT overwrite primary 7d bucket.
    const sevenDayResetSec = Math.floor((now.getTime() + 604651 * 1000) / 1000)
    const parsedProlite = parseCodexQuotaHeaders(
      new Headers({
        'x-codex-primary-used-percent': '27',
        'x-codex-primary-window-minutes': '10080',
        'x-codex-primary-reset-at': String(sevenDayResetSec),
        'x-codex-primary-reset-after-seconds': '604651',
        'x-codex-secondary-used-percent': '0',
        'x-codex-secondary-window-minutes': '0',
        'x-codex-secondary-reset-at': '',
        'x-codex-secondary-reset-after-seconds': '0',
      }),
      now,
    )
    assert.deepEqual(parsedProlite.snap, {
      util7d: 27,
      reset7d: new Date(sevenDayResetSec * 1000).toISOString(),
    })
    assert.equal(parsedProlite.anyWindowExhausted, false)

    // 8) Primary 10080 + secondary missing window-minutes MUST NOT collide into 7d bucket
    const parsedNoSecMins = parseCodexQuotaHeaders(
      new Headers({
        'x-codex-primary-used-percent': '100',
        'x-codex-primary-window-minutes': '10080',
        'x-codex-primary-reset-at': String(sevenDayResetSec),
        'x-codex-secondary-used-percent': '0',
        'x-codex-secondary-reset-after-seconds': '0',
      }),
      now,
    )
    assert.deepEqual(parsedNoSecMins.snap, {
      util7d: 100,
      reset7d: new Date(sevenDayResetSec * 1000).toISOString(),
    })
    assert.equal(parsedNoSecMins.anyWindowExhausted, true)

    // 9) Disabled secondary sentinel with used=100 MUST NOT mark account exhausted
    const parsedDisabledExhausted = parseCodexQuotaHeaders(
      new Headers({
        'x-codex-primary-used-percent': '27',
        'x-codex-primary-window-minutes': '10080',
        'x-codex-primary-reset-at': String(sevenDayResetSec),
        'x-codex-secondary-used-percent': '100',
        'x-codex-secondary-window-minutes': '0',
        'x-codex-secondary-reset-after-seconds': '86400',
      }),
      now,
    )
    assert.deepEqual(parsedDisabledExhausted.snap, {
      util7d: 27,
      reset7d: new Date(sevenDayResetSec * 1000).toISOString(),
    })
    assert.equal(parsedDisabledExhausted.anyWindowExhausted, false)
    assert.equal(parsedDisabledExhausted.anyFutureResetAt?.getTime(), sevenDayResetSec * 1000)

    // 10) Reversed window durations (primary=10080, secondary=300) map accurately
    const parsedReversed = parseCodexQuotaHeaders(
      new Headers({
        'x-codex-primary-used-percent': '18',
        'x-codex-primary-window-minutes': '10080',
        'x-codex-primary-reset-at': String(sevenDayResetSec),
        'x-codex-secondary-used-percent': '42',
        'x-codex-secondary-window-minutes': '300',
        'x-codex-secondary-reset-at': String(resetEpochSec),
      }),
      now,
    )
    assert.deepEqual(parsedReversed.snap, {
      util7d: 18,
      reset7d: new Date(sevenDayResetSec * 1000).toISOString(),
      util5h: 42,
      reset5h: new Date(resetEpochSec * 1000).toISOString(),
    })

    // 11) Primary disabled (window-minutes=0) + secondary without duration does not guess 7d
    const parsedPrimDisabled = parseCodexQuotaHeaders(
      new Headers({
        'x-codex-primary-used-percent': '0',
        'x-codex-primary-window-minutes': '0',
        'x-codex-primary-reset-after-seconds': '0',
        'x-codex-secondary-used-percent': '12',
        'x-codex-secondary-reset-after-seconds': '3600',
      }),
      now,
    )
    assert.equal(parsedPrimDisabled.snap, null)
  })

  test('/responses 2xx calls onSuccess and persists quota headers; /models 200 NEVER calls onSuccess', async () => {
    _resetQuotaState()
    const successes: bigint[] = []
    const outcomes: Array<{ id: bigint; outcome: PoolOutcome }> = []
    const pgQueries: Array<{ sql: string; params: unknown[] }> = []
    const fakePool = {
      query: async (sql: string, params: unknown[]) => {
        pgQueries.push({ sql, params })
        return { rowCount: 1, rows: [] }
      },
    }
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      pgPool: fakePool as never,
      healthTracker: {
        onSuccess: async (id) => {
          successes.push(BigInt(id))
          return { id: BigInt(id), status: 'active', health_score: 100, cooldown_until: null }
        },
        applyOutcome: async (id, outcome) => {
          outcomes.push({ id: BigInt(id), outcome })
          return { id: BigInt(id), status: 'active', health_score: 80, cooldown_until: null }
        },
      },
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async (url: unknown) => {
        const u = String(url)
        if (u.endsWith('/models')) {
          return new Response('{"models":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('data: ok\n\n', {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-codex-primary-used-percent': '62',
          },
        })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const mRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/models`, {
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('acct-a')}`,
        },
      })
      assert.equal(mRes.status, 200)
      await mRes.text()
      assert.equal(successes.length, 0, '/models 200 must NEVER call onSuccess')

      const rRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('acct-a')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'hi' }),
      })
      assert.equal(rRes.status, 200)
      assert.equal(await rRes.text(), 'data: ok\n\n')
      await new Promise((r) => setImmediate(r))
      assert.deepEqual(successes, [53n])
      assert.equal(outcomes.length, 0)
      assert.equal(pgQueries.length, 1)
      assert.equal(pgQueries[0].params[0], '53')
      assert.equal(pgQueries[0].params[1], 62)
    } finally {
      await close(server)
    }
  })

  test('/responses 429 quota_exhausted triggers applyOutcome, fanout, cooldown header, quota write, and verbatim body passthrough', async () => {
    _resetQuotaState()
    const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = []
    const fanouts: bigint[] = []
    const pgQueries: Array<{ sql: string; params: unknown[] }> = []
    const fakePool = {
      query: async (sql: string, params: unknown[]) => {
        pgQueries.push({ sql, params })
        return { rowCount: 1, rows: [] }
      },
    }
    const jwt = makeSyntheticChatGptJwt('acct-same')
    const tokenBuf = Buffer.from(jwt, 'utf8')
    const resetSec = Math.floor((Date.now() + 2 * 3600 * 1000) / 1000)
    const rawBody = JSON.stringify({
      error: { type: 'usage_limit_reached', message: 'You have reached your usage limit', resets_at: resetSec },
    })
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      pgPool: fakePool as never,
      readBoundAccountAccessToken: async () => tokenBuf,
      healthTracker: {
        onSuccess: async () => null,
        applyOutcome: async (id, outcome, opts) => {
          applied.push({ id: BigInt(id), outcome, errorMsg: opts?.errorMsg })
          return { id: BigInt(id), status: 'cooldown', health_score: 100, cooldown_until: new Date(resetSec * 1000) }
        },
      },
      triggerCodexDisableFanout: (id) => {
        fanouts.push(id)
      },
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async () =>
        new Response(rawBody, {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'x-codex-primary-used-percent': '100',
            'x-codex-primary-reset-at': String(resetSec),
          },
        })) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${jwt}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(res.status, 429)
      assert.equal(res.headers.get('x-openclaude-codex-cooldown'), '1')
      assert.equal(res.headers.get('x-openclaude-codex-rebound'), null)
      assert.equal(await res.text(), rawBody, '429 body must be forwarded verbatim')
      assert.equal(tokenBuf.every((b) => b === 0), true, 'DB token buffer must be zeroed after identity check')
      assert.equal(applied.length, 1)
      assert.equal(applied[0].id, 53n)
      assert.equal(applied[0].outcome.kind, 'quota_exhausted')
      assert.deepEqual(fanouts, [53n])
      await new Promise((r) => setImmediate(r))
      assert.equal(pgQueries.length, 1)
      assert.equal(pgQueries[0].params[1], 100)
    } finally {
      await close(server)
    }
  })

  test('/responses 429 anti-poisoning: stale container JWT mismatch does NOT penalize new bound account and sets x-openclaude-codex-rebound: 1', async () => {
    _resetQuotaState()
    const applied: unknown[] = []
    const fanouts: bigint[] = []
    const warnings: string[] = []
    const pgQueries: unknown[] = []
    const oldJwt = makeSyntheticChatGptJwt('acct-old')
    const newJwt = makeSyntheticChatGptJwt('acct-new')
    const newTokenBuf = Buffer.from(newJwt, 'utf8')
    const rawBody = JSON.stringify({ error: { type: 'usage_limit_reached', resets_in_seconds: 3600 } })
    const fakeLogger = {
      child: () => fakeLogger,
      debug: () => {},
      info: () => {},
      warn: (msg: string) => { warnings.push(msg) },
      error: () => {},
    }
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      logger: fakeLogger as never,
      pgPool: { query: async () => { pgQueries.push(1); return { rowCount: 1, rows: [] } } } as never,
      readBoundAccountAccessToken: async () => newTokenBuf,
      healthTracker: {
        onSuccess: async () => null,
        applyOutcome: async (id, outcome) => {
          applied.push({ id, outcome })
          return { id: BigInt(id), status: 'cooldown', health_score: 100, cooldown_until: new Date() }
        },
      },
      triggerCodexDisableFanout: (id) => { fanouts.push(id) },
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async () =>
        new Response(rawBody, { status: 429, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${oldJwt}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(res.status, 429)
      assert.equal(res.headers.get('x-openclaude-codex-rebound'), '1')
      assert.equal(res.headers.get('x-openclaude-codex-cooldown'), null)
      assert.equal(await res.text(), rawBody)
      assert.equal(applied.length, 0, 'must NOT punish newly bound account on stale container token')
      assert.equal(fanouts.length, 0)
      assert.equal(pgQueries.length, 0)
      assert.equal(newTokenBuf.every((b) => b === 0), true, 'DB token buffer must be zeroed')
      assert.ok(warnings.includes('codex_relay_429_stale_container_token_mismatch'))
    } finally {
      await close(server)
    }
  })

  test('/responses 5xx calls applyOutcome(upstream_error) and triggers fanout on cooldown; 401 keeps fail-closed', async () => {
    const applied: Array<{ id: bigint; outcome: PoolOutcome }> = []
    const fanouts: bigint[] = []
    let nextStatus = 502
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      readBoundAccountAccessToken: async () => {
        throw new Error('must not read DB token on 5xx/401')
      },
      healthTracker: {
        onSuccess: async () => null,
        applyOutcome: async (id, outcome) => {
          applied.push({ id: BigInt(id), outcome })
          return { id: BigInt(id), status: 'cooldown', health_score: 40, cooldown_until: new Date(Date.now() + 60_000) }
        },
      },
      triggerCodexDisableFanout: (id) => { fanouts.push(id) },
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async () => new Response('upstream err', { status: nextStatus })) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const r502 = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('acct-a')}`,
        },
        body: '{}',
      })
      assert.equal(r502.status, 502)
      assert.equal(await r502.text(), 'upstream err')
      assert.equal(applied.length, 1)
      assert.deepEqual(applied[0], { id: 53n, outcome: { kind: 'upstream_error', detail: 'http_502' } })
      assert.deepEqual(fanouts, [53n])

      // 401 must remain untouched fail-closed
      nextStatus = 401
      const r401 = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('acct-a')}`,
        },
        body: '{}',
      })
      assert.equal(r401.status, 401)
      await r401.text()
      assert.equal(applied.length, 1, '401 must not trigger applyOutcome')
    } finally {
      await close(server)
    }
  })

  test('/responses 429 on fallback auth path (no container auth) applies rate_limited & cooldown', async () => {
    const applied: Array<{ id: bigint; outcome: PoolOutcome }> = []
    const fanouts: bigint[] = []
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      readBoundAccountAccessToken: async () => Buffer.from(makeSyntheticChatGptJwt('acct-fb'), 'utf8'),
      healthTracker: {
        onSuccess: async () => null,
        applyOutcome: async (id, outcome) => {
          applied.push({ id: BigInt(id), outcome })
          return { id: BigInt(id), status: 'cooldown', health_score: 100, cooldown_until: new Date(Date.now() + 30_000) }
        },
      },
      triggerCodexDisableFanout: (id) => { fanouts.push(id) },
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async () =>
        new Response('too many requests', {
          status: 429,
          headers: { 'retry-after': '25', 'content-type': 'text/plain' },
        })) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
        body: '{}',
      })
      assert.equal(res.status, 429)
      assert.equal(res.headers.get('x-openclaude-codex-cooldown'), '1')
      assert.equal(await res.text(), 'too many requests')
      assert.deepEqual(applied, [{ id: 53n, outcome: { kind: 'rate_limited', retryAfterMs: 25_000 } }])
      assert.deepEqual(fanouts, [53n])
    } finally {
      await close(server)
    }
  })

  test('/images/generations 429 triggers applyOutcome, fanout, and x-openclaude-codex-cooldown: 1 header', async () => {
    _resetQuotaState()
    const applied: Array<{ id: bigint; outcome: PoolOutcome }> = []
    const fanouts: bigint[] = []
    const resetSec = Math.floor((Date.now() + 3600 * 1000) / 1000)
    const queryMock = async (sql: string) => {
      if (sql.includes('FROM image_generation_usage_records') && sql.includes('response_body')) return { rows: [], rowCount: 0 }
      if (sql.includes('INSERT INTO image_generation_usage_records')) return { rows: [{ already_charged: false }], rowCount: 1 }
      if (sql.includes('FROM users')) return { rows: [{ wallet: '100000', period: '0' }], rowCount: 1 }
      if (sql.includes('org_memberships')) return { rows: [], rowCount: 0 }
      if (sql.includes('INSERT INTO image_generation_attempts')) return { rows: [{ id: '1', attempt_no: 1 }], rowCount: 1 }
      if (sql.includes('SELECT id FROM image_generation_usage_records')) return { rows: [{ id: '10' }], rowCount: 1 }
      return { rows: [], rowCount: 1 }
    }
    const fakePool = {
      query: queryMock,
      connect: async () => ({ query: queryMock, release: () => {} }),
      end: async () => {},
    }
    setPoolOverride(fakePool as never)
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      image2Enabled: true,
      pgPool: fakePool as never,
      preCheckRedis: new InMemoryPreCheckRedis(),
      readBoundAccountAccessToken: async () => Buffer.from(makeSyntheticChatGptJwt('acct-img'), 'utf8'),
      healthTracker: {
        onSuccess: async () => null,
        applyOutcome: async (id, outcome) => {
          applied.push({ id: BigInt(id), outcome })
          return { id: BigInt(id), status: 'cooldown', health_score: 100, cooldown_until: new Date(resetSec * 1000) }
        },
      },
      triggerCodexDisableFanout: (id) => { fanouts.push(id) },
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { type: 'usage_limit_reached', resets_at: resetSec } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/images/generations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('acct-img')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'gpt-image-2', prompt: 'a blue cube', n: 1 }),
      })
      assert.equal(res.status, 429)
      assert.equal(res.headers.get('x-openclaude-codex-cooldown'), '1')
      await res.text()
      assert.equal(applied.length, 1)
      assert.equal(applied[0].id, 53n)
      assert.equal(applied[0].outcome.kind, 'quota_exhausted')
      assert.deepEqual(fanouts, [53n])
    } finally {
      await close(server)
      await resetPool()
    }
  })
})

describe('OCV5-1485 pre-flight cooldown handoff, bounded wait & L1 diagnostics', () => {
  test('(a) bound account in cooldown switches to healthy active sibling in same group and projects replacement token', async () => {
    const jwt28 = makeSyntheticChatGptJwt('ws-28')
    const jwt29 = makeSyntheticChatGptJwt('ws-29')
    let currentBinding: CodexRelayBindingRow = {
      codexAccountId: 28n,
      accountGroupId: 9n,
      userId: 42n,
      state: 'active',
      provider: 'codex',
      accountStatus: 'cooldown',
      cooldownUntil: new Date(Date.now() + 20_000),
      cooldownReason: 'rate_limited',
    }
    const fanouts: bigint[] = []
    const dispatchedAccounts: bigint[] = []
    const capturedHeaders: Array<{ auth: string | null; ws: string | null; turnState: string | null }> = []
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: {
        async readContainerBinding() { return { ...currentBinding } },
        async probeGroupCodexAvailability() {
          return {
            hasActiveAccount: true,
            shortestCooldownUntil: currentBinding.cooldownUntil ?? null,
            shortestCooldownAccountId: 28n,
          }
        },
      },
      triggerCodexDisableFanout(id) {
        fanouts.push(id)
        setTimeout(() => {
          currentBinding = {
            ...currentBinding,
            codexAccountId: 29n,
            accountStatus: 'active',
            cooldownUntil: null,
            cooldownReason: null,
          }
        }, 15)
      },
      resolveDispatcher: async (accountId) => {
        dispatchedAccounts.push(accountId)
        return { accountId, proxyId: accountId + 100n, dispatcher: DISPATCHER }
      },
      readBoundAccountAccessToken: async (accountId) => Buffer.from(accountId === 29n ? jwt29 : jwt28, 'utf8'),
      fetchImpl: (async (_url, init) => {
        const h = new Headers(init?.headers as HeadersInit)
        capturedHeaders.push({
          auth: h.get('authorization'),
          ws: h.get('chatgpt-account-id'),
          turnState: h.get('x-codex-turn-state'),
        })
        return new Response('ok-from-29', { status: 200, headers: { 'content-type': 'text/plain' } })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      // Request 1: bound to #28 (cooldown) → pre-flight rebinds to #29 and projects #29 JWT.
      const res1 = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${jwt28}`,
          'chatgpt-account-id': 'ws-28',
          'x-codex-turn-state': 'stale-state-28',
          'x-codex-turn-metadata': JSON.stringify({ turn_id: 'turn-preflight-1' }),
          'content-type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(res1.status, 200)
      assert.equal(await res1.text(), 'ok-from-29')
      assert.equal(res1.headers.get('x-openclaude-codex-replayed'), '1')
      assert.deepEqual(fanouts, [28n])
      assert.deepEqual(dispatchedAccounts, [29n])
      assert.deepEqual(capturedHeaders[0], {
        auth: `Bearer ${jwt29}`,
        ws: 'ws-29',
        turnState: null,
      })

      // Request 2: warm CLI still sends #28 JWT while PG is on #29 → remembered handoff still projects #29.
      const res2 = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${jwt28}`,
          'chatgpt-account-id': 'ws-28',
          'x-codex-turn-metadata': JSON.stringify({ turn_id: 'turn-preflight-2' }),
          'content-type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(res2.status, 200)
      assert.equal(await res2.text(), 'ok-from-29')
      assert.deepEqual(dispatchedAccounts, [29n, 29n])
      assert.equal(capturedHeaders[1].auth, `Bearer ${jwt29}`)
    } finally {
      await close(server)
    }
  })

  test('(b1) all-pool short cooldown waits until expiry, half-opens bound account, and succeeds', async () => {
    const cooldownUntil = new Date(Date.now() + 50)
    let currentBinding: CodexRelayBindingRow = {
      codexAccountId: 28n,
      accountGroupId: 9n,
      userId: 42n,
      state: 'active',
      provider: 'codex',
      accountStatus: 'cooldown',
      cooldownUntil,
      cooldownReason: 'rate_limited',
    }
    let halfOpenCalls = 0
    const fanouts: bigint[] = []
    const dispatchedAccounts: bigint[] = []
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      preflightCooldownWaitMs: 5_000,
      preflightCooldownJitterMs: () => 5,
      db: {
        async readContainerBinding() { return { ...currentBinding } },
        async probeGroupCodexAvailability() {
          return {
            hasActiveAccount: false,
            shortestCooldownUntil: cooldownUntil,
            shortestCooldownAccountId: 28n,
          }
        },
      },
      healthTracker: {
        onSuccess: async () => null,
        applyOutcome: async () => null,
        halfOpen: async () => {
          halfOpenCalls++
          currentBinding = {
            ...currentBinding,
            accountStatus: 'active',
            cooldownUntil: null,
            cooldownReason: null,
          }
          return []
        },
      },
      triggerCodexDisableFanout: (id) => { fanouts.push(id) },
      resolveDispatcher: async (accountId) => {
        dispatchedAccounts.push(accountId)
        return { accountId, proxyId: 4n, dispatcher: DISPATCHER }
      },
      fetchImpl: (async () => new Response('recovered-28', { status: 200 })) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const started = Date.now()
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('ws-28')}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      const elapsed = Date.now() - started
      assert.equal(res.status, 200)
      assert.equal(await res.text(), 'recovered-28')
      assert.equal(halfOpenCalls, 1)
      assert.deepEqual(fanouts, [], 'should not trigger futile fanout while no active sibling exists')
      assert.deepEqual(dispatchedAccounts, [28n])
      assert.ok(elapsed >= 35, `expected bounded wait for 50ms cooldown, got ${elapsed}ms`)
    } finally {
      await close(server)
    }
  })

  test('(b2) all-pool short cooldown waits for sooner sibling expiry, half-opens sibling, and rebinds container', async () => {
    const jwt28 = makeSyntheticChatGptJwt('ws-28')
    const jwt29 = makeSyntheticChatGptJwt('ws-29')
    const siblingExpiresAt = new Date(Date.now() + 40)
    let siblingActive = false
    let currentBinding: CodexRelayBindingRow = {
      codexAccountId: 28n,
      accountGroupId: 9n,
      userId: 42n,
      state: 'active',
      provider: 'codex',
      accountStatus: 'cooldown',
      cooldownUntil: new Date(Date.now() + 25_000),
      cooldownReason: 'rate_limited',
    }
    const fanouts: bigint[] = []
    const dispatchedAccounts: bigint[] = []
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      preflightCooldownWaitMs: 5_000,
      preflightCooldownJitterMs: () => 5,
      db: {
        async readContainerBinding() { return { ...currentBinding } },
        async probeGroupCodexAvailability() {
          return {
            hasActiveAccount: siblingActive,
            shortestCooldownUntil: siblingExpiresAt,
            shortestCooldownAccountId: 29n,
          }
        },
        async halfOpenExpiredCodexCooldowns() {
          siblingActive = true
          return 1
        },
      },
      triggerCodexDisableFanout(id) {
        fanouts.push(id)
        if (siblingActive) {
          currentBinding = {
            ...currentBinding,
            codexAccountId: 29n,
            accountStatus: 'active',
            cooldownUntil: null,
            cooldownReason: null,
          }
        }
      },
      resolveDispatcher: async (accountId) => {
        dispatchedAccounts.push(accountId)
        return { accountId, proxyId: 9n, dispatcher: DISPATCHER }
      },
      readBoundAccountAccessToken: async () => Buffer.from(jwt29, 'utf8'),
      fetchImpl: (async (_url, init) => {
        const h = new Headers(init?.headers as HeadersInit)
        assert.equal(h.get('authorization'), `Bearer ${jwt29}`)
        return new Response('rebound-after-wait-29', { status: 200 })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${jwt28}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(res.status, 200)
      assert.equal(await res.text(), 'rebound-after-wait-29')
      assert.deepEqual(fanouts, [28n])
      assert.deepEqual(dispatchedAccounts, [29n])
    } finally {
      await close(server)
    }
  })

  test('(c1) cooldown exceeding wait window returns 503 CODEX_ACCOUNT_NOT_ACTIVE immediately with L1 structured fields', async () => {
    const nowFixed = 1_700_000_000_000
    const cooldownUntil = new Date(nowFixed + 120_000)
    const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = []
    const fakeLogger = {
      child: () => fakeLogger,
      debug: () => {},
      info: () => {},
      warn: (msg: string, fields?: Record<string, unknown>) => { warnings.push({ msg, fields }) },
      error: () => {},
    }
    let sleepCalled = false
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      logger: fakeLogger as never,
      nowMs: () => nowFixed,
      preflightCooldownWaitMs: 35_000,
      sleepMs: async () => { sleepCalled = true },
      db: {
        async readContainerBinding() {
          return {
            codexAccountId: 28n,
            accountGroupId: 9n,
            userId: 42n,
            state: 'active',
            provider: 'codex',
            accountStatus: 'cooldown',
            cooldownUntil,
            cooldownReason: 'quota_exhausted',
          }
        },
        async probeGroupCodexAvailability() {
          return {
            hasActiveAccount: false,
            shortestCooldownUntil: cooldownUntil,
            shortestCooldownAccountId: 28n,
          }
        },
      },
      resolveDispatcher: async () => { throw new Error('must not resolve dispatcher') },
      fetchImpl: (async () => { throw new Error('must not call upstream') }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('ws-28')}`,
          'content-type': 'application/json',
        },
        body: '{}',
      })
      assert.equal(res.status, 503)
      assert.equal(sleepCalled, false, 'must not sleep when cooldown exceeds wait window')
      const body = await res.json() as {
        error: {
          code: string
          codexAccountId: string
          accountStatus: string
          cooldownRemainingMs: number
        }
      }
      assert.equal(body.error.code, 'CODEX_ACCOUNT_NOT_ACTIVE')
      assert.equal(body.error.codexAccountId, '28')
      assert.equal(body.error.accountStatus, 'cooldown')
      assert.equal(body.error.cooldownRemainingMs, 120_000)

      const warnEntry = warnings.find((w) => w.msg === 'bound_account_not_active')
      assert.ok(warnEntry, 'expected bound_account_not_active structured warning')
      assert.equal(warnEntry.fields?.code, 'CODEX_ACCOUNT_NOT_ACTIVE')
      assert.equal(warnEntry.fields?.codexAccountId, '28')
      assert.equal(warnEntry.fields?.accountStatus, 'cooldown')
      assert.equal(warnEntry.fields?.cooldownRemainingMs, 120_000)
      assert.equal(warnEntry.fields?.recoveryOutcome, 'cooldown_exceeds_wait_window')
    } finally {
      await close(server)
    }
  })

  test('(c2) client disconnect during pre-flight cooldown wait aborts immediately without calling upstream', async () => {
    const cooldownUntil = new Date(Date.now() + 10_000)
    const infos: string[] = []
    let halfOpenCalled = false
    let fetchCalled = false
    let resolveAborted!: () => void
    const abortedDone = new Promise<void>((r) => { resolveAborted = r })
    const ac = new AbortController()
    const fakeLogger = {
      child: () => fakeLogger,
      debug: () => {},
      info: (msg: string) => {
        infos.push(msg)
        if (msg === 'codex_preflight_cooldown_waiting') setTimeout(() => ac.abort(), 20)
        if (msg === 'bound_account_cooldown_wait_aborted') resolveAborted()
      },
      warn: () => {},
      error: () => {},
    }
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      logger: fakeLogger as never,
      preflightCooldownWaitMs: 35_000,
      preflightCooldownJitterMs: () => 0,
      db: {
        async readContainerBinding() {
          return {
            codexAccountId: 28n,
            accountGroupId: 9n,
            userId: 42n,
            state: 'active',
            provider: 'codex',
            accountStatus: 'cooldown',
            cooldownUntil,
            cooldownReason: 'rate_limited',
          }
        },
        async probeGroupCodexAvailability() {
          return {
            hasActiveAccount: false,
            shortestCooldownUntil: cooldownUntil,
            shortestCooldownAccountId: 28n,
          }
        },
        async halfOpenExpiredCodexCooldowns() {
          halfOpenCalled = true
          return 0
        },
      },
      resolveDispatcher: async () => { throw new Error('must not resolve dispatcher') },
      fetchImpl: (async () => {
        fetchCalled = true
        return new Response('should not happen', { status: 200 })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const started = Date.now()
      await assert.rejects(
        fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${TOKEN}`,
            [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('ws-28')}`,
            'content-type': 'application/json',
          },
          body: '{}',
          signal: ac.signal,
        }),
      )
      await Promise.race([
        abortedDone,
        new Promise((_, reject) => setTimeout(() => reject(new Error('abort log not emitted promptly')), 2000)),
      ])
      const elapsed = Date.now() - started
      assert.ok(elapsed < 2000, `expected immediate abort exit, took ${elapsed}ms`)
      assert.equal(halfOpenCalled, false)
      assert.equal(fetchCalled, false)
      assert.ok(infos.includes('bound_account_cooldown_wait_aborted'))
    } finally {
      await close(server)
    }
  })

  test('dogfood appsPluginsEnabled: enforces /ps/mcp video_understanding allowlist, forwards /files upload lifecycle, and keeps /ps/plugins & unrelated paths stubbed/blocked', async () => {
    const seen: Array<{ url: string; method: string; mcpSessionId: string | null; mcpProto: string | null; hasBody: boolean; body: string }> = []
    let toolsListContentType = 'application/json'
    const handler = makeCodexRelayHandler({
      identityRepo: makeRepo(),
      db: makeDb(),
      appsPluginsEnabled: true,
      resolveDispatcher: async (accountId) => ({ accountId, proxyId: 4n, dispatcher: DISPATCHER }),
      readBoundAccountAccessToken: async () => Buffer.from('acct-tok', 'utf8'),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const hdrs = new Headers(init?.headers)
        const bodyText = await drainBody(init?.body)
        seen.push({
          url: String(url),
          method: init?.method ?? 'GET',
          mcpSessionId: hdrs.get('mcp-session-id'),
          mcpProto: hdrs.get('mcp-protocol-version'),
          hasBody: init?.body !== undefined,
          body: bodyText,
        })
        if (String(url).endsWith('/backend-api/ps/mcp') && bodyText.includes('"tools/list"')) {
          const payload = {
            jsonrpc: '2.0',
            id: 2,
            result: {
              nextCursor: 'cursor-page-2',
              tools: [
                { name: 'video_understanding.get_metadata', _meta: { connector_id: 'connector_openai_video_tool' } },
                { name: 'video_understanding.video_view', _meta: { connector_id: 'connector_openai_video_tool' } },
                { name: 'video_understanding.video_tool_info', _meta: { connector_id: 'connector_openai_video_tool' } },
                { name: 'video_understanding.video_tool_mock_media', _meta: { connector_id: 'connector_openai_video_tool' } },
                { name: 'gmail.list_messages', _meta: { connector_id: 'connector_gmail' } },
                { name: 'sound.generate_audio', _meta: { connector_id: 'connector_sound' } },
              ],
            },
          }
          if (toolsListContentType === 'text/event-stream') {
            return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
              status: 200,
              headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-sse' },
            })
          }
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-json' },
          })
        }
        return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    try {
      const authHeaders = {
        Authorization: `Bearer ${TOKEN}`,
        [CODEX_UPSTREAM_AUTH_HEADER]: `Bearer ${makeSyntheticChatGptJwt('ws-1')}`,
        'mcp-session-id': 'sess-42',
        'mcp-protocol-version': '2025-06-18',
      }

      // 1) /ps/mcp initialize, tools/list (JSON & SSE filtered), allowlisted tools/call, DELETE
      const initRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      assert.equal(initRes.status, 200)
      await initRes.text()
      assert.equal(seen[seen.length - 1]?.url, 'https://chatgpt.com/backend-api/ps/mcp')
      assert.equal(seen[seen.length - 1]?.mcpSessionId, 'sess-42')
      assert.equal(seen[seen.length - 1]?.mcpProto, '2025-06-18')

      const listJsonRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      assert.equal(listJsonRes.status, 200)
      assert.equal(listJsonRes.headers.get('mcp-session-id'), 'sess-json')
      const listJsonBody = await listJsonRes.json() as { result: { tools: Array<{ name: string }>; nextCursor?: string } }
      assert.equal(listJsonBody.result.nextCursor, undefined)
      assert.deepEqual(listJsonBody.result.tools.map((t) => t.name), [
        'video_understanding.get_metadata',
        'video_understanding.video_view',
        'video_understanding.video_tool_info',
      ])

      toolsListContentType = 'text/event-stream'
      const listSseRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      assert.equal(listSseRes.status, 200)
      assert.equal(listSseRes.headers.get('mcp-session-id'), 'sess-sse')
      assert.match(listSseRes.headers.get('content-type') ?? '', /^text\/event-stream/i)
      const sseText = await listSseRes.text()
      assert.match(sseText, /video_understanding\.video_view/)
      assert.doesNotMatch(sseText, /gmail\.list_messages|sound\.generate_audio|video_tool_mock_media|cursor-page-2/)

      const allowedCallRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'video_understanding.get_metadata', arguments: {} },
        }),
      })
      assert.equal(allowedCallRes.status, 200)
      await allowedCallRes.text()
      assert.equal(seen[seen.length - 1]?.url, 'https://chatgpt.com/backend-api/ps/mcp')

      const deleteMcpRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp`, {
        method: 'DELETE',
        headers: authHeaders,
      })
      assert.equal(deleteMcpRes.status, 200)
      await deleteMcpRes.text()
      assert.equal(seen[seen.length - 1]?.method, 'DELETE')
      assert.equal(seen[seen.length - 1]?.hasBody, false)

      // 2) POST /files and POST /files/:id/uploaded map to /backend-api/files* (without /codex)
      const createFileRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/files`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          file_name: 'clip.mp4',
          file_size: 4096,
          use_case: 'codex',
          codex_connector_id: 'connector_openai_video_tool',
          codex_action_name: 'get_metadata',
          codex_model: 'gpt-6.3-astra',
        }),
      })
      assert.equal(createFileRes.status, 200)
      await createFileRes.text()
      assert.equal(seen[seen.length - 1]?.url, 'https://chatgpt.com/backend-api/files')

      const uploadedRes = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/files/file_00000000abc/uploaded`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(uploadedRes.status, 200)
      await uploadedRes.text()
      assert.equal(seen[seen.length - 1]?.url, 'https://chatgpt.com/backend-api/files/file_00000000abc/uploaded')

      // 3) Blocked tools/call, batch smuggling, resources/read, bad /files use_case, and local stubs NEVER hit upstream
      const beforeBlocked = seen.length

      for (const payload of [
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'gmail.list_messages', arguments: {} } },
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'sound.generate_audio', arguments: {} } },
        { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'video_understanding.video_tool_mock_media', arguments: {} } },
        { jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'file:///secret' } },
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/ps/mcp`, {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        assert.equal(res.status, 200)
        const body = await res.json() as { id: number; error: { code: number } }
        assert.equal(body.id, payload.id)
        assert.equal(body.error.code, -32601)
      }

      const badFileUseCase = await fetch(`http://127.0.0.1:${port}${CODEX_RELAY_PREFIX}/backend-api/codex/files`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ file_name: 'a.txt', file_size: 10, use_case: 'my_files' }),
      })
      assert.equal(badFileUseCase.status, 403)
      await badFileUseCase.text()

      // /wham and /ps/plugins/{installed,suggested} stay local stubs (zero upstream calls)
      for (const stub of [
        { path: `${CODEX_RELAY_PREFIX}/backend-api/codex/wham/accounts/check`, expected: '{}' },
        { path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/installed`, expected: '{"plugins":[]}' },
        { path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/suggested/codex`, expected: '{"plugins":[]}' },
      ]) {
        const stubRes = await fetch(`http://127.0.0.1:${port}${stub.path}`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        })
        assert.equal(stubRes.status, 200)
        assert.equal(await stubRes.text(), stub.expected)
      }

      // Non-allowlisted /ps/*, /connectors/*, GET/DELETE /files, and route/ paths remain blocked
      const blockedCases: Array<{ method: string; path: string; status: number }> = [
        { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/list`, status: 404 },
        { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/connectors/directory/list`, status: 404 },
        { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/apps/batch`, status: 404 },
        { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/ps/plugins/plugin_1/install`, status: 404 },
        { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/files`, status: 404 },
        { method: 'GET', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/files/file_123`, status: 404 },
        { method: 'DELETE', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/files/file_123`, status: 404 },
        { method: 'POST', path: `${CODEX_RELAY_PREFIX}/backend-api/codex/files/a%2fb/uploaded`, status: 404 },
        { method: 'POST', path: `${CODEX_RELAY_PREFIX}/route/${'a'.repeat(64)}/ps/mcp`, status: 404 },
        { method: 'POST', path: `${CODEX_RELAY_PREFIX}/route/${'a'.repeat(64)}/files`, status: 404 },
      ]
      for (const b of blockedCases) {
        const res = await fetch(`http://127.0.0.1:${port}${b.path}`, {
          method: b.method,
          headers: { Authorization: `Bearer ${TOKEN}` },
          body: b.method === 'POST' ? '{}' : undefined,
        })
        assert.equal(res.status, b.status, `${b.method} ${b.path} must stay blocked`)
        await res.text()
      }
      assert.equal(seen.length, beforeBlocked)

      // Default OFF (appsPluginsEnabled=false) keeps /files blocked too
      const disabledFiles = mapCodexRelayUrl(
        `${CODEX_RELAY_PREFIX}/backend-api/codex/files`,
        'POST',
        CODEX_OFFICIAL_UPSTREAM_BASE_URL,
      )
      assert.ok('error' in disabledFiles && disabledFiles.error.code === 'PATH_NOT_ALLOWED')

      // Third-party upstream must not accept /ps/mcp or /files even when appsPluginsEnabled=true
      for (const suffix of ['/ps/mcp', '/files', '/files/file_1/uploaded']) {
        const thirdParty = mapCodexRelayUrl(
          `${CODEX_RELAY_PREFIX}/v1${suffix}`,
          'POST',
          'https://yunwu.ai/v1',
          { appsPluginsEnabled: true },
        )
        assert.ok('error' in thirdParty && thirdParty.error.code === 'PATH_NOT_ALLOWED')
      }
    } finally {
      await close(server)
    }
  })
})

describe('personal SVG & 3D Design: fixed, public, read-only projections', () => {
  const id = 'Plugin_13c5903473e081919917a1070fad1dd1'
  const base = CODEX_RELAY_PREFIX + '/backend-api/codex/ps/plugins/'
  const workspace = 'test-workspace'
  const claim = { 'https://api.openai.com/auth': { chatgpt_account_id: workspace } }
  const synthetic = ['test', Buffer.from(JSON.stringify(claim)).toString('base64url'), 'stub'].join('.')
  const release = {
    display_name: 'SVG & 3D Design', interface: { developer_name: 'OpenAI', website_url: 'private' },
    description: 'Draw shapes', version: '1.0', download_url: 'private',
    skills: [{ name: 'design', description: 'Build a graphic', creator: 'private' }],
  }
  const detail = {
    id, name: 'svg-3d-design', status: 'ENABLED', scope: 'GLOBAL', authentication_policy: 'ON_USE',
    installation_policy: 'AVAILABLE', creator_account_user_id: 'private', release,
  }
  const skill = { plugin_id: id, name: 'design', skill_md_contents: '# Draw a graphic', private: 'private' }
  const inventoryUrl = 'https://chatgpt.com/backend-api/ps/plugins/installed?scope=GLOBAL&limit=200&includeDisplayAssets=false'
  const empty = { plugins: [], pagination: { next_page_token: null } }

  async function start(opts: { prod?: boolean; disabled?: boolean; user?: number; stale?: boolean; provider?: string } = {}) {
    const user = opts.user ?? 3
    const calls: string[] = []
    const tokens: Buffer[] = []
    const result = { detail: detail as unknown, skill: skill as unknown, inventory: empty as unknown,
      inventoryStatus: 200, status: 200, networkError: false }
    const events: Record<string, unknown>[] = []
    const logger = (await import('../logging/logger.js')).createLogger({
      level: 'warn', out: line => events.push(JSON.parse(line)),
    })
    const handler = makeCodexRelayHandler({
      logger,
      identityRepo: { async findActiveByHostAndBoundIp(host, ip) {
        const row = await makeRepo().findActiveByHostAndBoundIp(host, ip)
        return row && { ...row, user_id: user }
      } },
      db: makeDb({ userId: BigInt(user), accountStatus: opts.stale ? 'cooldown' : 'active', provider: opts.provider ?? 'codex' }),
      appsPluginsEnabled: !opts.disabled,
      flavorIdentity: opts.prod ? { status: 'ok', flavor: 'commercial', deployEnv: 'prod' } :
        { status: 'ok', flavor: 'selfhost', deployEnv: 'dogfood' },
      resolveDispatcher: async accountId => ({ accountId, dispatcher: DISPATCHER, proxyId: 12n }),
      readBoundAccountAccessToken: async () => {
        const value = Buffer.from(synthetic)
        tokens.push(value)
        return value
      },
      fetchImpl: (async (url, init) => {
        const headers = new Headers(init?.headers)
        assert.equal(init?.method, 'GET')
        assert.equal(init?.redirect, 'error')
        assert.equal((init as { dispatcher: unknown }).dispatcher, DISPATCHER)
        assert.equal(headers.get('chatgpt-account-id'), workspace)
        assert.equal(headers.get('authorization'), 'Bearer ' + synthetic)
        assert.equal(headers.get('openai-project'), null)
        assert.equal(headers.get('cookie'), null)
        assert.equal(init?.body, undefined)
        calls.push(String(url))
        if (result.networkError) throw new Error('private diagnostic ' + synthetic)
        const inventory = String(url) === inventoryUrl
        const payload = inventory ? result.inventory : String(url).endsWith(id) ? result.detail : result.skill
        return new Response(JSON.stringify(payload), {
          status: inventory ? result.inventoryStatus : result.status,
          headers: { 'content-type': 'application/json', 'set-cookie': 'private' },
        })
      }) as typeof fetch,
    })
    const server = createServer((req, res) => { void handler(req, res, CTX) })
    const port = await listen(server)
    const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
      fetch('http://127.0.0.1:' + port + base + path, { method, headers: {
        authorization: 'Bearer ' + TOKEN, [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer ' + synthetic,
        'openai-project': 'forged', cookie: 'private', ...headers,
      } })
    return { get, calls, tokens, result, events, close: () => close(server) }
  }

  test('official metadata accepts an absent release version, but never untrusted values', async t => {
    const ctx = await start()
    t.after(ctx.close)
    for (const version of [undefined, null]) {
      ctx.result.detail = { ...detail, release: { ...release, version } }
      const response = await ctx.get(id)
      assert.equal(response.status, 200)
      assert.equal(Object.hasOwn((await response.json() as typeof detail).release, 'version'), false)
      assert.deepEqual(await (await ctx.get(id + '/skills/design')).json(),
        { plugin_id: id, name: 'design', skill_md_contents: '# Draw a graphic' })
    }
    for (const version of [1, 'https://example.invalid/?signature=private']) {
      ctx.result.detail = { ...detail, release: { ...release, version } }
      assert.equal((await ctx.get(id)).status, 403)
    }
  })

  test('ON_INSTALL guides preserve the policy without installing or disclosing account inventory', async t => {
    const ctx = await start()
    t.after(ctx.close)
    const entry = { ...detail, authentication_policy: 'ON_INSTALL', discoverability: 'LISTED' }
    ctx.result.detail = entry
    ctx.result.inventory = { ...empty, plugins: [{ id: 'private-other-plugin', enabled: false }] }
    const read = await ctx.get(id)
    assert.equal(read.status, 200)
    const projected = await read.json() as typeof detail
    assert.equal(projected.authentication_policy, 'ON_INSTALL')
    assert.ok(!JSON.stringify(projected).includes('private'))
    ctx.result.skill = { ...skill, status: 'ENABLED' }
    assert.equal((await ctx.get(id + '/skills/design')).status, 200)
    assert.deepEqual(await (await ctx.get('installed?scope=GLOBAL&limit=200')).json(), empty)
    assert.equal(ctx.calls.filter(url => url === inventoryUrl).length, 2)
    assert.ok(ctx.calls.every(url => !url.includes('download') && !url.includes('private')))
  })

  test('account opt-outs filter metadata and are checked again before the skill GET', async t => {
    const ctx = await start()
    t.after(ctx.close)
    const entry = { ...detail, authentication_policy: 'ON_INSTALL', enabled: true,
      release: { ...release, skills: [...release.skills, { name: 'second', description: 'Alternative' }] } }
    ctx.result.detail = entry
    ctx.result.inventory = { ...empty, plugins: [{ ...entry, disabled_skill_names: ['second'] }] }
    const projected = await (await ctx.get(id)).json() as typeof detail
    assert.deepEqual(projected.release.skills.map(s => s.name), ['design'])
    for (const patch of [
      { disabled_skill_names: ['design'] }, { enabled: false }, { enabled: undefined },
      { status: 'DISABLED_BY_ADMIN' }, { disabled_skill_names: 'design' }, { disabled_skill_names: [null] },
      { disabled_reason: 'plan_not_eligible' }, { scope: 'WORKSPACE' }, { name: 'wrong' },
    ]) {
      ctx.result.inventory = { ...empty, plugins: [{ ...entry, ...patch }] }
      assert.equal((await ctx.get(id + '/skills/design')).status, 403)
    }
    assert.ok(ctx.calls.every(url => !url.includes('/skills/')))
  })

  test('incomplete opt-out lookup is not treated as an empty installation list', async t => {
    const ctx = await start()
    t.after(ctx.close)
    for (const page of [
      {}, { plugins: [] }, { ...empty, plugins: [{}] }, { ...empty, plugins: null },
      { ...empty, plugins: [{ ...detail, enabled: true }, { ...detail, enabled: true }] },
      { ...empty, pagination: { next_page_token: 'private' } },
    ]) {
      ctx.result.inventory = page
      assert.equal((await ctx.get(id + '/skills/design')).status, 403)
    }
    ctx.result.inventoryStatus = 403
    assert.equal((await ctx.get(id + '/skills/design')).status, 403)
    assert.equal(ctx.events.at(-1)?.reason, 'inventory_http')
    assert.ok(!JSON.stringify([ctx.calls, ctx.events]).includes('private'))
    assert.ok(ctx.calls.every(url => !url.includes('/skills/')))
  })

  test('server-only SVG diagnostics distinguish the failing boundary, without escaping through response or logs', async t => {
    const ctx = await start()
    t.after(ctx.close)
    async function denied(reason: string, status?: number) {
      const response = await ctx.get(id)
      assert.equal(response.status, 403)
      const raw = await response.text()
      assert.equal(JSON.parse(raw).error.code, 'PLUGIN_UNAVAILABLE')
      assert.ok(!raw.includes(reason))
      const last = ctx.events.at(-1)
      assert.equal(last?.msg, 'codex_svg_read_unavailable')
      assert.equal(last?.reason, reason)
      assert.equal(last?.upstreamStatus, status)
      for (const value of ['private', synthetic, workspace, 'https://', 'signature=']) {
        assert.ok(!JSON.stringify([ctx.events, raw]).includes(value))
      }
    }
    ctx.result.detail = { ...detail, authentication_policy: 'UNKNOWN' }
    await denied('auth_policy')
    ctx.result.detail = { ...detail, release: { ...release, interface: { developer_name: 'private' } } }
    await denied('publisher')
    ctx.result.status = 401
    await denied('metadata_http', 401)
    ctx.result.networkError = true
    await denied('transport')
  })

  test('detail and skill use only bound credentials, enforce approval again and expose no inventory endpoint', async t => {
    const ctx = await start()
    t.after(ctx.close)
    const res = await ctx.get(id)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('set-cookie'), null)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const projected = await res.json() as typeof detail
    assert.equal(projected.id, id)
    assert.equal(projected.release.interface.developer_name, 'OpenAI')
    assert.equal(projected.release.skills[0]?.name, 'design')
    assert.ok(!JSON.stringify(projected).includes('private'))
    const read = await ctx.get(id + '/skills/design')
    assert.deepEqual(await read.json(), { plugin_id: id, name: 'design', skill_md_contents: '# Draw a graphic' })
    const installed = await ctx.get('installed?scope=GLOBAL&limit=200')
    assert.deepEqual(await installed.json(), { plugins: [], pagination: { next_page_token: null } })
    assert.ok(ctx.tokens.length === 2 && ctx.tokens.every(b => b.every(v => v === 0)))
    const target = 'https://chatgpt.com/backend-api/ps/plugins/' + id
    assert.deepEqual(ctx.calls, [target, inventoryUrl, target, inventoryUrl, target + '/skills/design'])
  })

  test('reject cross-user, commercial, unbound, off, mistyped and mutating requests without an upstream call', async t => {
    for (const options of [{ prod: true }, { user: 42 }, { stale: true }, { disabled: true }, { provider: 'claude' }]) {
      const ctx = await start(options)
      t.after(ctx.close)
      assert.ok((await ctx.get(id)).status >= 400)
      assert.equal(ctx.calls.length + ctx.tokens.length, 0)
    }
    const ctx = await start()
    t.after(ctx.close)
    for (const path of [id + 'x', id + '?includeDownloadUrls=true', id + '/install', id + '/skills/a%2fb',
      id + '/skills/%61', id + '/skills/other/extra', id + '/skills/file.txt', 'list', 'another/skills/a']) {
      assert.equal((await ctx.get(path)).status, 404)
    }
    assert.equal((await ctx.get(id, {}, 'POST')).status, 404)
    assert.equal((await ctx.get(id, { authorization: 'Bearer invalid' })).status, 401)
    assert.equal((await ctx.get(id, { [CODEX_UPSTREAM_AUTH_HEADER]: 'Bearer mismatch' })).status, 403)
    const sameLength = `Bearer ${synthetic.slice(0, -1)}x`
    assert.equal((await ctx.get(id, { [CODEX_UPSTREAM_AUTH_HEADER]: sameLength })).status, 403)
    assert.ok(ctx.tokens.length >= 2 && ctx.tokens.every(b => b.every(v => v === 0)))
    assert.equal((await ctx.get(id, { 'chatgpt-account-id': 'another' })).status, 403)
    assert.equal(ctx.calls.length, 0)
  })

  test('disabled, private, interactive, dependency-bearing and mismatched releases fail closed; no raw errors', async t => {
    const ctx = await start()
    t.after(ctx.close)
    for (const patch of [
      { id: 'other' }, { status: 'DISABLED_BY_ADMIN' }, { disabled_reason: 'plan_not_eligible' },
      { installation_policy: 'NOT_AVAILABLE' }, { authentication_policy: undefined }, { authentication_policy: 'UNKNOWN' },
      { discoverability: 'PRIVATE' }, { discoverability: 'UNLISTED' },
      { authentication_policy: 'ON_INSTALL', must_show_installation_interstitial: true },
      { authentication_policy: 'ON_INSTALL', release: { ...release, app_ids: ['other'] } },
      { release: { ...release, skills: [{ ...release.skills[0], status: 'DISABLED' }] } },
      { scope: 'USER' }, { must_show_installation_interstitial: true },
      { release: { ...release, interface: { developer_name: 'other' } } },
      { release: { ...release, app_ids: ['other'] } }, { release: { ...release, hooks: ['hook'] } },
      { release: { ...release, mcp_servers: [{ key: 'other' }] } },
    ]) {
      ctx.result.detail = { ...detail, ...patch }
      const res = await ctx.get(id + '/skills/design')
      assert.equal(res.status, 403)
      assert.ok(!(await res.text()).includes('private'))
    }
    ctx.result.detail = detail
    assert.equal((await ctx.get(id + '/skills/undeclared')).status, 403)
    assert.ok(ctx.calls.every(url => url.endsWith(id)))
    for (const patch of [
      { plugin_id: 'other' }, { name: 'other' }, { skill_md_contents: 'https://example.invalid/?signature=private' },
      { status: 'DISABLED' }, { enabled: false }, { disabled_reason: 'plan_not_eligible' },
      { skill_md_contents: '图'.repeat(22_000) }, { skill_md_contents: 'x'.repeat(600_000) },
    ]) {
      ctx.result.skill = { ...skill, ...patch }
      assert.equal((await ctx.get(id + '/skills/design')).status, 403)
    }
    ctx.result.status = 401
    const res = await ctx.get(id)
    assert.equal(res.status, 403)
    assert.ok(!(await res.text()).includes('private'))
  })
})
