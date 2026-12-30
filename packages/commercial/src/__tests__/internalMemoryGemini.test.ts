import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { INTERNAL_ROUTES, MEMORY_GEMINI_PATH } from '@openclaude/protocol'
import { hashSecret } from '../auth/containerIdentity.js'
import { makeMemoryGeminiHandler } from '../http/internalMemoryGemini.js'

type Deps = Parameters<typeof makeMemoryGeminiHandler>[0]
const peer = { hostUuid: 'host-test', boundIp: '192.0.2.3' }
const secret = 'ef'.repeat(32)
const token = `Bearer oc-v3.7.${secret}`
const payload = { data: ['fixture'] }
const request = JSON.stringify({ op: 'embed', payload })
const enhanced = {
  enabled: true, mode: 'legacy_memory_v1', enhanced: true, authorizationEpoch: 'e'.repeat(32),
  modelId: 'fixture', modelName: 'fixture', minIntervalHours: 24, minNewSessions: 1,
} as const

const deps: Deps = {
  runtimeChannel: 'v5',
  flavorIdentity: { status: 'ok', flavor: 'selfhost', deployEnv: 'dogfood' },
  identityRepo: {
    async findActiveByHostAndBoundIp(host, ip) {
      if (host !== peer.hostUuid || ip !== peer.boundIp) return null
      return { id: 7, user_id: 42, bound_ip: ip, host_uuid: host, secret_hash: hashSecret(secret) }
    },
  },
  rateLimitRedis: { incr: async () => 1, expire: async () => 1 },
  policy: async () => ({ enabled: false }),
  run: async () => ({ status: 200, body: { ok: true } }),
}

async function invoke(
  overrides: Partial<Deps> = {},
  input: { raw?: string; method?: string; bearer?: string; ip?: string; length?: number; close?: EventEmitter } = {},
) {
  const handler = makeMemoryGeminiHandler({ ...deps, ...overrides })
  assert.ok(handler)
  const raw = Buffer.from(input.raw ?? request)
  const req = Object.assign(Readable.from([raw]), {
    method: input.method ?? 'POST',
    headers: {
      authorization: input.bearer ?? token,
      'content-length': String(input.length ?? raw.length),
    },
  }) as unknown as IncomingMessage
  const headers = new Map<string, string>()
  let body = ''
  const res = Object.assign(input.close ?? new EventEmitter(), {
    statusCode: 0,
    setHeader(name: string, value: string) { headers.set(name.toLowerCase(), String(value)) },
    end(data: string) { body = data },
  }) as unknown as ServerResponse
  await handler(req, res, { ...peer, boundIp: input.ip ?? peer.boundIp })
  return { status: res.statusCode, headers, body }
}

test('memory relay is exact and mounted only for a verified personal V5 instance', () => {
  const entry = INTERNAL_ROUTES.find(r => r.path === MEMORY_GEMINI_PATH)
  assert.equal(entry?.match, 'exact')
  assert.equal(entry?.dogfoodOnly, true)
  assert.equal(makeMemoryGeminiHandler({ ...deps, runtimeChannel: 'v3' }), null)
  for (const flavorIdentity of [
    { status: 'skipped' },
    { status: 'ok', flavor: 'commercial' },
    { status: 'ok', flavor: 'selfhost', deployEnv: 'prod' },
  ]) assert.equal(makeMemoryGeminiHandler({ ...deps, flavorIdentity }), null)
})

test('personal relay authenticates both container factors and rejects malformed/oversized envelopes before use', async () => {
  let calls = 0
  const guard: Partial<Deps> = { run: async () => { calls++; return { status: 200, body: null } } }
  assert.equal((await invoke(guard, { method: 'GET' })).status, 405)
  assert.equal((await invoke(guard, { bearer: '' })).status, 401)
  assert.equal((await invoke(guard, { ip: '192.0.2.4' })).status, 401)
  assert.equal((await invoke(guard, { bearer: `Bearer oc-v3.8.${secret}` })).status, 401)
  assert.equal((await invoke(guard, { length: 32 * 1024 * 1024 + 1 })).status, 413)
  for (const raw of ['{', '[]', '{"op":"embed"}', '{"op":"proxy","payload":{}}',
    '{"op":"batch","payload":{},"userId":1}', '{"op":"embed","payload":{},"url":"foreign"}']) {
    assert.equal((await invoke(guard, { raw })).status, 400)
  }
  assert.equal(calls, 0)
})

test('operations use verified user id, preserve payload and return the result without an extra envelope', async () => {
  for (const op of ['embed', 'batch', 'decision', 'evidence']) {
    const result = await invoke({
      policy: async uid => { assert.equal(uid, 42); return enhanced },
      run: async (user, action, body, signal) => {
        assert.equal(user, '42')
        assert.equal(action, op)
        assert.deepEqual(body, payload)
        assert.equal(signal.aborted, false)
        return { status: 200, body: { result: op } }
      },
    }, { raw: JSON.stringify({ op, payload }) })
    assert.equal(result.status, 200)
    assert.deepEqual(JSON.parse(result.body), { result: op })
    assert.match(result.headers.get('cache-control') ?? '', /no-store/)
  }
})

test('enhanced evidence is denied after opt-out, missing epoch or lookup failure; no upstream error leaks', async () => {
  const input = { raw: JSON.stringify({ op: 'evidence', payload }) }
  assert.equal((await invoke({}, input)).status, 403)
  for (const policy of [{ ...enhanced, enhanced: undefined }, { ...enhanced, authorizationEpoch: undefined }]) {
    assert.equal((await invoke({ policy: async () => policy }, input)).status, 403)
  }
  const result = await invoke({ policy: async () => { throw new Error('sensitive') } }, input)
  assert.equal(result.status, 503)
  assert.doesNotMatch(result.body, /sensitive/)
})

test('per-user backpressure and provider retry delays return 429 with integer Retry-After', async () => {
  const stopped = await invoke({ rateLimitRedis: {
    incr: async key => { assert.match(key, /:memory_gemini:42:/); return 1000000 }, expire: async () => 1,
  } })
  assert.equal(stopped.status, 429)
  assert.ok(Number(stopped.headers.get('retry-after')) > 0)
  const upstream = await invoke({ run: async () => ({ status: 429, body: 'sensitive', retryAfterMs: 1001 }) })
  assert.equal(upstream.status, 429)
  assert.equal(upstream.headers.get('retry-after'), '2')
  assert.doesNotMatch(upstream.body, /sensitive/)
})

test('response close cancels an active provider and discards its late result', async () => {
  const close = new EventEmitter()
  let interrupted = false
  const result = await invoke({ run: async (_user, _op, _body, signal) => {
    close.emit('close')
    interrupted = signal.aborted
    return { status: 200, body: { late: true } }
  } }, { close })
  assert.equal(interrupted, true)
  assert.equal(result.body, '')
})

test('a cancelled evidence request cannot start upstream after consent resolves', async () => {
  const close = new EventEmitter()
  let calls = 0
  const result = await invoke({
    policy: async () => { close.emit('close'); return enhanced },
    run: async () => { calls++; return { status: 200, body: {} } },
  }, { close, raw: JSON.stringify({ op: 'evidence', payload }) })
  assert.equal(calls, 0)
  assert.equal(result.body, '')
})
