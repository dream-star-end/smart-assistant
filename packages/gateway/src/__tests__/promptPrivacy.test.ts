import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_PROMPT_PRIVACY, effectivePromptPrivacy, parsePromptPrivacyPolicy } from '@openclaude/protocol'
process.env.OPENCLAUDE_HOME = mkdtempSync(join(tmpdir(), 'oc-prompt-privacy-proof-'))
const { promptPrivacyFingerprint, buildPromptContext } = await import('../promptSlots.js')
const { getDesiredPromptPrivacy } = await import('../promptPrivacyDesired.js')
test('normalized privacy hashes ignore unrelated settings and scope does not expand', () => {
  const on = { schemaVersion: 1 as const, profile: { nickname: '小林', sessionId: 'scope-a' } }
  const off = promptPrivacyFingerprint(DEFAULT_PROMPT_PRIVACY, 'scope-a')
  assert.notEqual(promptPrivacyFingerprint(on, 'scope-a'), off)
  assert.equal(promptPrivacyFingerprint(on, 'scope-b'), off)
  assert.equal(promptPrivacyFingerprint({ schemaVersion: 2, profile: on.profile }, 'scope-a'), off)
  assert.equal(parsePromptPrivacyPolicy({ ...on, updated_at: 'ignore' }), null)
  assert.deepEqual(effectivePromptPrivacy(on, undefined), DEFAULT_PROMPT_PRIVACY)
})
test('new turns fetch consent fresh with IUI absent; frozen spawn snapshot is reused', async () => {
  let hits = 0
  let policy = { schemaVersion: 1 as const, profile: { nickname: '小林', sessionId: 'scope-a' } as { nickname: string; sessionId: string } | null }
  const server = createServer((req, res) => {
    hits++
    assert.equal(new URL(req.url!, 'http://fixture').searchParams.get('sessionId'), 'scope-a')
    res.end(JSON.stringify({ slots: [], promptPolicy: policy }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const env = { OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${port}`, OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-fixture-only' }
  try {
    const first = await getDesiredPromptPrivacy('scope-a', { env })
    policy = { schemaVersion: 1, profile: null }
    const second = await getDesiredPromptPrivacy('scope-a', { env })
    assert.equal(hits, 2)
    assert.notEqual(promptPrivacyFingerprint(first, 'scope-a'), promptPrivacyFingerprint(second, 'scope-a'))
    const r = await buildPromptContext({ agentId: 'privacy-fixture', sessionId: 'scope-a', sessionKey: 'agent:main:webchat:dm:scope-a', promptPolicy: second })
    assert.equal(r.applied.some(s => s.name === 'USER'), false)
    assert.equal(r.promptPolicyFingerprint, promptPrivacyFingerprint(second, 'scope-a'))
  } finally { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())) }
})
test('unverifiable policy cannot silently keep a warm personal-data prompt', async () => {
  await assert.rejects(getDesiredPromptPrivacy('scope-a', { env: { OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:1', OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-fixture-only' }, timeoutMs: 50 }), /无法核验/)
})

test('privacy-only timeout gets one fresh read; permanent failures never retry or reuse consent', async t => {
  let hits = 0
  let mode: 'stall' | 'denied' | 'invalid' | 'offline' = 'stall'
  const server = createServer((req, res) => {
    hits++
    const query = new URL(req.url!, 'http://fixture').searchParams
    assert.match(String(req.headers['x-request-id']), /^[a-f0-9-]{36}$/)
    assert.equal(query.get('privacyOnly'), '1')
    assert.equal(query.get('sessionId'), 'scope-a')
    if (mode === 'stall' && hits === 1) return // hang until the real HTTP deadline
    res.statusCode = mode === 'denied' ? 403 : mode === 'offline' ? 503 : 200
    res.end(JSON.stringify({ slots: [], promptPolicy: mode === 'invalid' ? {} : DEFAULT_PROMPT_PRIVACY }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const env = { OPENCLAUDE_V3_MASTER_BASE_URL: 'http://127.0.0.1:' + (server.address() as { port: number }).port, OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-fixture-only' }
  const read = () => getDesiredPromptPrivacy('scope-a', { env, timeoutMs: 750 })
  assert.deepEqual(await read(), DEFAULT_PROMPT_PRIVACY)
  assert.equal(hits, 2)
  for (const next of ['denied', 'invalid', 'offline'] as const) {
    mode = next
    hits = 0
    await assert.rejects(read(), { code: 'PROMPT_PRIVACY_UNAVAILABLE' })
    assert.equal(hits, next === 'offline' ? 2 : 1)
  }
})
