import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { requestManagedEmbedding, sendEmbeddingRequest } from '../embeddingHttp.js'

describe('embedding provider backpressure', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
  })

  async function failure(status: number, retryAfter?: string) {
    const headers = new Headers({ 'x-private': 'upstream-only' })
    if (retryAfter !== undefined) headers.set('retry-after', retryAfter)
    globalThis.fetch = async () => new Response('private-body', { status, headers })
    try {
      await sendEmbeddingRequest('https://fixture.invalid', {}, undefined)
    } catch (err) {
      assert.ok(err instanceof Error)
      assert.doesNotMatch(err.message, /upstream-only/)
      if (status === 429) assert.doesNotMatch(err.message, /private-body/)
      return { ...err }
    }
    assert.fail('expected an embedding failure')
  }

  it('managed throttles ignore error bodies and malformed delay headers', async () => {
    for (const value of ['1234', '1.5', '1e3', '-2', '0', '99999999999999999999']) {
      const response = Response.json({ retryAfterMs: 999 }, { status: 429, headers: { 'retry-after-ms': value } })
      globalThis.fetch = async () => response
      await assert.rejects(
        requestManagedEmbedding('http://127.0.0.1', 'fixture', {}, new AbortController().signal),
        (error: Error) => {
          assert.deepEqual({ ...error }, value === '1234' ? { status: 429, retryAfterMs: 1234 } : { status: 429 })
          return true
        },
      )
      assert.equal(response.body?.locked, false)
    }
  })

  it('propagates only rate-limit status and valid positive Retry-After seconds or HTTP date', async (t) => {
    const now = Date.UTC(2026, 8, 4, 0, 0, 0)
    t.mock.method(Date, 'now', () => now)
    assert.deepEqual(await failure(429, '2'), { status: 429, retryAfterMs: 2000 })
    assert.deepEqual(await failure(429, new Date(now + 5000).toUTCString()), { status: 429, retryAfterMs: 5000 })
    for (const raw of [
      undefined, '0', '-1', '1.5', '1e3', '999999999999999999', '2038-01-01', 'n/a',
      new Date(now - 1000).toUTCString(), 'Fri, 31 Feb 2030 00:00:00 GMT',
    ]) {
      assert.deepEqual(await failure(429, raw), { status: 429 }, raw)
    }
    assert.deepEqual(await failure(503, '2'), { status: 503 })
  })
})
