/**
 * Unit tests for OCV5-1117 Developer API gateway primitives:
 *   - developerApiPolicy (runtime flavor + OC_DEVELOPER_API_PUBLIC override)
 *   - headerSanitizer (zero-trust inbound header filter + API key URL/text redaction)
 *   - ExternalGatewayRateLimiter (sliding-window per-key RPM + concurrency guard)
 *   - matchExternalDeveloperRoute (all 3 protocols + legacy aliases + 405/404)
 *   - router sanitizeCommercialLogPath redaction
 *
 * Run: npx tsx --test src/__tests__/externalGateway.unit.test.ts
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'
import type { Dispatcher, request } from 'undici'

import { ANTIGRAVITY_QUOTA_USER_AGENT } from '../account-pool/antigravityQuota.js'
import { directEgressDispatcher } from '../account-pool/egressDispatcher.js'
import { acceptLanguageForRegion } from '../account-pool/persona.js'
import { makeApiKeyIdentityStrategy } from '../auth/apiKeyIdentity.js'
import type { ApiKeyRepo, ApiKeyRow } from '../auth/apiKeyRepo.js'
import {
  _resetRuntimeDeveloperApiFlavorForTests,
  isDeveloperApiPublic,
  setRuntimeDeveloperApiFlavor,
} from '../auth/developerApiPolicy.js'
import type { ModelPricing, PricingCache } from '../billing/pricing.js'
import {
  CODEX_EXTERNAL_DEFAULT_ORIGINATOR,
  CODEX_EXTERNAL_DEFAULT_USER_AGENT,
} from '../http/codexUpstreamHeaders.js'
import { makeAntigravityDriver } from '../http/proxy/externalGateway/drivers/antigravityDriver.js'
import { makeCodexDriver } from '../http/proxy/externalGateway/drivers/codexDriver.js'
import { makeStaticAndAnthropicDriver } from '../http/proxy/externalGateway/drivers/staticAndAnthropicDriver.js'
import { makeExternalDeveloperApiHandler } from '../http/proxy/externalGateway/handler.js'
import {
  isBlockedInboundHeader,
  redactApiKeyFromUrl,
  redactApiKeyText,
  sanitizeInboundHeaders,
} from '../http/proxy/externalGateway/headerSanitizer.js'
import { ExternalGatewayRateLimiter } from '../http/proxy/externalGateway/rateLimiter.js'
import { matchExternalDeveloperRoute } from '../http/proxy/externalGateway/routeMatch.js'
import { sanitizeCommercialLogPath } from '../http/router.js'

describe('developerApiPolicy — selfhost vs commercial + env override', () => {
  test('explicit OC_DEVELOPER_API_PUBLIC env wins over selfhost/commercial flavor', () => {
    _resetRuntimeDeveloperApiFlavorForTests()
    try {
      setRuntimeDeveloperApiFlavor(true)
      assert.equal(isDeveloperApiPublic({ env: {} }), true)
      assert.equal(isDeveloperApiPublic({ env: { OC_DEVELOPER_API_PUBLIC: '0' } }), false)
      assert.equal(isDeveloperApiPublic({ env: { OC_DEVELOPER_API_PUBLIC: 'false' } }), false)

      setRuntimeDeveloperApiFlavor(false)
      assert.equal(isDeveloperApiPublic({ env: {} }), false)
      assert.equal(isDeveloperApiPublic({ env: { OC_DEVELOPER_API_PUBLIC: '1' } }), true)
      assert.equal(isDeveloperApiPublic({ env: { OC_DEVELOPER_API_PUBLIC: 'true' } }), true)
      assert.equal(isDeveloperApiPublic({ isSelfhost: true, env: {} }), true)
      assert.equal(isDeveloperApiPublic({ isSelfhost: false, env: {} }), false)
    } finally {
      _resetRuntimeDeveloperApiFlavorForTests()
    }
  })
})

describe('headerSanitizer — zero-trust inbound filter & redaction', () => {
  test('blocks all caller identity, IP, UA, SDK, cookie, and auth headers', () => {
    const cleaned = sanitizeInboundHeaders({
      'user-agent': 'Mozilla/5.0 Chrome/120',
      'accept-language': 'zh-CN,zh;q=0.9',
      'x-forwarded-for': '203.0.113.5',
      'x-forwarded-proto': 'https',
      'x-real-ip': '203.0.113.5',
      'cf-connecting-ip': '203.0.113.5',
      'cf-ray': 'abc123',
      origin: 'https://evil.example',
      referer: 'https://evil.example/app',
      cookie: 'oc_session=secret',
      'x-stainless-os': 'macOS',
      'x-stainless-lang': 'python',
      authorization: `Bearer sk-oc.abcd1234.${'a'.repeat(48)}`,
      'x-api-key': `sk-oc.abcd1234.${'a'.repeat(48)}`,
      'x-goog-api-key': `sk-oc.abcd1234.${'a'.repeat(48)}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
      'x-custom-untrusted': 'drop-me',
    })

    assert.deepEqual(cleaned, {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
    })
    assert.equal(isBlockedInboundHeader('X-Stainless-Runtime'), true)
    assert.equal(isBlockedInboundHeader('X-Forwarded-Host'), true)
    assert.equal(isBlockedInboundHeader('User-Agent'), true)
  })

  test('redacts ?key= query params and raw sk-oc / oc-cc tokens', () => {
    const sk = `sk-oc.abcd1234.${'a'.repeat(48)}`
    const legacy = `oc-cc.wxyz5678.${'b'.repeat(48)}`
    assert.equal(
      redactApiKeyFromUrl(`/api/v1beta/models/gemini-4-neon:generateContent?alt=sse&key=${sk}`),
      '/api/v1beta/models/gemini-4-neon:generateContent?alt=sse&key=[REDACTED]',
    )
    assert.equal(
      redactApiKeyFromUrl('/api/v1beta/models?key=plain_secret&foo=1'),
      '/api/v1beta/models?key=[REDACTED]&foo=1',
    )
    assert.equal(
      redactApiKeyText(`failed auth for ${sk} and ${legacy}`),
      'failed auth for [REDACTED_API_KEY] and [REDACTED_API_KEY]',
    )
    assert.equal(
      sanitizeCommercialLogPath(`/api/v1beta/models/x?key=${sk}`),
      '/api/v1beta/models/x?key=[REDACTED]',
    )
  })
})

describe('ExternalGatewayRateLimiter — sliding-window RPM & concurrency guard', () => {
  test('enforces custom per-key rpmLimit and recovers after 60s window', () => {
    let now = 1_000_000
    const limiter = new ExternalGatewayRateLimiter({
      defaultRpmLimit: 60,
      defaultMaxConcurrency: 8,
      now: () => now,
    })

    const a1 = limiter.tryAcquire(1n, { rpmLimit: 2 })
    assert.equal(a1.allowed, true)
    if (a1.allowed) a1.release()

    now += 10_000
    const a2 = limiter.tryAcquire(1n, { rpmLimit: 2 })
    assert.equal(a2.allowed, true)
    if (a2.allowed) a2.release()

    now += 10_000
    const a3 = limiter.tryAcquire(1n, { rpmLimit: 2 })
    assert.equal(a3.allowed, false)
    if (!a3.allowed) {
      assert.equal(a3.reason, 'rpm_exceeded')
      assert.equal(a3.limit, 2)
      assert.ok(a3.retryAfterSec >= 1)
    }

    // Advance past 60s from first timestamp (1_000_000 + 60_001)
    now = 1_060_001
    const a4 = limiter.tryAcquire(1n, { rpmLimit: 2 })
    assert.equal(a4.allowed, true)
    if (a4.allowed) a4.release()
  })

  test('enforces per-key concurrency cap and idempotent release()', () => {
    const limiter = new ExternalGatewayRateLimiter({
      defaultRpmLimit: 100,
      defaultMaxConcurrency: 2,
    })
    const r1 = limiter.tryAcquire(42n)
    const r2 = limiter.tryAcquire(42n)
    assert.equal(r1.allowed, true)
    assert.equal(r2.allowed, true)
    assert.equal(limiter.getInflight(42n), 2)

    const r3 = limiter.tryAcquire(42n)
    assert.equal(r3.allowed, false)
    if (!r3.allowed) assert.equal(r3.reason, 'concurrency_exceeded')

    if (r1.allowed) {
      r1.release()
      r1.release() // idempotent
    }
    assert.equal(limiter.getInflight(42n), 1)

    const r4 = limiter.tryAcquire(42n)
    assert.equal(r4.allowed, true)
    if (r4.allowed) r4.release()
    if (r2.allowed) r2.release()
    assert.equal(limiter.getInflight(42n), 0)
  })
})

describe('matchExternalDeveloperRoute — all Section 3.5 endpoints', () => {
  const emptyParams = new URLSearchParams()

  test('OpenAI endpoints', () => {
    assert.deepEqual(matchExternalDeveloperRoute('GET', '/api/v1/models', emptyParams), {
      kind: 'models',
      protocol: 'openai_chat',
    })
    assert.deepEqual(
      matchExternalDeveloperRoute('GET', '/api/v1/models/gpt-6.2-astra', emptyParams),
      { kind: 'models', protocol: 'openai_chat' },
    )
    assert.deepEqual(matchExternalDeveloperRoute('GET', '/api/v1/usage', emptyParams), {
      kind: 'usage',
      protocol: 'openai_chat',
    })
    assert.deepEqual(matchExternalDeveloperRoute('POST', '/api/v1/chat/completions', emptyParams), {
      kind: 'inference',
      protocol: 'openai_chat',
    })
    assert.deepEqual(matchExternalDeveloperRoute('POST', '/api/v1/responses', emptyParams), {
      kind: 'inference',
      protocol: 'openai_responses',
    })
  })

  test('Anthropic endpoints + legacy /api/anthropic/* aliases', () => {
    assert.deepEqual(matchExternalDeveloperRoute('POST', '/api/v1/messages', emptyParams), {
      kind: 'inference',
      protocol: 'anthropic',
    })
    assert.deepEqual(
      matchExternalDeveloperRoute('POST', '/api/v1/messages/count_tokens', emptyParams),
      { kind: 'count_tokens', protocol: 'anthropic' },
    )
    assert.deepEqual(
      matchExternalDeveloperRoute('POST', '/api/anthropic/v1/messages', emptyParams),
      { kind: 'inference', protocol: 'anthropic' },
    )
    assert.deepEqual(
      matchExternalDeveloperRoute('POST', '/api/anthropic/v1/messages/count_tokens', emptyParams),
      { kind: 'count_tokens', protocol: 'anthropic' },
    )
    assert.deepEqual(matchExternalDeveloperRoute('GET', '/api/anthropic/v1/models', emptyParams), {
      kind: 'models',
      protocol: 'anthropic',
    })
    assert.deepEqual(matchExternalDeveloperRoute('GET', '/api/anthropic/v1/usage', emptyParams), {
      kind: 'usage',
      protocol: 'anthropic',
    })
  })

  test('Gemini endpoints + /api/gemini/v1beta/* aliases', () => {
    assert.deepEqual(matchExternalDeveloperRoute('GET', '/api/v1beta/models', emptyParams), {
      kind: 'models',
      protocol: 'gemini',
    })
    assert.deepEqual(
      matchExternalDeveloperRoute('GET', '/api/v1beta/models/gemini-4-neon', emptyParams),
      { kind: 'models', protocol: 'gemini' },
    )
    assert.deepEqual(
      matchExternalDeveloperRoute(
        'POST',
        '/api/v1beta/models/gemini-4-neon:generateContent',
        emptyParams,
      ),
      {
        kind: 'inference',
        protocol: 'gemini',
        geminiModel: 'gemini-4-neon',
        geminiStream: false,
        geminiAltSse: false,
      },
    )
    assert.deepEqual(
      matchExternalDeveloperRoute(
        'POST',
        '/api/v1beta/models/gemini-4-neon:streamGenerateContent',
        new URLSearchParams('alt=sse'),
      ),
      {
        kind: 'inference',
        protocol: 'gemini',
        geminiModel: 'gemini-4-neon',
        geminiStream: true,
        geminiAltSse: true,
      },
    )
    assert.deepEqual(
      matchExternalDeveloperRoute(
        'POST',
        '/api/gemini/v1beta/models/gemini-4-neon:countTokens',
        emptyParams,
      ),
      {
        kind: 'count_tokens',
        protocol: 'gemini',
        geminiModel: 'gemini-4-neon',
      },
    )
  })

  test('method_not_allowed & not_found', () => {
    assert.deepEqual(matchExternalDeveloperRoute('GET', '/api/v1/chat/completions', emptyParams), {
      kind: 'method_not_allowed',
      protocol: 'openai_chat',
      allow: 'POST',
    })
    assert.deepEqual(matchExternalDeveloperRoute('POST', '/api/v1/models', emptyParams), {
      kind: 'method_not_allowed',
      protocol: 'openai_chat',
      allow: 'GET',
    })
    assert.deepEqual(matchExternalDeveloperRoute('POST', '/api/v1/unknown', emptyParams), {
      kind: 'not_found',
      protocol: 'openai_chat',
    })
  })
})

function makePricingRow(model_id: string, display_name: string): ModelPricing {
  return {
    model_id,
    display_name,
    input_per_mtok: 300n,
    output_per_mtok: 1500n,
    cache_read_per_mtok: 30n,
    cache_write_per_mtok: 375n,
    multiplier: '1.000',
    enabled: true,
    sort_order: 10,
    visibility: 'public',
    extra_system_prompt: null,
    default_effort: null,
    updated_at: new Date('2026-12-01T00:00:00Z'),
  }
}

function makeFakeCodexJwt(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    }),
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

function makeUndiciJsonResponse(statusCode: number, json: unknown) {
  const text = JSON.stringify(json)
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: Object.assign(Readable.from([Buffer.from(text, 'utf8')]), {
      json: async () => json,
      text: async () => text,
    }),
  } as unknown as Awaited<ReturnType<typeof request>>
}

function makeUndiciSseResponse(statusCode: number, chunks: string[]) {
  return {
    statusCode,
    headers: { 'content-type': 'text/event-stream' },
    body: Readable.from(chunks.map((c) => Buffer.from(c, 'utf8'))),
  } as unknown as Awaited<ReturnType<typeof request>>
}

describe('Cross-slice end-to-end in-process pipeline (OCV5-1117)', () => {
  test('OpenAI->Antigravity, Anthropic(+legacy)->Codex(JP persona), Gemini(?key=)->Antigravity stream+non-stream', async () => {
    const secretHex = 'a'.repeat(48)
    const testApiKey = `sk-oc.e2ekey01.${secretHex}`
    const keyRow: ApiKeyRow = {
      id: 901n,
      userId: 777n,
      label: 'e2e-key',
      keyPrefix: 'e2ekey01',
      keyHash: createHash('sha256').update(Buffer.from(secretHex, 'hex')).digest(),
      createdAt: new Date('2026-12-01T00:00:00Z'),
      lastUsedAt: null,
      disabledAt: null,
      creditLimit: null,
      spentCredits: 0n,
      expiresAt: null,
      allowedModels: null,
      rpmLimit: 120,
    }

    const fakeRepo = {
      findByPrefix: async (prefix: string) => (prefix === 'e2ekey01' ? keyRow : null),
      touchLastUsed: async () => {},
    } as unknown as ApiKeyRepo

    const pricingRows = [
      makePricingRow('antigravity-gemini-4-neon', 'Gemini 4 Neon (Antigravity)'),
      makePricingRow('gpt-6.2-astra', 'GPT 6.2 Astra'),
    ]
    const pricingMap = new Map(pricingRows.map((r) => [r.model_id, r]))
    const pricing = {
      get: (id: string) => pricingMap.get(id) ?? null,
      listAll: () => [...pricingMap.values()],
    } as unknown as PricingCache

    const loadUserModelAuthz = async () => ({
      role: 'user' as const,
      grantedModelIds: new Set<string>(),
    })

    _resetRuntimeDeveloperApiFlavorForTests()
    setRuntimeDeveloperApiFlavor(true)

    const identityStrategy = makeApiKeyIdentityStrategy({
      repo: fakeRepo,
      loadUserModelAuthz,
      pricing,
    })

    const capturedAgCalls: Array<{
      url: string
      headers: Record<string, string>
      body: Record<string, unknown>
      dispatcher: Dispatcher | undefined
    }> = []
    const capturedCodexCalls: Array<{
      url: string
      headers: Record<string, string>
      body: Record<string, unknown>
      dispatcher: Dispatcher | undefined
    }> = []
    const settledCalls: Array<{ model: string; inputTokens: number; outputTokens: number }> = []
    const auditCalls: Array<{ protocol?: string; ttftMs?: number | null; statusCode: number }> = []
    const loggedPaths: string[] = []

    const agDispatcher = directEgressDispatcher()
    const codexDispatcher = directEgressDispatcher()
    const jpAcceptLanguage = acceptLanguageForRegion('JP')

    const agDriver = makeAntigravityDriver({
      clientSecret: () => 'test-ag-secret',
      selectGeminiApiKey: async () => null,
      pickAccount: async () => ({
        accountId: 301n,
        email: 'e2e@example.com',
        projectId: null,
      }),
      modelCoolingUntil: async () => null,
      releaseInflightFn: () => {},
      reportOutcome: async () => {},
      reportModelOutcome: async () => {},
      resolveEgress: async () => ({
        accountId: 301n,
        proxyId: 12n,
        dispatcher: agDispatcher,
        proxyRegion: 'US',
        personaTimezone: 'America/Los_Angeles',
        acceptLanguage: acceptLanguageForRegion('US'),
        isDirect: false,
      }),
      freshToken: async () => Buffer.from('ag-access-token-fixture', 'utf8'),
      requestFn: (async (url: string | URL, opts?: Record<string, unknown>) => {
        const urlStr = String(url)
        const headers = (opts?.headers ?? {}) as Record<string, string>
        const body = JSON.parse(String(opts?.body ?? '{}')) as Record<string, unknown>
        if (urlStr.includes(':loadCodeAssist')) {
          return makeUndiciJsonResponse(200, { cloudaicompanionProject: 'proj-e2e-1' })
        }
        const sig = opts?.signal as AbortSignal | undefined
        if (sig?.aborted) {
          throw new DOMException('This operation was aborted', 'AbortError')
        }
        capturedAgCalls.push({
          url: urlStr,
          headers,
          body,
          dispatcher: opts?.dispatcher as Dispatcher | undefined,
        })
        if (urlStr.includes(':streamGenerateContent')) {
          return makeUndiciSseResponse(200, [
            `data: ${JSON.stringify({
              response: {
                candidates: [
                  {
                    content: { role: 'model', parts: [{ text: 'Hello ' }] },
                  },
                ],
              },
            })}\n\n`,
            `data: ${JSON.stringify({
              response: {
                candidates: [
                  {
                    content: { role: 'model', parts: [{ text: 'from Gemini!' }] },
                    finishReason: 'STOP',
                  },
                ],
                usageMetadata: {
                  promptTokenCount: 14,
                  candidatesTokenCount: 6,
                  cachedContentTokenCount: 2,
                },
              },
            })}\n\n`,
          ])
        }
        return makeUndiciJsonResponse(200, {
          response: {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'Non-stream Gemini reply' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 11,
              candidatesTokenCount: 5,
            },
          },
        })
      }) as unknown as typeof request,
    })

    const codexDriver = makeCodexDriver({
      selectOpenAiApiKey: async () => null,
      pickAccount: async () => 401n,
      getTokenSnapshot: async () => ({
        id: 401n,
        token: Buffer.from(makeFakeCodexJwt('chatgpt-acct-e2e'), 'utf8'),
        refresh: null,
        expires_at: null,
      }),
      resolveEgress: async () => ({
        accountId: 401n,
        proxyId: 88n,
        dispatcher: codexDispatcher,
        proxyRegion: 'JP',
        personaTimezone: 'Asia/Tokyo',
        acceptLanguage: jpAcceptLanguage,
        personaDrifted: false,
      }),
      requestFn: (async (url: string | URL, opts?: Record<string, unknown>) => {
        const urlStr = String(url)
        const headers = (opts?.headers ?? {}) as Record<string, string>
        const body = JSON.parse(String(opts?.body ?? '{}')) as Record<string, unknown>
        const sig = opts?.signal as AbortSignal | undefined
        if (sig?.aborted) {
          throw new DOMException('This operation was aborted', 'AbortError')
        }
        capturedCodexCalls.push({
          url: urlStr,
          headers,
          body,
          dispatcher: opts?.dispatcher as Dispatcher | undefined,
        })
        return makeUndiciSseResponse(200, [
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_e2e_1' } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Konnichiwa ' })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'from Codex!' })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_e2e_1',
              status: 'completed',
              usage: {
                input_tokens: 20,
                output_tokens: 8,
                input_tokens_details: { cached_tokens: 4 },
              },
            },
          })}\n\n`,
        ])
      }) as unknown as typeof request,
    })

    const fakeLogger = {
      child: (meta: Record<string, unknown>) => {
        if (typeof meta.path === 'string') loggedPaths.push(meta.path)
        return fakeLogger
      },
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    }

    const handler = makeExternalDeveloperApiHandler({
      pgPool: {} as Pool,
      pricing,
      loadUserModelAuthz,
      resolveIdentity: (req) =>
        identityStrategy.resolve(req, { hostUuid: 'e2e-host', boundIp: '127.0.0.1' }),
      staticProviderKeys: {},
      antigravityClientSecret: () => 'test-ag-secret',
      isAnthropicApiKeyConfigured: () => false,
      readBalance: async () => 1_000_000n,
      settleUsage: (async (
        _pool: Pool,
        input: { model: string; usage: { inputTokens: number; outputTokens: number } },
      ) => {
        settledCalls.push({
          model: input.model,
          inputTokens: input.usage.inputTokens,
          outputTokens: input.usage.outputTokens,
        })
        return { costCredits: 10n, newBalance: 999_990n, overageCredits: 0n }
      }) as unknown as NonNullable<
        Parameters<typeof makeExternalDeveloperApiHandler>[0]['settleUsage']
      >,
      recordAudit: (async (
        _pool: Pool,
        row: { protocol?: string; ttftMs?: number | null; statusCode: number },
      ) => {
        auditCalls.push({
          protocol: row.protocol,
          ttftMs: row.ttftMs,
          statusCode: row.statusCode,
        })
      }) as unknown as NonNullable<
        Parameters<typeof makeExternalDeveloperApiHandler>[0]['recordAudit']
      >,
      executeAntigravity: agDriver,
      executeCodex: codexDriver,
      logger: fakeLogger as unknown as Parameters<
        typeof makeExternalDeveloperApiHandler
      >[0]['logger'],
    })

    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      // 1. OpenAI /api/v1/chat/completions -> Antigravity Gemini v1internal (cross-protocol IR + egress)
      const r1 = await fetch(`${baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${testApiKey}`,
          'content-type': 'application/json',
          'user-agent': 'EvilBrowser/9.9',
          'accept-language': 'zh-CN,zh;q=0.9',
          'x-forwarded-for': '203.0.113.42',
          'x-stainless-os': 'macOS',
        },
        body: JSON.stringify({
          model: 'gemini-4-neon',
          stream: true,
          messages: [{ role: 'user', content: 'Say hi' }],
        }),
      })
      assert.equal(r1.status, 200)
      const r1Text = await r1.text()
      assert.match(r1Text, /"object":"chat\.completion\.chunk"/)
      assert.match(r1Text, /Hello /)
      assert.match(r1Text, /from Gemini!/)
      assert.match(r1Text, /data: \[DONE\]/)

      assert.equal(capturedAgCalls.length, 1)
      assert.match(capturedAgCalls[0]!.url, /v1internal:streamGenerateContent\?alt=sse$/)
      assert.equal(capturedAgCalls[0]!.dispatcher, agDispatcher)
      assert.equal(capturedAgCalls[0]!.headers['user-agent'], ANTIGRAVITY_QUOTA_USER_AGENT)
      assert.equal(capturedAgCalls[0]!.headers['accept-language'], acceptLanguageForRegion('US'))
      assert.equal(capturedAgCalls[0]!.headers['x-forwarded-for'], undefined)
      assert.equal(capturedAgCalls[0]!.headers['x-stainless-os'], undefined)
      assert.equal(capturedAgCalls[0]!.body.project, 'proj-e2e-1')

      // 2a. Anthropic /api/v1/messages (streaming) -> Codex Responses (JP proxy-region Accept-Language)
      const r2 = await fetch(`${baseUrl}/api/v1/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': testApiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
          'user-agent': 'AnthropicSDK-Leak/1.0',
          'accept-language': 'zh-CN,zh;q=0.9',
          'x-forwarded-for': '198.51.100.7',
          cookie: 'oc_session=should_never_leak',
        },
        body: JSON.stringify({
          model: 'gpt-6.2-astra',
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: 'Greet me' }],
        }),
      })
      assert.equal(r2.status, 200)
      const r2Text = await r2.text()
      assert.match(r2Text, /event: message_start/)
      assert.match(r2Text, /Konnichiwa /)
      assert.match(r2Text, /from Codex!/)
      assert.match(r2Text, /event: message_stop/)

      // 2b. Legacy alias /api/anthropic/v1/messages (non-stream aggregation over Codex SSE!)
      const r2b = await fetch(`${baseUrl}/api/anthropic/v1/messages`, {
        method: 'POST',
        headers: {
          'x-api-key': testApiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-6.2-astra',
          max_tokens: 128,
          stream: false,
          messages: [{ role: 'user', content: 'Greet non-stream' }],
        }),
      })
      assert.equal(r2b.status, 200)
      const r2bJson = (await r2b.json()) as {
        type: string
        role: string
        content: Array<{ type: string; text: string }>
      }
      assert.equal(r2bJson.type, 'message')
      assert.equal(r2bJson.role, 'assistant')
      assert.equal(r2bJson.content[0]?.text, 'Konnichiwa from Codex!')

      assert.equal(capturedCodexCalls.length, 2)
      for (const call of capturedCodexCalls) {
        assert.equal(call.url, 'https://chatgpt.com/backend-api/codex/responses')
        assert.equal(call.dispatcher, codexDispatcher)
        assert.equal(call.headers['user-agent'], CODEX_EXTERNAL_DEFAULT_USER_AGENT)
        assert.equal(call.headers.originator, CODEX_EXTERNAL_DEFAULT_ORIGINATOR)
        assert.equal(call.headers['accept-language'], jpAcceptLanguage)
        assert.equal(call.headers['chatgpt-account-id'], 'chatgpt-acct-e2e')
        assert.equal(call.headers['x-forwarded-for'], undefined)
        assert.equal(call.headers.cookie, undefined)
        assert.equal(call.body.store, false)
        assert.equal(call.body.stream, true)
      }

      // 3a. Gemini :streamGenerateContent?alt=sse with ?key=sk-oc...
      const r3a = await fetch(
        `${baseUrl}/api/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&key=${encodeURIComponent(testApiKey)}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'GoogleGenAI-Leak/1.0',
            'x-forwarded-for': '192.0.2.99',
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Stream gemini' }] }],
          }),
        },
      )
      assert.equal(r3a.status, 200)
      const r3aText = await r3a.text()
      assert.match(r3aText, /Hello /)
      assert.match(r3aText, /from Gemini!/)

      // 3b. Gemini :generateContent (non-stream) with ?key=sk-oc...
      // Antigravity OAuth pool always uses :streamGenerateContent?alt=sse upstream and aggregates in handler.ts
      const r3b = await fetch(
        `${baseUrl}/api/v1beta/models/gemini-4-neon:generateContent?key=${encodeURIComponent(testApiKey)}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'GoogleGenAI-Leak/1.0',
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Non-stream gemini' }] }],
          }),
        },
      )
      assert.equal(r3b.status, 200)
      const r3bJson = (await r3b.json()) as {
        candidates: Array<{ content: { parts: Array<{ text: string }> } }>
      }
      assert.equal(r3bJson.candidates[0]?.content.parts[0]?.text, 'Hello from Gemini!')

      // Verify zero caller header leak & zero raw API key leak in logged paths or upstream calls
      assert.equal(capturedAgCalls.length, 3)
      for (const call of capturedAgCalls) {
        assert.match(call.url, /v1internal:streamGenerateContent\?alt=sse$/)
        assert.equal(call.headers['user-agent'], ANTIGRAVITY_QUOTA_USER_AGENT)
        assert.equal(call.headers['x-forwarded-for'], undefined)
        assert.equal(call.headers['x-goog-api-key'], undefined)
        assert.ok(!call.url.includes(testApiKey), 'upstream URL must never contain caller key')
      }
      for (const p of loggedPaths) {
        assert.ok(!p.includes(testApiKey), 'logged path must never contain raw API key')
      }
      // Verify billing + audit recorded all 5 requests with correct protocols
      assert.equal(settledCalls.length, 5)
      assert.deepEqual(
        auditCalls.map((a) => a.protocol),
        ['openai_chat', 'anthropic', 'anthropic', 'gemini', 'gemini'],
      )
    } finally {
      _resetRuntimeDeveloperApiFlavorForTests()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('codexDriver auto-refreshes expiring token within 5m skew and zeroes all buffers', async () => {
    const fixedNow = Date.parse('2026-12-07T00:00:00Z')
    const staleTokenBuf = Buffer.from(makeFakeCodexJwt('stale-acct'), 'utf8')
    const staleRefreshBuf = Buffer.from('stale-refresh-token', 'utf8')
    const refreshedTokenBuf = Buffer.from(makeFakeCodexJwt('fresh-acct'), 'utf8')
    const refreshedRefreshBuf = Buffer.from('fresh-refresh-token', 'utf8')
    const rereadTokenBuf = Buffer.from(makeFakeCodexJwt('fresh-acct'), 'utf8')
    const rereadRefreshBuf = Buffer.from('fresh-refresh-token', 'utf8')

    let snapReads = 0
    let refreshCalls = 0
    let capturedAuthHeader = ''
    let capturedChatGptAccountId = ''

    const driver = makeCodexDriver({
      selectOpenAiApiKey: async () => null,
      pickAccount: async () => 502n,
      now: () => fixedNow,
      getTokenSnapshot: async () => {
        snapReads += 1
        if (snapReads === 1) {
          return {
            id: 502n,
            token: staleTokenBuf,
            refresh: staleRefreshBuf,
            // 2 minutes left (< 5m skew) -> must trigger refresh
            expires_at: new Date(fixedNow + 2 * 60 * 1000),
          }
        }
        return {
          id: 502n,
          token: rereadTokenBuf,
          refresh: rereadRefreshBuf,
          expires_at: new Date(fixedNow + 60 * 60 * 1000),
        }
      },
      refreshAccountToken: async (aid) => {
        assert.equal(aid, 502n)
        refreshCalls += 1
        return {
          token: refreshedTokenBuf,
          refresh: refreshedRefreshBuf,
          expires_at: new Date(fixedNow + 60 * 60 * 1000),
          plan: 'pro',
        }
      },
      resolveEgress: async () => ({
        accountId: 502n,
        proxyId: 1n,
        dispatcher: directEgressDispatcher(),
        proxyRegion: 'US',
        personaTimezone: 'America/Los_Angeles',
        acceptLanguage: acceptLanguageForRegion('US'),
        personaDrifted: false,
      }),
      requestFn: (async (_url: string | URL, opts?: Record<string, unknown>) => {
        const headers = (opts?.headers ?? {}) as Record<string, string>
        capturedAuthHeader = headers.authorization ?? ''
        capturedChatGptAccountId = headers['chatgpt-account-id'] ?? ''
        return makeUndiciSseResponse(200, [
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_refresh_1',
              status: 'completed',
              usage: { input_tokens: 5, output_tokens: 1 },
            },
          })}\n\n`,
        ])
      }) as unknown as typeof request,
    })

    const result = await driver({
      requestId: 'req-refresh-1',
      userId: 777n,
      apiKeyId: 901n,
      inboundProtocol: 'openai_responses',
      publicModel: 'gpt-6.2-astra',
      canonicalModel: 'gpt-6.2-astra',
      upstreamModel: 'gpt-6.2-astra',
      providerId: 'openai',
      engine: 'codex',
      stream: true,
      rawBody: {},
      canonicalRequest: {
        model: 'gpt-6.2-astra',
        system: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [],
        stream: true,
      },
      signal: new AbortController().signal,
    })

    assert.equal(result.ok, true)
    assert.equal(refreshCalls, 1)
    assert.equal(snapReads, 2)
    assert.equal(capturedAuthHeader, `Bearer ${makeFakeCodexJwt('fresh-acct')}`)
    assert.equal(capturedChatGptAccountId, 'fresh-acct')
    // All 6 credential buffers must be zeroed
    for (const buf of [
      staleTokenBuf,
      staleRefreshBuf,
      refreshedTokenBuf,
      refreshedRefreshBuf,
      rereadTokenBuf,
      rereadRefreshBuf,
    ]) {
      assert.ok(
        buf.every((b) => b === 0),
        'credential buffer must be zeroed after use',
      )
    }
  })
})

describe('Cross-environment upstream parity (OCV5-1123)', () => {
  test('zero x-request-id & fingerprint leak + identical upstream headers/body across Env A & Env B and all 4 protocols', async () => {
    const secretHex = 'b'.repeat(48)
    const testApiKey = `sk-oc.parity01.${secretHex}`
    const keyRow: ApiKeyRow = {
      id: 902n,
      userId: 888n,
      label: 'parity-key',
      keyPrefix: 'parity01',
      keyHash: createHash('sha256').update(Buffer.from(secretHex, 'hex')).digest(),
      createdAt: new Date('2026-12-01T00:00:00Z'),
      lastUsedAt: null,
      disabledAt: null,
      creditLimit: null,
      spentCredits: 0n,
      expiresAt: null,
      allowedModels: null,
      rpmLimit: 120,
    }

    const fakeRepo = {
      findByPrefix: async (prefix: string) => (prefix === 'parity01' ? keyRow : null),
      touchLastUsed: async () => {},
    } as unknown as ApiKeyRepo

    const pricingRows = [
      makePricingRow('antigravity-gemini-4-neon', 'Gemini 4 Neon (Antigravity)'),
      makePricingRow('gpt-6.2-astra', 'GPT 6.2 Astra'),
      makePricingRow('gemini-4-argon-contributor', 'Gemini 4 Argon (Go)'),
      makePricingRow('mimo-v2.5-go', 'MiMo v2.5 (Go)'),
      makePricingRow('opencode-gpt-6-luna', 'GPT 6 Luna (Go)'),
      makePricingRow('deepseek-v4-flash', 'DeepSeek V4 Flash (Go)'),
      makePricingRow('MiniMax-M4', 'MiniMax M4'),
    ]
    const pricingMap = new Map(pricingRows.map((r) => [r.model_id, r]))
    const pricing = {
      get: (id: string) => pricingMap.get(id) ?? null,
      listAll: () => [...pricingMap.values()],
    } as unknown as PricingCache

    const loadUserModelAuthz = async () => ({
      role: 'user' as const,
      grantedModelIds: new Set<string>(),
    })

    _resetRuntimeDeveloperApiFlavorForTests()
    setRuntimeDeveloperApiFlavor(true)

    const identityStrategy = makeApiKeyIdentityStrategy({
      repo: fakeRepo,
      loadUserModelAuthz,
      pricing,
    })

    const capturedAgCalls: Array<{
      url: string
      headers: Record<string, string>
      body: Record<string, unknown>
    }> = []
    const capturedAgFreshTokenLangs: Array<string | undefined> = []
    const capturedCodexCalls: Array<{
      url: string
      headers: Record<string, string>
      body: Record<string, unknown>
    }> = []
    const capturedStaticCalls: Array<{
      url: string
      headers: Record<string, string>
      body: Record<string, unknown>
    }> = []

    const usAcceptLanguage = acceptLanguageForRegion('US')
    const jpAcceptLanguage = acceptLanguageForRegion('JP')

    const agDriver = makeAntigravityDriver({
      clientSecret: () => 'test-ag-secret',
      selectGeminiApiKey: async () => null,
      pickAccount: async () => ({
        accountId: 302n,
        email: 'parity@example.com',
        projectId: null,
      }),
      modelCoolingUntil: async () => null,
      releaseInflightFn: () => {},
      reportOutcome: async () => {},
      reportModelOutcome: async () => {},
      resolveEgress: async () => ({
        accountId: 302n,
        proxyId: 12n,
        dispatcher: directEgressDispatcher(),
        proxyRegion: 'US',
        personaTimezone: 'America/Los_Angeles',
        acceptLanguage: usAcceptLanguage,
        isDirect: false,
      }),
      freshToken: async (_accountId, opts) => {
        capturedAgFreshTokenLangs.push(opts.acceptLanguage)
        return Buffer.from('ag-access-token-parity', 'utf8')
      },
      requestFn: (async (url: string | URL, opts?: Record<string, unknown>) => {
        const urlStr = String(url)
        const headers = (opts?.headers ?? {}) as Record<string, string>
        const body = JSON.parse(String(opts?.body ?? '{}')) as Record<string, unknown>
        if (urlStr.includes(':loadCodeAssist')) {
          return makeUndiciJsonResponse(200, { cloudaicompanionProject: 'proj-parity-1' })
        }
        capturedAgCalls.push({ url: urlStr, headers, body })
        return makeUndiciSseResponse(200, [
          `data: ${JSON.stringify({
            response: {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'ag-ok' }] },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
            },
          })}\n\n`,
        ])
      }) as unknown as typeof request,
    })

    const codexDriver = makeCodexDriver({
      selectOpenAiApiKey: async () => null,
      pickAccount: async () => 402n,
      getTokenSnapshot: async () => ({
        id: 402n,
        token: Buffer.from(makeFakeCodexJwt('chatgpt-acct-parity'), 'utf8'),
        refresh: null,
        expires_at: null,
      }),
      resolveEgress: async () => ({
        accountId: 402n,
        proxyId: 88n,
        dispatcher: directEgressDispatcher(),
        proxyRegion: 'JP',
        personaTimezone: 'Asia/Tokyo',
        acceptLanguage: jpAcceptLanguage,
        personaDrifted: false,
      }),
      requestFn: (async (url: string | URL, opts?: Record<string, unknown>) => {
        const urlStr = String(url)
        const headers = (opts?.headers ?? {}) as Record<string, string>
        const body = JSON.parse(String(opts?.body ?? '{}')) as Record<string, unknown>
        capturedCodexCalls.push({ url: urlStr, headers, body })
        return makeUndiciSseResponse(200, [
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'codex-ok' })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_parity_1',
              status: 'completed',
              usage: { input_tokens: 10, output_tokens: 2 },
            },
          })}\n\n`,
        ])
      }) as unknown as typeof request,
    })

    const staticDriver = makeStaticAndAnthropicDriver({
      staticProviderKeys: {
        opencodego: 'go-key-1',
        minimax: 'mm-key-1',
      },
      selectPoolApiKey: async () => null,
      poolHasMembers: () => false,
      requestFn: (async (url: string | URL, opts?: Record<string, unknown>) => {
        const urlStr = String(url)
        const headers = (opts?.headers ?? {}) as Record<string, string>
        const body = JSON.parse(String(opts?.body ?? '{}')) as Record<string, unknown>
        capturedStaticCalls.push({ url: urlStr, headers, body })

        if (urlStr.includes('/models/')) {
          return makeUndiciJsonResponse(200, {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'go-gemini-ok' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2 },
          })
        }
        if (urlStr.endsWith('/chat/completions')) {
          return makeUndiciJsonResponse(200, {
            id: 'chat_1',
            choices: [{ message: { role: 'assistant', content: 'go-chat-ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 2 },
          })
        }
        if (urlStr.endsWith('/responses')) {
          return makeUndiciJsonResponse(200, {
            id: 'resp_go_1',
            status: 'completed',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'go-resp-ok' }] }],
            usage: { input_tokens: 8, output_tokens: 2 },
          })
        }
        return makeUndiciJsonResponse(200, {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'anthropic-ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 8, output_tokens: 2 },
        })
      }) as unknown as typeof request,
    })

    const handler = makeExternalDeveloperApiHandler({
      pgPool: {} as Pool,
      pricing,
      loadUserModelAuthz,
      resolveIdentity: (req) =>
        identityStrategy.resolve(req, { hostUuid: 'parity-host', boundIp: '127.0.0.1' }),
      staticProviderKeys: { opencodego: 'go-key-1', minimax: 'mm-key-1' },
      antigravityClientSecret: () => 'test-ag-secret',
      isAnthropicApiKeyConfigured: () => false,
      readBalance: async () => 1_000_000n,
      settleUsage: (async () => ({
        costCredits: 10n,
        newBalance: 999_990n,
        overageCredits: 0n,
      })) as unknown as NonNullable<
        Parameters<typeof makeExternalDeveloperApiHandler>[0]['settleUsage']
      >,
      recordAudit: (async () => {}) as unknown as NonNullable<
        Parameters<typeof makeExternalDeveloperApiHandler>[0]['recordAudit']
      >,
      executeAntigravity: agDriver,
      executeCodex: codexDriver,
      executeStaticOrAnthropic: staticDriver,
    })

    const server = createServer((req, res) => {
      void handler(req, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    const envAHeaders = {
      'user-agent': 'OpenAI-Python/1.55.0 (macOS)',
      'accept-language': 'zh-CN,zh;q=0.9',
      'x-request-id': 'client-mac-999',
      'x-forwarded-for': '1.2.3.4',
      'x-stainless-os': 'macOS',
    }
    const envBHeaders = {
      'user-agent': 'curl/8.7.1 (Windows)',
      'accept-language': 'de-DE,de;q=0.9',
      'x-request-id': 'client-win-888',
      'cf-connecting-ip': '5.6.7.8',
    }

    async function postAllFourProtocols(
      model: string,
      envHeaders: Record<string, string>,
      expectedClientReqId: string,
    ) {
      const rChat = await fetch(`${baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: { ...envHeaders, authorization: `Bearer ${testApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          messages: [
            { role: 'system', content: 'Be brief.' },
            { role: 'user', content: 'Hello' },
          ],
        }),
      })
      assert.equal(rChat.status, 200)
      assert.equal(rChat.headers.get('x-request-id'), expectedClientReqId)
      await rChat.text()

      const rResp = await fetch(`${baseUrl}/api/v1/responses`, {
        method: 'POST',
        headers: { ...envHeaders, authorization: `Bearer ${testApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          instructions: 'Be brief.',
          input: 'Hello',
        }),
      })
      assert.equal(rResp.status, 200)
      assert.equal(rResp.headers.get('x-request-id'), expectedClientReqId)
      await rResp.text()

      const rAnth = await fetch(`${baseUrl}/api/v1/messages`, {
        method: 'POST',
        headers: {
          ...envHeaders,
          'x-api-key': testApiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          max_tokens: 128,
          stream: false,
          system: 'Be brief.',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
      })
      assert.equal(rAnth.status, 200)
      assert.equal(rAnth.headers.get('x-request-id'), expectedClientReqId)
      await rAnth.text()

      const rGem = await fetch(
        `${baseUrl}/api/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(testApiKey)}`,
        {
          method: 'POST',
          headers: { ...envHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: 'Be brief.' }] },
            generation_config: { temperature: 0.2, max_output_tokens: 128 },
            cached_content: 'cachedContents/should-be-stripped',
            contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
          }),
        },
      )
      assert.equal(rGem.status, 200)
      assert.equal(rGem.headers.get('x-request-id'), expectedClientReqId)
      await rGem.text()
    }

    try {
      // 1. Antigravity: Env A vs Env B across all 4 protocols
      await postAllFourProtocols('gemini-4-neon', envAHeaders, 'client-mac-999')
      await postAllFourProtocols('gemini-4-neon', envBHeaders, 'client-win-888')

      assert.equal(capturedAgCalls.length, 8)
      assert.equal(capturedAgFreshTokenLangs.length, 8)
      for (const lang of capturedAgFreshTokenLangs) {
        assert.equal(lang, usAcceptLanguage)
      }
      const agReqIds = new Set<string>()
      for (const call of capturedAgCalls) {
        assert.equal(
          call.url,
          'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
        )
        assert.equal(call.headers['user-agent'], ANTIGRAVITY_QUOTA_USER_AGENT)
        assert.equal(call.headers['accept-language'], usAcceptLanguage)
        assert.equal(call.headers.accept, 'text/event-stream')
        assert.equal(call.headers['x-request-id'], undefined)
        assert.equal(call.headers['x-forwarded-for'], undefined)
        assert.equal(call.headers['cf-connecting-ip'], undefined)
        assert.equal(call.headers['x-stainless-os'], undefined)

        const reqId = String(call.body.requestId ?? '')
        assert.match(reqId, /^req_/)
        assert.ok(!reqId.includes('client-mac-999') && !reqId.includes('client-win-888'))
        agReqIds.add(reqId)

        const innerReq = call.body.request as Record<string, unknown>
        assert.ok(Array.isArray(innerReq.contents))
        assert.ok(innerReq.systemInstruction !== undefined)
        assert.equal(innerReq.system_instruction, undefined)
        assert.equal(innerReq.generation_config, undefined)
        assert.equal(innerReq.cached_content, undefined)
        assert.equal(innerReq.cachedContent, undefined)
      }
      assert.equal(agReqIds.size, 8, 'every upstream v1internal requestId must be freshly generated')

      // 2. Codex: Env A vs Env B across all 4 protocols
      await postAllFourProtocols('gpt-6.2-astra', envAHeaders, 'client-mac-999')
      await postAllFourProtocols('gpt-6.2-astra', envBHeaders, 'client-win-888')

      assert.equal(capturedCodexCalls.length, 8)
      for (const call of capturedCodexCalls) {
        assert.equal(call.url, 'https://chatgpt.com/backend-api/codex/responses')
        assert.equal(call.headers['user-agent'], 'codex_cli_rs/0.175.0 (Linux; x86_64)')
        assert.equal(call.headers['accept-language'], jpAcceptLanguage)
        assert.equal(call.headers['x-request-id'], undefined)
        assert.equal(call.headers['x-forwarded-for'], undefined)
        assert.equal(call.headers['cf-connecting-ip'], undefined)
        assert.equal(call.headers['x-stainless-os'], undefined)

        assert.equal(call.body.parallel_tool_calls, true)
        assert.equal(call.body.prompt_cache_key, call.headers['session-id'])
        assert.deepEqual(call.body.include, ['reasoning.encrypted_content'])
        assert.equal(call.body.store, false)
        assert.equal(call.body.stream, true)
      }

      // 3. Static / OpenCode Go: Env A vs Env B across wire formats
      const staticModels = [
        'gemini-4-argon-contributor',
        'mimo-v2.5-go',
        'opencode-gpt-6-luna',
        'deepseek-v4-flash',
      ]
      for (const m of staticModels) {
        const rA = await fetch(`${baseUrl}/api/v1/chat/completions`, {
          method: 'POST',
          headers: { ...envAHeaders, authorization: `Bearer ${testApiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: m, stream: false, messages: [{ role: 'user', content: 'Hi' }] }),
        })
        assert.equal(rA.status, 200)
        await rA.text()
        const rB = await fetch(`${baseUrl}/api/v1/chat/completions`, {
          method: 'POST',
          headers: { ...envBHeaders, authorization: `Bearer ${testApiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: m, stream: false, messages: [{ role: 'user', content: 'Hi' }] }),
        })
        assert.equal(rB.status, 200)
        await rB.text()
      }

      assert.equal(capturedStaticCalls.length, 8)
      // Pairwise Env A vs Env B assertions for each OpenCode Go wire format
      const [gemA, gemB, chatA, chatB, respA, respB, anthA, anthB] = capturedStaticCalls
      assert.equal(gemA!.headers.authorization, 'Bearer go-key-1')
      assert.equal(gemA!.headers['x-goog-api-key'], undefined)
      assert.equal(gemA!.headers['user-agent'], 'OpenClaude/5 GeminiGo')
      assert.equal(gemA!.headers['accept-language'], 'en-US,en;q=0.9')
      assert.deepEqual(gemA!.headers, gemB!.headers)
      assert.deepEqual(gemA!.body, gemB!.body)

      assert.equal(chatA!.headers['user-agent'], 'OpenClaude/5 OpenCodeGoChat')
      assert.equal(chatA!.headers['accept-language'], 'en-US,en;q=0.9')
      assert.deepEqual(chatA!.headers, chatB!.headers)
      assert.deepEqual(chatA!.body, chatB!.body)

      assert.equal(respA!.headers['user-agent'], 'OpenClaude/5 OpenCodeGoResponses')
      assert.equal(respA!.headers['accept-language'], 'en-US,en;q=0.9')
      assert.deepEqual(respA!.headers, respB!.headers)
      assert.deepEqual(respA!.body, respB!.body)

      assert.equal(anthA!.headers['x-api-key'], 'go-key-1')
      assert.equal(anthA!.headers['user-agent'], 'OpenClaude/5')
      assert.equal(anthA!.headers['accept-language'], 'en-US,en;q=0.9')
      assert.deepEqual(anthA!.headers, anthB!.headers)
      assert.deepEqual(anthA!.body, anthB!.body)

      for (const call of capturedStaticCalls) {
        assert.match(
          call.headers['x-opencode-session'] ?? '',
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
        )
        assert.equal(call.headers['x-request-id'], undefined)
        assert.equal(call.headers['x-forwarded-for'], undefined)
        assert.equal(call.headers['cf-connecting-ip'], undefined)
        assert.equal(call.headers['x-stainless-os'], undefined)
      }

      // 4. Static Anthropic (minimax-m4): native Anthropic vs OpenAI Chat produce identical body & preserve xhigh
      const beforeMm = capturedStaticCalls.length
      const mmAnth = await fetch(`${baseUrl}/api/v1/messages`, {
        method: 'POST',
        headers: {
          ...envAHeaders,
          'x-api-key': testApiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'MiniMax-M4',
          max_tokens: 1024,
          stream: false,
          output_config: { effort: 'xhigh' },
          messages: [{ role: 'user', content: 'Reason deeply' }],
        }),
      })
      assert.equal(mmAnth.status, 200)
      await mmAnth.text()

      const mmChat = await fetch(`${baseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: { ...envBHeaders, authorization: `Bearer ${testApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'MiniMax-M4',
          max_tokens: 1024,
          stream: false,
          reasoning_effort: 'xhigh',
          messages: [{ role: 'user', content: 'Reason deeply' }],
        }),
      })
      assert.equal(mmChat.status, 200)
      await mmChat.text()

      const mmCallA = capturedStaticCalls[beforeMm]!
      const mmCallB = capturedStaticCalls[beforeMm + 1]!
      assert.equal(mmCallA.headers['user-agent'], 'OpenClaude/5')
      assert.equal(mmCallA.headers['accept-language'], 'en-US,en;q=0.9')
      assert.deepEqual(mmCallA.headers, mmCallB.headers)
      assert.deepEqual(mmCallA.body, mmCallB.body)
      assert.deepEqual(mmCallA.body.output_config, { effort: 'xhigh' })
    } finally {
      _resetRuntimeDeveloperApiFlavorForTests()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
