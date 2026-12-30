import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { MEMORY_GEMINI_PATH } from '@openclaude/protocol'
import {
  configFromEnv, createEmbeddingProvider, memoryDecisionForEnv, memoryGeminiProvider,
  requestMediaEvidence,
} from '@openclaude/storage'
import { buildCoreMemoryEmbeddingContainerEnv } from '../agent-sandbox/coreMemoryEmbeddingEnv.js'
import { hashSecret } from '../auth/containerIdentity.js'
import { runMemoryRequest } from '../gemini/memoryRequest.js'
import { makeMemoryGeminiHandler } from '../http/internalMemoryGemini.js'
import { publishApiKeySelection } from '../types/platformApiKeys.js'

const authority = 'platform-gemini'
const secret = '67'.repeat(32)
const channel = {
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
  OPENCLAUDE_V3_CONTAINER_TOKEN: `oc-v3.77.${secret}`,
  OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:18899',
}
const vars = buildCoreMemoryEmbeddingContainerEnv({
  GEMINI_API_KEY: 'unassigned', EMBEDDING_API_KEY: 'unassigned',
}, { memoryPool: true })
const assigned = Object.fromEntries(vars.map(x => x.split('=')))
const env = { ...assigned, ...channel }
const signal = new AbortController().signal
const data = Buffer.from('sample')
const image = { mimeType: 'image/png', data }

