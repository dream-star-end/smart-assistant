import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import Database from 'better-sqlite3'

const home = mkdtempSync(join(tmpdir(), 'oc-cloud-markdown-'))
process.env.OPENCLAUDE_HOME = home
process.env.OC_MEMORY_POLICY_HOME = home
const { handleCoreSearch, handleProjectSearch } = await import('../memoryTools.js')
const { memoryGeminiProvider, ProjectMemoryLedger, ensureProjectMemoryLedger, writeMemoryTurnPolicy, paths } = await import('@openclaude/storage')
const agentId = 'sample'
assert.equal(paths.home, home)
const sessionKey = 'agent:sample:webchat:dm:gemini-markdown'
beforeEach(async () => {
  await writeMemoryTurnPolicy(sessionKey, { allowed: true, reason: 'explicit_continuity' })
})
const env = {
  OPENCLAUDE_SESSION_KEY: sessionKey,
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
  EMBEDDING_API_KEY: 'fixture-only', EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_DIMENSIONS: '1536',
}
const note = '---\nname: Harbor\ndescription: seaside\ntype: feedback\n---\nThe lighthouse is blue.'
const dir = join(home, 'agents', agentId, 'memory')
mkdirSync(dir, { recursive: true })
const save = (file: string, value: string) => writeFileSync(join(dir, `${file}.md`), value)
save('ocean', note)
save('food', note.replace('Harbor', 'Grocery').replace('lighthouse', 'apple'))
save('expired', note.replace('type: feedback', 'expires: 2010-01-01').replace('lighthouse', 'expired'))
save('sensitive', note.replace('lighthouse', '密码：synthetic'))
const calls: string[][] = []
let fail = false
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-embedding-2:/)
  const body = JSON.parse(String(init?.body))
  const texts: string[] = (body.requests ?? [body]).map((item: typeof body) => {
    assert.equal(item.output_dimensionality, 1536)
    return item.content.parts[0].text
  })
  calls.push(texts)
  if (fail) return new Response(null, { status: 429 })
  const vectors = texts.map(text => {
    const values = Array(1536).fill(0)
    values[text.includes('apple') ? 1 : 0] = 2
    return { values }
  })
  return Response.json(body.requests ? { embeddings: vectors } : { embedding: vectors[0] })
}
after(() => {
  globalThis.fetch = originalFetch
  rmSync(home, { recursive: true, force: true })
})
const query = '海边负责指引船只的建筑什么颜色？'
const read = () => handleCoreSearch({ agentId, query, sessionEnv: env, interactive: true })

