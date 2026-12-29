import * as assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import Database from 'better-sqlite3'

const home = mkdtempSync(join(tmpdir(), 'oc-interactive-search-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_MEMORY_POLICY_HOME = home
const { handleCoreSearch, handleProjectSearch } = await import('../memoryTools.js')
const { MarkdownHybridIndex } = await import('../markdownHybridIndex.js')
const { SearchBudget } = await import('../searchBudget.js')
const { MemoryDir, ProjectMemoryLedger, ensureProjectMemoryLedger, writeMemoryTurnPolicy } =
  await import('@openclaude/storage')
const projectId = '11111111-eeee-4eee-8eee-eeeeeeeeeeee'
const agentId = 'synthetic'
const note = '---\nname: travel\ndescription: travel\ntype: project\n---\n坐靠窗的座位'
const dir = join(home, 'agents', agentId, 'memory')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'travel.md'), note)

after(() => rmSync(home, { recursive: true, force: true }))

test('core snapshot keeps metadata-only listing separate and skips unsafe directory entries', async () => {
  const memory = new MemoryDir(agentId)
  symlinkSync(join(dir, 'travel.md'), join(dir, 'alias.md'))
  const snapshot = await memory.listWithContent()
  assert.deepEqual(snapshot.map(x => x.meta), await memory.list())
  assert.deepEqual(snapshot.map(x => x.content), [note])
  assert.ok(!('content' in snapshot[0]!.meta))
})

test('deadline cancels relay transport, never reports timed-out search as no match', async () => {
  let aborted = false
  const args = {
    agentId,
    query: 'preferred seat',
    searchBudgetMs: 100,
    hybridIndexOptions: { disableLocalModel: true },
    semanticOptions: {
      baseUrl: 'http://localhost',
      token: 'fixture',
      postImpl: async (_url: string, _token: string, body: string, signal?: AbortSignal) => {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 250)
          signal?.addEventListener('abort', () => { clearTimeout(timer); aborted = true; resolve() }, { once: true })
        })
        return { statusCode: 200, body: JSON.stringify({
          ok: true, ranked: JSON.parse(body).documents.map((d: { id: string }) => ({ id: d.id, score: 0.96 })),
        }) }
      },
    },
  }
  const timed = await handleCoreSearch(args)
  assert.ok(!timed.isError)
  assert.equal(timed.telemetry?.outcome, 'skipped')
  assert.ok(aborted)
  assert.equal(timed.telemetry?.policyReason, 'core_search_timeout')
  assert.doesNotMatch(timed.content[0]!.text, /No safe/)
  assert.match(timed.content[0]!.text, /timed out/)
  const partial = await handleCoreSearch({ ...args, query: 'travel preferred seating position' })
  assert.ok(!partial.isError)
  assert.equal(partial.telemetry?.outcome, 'hit')
  assert.equal(partial.telemetry?.fallbackReason, 'semantic_timeout')
  assert.match(partial.content[0]!.text, /lexical results only/)
  assert.match(partial.content[0]!.text, /靠窗/)
  const deep = await handleCoreSearch({ ...args, deep: true })
  assert.match(deep.content[0]!.text, /靠窗/)
})

test('empty scope has no inference, even when a vector model is available', async () => {
  const result = await handleCoreSearch({
    agentId: 'never-written', query: 'empty scope', semanticOptions: { baseUrl: '', token: '' },
    hybridIndexOptions: {
      embedder: {
        modelId: 'mock:empty', dimensions: 384,
        async embed() { throw new Error('no embedding required') },
      },
    },
  })
  assert.equal(result.telemetry?.outcome, 'no_match')
  assert.equal(result.telemetry?.semanticBackend, 'fts-only')
})

test('offline index construction cannot spend the query clock or escape cancellation', async (t) => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const foreground = new SearchBudget()
  assert.equal(foreground.indexing, foreground)
  await foreground.indexing.run(async () => { now += 4_600 })
  await assert.rejects(foreground.run(async () => { now += 500 }), { name: 'AbortError' })
  const offline = SearchBudget.offline()
  assert.notEqual(offline.indexing, offline)
  assert.equal(offline.indexing.signal, offline.signal)
  await offline.indexing.run(async () => { now += 5_000 })
  assert.equal(await offline.run(async () => 2), 2)
  await assert.rejects(offline.run(async () => { now += 5_100 }), { name: 'AbortError' })
  assert.ok(offline.indexing.signal.aborted)
  const stalled = SearchBudget.offline()
  await stalled.indexing.run(async () => { now += 35_000 })
  await assert.rejects(stalled.indexing.run(async () => { now += 26_000 }), { name: 'AbortError' })
  assert.ok(stalled.signal.aborted)
  let started = false
  await assert.rejects(stalled.run(async () => { started = true }), { name: 'AbortError' })
  assert.equal(started, false)
})

