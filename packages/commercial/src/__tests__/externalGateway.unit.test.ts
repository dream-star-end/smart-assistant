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
import { describe, test } from 'node:test'

import {
  _resetRuntimeDeveloperApiFlavorForTests,
  isDeveloperApiPublic,
  setRuntimeDeveloperApiFlavor,
} from '../auth/developerApiPolicy.js'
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