test('only sandbox-assigned Gemini 2 at the configured dimension is eligible', () => {
  assert.equal(memoryGeminiProvider(env)?.modelId, 'gemini-embedding-2')
  for (const patch of [
    { EMBEDDING_PROVIDER: 'openai' }, { EMBEDDING_MODEL: 'wrong' },
    { EMBEDDING_DIMENSIONS: '384' }, { EMBEDDING_BASE_URL: 'https://fixture.invalid' },
    { EMBEDDING_API_KEY: '', GEMINI_API_KEY: 'not-a-fallback' }, { OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' },
  ]) assert.equal(memoryGeminiProvider({ ...env, ...patch }), null)
})

test('core search uses Gemini first, retains verified pages, and bypasses exact hits', async () => {
  const first = await read()
  assert.equal(first.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.match(first.content[0]!.text, /ocean\.md/)
  assert.doesNotMatch(first.content[0]!.text, /food\.md|sensitive|expired/)
  assert.equal(first.telemetry?.qmd?.embeddedChunks, 2)
  assert.equal(calls.length, 2)
  assert.doesNotMatch(JSON.stringify(calls), /synthetic|expired|\.md|agents\//)
  const second = await read()
  assert.equal(second.telemetry?.qmd?.embeddedChunks, 0)
  assert.equal(calls.length, 3)
  assert.match((await handleCoreSearch({ agentId, query: 'lighthouse', sessionEnv: env })).content[0]!.text, /ocean\.md/)
  assert.equal(calls.length, 3)
  save('food', note.replace('Harbor', 'Grocery').replace('lighthouse', 'green apple'))
  assert.equal((await read()).telemetry?.qmd?.embeddedChunks, 1)
  assert.equal(calls.length, 5)
})

test('a failed cloud query is not a Gemini hit and does not destroy its vector space', async () => {
  fail = true
  const fallback = await read()
  assert.notEqual(fallback.telemetry?.semanticBackend, 'gemini-embedding-2')
  fail = false
  const recovered = await read()
  assert.equal(recovered.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.equal(recovered.telemetry?.qmd?.embeddedChunks, 0)
})

test('project search embeds only verified ledger sources, and excludes changed bytes', async () => {
  const projectId = '11111111-eeee-4eee-8eee-eeeeeeeeeeee'
  const db = new Database(join(home, 'taskboard.db'))
  try {
    db.exec('CREATE TABLE tb_project (id TEXT PRIMARY KEY, key TEXT, name TEXT, created_at INTEGER, updated_at INTEGER, context_version INTEGER DEFAULT 0)')
    ensureProjectMemoryLedger(db)
    db.prepare('INSERT INTO tb_project VALUES (?,?,?,?,?,0)').run(projectId, 'DEMO', 'A', 1, 1)
    const ledger = new ProjectMemoryLedger(db)
    const created = await ledger.createCandidate({ projectId, slug: 'shore.md', content: note, actor: 'agent:main' })
    assert.ok(created.ok)
  } finally { db.close() }
  const args = { projectId, query, sessionEnv: { ...env, OPENCLAUDE_PROJECT_ID: projectId } }
  const res = await handleProjectSearch(args)
  assert.equal(res.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.match(res.content[0]!.text, /shore\.md/)
  const { ProjectMemoryDir } = await import('@openclaude/storage')
  writeFileSync(new ProjectMemoryDir(projectId).officialFile('shore.md'), `${note}unverified`)
  const count = calls.length
  assert.equal((await handleProjectSearch(args)).telemetry?.outcome, 'no_match')
  assert.equal(calls.length, count)
})

test('archival disclosure policy gates personal embeddings but preserves other backends', async () => {
  const { allowsArchivalEmbedding } = await import('../toolEnginePolicy.js')
  const seen: string[] = []
  const check = (value: string) => { seen.push(value); return value === 'public' }
  assert.equal(allowsArchivalEmbedding('gemini', 'private', check), false)
  assert.equal(allowsArchivalEmbedding('gemini', 'public', check), true)
  assert.equal(allowsArchivalEmbedding('local', 'other', check), true)
  assert.deepEqual(seen, ['private', 'public'])
})

test('P1-5: single-file concurrent edit during cold Gemini index keeps unchanged paid vectors without throwing isError', async () => {
  const agent2 = 'concurrent-edit'
  const dir2 = join(home, 'agents', agent2, 'memory')
  mkdirSync(dir2, { recursive: true })
  writeFileSync(join(dir2, 'ocean.md'), note)
  writeFileSync(join(dir2, 'food.md'), note.replace('Harbor', 'Grocery').replace('lighthouse', 'apple'))
  let mutated = false
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body))
    if (body.requests && !mutated) {
      mutated = true
      // Mutate unrelated sibling file while batch document embedding is in flight
      writeFileSync(join(dir2, 'food.md'), note.replace('Harbor', 'Grocery').replace('lighthouse', 'pear'))
    }
    return prevFetch(url, init)
  }
  try {
    const res = await handleCoreSearch({ agentId: agent2, query, sessionEnv: env, interactive: true })
    assert.notEqual(res.isError, true)
    assert.equal(res.telemetry?.semanticBackend, 'gemini-embedding-2')
    assert.match(res.content[0]!.text, /ocean\.md/)
    assert.equal(res.telemetry?.qmd?.embeddedChunks, 1)
  } finally {
    globalThis.fetch = prevFetch
  }
})
