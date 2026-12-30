import './fixtures/isolatedGatewayHome.js'
import '../autoDreamPolicy.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { ASSISTANT_SESSIONS_INTERNAL_PATH, AUTO_DREAM_POLICY_PATH } from '@openclaude/protocol'
import { closeSessionsDb, existingMediaPaths, memoryGeminiProvider, paths } from '@openclaude/storage'
import { scheduleMediaBackfill } from '../mediaBackfill.js'
import { MediaBackfillPass } from '../mediaBackfillPass.js'

test('only file failures are cooled; provider faults stop the scan without poisoning originals', () => {
  for (const embeddingStatus of [401, 403, 429, 500, 503]) {
    const pass = new MediaBackfillPass()
    assert.equal(pass.record({ status: 'skipped', reason: 'embedding_failed', embeddingStatus }), 'stop')
    assert.equal(pass.stopped, `http_${embeddingStatus}`)
    assert.ok(pass.retryMs > 0)
  }
  for (const embeddingTransport of ['network', 'timeout'] as const) {
    const pass = new MediaBackfillPass()
    assert.equal(pass.record({ status: 'skipped', reason: 'embedding_failed', embeddingTransport }), 'stop')
    assert.equal(pass.stopped, embeddingTransport)
  }
  const pass = new MediaBackfillPass()
  assert.equal(pass.record({ status: 'skipped', reason: 'empty_pdf' }), 'coolFile')
  assert.equal(pass.record({ status: 'indexed' }), 'continue')
  assert.equal(pass.record({ status: 'deduped' }), 'continue')
  assert.equal(pass.record({ status: 'skipped', reason: 'cancelled' }), 'stop')
  assert.equal(pass.stopped, 'cancelled')
  assert.deepEqual(pass.skipped, { empty_pdf: 1 })
  assert.deepEqual([pass.indexed, pass.deduped], [1, 1])
  const unknown = new MediaBackfillPass()
  assert.equal(unknown.record({ status: 'skipped', reason: 'private text' }), 'stop')
  assert.doesNotMatch(JSON.stringify(unknown), /private text/)
})

test('429 and revoked consent preserve the same page; recovery indexes both files despite a missing sibling', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const trigger = {
    agentId: 'main', channel: 'webchat', userId: '307', sessionKey: 'agent:main:webchat:dm:personal-a',
    userText: 'offline', assistantText: 'completed',
  }
  await mkdir(paths.uploadsDir, { recursive: true })
  const rows = await Promise.all(['missing', 'first', 'second'].map(async text => {
    const digest = createHash('sha256').update(text).digest('hex')
    const path = join(paths.uploadsDir, `${digest}.png`)
    if (text !== 'missing') await writeFile(path, text)
    return {
      id: digest, digest, path, mime: 'image/png', source: 'upload', name: `${text}.png`,
      sessionId: 'personal-a', messageId: text, chat: null, topic: '', pinned: false,
      versionKey: digest, latest: true, at: now, locator: 'h:personal-a',
    }
  }))
  let enabled = true
  const pages: string[] = []
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === AUTO_DREAM_POLICY_PATH) {
      res.end(JSON.stringify({
        enabled, mode: 'legacy_memory_v1', modelId: 'offline', modelName: 'offline',
        minIntervalHours: 24, minNewSessions: 1,
      }))
      return
    }
    assert.equal(req.url, ASSISTANT_SESSIONS_INTERNAL_PATH)
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    assert.equal(body.action, 'media_proof')
    if (!body.ids) pages.push(body.cursor ?? 'first')
    const sources = body.ids ? rows.filter(row => body.ids.includes(row.id)) : body.cursor ? rows : []
    res.end(JSON.stringify({
      ok: true, owner: 'c:307', projectId: null, sources, next: body.cursor || body.ids ? null : 'second',
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await closeSessionsDb()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  Object.assign(process.env, {
    OC_USER_ID: '307', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${address.port}`,
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture', EMBEDDING_PROVIDER: 'gemini',
    EMBEDDING_API_KEY: 'fixture', EMBEDDING_MODEL: 'gemini-embedding-2',
    EMBEDDING_DIMENSIONS: '1536', EMBEDDING_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta',
  })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) return new Response('', { status: 429, headers: { 'retry-after': '90' } })
    if (calls === 2) enabled = false
    return Response.json({ embedding: { values: new Array(1536).fill(1) } })
  })
  const provider = memoryGeminiProvider()
  assert.ok(provider)
  const coverage = () => existingMediaPaths(new Map(rows.map(row => [row.path, row.digest])), provider)
  await scheduleMediaBackfill(trigger)
  assert.deepEqual(pages, ['first', 'second'])
  assert.equal(calls, 1)
  now += 89_999
  await scheduleMediaBackfill(trigger)
  assert.equal(calls, 1)
  now++
  await scheduleMediaBackfill(trigger)
  assert.equal(calls, 2)
  assert.equal((await coverage()).size, 0)
  enabled = true
  await scheduleMediaBackfill(trigger)
  assert.deepEqual(pages, ['first', 'second', 'second', 'second'])
  assert.equal(calls, 4)
  assert.equal((await coverage()).size, 2)
})