test('cold interactive calls cannot claim a miss, save late rows or start a query after expiry', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const started: string[] = []
  const args = {
    agentId, query: 'preferred seat', interactive: true as const, searchBudgetMs: 150,
    hybridIndexOptions: {
      dbPath: join(home, 'cold-interactive.db'),
      embedder: {
        modelId: 'mock:cold-core', dimensions: 384,
        async embed(texts: string[], kind: 'document' | 'query') {
          started.push(kind)
          if (started.length === 1) await pending
          return texts.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
        },
      },
    },
  }
  const first = await handleCoreSearch(args)
  release()
  assert.ok(!first.isError)
  assert.equal(first.telemetry?.outcome, 'skipped')
  assert.equal(first.telemetry?.policyReason, 'core_search_timeout')
  assert.doesNotMatch(first.content[0]!.text, /No safe/)
  assert.deepEqual(started, ['document'])
  const second = await handleCoreSearch(args)
  assert.equal(second.telemetry?.qmd?.embeddedChunks, 1)
  assert.match(second.content[0]!.text, /靠窗/)
  assert.deepEqual(started, ['document', 'document', 'query'])
})

before(async () => {
  const db = new Database(join(home, 'taskboard.db'))
  try {
    db.exec('CREATE TABLE tb_project (id TEXT PRIMARY KEY, key TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, context_version INTEGER DEFAULT 0)')
    ensureProjectMemoryLedger(db)
    db.prepare('INSERT INTO tb_project VALUES (?,?,?,?,?,0)').run(projectId, 'DEMO', 'A', 1, 1)
    const ledger = new ProjectMemoryLedger(db)
    for (const [slug, content] of [
      ['travel.md', note], ['expired.md', note.replace('type: project', 'type: project\nexpires: 2026-01-01').replace('坐靠窗的座位', 'expiredexample')],
    ] as const) {
      const row = await ledger.createCandidate({ projectId, slug, content, actor: 'agent:main' })
      assert.ok(row.ok)
    }
  } finally { db.close() }
})

test('project search filters expired official content and does not backfill it', async () => {
  const result = await handleProjectSearch({ projectId, query: 'expiredexample', today: '2026-01-02',
    hybridIndexOptions: { disableLocalModel: true } })
  assert.equal(result.telemetry?.outcome, 'no_match')
})

test('slow vector backfill preserves lexical project hits with a partial notice and can resume', async () => {
  const counts: string[] = []
  const args = {
    projectId, query: '靠窗', searchBudgetMs: 100,
    hybridIndexOptions: {
      dbPath: join(home, 'deferred.db'),
      embedder: {
        modelId: 'mock:deadline', dimensions: 384,
        async embed(texts: string[], kind: 'document' | 'query') {
          counts.push(kind)
          if (counts.length === 1) await new Promise(resolve => setTimeout(resolve, 220))
          return texts.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
        },
      },
    },
  }
  const result = await handleProjectSearch(args)
  assert.equal(result.telemetry?.outcome, 'hit')
  assert.equal(result.telemetry?.policyReason, 'project_search_timeout')
  assert.match(result.content[0]!.text, /lexical results only/)
  assert.ok(!result.isError)
  assert.match(result.content[0]!.text, /靠窗/)
  assert.deepEqual(counts, ['document'])
  const next = await handleProjectSearch({ ...args, deep: true })
  assert.equal(next.telemetry?.qmd?.embeddedChunks, 1)
  assert.equal(next.telemetry?.qmd?.vecCount, 1)
  assert.deepEqual(counts, ['document','document','query'])
})

test('a concurrent index writer cannot leak results from outside the verified snapshot', async () => {
  const index = new MarkdownHybridIndex({ dbPath: join(home, 'scope.db'), disableLocalModel: true })
  const source = { path: '/fake.md', content: 'the original plan', label: 'plan' }
  try {
    await index.syncDocuments('test', [source])
    const match = await index.search('test', 'original', { sourceSnapshot: [source] })
    assert.equal(match.hits.length, 1)
    await index.syncDocuments('test', [{ ...source, content: 'another draft' }])
    const changed = await index.search('test', 'another', { sourceSnapshot: [source] })
    assert.equal(changed.hits.length, 0)
  } finally { index.close() }
})

