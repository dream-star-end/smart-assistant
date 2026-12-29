import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test, type TestContext } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import { ASSISTANT_SESSIONS_INTERNAL_PATH } from '@openclaude/protocol'
import type { MarkdownHybridEmbedder } from '../markdownHybridIndex.js'
import type { MemoryToolsContext } from '../memoryTools.js'

const home = mkdtempSync(join(tmpdir(), 'oc-session-rank-'))
const key = (peer: string, agent = 'main') => `agent:${agent}:webchat:dm:${peer}`
Object.assign(process.env, {
  OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home, OC_USER_ID: '921',
  OPENCLAUDE_SESSION_KEY: key('here'), OC_MANAGED_AGENT_RUNTIME: '1',
})
const { indexTurn, upsertSessionMeta, getSessionsDb, writeMemoryTurnPolicy, paths } = await import('@openclaude/storage')
assert.equal(paths.home, home)
const { handleSessionSearch } = await import('../memoryTools.js')
const db = await getSessionsDb()
const dbHasVectors = () => db.prepare("SELECT name FROM sqlite_master WHERE name='session_local_vectors'").get()
const count = () => dbHasVectors() ? db.prepare('SELECT COUNT(*) FROM session_local_vectors').pluck().get() : 0
after(() => { db.close(); rmSync(home, { recursive: true, force: true }) })

const grant = () => writeMemoryTurnPolicy(key('here'), { allowed: true, reason: 'explicit_continuity' })
const revoke = () => writeMemoryTurnPolicy(key('here'), { allowed: false, reason: 'explicit_ignore' })
const insert = (peer: string, owner = 'c:921', project: string | null = null, agent = 'main') =>
  db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,project_id,created_at,last_at,updated_at) VALUES(?,?,?,?,1,1,1)')
    .run(peer, owner, agent, project)

async function seed(peer: string, content: string, owner = 'c:921', project: string | null = null, agent = 'main') {
  if (owner) insert(peer, owner, project, agent)
  await upsertSessionMeta({
    id: key(peer,agent), agentId: agent, peerId: peer, channel: 'webchat',
    title: peer, startedAt: 1, lastAt: 2, turnCount: 1, totalCostUSD: 0,
  })
  await indexTurn(key(peer, agent), 1, content, 'not part of a local document')
}

beforeEach(async () => {
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN_FILE')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
  Reflect.deleteProperty(process.env, 'OPENCLAUDE_PROJECT_ID')
  db.exec('DELETE FROM sessions_meta; DELETE FROM sessions_fts; DELETE FROM client_sessions; DELETE FROM chat_projects')
  if (dbHasVectors()) db.exec('DELETE FROM session_vector_pages; DELETE FROM session_local_vectors')
  insert('here')
  await grant()
})

function context(override: Partial<MarkdownHybridEmbedder> = {}) {
  const seen: string[] = []
  const ctx: MemoryToolsContext = {
    agentId: 'main', pendingEmbeds: new Map(), embeddingProvider: null,
    sessionEmbedder: {
      modelId: 'fixture-e5', dimensions: 2,
      async embed(texts, kind) {
        if (kind === 'document') seen.push(...texts)
        return texts.map(t => new Float32Array(/aisle|corridor/.test(t) ? [1, 0] : [0, 1]))
      },
      ...override,
    },
  }
  const run = (query = 'corridor') => handleSessionSearch(ctx, { query })
  return { run, ctx, seen }
}

test('explicit history search: vector-only result, bounded revision cache and local-only model isolation', async () => {
  await seed('travel', 'always choose the aisle')
  const { run, seen } = context()
  const first = await run()
  assert.equal(first.telemetry?.retrievalMode, 'semantic')
  assert.match(first.content[0]!.text, /always choose the aisle/)
  assert.equal(count(), 1)
  const warm = context()
  assert.equal((await warm.run()).telemetry?.retrievalMode, 'semantic')
  assert.deepEqual(warm.seen, [])
  assert.deepEqual(seen, ['always choose the aisle'])
  const changed = context({modelId: 'other-space'})
  await changed.run()
  assert.equal(changed.seen.length, 1)
  db.prepare("UPDATE sessions_fts SET content='window' WHERE role='user'").run()
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.equal(seen.at(-1), 'window')
  db.prepare("UPDATE client_sessions SET deleted_at=1000 WHERE id='travel'").run()
  assert.equal(count(), 0)
  assert.equal((await run('aisle')).telemetry?.outcome, 'no_match')
})

