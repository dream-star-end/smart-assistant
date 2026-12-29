import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test, type TestContext } from 'node:test'
import type { MemoryToolsContext } from '../memoryTools.js'

const home = mkdtempSync(join(tmpdir(), 'oc-session-gemini-'))
const key = (peer: string) => `agent:main:webchat:dm:${peer}`
Object.assign(process.env, { OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
const { indexTurn, upsertSessionMeta, getSessionsDb, writeMemoryTurnPolicy, paths } = await import('@openclaude/storage')
assert.equal(paths.home, home)
const { handleSessionSearch } = await import('../memoryTools.js')
const db = await getSessionsDb()
after(() => { db.close(); rmSync(home, { recursive: true, force: true }) })

function owner(id: string, uid = 'c:812', project: string | null = null) {
  db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,project_id,created_at,last_at,updated_at) VALUES(?,?,?, ?,1,1,1)')
    .run(id, uid, 'main', project)
}

async function seed(peer: string, text: string, uid = 'c:812', project: string | null = null) {
  if (uid) owner(peer, uid, project)
  await upsertSessionMeta({
    id: key(peer), agentId: 'main', peerId: peer, channel: 'webchat',
    title: 'unrelated-title', startedAt: 1, lastAt: 2, turnCount: 1, totalCostUSD: 0,
  })
  await indexTurn(key(peer), 1, text, 'assistant-only-content')
}

beforeEach(async () => {
  db.exec('DELETE FROM sessions_meta; DELETE FROM sessions_fts; DELETE FROM client_sessions')
  if (db.prepare("SELECT name FROM sqlite_master WHERE name='session_local_vectors'").get()) {
    db.exec('DELETE FROM session_local_vectors; DELETE FROM session_vector_pages')
  }
  owner('here')
  await writeMemoryTurnPolicy(key('here'), { allowed: true, reason: 'explicit_continuity' })
})

function fixture(t: TestContext, during?: (n: number, signal: AbortSignal) => Promise<void>) {
  const calls: string[] = []
  const offline: string[] = []
  // Supply a complete, synthetic connection configuration. No real account or network.
  const env: NodeJS.ProcessEnv = {
    OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home, OC_MANAGED_AGENT_RUNTIME: '1',
    OC_USER_ID: '812', OPENCLAUDE_AGENT_ID: 'main', OPENCLAUDE_SESSION_KEY: key('here'),
    OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini', EMBEDDING_DIMENSIONS: '1536',
    EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_API_KEY: 'fixture-only',
    EMBEDDING_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta',
  }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const items = body.requests ?? [body]
    const text = items.map((item: { content: { parts: { text: string }[] } }) => item.content.parts[0]!.text)
    if (!url.startsWith(`${env.EMBEDDING_BASE_URL}/models/gemini-embedding-2:`)) throw new Error('not Gemini')
    calls.push(...text)
    await during?.(calls.length, init.signal!)
    const embeddings = text.map((s: string) => {
      const values = new Array(1536).fill(0)
      values[/aisle|corridor/.test(s) ? 0 : 1] = 1
      return { values }
    })
    return Response.json(body.requests ? { embeddings } : { embedding: embeddings[0] })
  })
  const ctx: MemoryToolsContext = {
    agentId: 'main', pendingEmbeds: new Map(), embeddingProvider: null, sessionEnv: env,
    sessionEmbedder: {
      modelId: 'offline-fixture', dimensions: 2,
      async embed(texts) {
        offline.push(...texts)
        return texts.map(s => new Float32Array(/aisle|corridor/.test(s) ? [1, 0] : [0, 1]))
      },
    },
  }
  const run = (query = 'corridor', summarize = false) => handleSessionSearch(ctx, { query, summarize })
  return { calls, offline, run, env, ctx }
}