test('unrelated ledger changes do not discard verified project hits', async () => {
  const db = new Database(join(home, 'taskboard.db'))
  let changed = 0
  try {
    const result = await handleProjectSearch({
      projectId, query: '靠窗', today: '2026-01-02',
      hybridIndexOptions: {
        dbPath: join(home, 'unrelated.db'),
        embedder: {
          modelId: 'mock:unrelated', dimensions: 384,
          async embed(texts: string[], kind: 'document' | 'query') {
            if (kind === 'query') changed = db.prepare(
              'UPDATE tb_project_memory_official SET deprecated = 1 WHERE project_id = ? AND slug = ?',
            ).run(projectId, 'expired.md').changes
            return texts.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
          },
        },
      },
    })
    assert.equal(changed, 1)
    assert.equal(result.telemetry?.outcome, 'hit')
    assert.match(result.content[0]!.text, /靠窗/)
  } finally {
    db.prepare('UPDATE tb_project_memory_official SET deprecated = 0 WHERE project_id = ?').run(projectId)
    db.close()
  }
})

test('project deprecation during vector ranking discards the now stale excerpt', async () => {
  const db = new Database(join(home, 'taskboard.db'))
  try {
    const result = await handleProjectSearch({
      projectId, query: '靠窗',
      hybridIndexOptions: {
        dbPath: join(home, 'updated.db'),
        embedder: {
          modelId: 'mock:changed', dimensions: 384,
          async embed(texts: string[], kind: 'document' | 'query') {
            if (kind === 'query') db.prepare(
              'UPDATE tb_project_memory_official SET deprecated = 1 WHERE project_id = ? AND slug = ?',
            ).run(projectId, 'travel.md')
            return texts.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
          },
        },
      },
    })
    assert.notEqual(result.isError, true)
    assert.equal(result.telemetry?.outcome, 'no_match')
    assert.doesNotMatch(result.content[0]!.text, /travel\.md/)
  } finally {
    db.prepare('UPDATE tb_project_memory_official SET deprecated = 0 WHERE project_id = ?').run(projectId)
    db.close()
  }
})

test('turn opt-out denies project access before search and while results are in flight', async () => {
  process.env.OC_MANAGED_AGENT_RUNTIME = '1'
  const key = 'scope-test'
  process.env.OPENCLAUDE_SESSION_KEY = key
  const deny = () => writeMemoryTurnPolicy(key, { allowed: false, reason: 'explicit_ignore' })
  try {
    await deny()
    const denied = await handleProjectSearch({ projectId, query: '靠窗' })
    assert.equal(denied.telemetry?.outcome, 'denied')
    await writeMemoryTurnPolicy(key, { allowed: true, reason: 'explicit_continuity' })
    const result = await handleProjectSearch({
      projectId, query: '靠窗',
      hybridIndexOptions: {
        dbPath: join(home, 'revoked.db'),
        embedder: {
          modelId: 'mock:revoke', dimensions: 384,
          async embed(texts: string[]) {
            await deny()
            return texts.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
          },
        },
      },
    })
    assert.equal(result.telemetry?.outcome, 'denied')
    assert.doesNotMatch(result.content[0]!.text, /travel.md|靠窗/)
  } finally {
    Reflect.deleteProperty(process.env, 'OC_MANAGED_AGENT_RUNTIME')
    Reflect.deleteProperty(process.env, 'OPENCLAUDE_SESSION_KEY')
  }
})

test('a cancelled search closes both gateway and semantic requests before the socket timeout', async t => {
  const { createServer } = await import('node:http')
  const { postJsonToGateway } = await import('../gatewayClient.js')
  const { postSemanticBatch } = await import('../transport/memoryHttp.js')
  const server = createServer()
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/fixture`
  for (const kind of ['gateway', 'semantic']) {
    const controller = new AbortController()
    const signal = controller.signal
    const arrived = once(server, 'request')
    const response = kind === 'gateway'
      ? postJsonToGateway(url, { body: '{}', headers: {}, timeoutMs: 10_000, signal })
      : postSemanticBatch(url, 'fixture', '{}', 10_000, signal)
    const rejected = assert.rejects(response, { name: 'AbortError', code: 'ABORT_ERR' })
    const [request, reply] = await arrived
    request.resume()
    const closed = once(reply, 'close')
    controller.abort()
    await Promise.all([rejected, closed])
    assert.equal(reply.writableEnded, false)
  }
})
