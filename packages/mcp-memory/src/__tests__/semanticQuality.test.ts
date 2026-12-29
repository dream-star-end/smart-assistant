import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

const home = mkdtempSync(join(tmpdir(), 'oc-quality-'))
Object.assign(process.env, { OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
const { writeMemoryTurnPolicy } = await import('@openclaude/storage')
const { handleCoreSearch } = await import('../memoryTools.js')
const { SearchBudget } = await import('../searchBudget.js')
const session = 'agent:fixture:webchat:dm:quality-test'
const env = {
  OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_SESSION_KEY: session,
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
  EMBEDDING_API_KEY: 'fixture-only', EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_DIMENSIONS: '1536',
}
const query = '给小店拍室内静物时怎样安排机位？'
const original = globalThis.fetch
after(() => { globalThis.fetch = original; rmSync(home, { recursive: true, force: true }) })

async function fixture(agentId: string, size: number, before: (kind: 'query' | 'document', n: number, signal: AbortSignal) => Promise<void>) {
  await writeMemoryTurnPolicy(session, { allowed: true, reason: 'explicit_continuity' })
  const dir = join(home, 'agents', agentId, 'memory')
  mkdirSync(dir, { recursive: true })
  for (let i = 0; i < size; i++) {
    const text = i === size - 1 ? 'shoot beside the window with indirect sunlight' : 'routine filler'
    const id = String(i).padStart(3, '0')
    writeFileSync(join(dir, `${id}.md`), `---\nname: sample${id}\ndescription: subject${id}\ntype: feedback\n---\n${text}`)
  }
  const counts = { query: 0, document: 0 }
  const pages: number[] = []
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/decisions')) return new Response(null, { status: 503 })
    const body = JSON.parse(String(init?.body))
    const texts: string[] = (body.requests ?? [body]).map((row: typeof body) => row.content.parts[0].text)
    const kind = texts[0]!.includes(query) ? 'query' : 'document'
    if (kind === 'document') pages.push(texts.length)
    await before(kind, ++counts[kind], init!.signal!)
    const vectors = texts.map(text => {
      const values = Array(1536).fill(0)
      values[text.includes('sunlight') || text.includes(query) ? 0 : 1] = 1
      return { values }
    })
    return Response.json(body.requests ? { embeddings: vectors } : { embedding: vectors[0] })
  }
  const read = (extra: { deep?: boolean; signal?: AbortSignal; searchBudgetMs?: number } = {}) =>
    handleCoreSearch({ agentId, sessionEnv: env, query, interactive: true, ...extra })
  return { counts, pages, read }
}

test('normal search waits for a real answer past both old cutoffs and next lookup reuses documents', async () => {
  const f = await fixture('slow-quality', 2, async (kind, _n, signal) => {
    if (kind === 'document') await wait(5300, undefined, { signal })
  })
  const first = await f.read()
  assert.equal(first.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.match(first.content[0]!.text, /001\.md/)
  assert.doesNotMatch(first.content[0]!.text, /timed out|incomplete/i)
  assert.match((await f.read()).content[0]!.text, /001\.md/)
  assert.deepEqual(f.pages, [2])
})

test('cold search reaches a third page on the first query, never embeds the question twice', async () => {
  const f = await fixture('cold-pages', 130, async () => {})
  const result = await f.read()
  assert.equal(result.telemetry?.qmd?.embeddedChunks, 130)
  assert.match(result.content[0]!.text, /129\.md/)
  assert.deepEqual(f.pages, [64, 64, 2])
  assert.equal(f.counts.query, 1)
  assert.equal((await f.read()).telemetry?.qmd?.embeddedChunks, 0)
  assert.equal(f.counts.document, 3)
})

test('a grant withdrawn after one paid page prevents new work and disclosure', async () => {
  const f = await fixture('revoked-grant', 70, async kind => {
    if (kind === 'document') await writeMemoryTurnPolicy(session, { allowed: false, reason: 'explicit_ignore' })
  })
  const result = await f.read()
  assert.equal(result.telemetry?.outcome, 'denied')
  assert.deepEqual(f.pages, [64])
  assert.doesNotMatch(JSON.stringify(result), /sunlight|routine filler/)
})

test('a failed query preserves its successful document batch but buys no later pages', async () => {
  const f = await fixture('half-failed', 66, async (kind, n) => {
    if (kind === 'query' && n === 1) throw Error('temporary query failure')
  })
  const first = await f.read({ searchBudgetMs: 1500 })
  assert.notEqual(first.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.deepEqual(f.pages, [64])
  const next = await f.read()
  assert.match(next.content[0]!.text, /065\.md/)
  assert.deepEqual(f.pages, [64, 2])
})

test('a caller can cancel while filling the second page; previous work is sealed and no late work leaks', async () => {
  const ctl = new AbortController()
  const f = await fixture('page-cancellation', 132, async (kind, n) => {
    if (kind === 'document' && n === 2) ctl.abort()
  })
  await assert.rejects(f.read({ signal: ctl.signal }), { name: 'AbortError' })
  assert.deepEqual(f.pages, [64, 64])
  const next = await f.read()
  assert.equal(next.telemetry?.qmd?.embeddedChunks, 68)
  assert.deepEqual(f.pages, [64, 64, 64, 4])
})

test('a stalled optional decision cannot revoke a verified vector page', async (t) => {
  let time = 0
  t.mock.method(performance, 'now', () => time)
  const budget = new SearchBudget(500)
  await budget.run(async () => { time += 480 })
  const optional = budget.optional()
  await assert.rejects(optional.run(async () => { time += 30 }), { name: 'AbortError' })
  assert.equal(budget.signal.aborted, false)
})