test('only the bound gateway reaches the pool, without a platform key or a different index identity', () => {
  assert.ok(vars.every(v => !v.includes('unassigned') && !v.startsWith('EMBEDDING_API_KEY=')))
  assert.equal(assigned.OC_MEMORY_GEMINI_POOL, '1')
  const provider = createEmbeddingProvider(configFromEnv(env))
  const direct = memoryGeminiProvider({
    OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini', EMBEDDING_API_KEY: 'test',
  })!
  assert.equal(provider.backendId, direct.backendId)
  assert.equal(provider.dimensions, 1536)
  assert.equal(provider.modelId, direct.modelId)
  assert.ok(!JSON.stringify(provider).includes(secret))
  for (const patch of [
    { OPENCLAUDE_V3_CONTAINER_TOKEN: '' },
    { OPENCLAUDE_V3_MASTER_BASE_URL: 'https://example.invalid/bad' },
    { OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' },
    { OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '0' },
    { EMBEDDING_DIMENSIONS: '99' },
  ]) {
    const bad = { ...env, ...patch, EMBEDDING_API_KEY: 'stale', GEMINI_API_KEY: 'unassigned' }
    assert.equal(memoryGeminiProvider(bad), null)
    assert.equal(memoryDecisionForEnv(bad), null)
  }
})

test('untrusted payloads cannot expand a memory operation into generation, redirects or alternate models', async () => {
  for (const [op, payload] of [
    ['embed', { model: 'override', content: { parts: [{ text: 'q' }] }, output_dimensionality: 1536 }],
    ['batch', { requests: [] }],
    ['decision', { input: 'a', questions: {}, model: 'override' }],
    ['evidence', { kind: 'data', ...image, data: 'YWJj', tools: [] }],
    ['evidence', { kind: 'toString', ...image, data: 'YWJj' }],
    ['embed', { model: 'models/gemini-embedding-2', output_dimensionality: 1536,
      content: { parts: [{ file_data: { file_uri: 'https://example.invalid' } }] } }],
  ] as const) assert.equal((await runMemoryRequest('1', op, payload, signal)).status, 400)
})

test('container → authenticated master → denied member → second member; lookup, decision and evidence use live membership', async t => {
  let cooled = false
  let offline = false
  let throttle = false
  let healthyCalls = 0
  const reports: string[] = []
  publishApiKeySelection({
    shouldQuery: s => s === authority, hasMembers: s => s === authority,
    async selectKey(service, sticky, excluded) {
      assert.equal(service, authority)
      assert.match(sticky, /^core-memory-embed:u:3:/)
      if (offline || (excluded && excluded !== '1')) return null
      const id = cooled || excluded ? '2' : '1'
      return { service, memberId: id, apiKey: `fixture-${id}` }
    },
    async reportOutcome(id, outcome) {
      reports.push(`${id}:${outcome.kind}`)
      if (id === '1' && outcome.kind === 'auth_invalid') cooled = true
    },
  })
  const route = makeMemoryGeminiHandler({
    runtimeChannel: 'v5', flavorIdentity: { status: 'ok', flavor: 'selfhost', deployEnv: 'dogfood' },
    identityRepo: { async findActiveByHostAndBoundIp(host, ip) {
      return { id: 77, user_id: 3, bound_ip: ip, host_uuid: host, secret_hash: hashSecret(secret) }
    } },
    rateLimitRedis: { incr: async () => 1, expire: async () => 1 },
    policy: async () => ({ enabled: true, mode: 'legacy_memory_v1', enhanced: true, authorizationEpoch: 'e'.repeat(32),
      modelId: 'test', modelName: 'test', minIntervalHours: 24, minNewSessions: 1 }),
    run: runMemoryRequest,
  })!
  const server = createServer((req, res) => {
    assert.equal(req.url, MEMORY_GEMINI_PATH)
    assert.equal(req.headers['x-goog-api-key'], undefined)
    void route(req, res, { hostUuid: 'test', boundIp: '192.0.2.3' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const origin = `http://127.0.0.1:${addr.port}`
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real; server.closeAllConnections(); server.close() })
  const sent: string[] = []
  const value = { values: Array(1536).fill(0.2) }
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(`${origin}/`)) return real(url, init)
    assert.ok(String(url).startsWith('https://generativelanguage.googleapis.com/v1beta/'))
    assert.equal(init?.redirect, 'error')
    const headers = new Headers(init?.headers)
    assert.equal(headers.has('authorization'), false)
    const key = headers.get('x-goog-api-key')
    if (key === 'fixture-1') return new Response('private upstream body', { status: 401 })
    assert.equal(key, 'fixture-2')
    healthyCalls++
    if (throttle) return new Response('secret', { status: 429, headers: { 'Retry-After': '32' } })
    const body = JSON.parse(String(init?.body))
    sent.push(String(url).split('/').pop()!)
    if (body.requests) return Response.json({ embeddings: [value, value] })
    if (body.questions) return Response.json({ answers: { x: { type: 'noul', noul: 0.8 } } })
    if (body.contents) {
      assert.equal(body.generationConfig.responseMimeType, 'application/json')
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'observation' }] } }] })
    }
    return Response.json({ embedding: value })
  }
  const gateway = { ...env, OPENCLAUDE_V3_MASTER_BASE_URL: origin }
  const provider = memoryGeminiProvider(gateway)!
  const inputs = [{ parts: [{ inlineData: { mimeType: image.mimeType, data: data.toString('base64') } }] }]
  assert.equal((await provider.embedMultimodal(inputs, 'document'))[0]?.length, 1536)
  assert.deepEqual(reports, ['1:auth_invalid', '2:success'])
  assert.equal((await provider.embed(['first', 'second'], 'query')).length, 2)
  const decide = memoryDecisionForEnv(gateway)!
  assert.equal((await decide('一句话', { x: { type: 'noul', instructions: '可用吗？' } }))?.x?.type, 'noul')
  assert.equal(await requestMediaEvidence(image, 'data', signal, gateway), 'observation')
  assert.deepEqual(sent, ['gemini-embedding-2:embedContent', 'gemini-embedding-2:batchEmbedContents', 'decisions', 'gemini-helium:generateContent'])
  throttle = true
  await assert.rejects(provider.embed(['test']), { status: 429, retryAfterMs: 32_000 })
  offline = true
  await assert.rejects(provider.embed(['another']), { status: 503 })
  assert.equal(healthyCalls, 5)
})