test('scope and consent fence both the model and results, including revocation in flight', async () => {
  await seed('other', 'aisle foreign', 'c:922')
  await seed('proj', 'aisle project', 'c:921', 'unknown')
  await seed('expert', 'aisle expert', 'c:921', null, 'writer')
  await seed('private', 'ignore history: aisle private')
  await seed('deleted', 'aisle deleted')
  db.prepare("UPDATE client_sessions SET deleted_at=1 WHERE id='deleted'").run()
  const { run, seen } = context()
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.deepEqual(seen, [])
  await seed('safe', 'aisle ok')
  const slow = context({ async embed(texts) {
    await revoke()
    return texts.map(() => new Float32Array([1,0]))
  } })
  assert.equal((await slow.run()).isError, true)
  assert.equal(count(), 0)
  assert.equal((await run()).isError, true)
  assert.deepEqual(seen, [])
  await grant()
  assert.equal((await run()).telemetry?.resultCount, 1)
  assert.deepEqual(seen, ['aisle ok'])
})

test('missing local master rows can rerank only a fresh BM25 hit, never create a new vector-only hit', async () => {
  await seed('unowned', 'aisle at the front', '')
  const { run } = context()
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.equal((await run('aisle')).telemetry?.retrievalMode, 'hybrid')
  assert.equal(count(), 0)
  const fallback = context({async embed() { throw new Error('model unavailable') }})
  assert.equal((await fallback.run('aisle')).telemetry?.retrievalMode, 'bm25')
  const removed = context({ async embed(texts) {
    db.prepare('DELETE FROM sessions_fts').run()
    return texts.map(() => new Float32Array([1,0]))
  } })
  assert.equal((await removed.run('aisle')).telemetry?.outcome, 'no_match')
})

test('backfill is incremental, skips already indexed rows, and revalidates source before saving', async () => {
  for (let i = 0; i < 10; i++) await seed(`s${i}`, `aisle ${i}`)
  const { run, seen } = context()
  await run()
  assert.ok(seen.length > 0 && seen.length < 10)
  await run()
  assert.equal(count(), 10)
  await seed('gone', 'aisle cancelled')
  const removed = context({async embed(texts, kind) {
    if (kind === 'document') db.prepare("UPDATE client_sessions SET deleted_at=300 WHERE id='gone'").run()
    return texts.map(() => new Float32Array([1,0]))
  }})
  assert.doesNotMatch((await removed.run()).content[0]!.text, /cancelled/)
  assert.equal(count(), 10)
})

test('remote master: topical FTS reranking only, bounded timeout, and no commit after late inference', async () => {
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = 'https://fixture.invalid'
  await seed('travel', 'aisle at the front')
  const { run, seen } = context()
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.deepEqual(seen, [])
  const exact = await run('aisle')
  assert.equal(exact.telemetry?.retrievalMode, 'hybrid')
  assert.equal(exact.telemetry?.sessionVectors?.contributed, 1)
  assert.equal(count(), 0)
  const slow = context({ async embed() { return new Promise(() => {}) } })
  slow.ctx.sessionBudgetMs = 20
  const fallback = await slow.run('aisle')
  assert.equal(fallback.telemetry?.retrievalMode, 'bm25')
  assert.equal(fallback.telemetry?.fallbackReason, 'semantic_timeout')
  assert.equal(count(), 0)
})