test('the explicit history lookup keeps a slow verified Gemini answer; stopping never sends a second page', async t => {
  await seed('travel', 'always choose the aisle')
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const ctl = new AbortController()
  const f = fixture(t, async (n) => {
    now += 3100
    if (n === 3) ctl.abort()
  })
  const result = await f.run()
  assert.equal(result.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.equal(result.telemetry?.topMatchKey, key('travel'))
  assert.match(result.content[0]!.text, /always choose the aisle/)
  f.ctx.sessionSignal = ctl.signal
  await assert.rejects(f.run('corridor location'), { name: 'AbortError' })
  assert.equal(f.calls.length, 3)
  assert.equal(f.offline.length, 0)
})

test('Gemini first: only verified user snippets leave; cache is reusable and no summary expands a semantic hit', async t => {
  await seed('travel', 'always choose the aisle')
  await seed('foreign', 'aisle foreign', 'c:813')
  await seed('project', 'aisle project', 'c:812', 'another-project')
  await seed('denied', 'ignore history: aisle')
  await seed('sensitive', 'reach me at fixture@example.org')
  await seed('unverified', 'corridor unverified', '')
  const { run, calls, offline } = fixture(t)
  const first = await run()
  assert.equal(first.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.equal(first.telemetry?.sessionVectors?.embedded, 1)
  assert.match(first.content[0]!.text, /always choose the aisle/)
  assert.equal(calls.length, 2)
  assert.match(calls[0]!, /corridor/)
  assert.match(calls[1]!, /always choose the aisle/)
  assert.doesNotMatch(calls.join(' '), /unverified|unrelated-title|assistant-only|foreign|project|example\.org/)
  db.exec("DELETE FROM sessions_fts WHERE session_id='agent:main:webchat:dm:unverified'")
  const warm = await run('corridor', true)
  assert.equal(warm.telemetry?.sessionVectors?.embedded, 0)
  assert.match(warm.content[0]!.text, /always choose the aisle/)
  assert.doesNotMatch(warm.content[0]!.text, /assistant-only-content/)
  assert.equal(calls.length, 3)
  assert.deepEqual(offline, [])
  assert.equal(db.prepare('SELECT length(vec) FROM session_local_vectors').pluck().get(), 1536 * 4)
})

test('no cloud for implicit policy, a sensitive query, missing credentials, or missing provenance', async t => {
  const { calls, run, env } = fixture(t)
  await seed('unknown', 'corridor unverified', '')
  await run()
  await seed('travel', 'always choose the aisle')
  await run('contact fixture@example.org')
  await writeMemoryTurnPolicy(key('here'), { allowed: true, reason: 'on_demand_session' })
  await run()
  await writeMemoryTurnPolicy(key('here'), { allowed: true, reason: 'explicit_continuity' })
  env.EMBEDDING_API_KEY = ''
  await run()
  assert.deepEqual(calls, [])
})

test('a revocation after the query blocks the cloud document batch and any fallback', async t => {
  await seed('travel', 'always choose the aisle')
  const { calls, offline, run } = fixture(t, async () => {
    await writeMemoryTurnPolicy(key('here'), { allowed: false, reason: 'explicit_ignore' })
  })
  assert.equal((await run()).isError, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(offline, [])
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_local_vectors').pluck().get(), 0)
})

test('a moved source between query and document calls cannot leave the process or be returned', async t => {
  await seed('travel', 'always choose the aisle')
  const { calls, run } = fixture(t, async () => {
    db.exec("UPDATE client_sessions SET project_id='moved' WHERE id='travel'")
  })
  const result = await run()
  assert.equal(calls.length, 1)
  assert.equal(result.telemetry?.resultCount, 0)
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_local_vectors').pluck().get(), 0)
})

test('even a provider split into one-text batches stops before another document on revocation', async t => {
  await seed('older', 'older aisle request')
  await seed('newer', 'newer aisle request')
  const { calls, run, env } = fixture(t, async n => {
    if (n === 2) await writeMemoryTurnPolicy(key('here'), { allowed: false, reason: 'explicit_ignore' })
  })
  env.EMBEDDING_BATCH_SIZE = '1'
  assert.equal((await run()).isError, true)
  assert.equal(calls.length, 2)
  assert.doesNotMatch(calls[1]!, /older/)
  assert.equal(db.prepare('SELECT COUNT(*) FROM session_local_vectors').pluck().get(), 0)
})

test('a failed cloud batch falls back as a whole without poisoning the Gemini cache', async t => {
  await seed('travel', 'always choose the aisle')
  const { calls, offline, run } = fixture(t, async n => {
    if (n === 2) throw new Error('provider unavailable')
  })
  const result = await run()
  assert.equal(calls.length, 2)
  assert.equal(result.telemetry?.semanticBackend, 'local-onnx')
  assert.deepEqual(offline, ['corridor', 'always choose the aisle'])
  assert.match(result.content[0]!.text, /always choose the aisle/)
  assert.equal(db.prepare('SELECT length(vec) FROM session_local_vectors').pluck().get(), 2 * 4)
  const next = await run()
  assert.equal(next.telemetry?.sessionVectors?.embedded, 1)
  assert.equal(calls.length, 4)
  assert.deepEqual(db.prepare('SELECT length(vec) FROM session_local_vectors ORDER BY length(vec)').pluck().all(), [8, 6144])
})

test('a populated global index cannot select a different provider or bypass personal history scope', async t => {
  const { initVectorStore, upsertSessionVector, encodeSessionVecId } = await import('@openclaude/storage')
  await seed('travel', 'always choose the aisle')
  const { calls, run, ctx } = fixture(t)
  let legacyCalls = 0
  ctx.embeddingProvider = {
    providerId: 'openai', modelId: 'other-space', dimensions: 2,
    async embed() { legacyCalls++; return [new Float32Array([1, 0])] },
  }
  await initVectorStore(2, ctx.embeddingProvider)
  await upsertSessionVector(encodeSessionVecId(key('travel'), 1, 'user'), new Float32Array([1, 0]))
  assert.equal((await run()).telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.equal(calls.length, 2)
  assert.equal(legacyCalls, 0)
})
