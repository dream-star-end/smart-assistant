import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { request } from 'undici'
import { encrypt } from '../../crypto/aead.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import { hasApiKeyAuthProbe, probeApiKeyAuth } from '../apiKeyAuthProbe.js'
import { createApiKeyPoolAdapter } from '../apiKeyPool.js'

type UndiciRequest = typeof request

interface MockCall {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  hasDispatcher: boolean
}

function makeResponse(statusCode: number, bodyText: string) {
  let destroyed = false
  return {
    statusCode,
    body: {
      destroy() {
        destroyed = true
      },
      async *[Symbol.asyncIterator]() {
        if (!destroyed && bodyText.length > 0) yield Buffer.from(bodyText, 'utf8')
      },
    },
  }
}

function makeSender(responses: Array<{ statusCode: number; body: string } | Error>) {
  const calls: MockCall[] = []
  let idx = 0
  const send = (async (url: string | URL, opts?: Record<string, unknown>) => {
    calls.push({
      url: String(url),
      method: String(opts?.method ?? 'GET'),
      headers: { ...((opts?.headers as Record<string, string>) ?? {}) },
      body: typeof opts?.body === 'string' ? opts.body : undefined,
      hasDispatcher: opts?.dispatcher !== undefined,
    })
    const next = responses[Math.min(idx++, responses.length - 1)]
    if (next instanceof Error) throw next
    return makeResponse(next.statusCode, next.body)
  }) as unknown as UndiciRequest
  return { send, calls }
}

describe('apiKeyAuthProbe', () => {
  test('opencodego 401 returns non-transient failure with x-api-key, x-opencode-session, and direct dispatcher', async () => {
    const { send, calls } = makeSender([{ statusCode: 401, body: '{"error":{"type":"authentication_error"}}' }])
    const res = await probeApiKeyAuth('opencodego', 'sk-dead-opencode', send)
    assert.deepEqual(res, { ok: false, detail: 'auth_http_401' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].headers['x-api-key'], 'sk-dead-opencode')
    assert.ok(calls[0].headers['x-opencode-session'] && calls[0].headers['x-opencode-session'].length > 8)
    assert.equal(calls[0].hasDispatcher, true)
  })

  test('opencodego 200 valid completion returns ok:true, while 200 auth error envelope fails closed', async () => {
    const good = makeSender([{ statusCode: 200, body: '{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"pong"}]}' }])
    assert.deepEqual(await probeApiKeyAuth('opencodego', 'sk-good', good.send), { ok: true })

    const fake200 = makeSender([{ statusCode: 200, body: '{"error":{"type":"authentication_error","message":"invalid api key"}}' }])
    assert.deepEqual(await probeApiKeyAuth('opencodego', 'sk-bad', fake200.send), {
      ok: false,
      detail: 'auth_error_envelope',
    })
  })

  test('static provider tries next candidate on 400/404 and returns transient on 429/503/network', async () => {
    const fallbackModel = makeSender([
      { statusCode: 404, body: '{"error":"model_not_found"}' },
      { statusCode: 200, body: '{"type":"message","content":[{"type":"text","text":"ok"}]}' },
    ])
    assert.deepEqual(await probeApiKeyAuth('opencodego', 'sk-ok', fallbackModel.send), { ok: true })
    assert.equal(fallbackModel.calls.length, 2)

    const rateLimited = makeSender([{ statusCode: 429, body: 'rate limited' }])
    assert.deepEqual(await probeApiKeyAuth('deepseek', 'sk-ds', rateLimited.send), {
      ok: false,
      transient: true,
      detail: 'probe_http_429',
    })
    assert.equal(rateLimited.calls[0].headers.authorization, 'Bearer sk-ds')
    assert.equal(rateLimited.calls[0].hasDispatcher, true)

    const netErr = makeSender([new Error('ECONNRESET')])
    assert.deepEqual(await probeApiKeyAuth('minimax', 'sk-mm', netErr.send), {
      ok: false,
      transient: true,
      detail: 'probe_transport_failed',
    })
  })

  test('GET /models probes verify claude, openai, and gemini auth without token cost', async () => {
    for (const [service, headerKey, expectedVal, expectedHost] of [
      ['claude', 'x-api-key', 'sk-ant', 'api.anthropic.com'],
      ['openai', 'authorization', 'Bearer sk-oai', 'api.openai.com'],
      ['platform-openai', 'authorization', 'Bearer sk-poai', 'api.openai.com'],
      ['gemini', 'x-goog-api-key', 'AIza-test', 'generativelanguage.googleapis.com'],
      ['platform-gemini', 'x-goog-api-key', 'AIza-plat', 'generativelanguage.googleapis.com'],
    ] as const) {
      assert.equal(hasApiKeyAuthProbe(service), true)
      const rawKey = expectedVal.replace(/^Bearer /, '')
      const bad = makeSender([{ statusCode: 403, body: '{"error":"forbidden"}' }])
      assert.deepEqual(await probeApiKeyAuth(service, rawKey, bad.send), { ok: false, detail: 'auth_http_403' })
      assert.equal(bad.calls[0].method, 'GET')
      assert.ok(bad.calls[0].url.includes(expectedHost))
      assert.equal(bad.calls[0].headers[headerKey], expectedVal)
      assert.equal(bad.calls[0].hasDispatcher, false)

      const ok = makeSender([{ statusCode: 200, body: '{"data":[]}' }])
      assert.deepEqual(await probeApiKeyAuth(service, rawKey, ok.send), { ok: true })
    }
  })

  test('unmapped services keep optimistic fallback', async () => {
    assert.equal(hasApiKeyAuthProbe('custom-unmapped'), false)
    assert.deepEqual(await probeApiKeyAuth('custom-unmapped', 'any-key'), { ok: true })
  })
})