test('scope binding follows live project membership; no access after the calling session is deleted', async () => {
  process.env.OPENCLAUDE_PROJECT_ID = 'board'
  db.exec(`INSERT INTO chat_projects(id,user_id,name,board_project_id,created_at,updated_at)
    VALUES('room','c:921','sample','board',1,1);
    UPDATE client_sessions SET project_id='room' WHERE id='here';`)
  await seed('local', 'aisle ticket', 'c:921', 'room')
  await seed('personal', 'aisle private')
  const { run } = context()
  const result = await run()
  assert.equal(result.telemetry?.resultCount, 1)
  assert.match(result.content[0]!.text, /aisle ticket/)
  db.exec("UPDATE client_sessions SET project_id=NULL WHERE id='local'")
  assert.equal(count(), 0)
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  db.exec("UPDATE client_sessions SET project_id='room' WHERE id='local'")
  const removed = context({async embed(texts, kind) {
    if (kind === 'document') db.exec("UPDATE client_sessions SET deleted_at=123 WHERE id='here'")
    return texts.map(() => new Float32Array([1, 0]))
  }})
  assert.equal((await removed.run('aisle')).telemetry?.outcome, 'no_match')
  assert.equal(count(), 0)
})

test('an empty provider index spends no query, a populated aligned index keeps its existing search path', async () => {
  const { initVectorStore, upsertSessionVector, encodeSessionVecId } = await import('@openclaude/storage')
  await seed('flight', 'aisle by the exit')
  const requests: string[] = []
  const { ctx, run } = context()
  ctx.embeddingProvider = {
    providerId: 'fixture', modelId: 'model-v1', dimensions: 2,
    async embed(texts, kind) {
      requests.push(kind ?? '-')
      return texts.map(() => new Float32Array([1, 0]))
    },
  }
  await initVectorStore(2, ctx.embeddingProvider)
  await run('aisle')
  assert.deepEqual(requests, [])
  await upsertSessionVector(encodeSessionVecId(key('flight'), 1, 'user'), new Float32Array([1,0]))
  const found = await run('corridor')
  assert.equal(found.telemetry?.retrievalMode, 'semantic')
  assert.match(found.content[0]!.text, /flight/)
  assert.deepEqual(requests, ['query'])
})

test('MCP connection policy wins over the allowed daemon session', async () => {
  await seed('team', 'aisle')
  const { ctx, run, seen } = context()
  const other = key('denied')
  ctx.sessionEnv = { ...process.env, OPENCLAUDE_SESSION_KEY: other }
  await writeMemoryTurnPolicy(other, { allowed: false, reason: 'explicit_ignore' })
  assert.equal((await run('aisle')).isError, true)
  assert.deepEqual(seen, [])
})

