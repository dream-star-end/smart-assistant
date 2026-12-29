import assert from 'node:assert/strict'
import { test } from 'node:test'
import { transportCounters, trackRequest } from './pointerTransport.mjs'

test('only actual HTTP 429 responses count as rate limits; preserve response and body', async () => {
  const counters = transportCounters()
  for (const status of [200, 307, 403, 429, 429, 503]) {
    const headers = status === 503 ? { 'Retry-After': 'hidden' } : {}
    const response = new Response('hidden', { status, headers })
    if (status === 429 && !counters.http429) response.headers.set('retry-after', '5')
    assert.equal(await trackRequest(counters, () => response), response)
    assert.equal(response.bodyUsed, false)
  }
  assert.equal(counters.requests, 6)
  assert.equal(counters.responses, 1)
  assert.equal(counters.http3xx, 1)
  assert.equal(counters.http4xx, 3)
  assert.equal(counters.http5xx, 1)
  assert.equal(counters.http429, 2)
  assert.equal(counters.retryAfter, 2)
  assert.equal(counters.rateRetryAfter, 1)
  assert.equal(counters.pending, 0)
  assert.ok(Object.values(counters).every(Number.isSafeInteger))
  assert.doesNotMatch(JSON.stringify(counters), /hidden/)
})

test('classify explicit timeouts separately from cancellation and network failures', async () => {
  const counters = transportCounters()
  for (const error of [
    new DOMException('hidden', 'TimeoutError'),
    new TypeError('hidden', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
    new DOMException('hidden', 'AbortError'),
    new TypeError('hidden', { cause: { code: 'ECONNRESET' } }),
    new Error('429 TimeoutError hidden'),
  ]) {
    await assert.rejects(trackRequest(counters, async () => { throw error }), e => e === error)
  }
  assert.equal(counters.requests, 5)
  assert.equal(counters.timeouts, 2)
  assert.equal(counters.aborts, 1)
  assert.equal(counters.networkErrors, 1)
  assert.equal(counters.otherErrors, 1)
  assert.equal(counters.http429, 0)
  assert.equal(counters.responses, 0)
  assert.equal(counters.pending, 0)
  assert.doesNotMatch(JSON.stringify(counters), /hidden/)
})

test('a pending request at first prompt is neither a rate limit nor a timeout', async () => {
  const counters = transportCounters()
  const { promise, resolve } = Promise.withResolvers()
  const late = trackRequest(counters, () => promise)
  await trackRequest(counters, () => new Response())
  const first = { ...counters }
  resolve(new Response(null, { status: 429 }))
  await late
  assert.equal(first.requests, 2)
  assert.equal(first.pending, 1)
  assert.equal(first.responses, 1)
  assert.equal(first.http429, 0)
  assert.equal(first.timeouts, 0)
  assert.equal(counters.http429, 1)
  assert.equal(counters.pending, 0)
})