describe('createApiKeyPoolAdapter probe routing', () => {
  test('auth cooldown runs upstream probe instead of reviving on decrypt alone; credential cooldown only decrypts', async () => {
    const kmsKey = () => Buffer.alloc(32, 7)
    const enc = encrypt('sk-opencode-dead', kmsKey())
    setPoolOverride({
      async query() {
        return { rows: [{ key_enc: enc.ciphertext, key_nonce: enc.nonce }] }
      },
      async end() {},
    } as never)

    try {
      const seen: Array<[string, string]> = []
      const adapter = createApiKeyPoolAdapter({
        keyFn: kmsKey,
        probeAuth: async (service, apiKey) => {
          seen.push([service, apiKey])
          return { ok: false, detail: 'auth_http_401' }
        },
      })

      const authRes = await adapter.probe({ id: '315', service: 'opencodego', reason: 'auth' })
      assert.deepEqual(authRes, { ok: false, detail: 'auth_http_401' })
      assert.deepEqual(seen, [['opencodego', 'sk-opencode-dead']])

      const credRes = await adapter.probe({ id: '315', service: 'opencodego', reason: 'credential' })
      assert.deepEqual(credRes, { ok: true })
      assert.equal(seen.length, 1, 'credential probe must not invoke upstream auth probe')
    } finally {
      await resetPool()
    }
  })

  test('corrupt ciphertext fails before invoking upstream auth probe', async () => {
    const kmsKey = () => Buffer.alloc(32, 9)
    setPoolOverride({
      async query() {
        return { rows: [{ key_enc: Buffer.from('corrupt'), key_nonce: Buffer.alloc(12, 1) }] }
      },
      async end() {},
    } as never)

    try {
      let called = false
      const adapter = createApiKeyPoolAdapter({
        keyFn: kmsKey,
        probeAuth: async () => {
          called = true
          return { ok: true }
        },
      })
      const res = await adapter.probe({ id: '315', service: 'opencodego', reason: 'auth' })
      assert.deepEqual(res, { ok: false, detail: 'decrypt_failed' })
      assert.equal(called, false)
    } finally {
      await resetPool()
    }
  })
})