type Request = { peers: string[] }
const grantFor = (sessionId: string, content: string) => ({
  sessionId, revision: 'v1', userHashes: [sha256Hex(content)],
})
function proof(grants: ReturnType<typeof grantFor>[]) {
  return { ok: true, owner: 'c:921', projectId: 'chat-room', originRevision: 'origin-v1', grants }
}
async function master(t: TestContext, answer: (body: Request, index: number) => unknown) {
  const requests: Request[] = []
  const server = createServer(async (req, res) => {
    if (req.url !== ASSISTANT_SESSIONS_INTERNAL_PATH || req.method !== 'POST' ||
        req.headers.authorization !== 'Bearer test-only') {
      res.writeHead(403).end()
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw) as Request
    requests.push(body)
    res.end(JSON.stringify(answer(body, requests.length)))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${address.port}`
  process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-only'
  return requests
}

test('Master authorizes vector-only discovery and reuse with two bounded locator-only proofs', async t => {
  process.env.OPENCLAUDE_PROJECT_ID = 'board'
  db.exec('DELETE FROM client_sessions')
  const text = `aisle seat please ${'x'.repeat(790)}`
  await seed('trip', text, '')
  await seed('denied', 'aisle secret', '')
  await seed('tampered', 'aisle stale', '')
  await seed('private', 'ignore history: aisle', '')
  await seed('outside', 'aisle', '', null, 'other-agent')
  const requests = await master(t, () => proof([
    grantFor('trip', text), grantFor('tampered', 'aisle original'), grantFor('private', 'ignore history: aisle'),
  ]))
  const { run, seen } = context()
  const first = await run()
  assert.equal(first.telemetry?.retrievalMode, 'semantic')
  assert.match(first.content[0]!.text, /aisle seat please/)
  assert.deepEqual(seen, [text.slice(0, 640)])
  assert.equal(count(), 1)
  assert.equal(requests.length, 2)
  for (const req of requests) assert.deepEqual(req, {
    action: 'memory_proof', agentId: 'main', originId: 'here', project: 'board',
    peers: ['private', 'tampered', 'denied', 'trip'],
  })
  const warm = context()
  assert.equal((await warm.run()).telemetry?.retrievalMode, 'semantic')
  assert.deepEqual(warm.seen, [])
  assert.equal(requests.length, 4)
})

test('Master rejects moved origins, missing grants, edits beyond a snippet and changed peer generations in flight', async t => {
  const text = `aisle ${'a'.repeat(690)}`
  await seed('trip', text, '')
  const row = grantFor('trip', text)
  const good = proof([row])
  const invalid = [
    { ...good, projectId: 'moved' }, { ...good, originRevision: 'origin-v2' }, proof([]),
    proof([grantFor('trip', `${text} changed`)]), proof([{ ...row, revision: 'v2' }]),
  ]
  const requests = await master(t, (_, n) => n % 2 ? good : invalid[n / 2 - 1])
  for (const _ of invalid) {
    const { run, seen } = context()
    assert.equal((await run()).telemetry?.outcome, 'no_match')
    assert.equal(seen.length, 1)
    assert.equal(count(), 0)
  }
  assert.equal(requests.length, 2 * invalid.length)
})

test('invalid Master proofs and missing connection settings cannot promote a local row to authority', async t => {
  await seed('trip', 'aisle')
  const row = grantFor('trip', 'aisle')
  const invalid = [
    { ...proof([row]), owner: 'c:922' }, proof([row, row]), proof([row, grantFor('unknown', 'aisle')]),
    proof([{ ...row, userHashes: [...row.userHashes, 'invalid'] }]), { ok: false },
  ]
  const requests = await master(t, (_, n) => invalid[n - 1] ?? { ok: false })
  const { ctx, run, seen } = context()
  for (const _ of invalid) assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.deepEqual(seen, [])
  assert.equal(requests.length, invalid.length)
  assert.equal((await run('aisle')).telemetry?.retrievalMode, 'hybrid')
  ctx.sessionEnv = { ...process.env, OPENCLAUDE_V3_MASTER_BASE_URL: undefined }
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.equal(count(), 0)
  assert.equal(requests.length, invalid.length + 1)
})

test('verified empty Master pages advance past unrelated sessions; revoked cache never returns', async t => {
  await seed('trip', 'aisle', '')
  for (let i = 0; i < 8; i++) await seed(`other${i}`, 'hello', '', null, 'another')
  let allow = true
  const requests = await master(t, body => proof(allow && body.peers.includes('trip') ? [grantFor('trip', 'aisle')] : []))
  const { run } = context()
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.deepEqual(requests[0]?.peers, [])
  assert.equal((await run()).telemetry?.retrievalMode, 'semantic')
  assert.equal(count(), 1)
  allow = false
  assert.equal((await run()).telemetry?.outcome, 'no_match')
  assert.equal(count(), 0)
})

test('new turns precede a warm set in the Master byte budget; renewal prunes revoked cached vectors', async t => {
  const old = grantFor('old', 'aisle old')
  const fresh = grantFor('fresh', 'aisle new')
  const requests = await master(t, (_, n) => proof(n < 3 ? [old] : n === 3 ? [fresh, old] : [fresh]))
  await seed('old', 'aisle old', '')
  const { run } = context()
  assert.equal((await run()).telemetry?.retrievalMode, 'semantic')
  await seed('fresh', 'aisle new', '')
  const result = await run()
  assert.deepEqual(requests[2]?.peers, ['fresh', 'old'])
  assert.doesNotMatch(result.content[0]!.text, /aisle old/)
  assert.match(result.content[0]!.text, /aisle new/)
  assert.deepEqual(db.prepare('SELECT peer FROM session_local_vectors').pluck().all(), ['fresh'])
})

test('after summary I/O the final Master grant must still be valid', async t => {
  await seed('trip', 'aisle', '')
  const requests = await master(t, (_, n) => proof(n <= 2 ? [grantFor('trip', 'aisle')] : []))
  const result = await handleSessionSearch(context().ctx, { query: 'corridor', summarize: true })
  assert.equal(result.isError, true)
  assert.doesNotMatch(result.content[0]!.text, /aisle/)
  assert.equal(requests.length, 3)
})

test('archiving a local chat prunes its cached vectors and excludes both lexical and semantic matches', async () => {
  await seed('travel', 'always choose the aisle')
  const { run } = context()
  assert.equal((await run()).telemetry?.retrievalMode, 'semantic')
  assert.equal(count(), 1)
  db.prepare("UPDATE client_sessions SET archived_at=1000 WHERE id='travel'").run()
  assert.equal(count(), 0)
  const fresh = context()
  for (const query of ['corridor', 'aisle']) assert.equal((await fresh.run(query)).telemetry?.outcome, 'no_match')
  assert.deepEqual(fresh.seen, [])
})

test('a partial history window may fill open slots, not displace a full lexical page', async () => {
  for (let i = 0; i < 4; i++) await seed(`present${i}`, 'corridor')
  await seed('recent', 'aisle')
  const { ctx } = context({
    async embed(texts, kind) {
      return texts.map(t => new Float32Array(kind === 'query' || t.includes('aisle') ? [1, 0] : [0, 1]))
    },
  })
  const full = await handleSessionSearch(ctx, { query: 'corridor', limit: 3 })
  assert.equal(full.telemetry?.resultCount, 3)
  assert.doesNotMatch(full.content[0]!.text, /• recent /)
  assert.equal(full.telemetry?.sessionVectors?.contributed, 0)
  const spare = await handleSessionSearch(ctx, { query: 'corridor', limit: 5 })
  assert.match(spare.content[0]!.text, /• recent /)
  assert.equal(spare.telemetry?.sessionVectors?.contributed, 1)
})

test('P0-3: on_demand_session, subagent inherited_parent_allow, and personal IM DM sessions support semantic session search', async () => {
  await seed('travel', 'always choose the aisle')
  // 1. on_demand_session (default turn without CONTINUITY_RES) works
  await writeMemoryTurnPolicy(key('here'), { allowed: true, reason: 'on_demand_session' })
  const onDemand = await context().run()
  assert.equal(onDemand.telemetry?.retrievalMode, 'semantic')
  assert.match(onDemand.content[0]!.text, /always choose the aisle/)

  // 2. inherited_parent_allow (subagent) works
  await writeMemoryTurnPolicy(key('here'), { allowed: true, reason: 'inherited_parent_allow' })
  const subagent = await context().run()
  assert.equal(subagent.telemetry?.retrievalMode, 'semantic')
  assert.match(subagent.content[0]!.text, /always choose the aisle/)

  // 3. Personal IM DM session (wechat) is both searchable and able to search semantically
  const wxKey = 'agent:main:wechat:dm:wx-user-1'
  await upsertSessionMeta({
    id: wxKey, agentId: 'main', peerId: 'wx-user-1', channel: 'wechat',
    title: '出行沟通', startedAt: 1, lastAt: 3, turnCount: 1, totalCostUSD: 0,
  })
  await indexTurn(wxKey, 1, 'always choose the aisle in wechat', 'ok')
  const wxCallerKey = 'agent:main:wechat:dm:wx-caller'
  await writeMemoryTurnPolicy(wxCallerKey, { allowed: true, reason: 'on_demand_session' })
  const wxCtx = context().ctx
  wxCtx.sessionEnv = { ...process.env, OPENCLAUDE_SESSION_KEY: wxCallerKey }
  const wxRes = await handleSessionSearch(wxCtx, { query: 'corridor' })
  assert.equal(wxRes.telemetry?.retrievalMode, 'semantic')
  assert.match(wxRes.content[0]!.text, /wechat/)
})
