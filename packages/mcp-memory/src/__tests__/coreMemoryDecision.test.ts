import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-core-decision-'))
const session = 'agent:sample:webchat:dm:decision-test'
Object.assign(process.env, { OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
const { paths, writeMemoryTurnPolicy, archiveMemoryFiles } = await import('@openclaude/storage')
const { handleCoreSearch } = await import('../memoryTools.js')
assert.equal(paths.home, home)
const dir = join(home, 'agents', 'sample', 'memory')
mkdirSync(dir, { recursive: true })
const env = {
  OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_SESSION_KEY: session,
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
  EMBEDDING_API_KEY: 'fixture-only', EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_DIMENSIONS: '1536',
}
const note = (name: string, summary: string) =>
  `---\nname: ${name}\ndescription: ${summary}\ntype: feedback\n---\nbody-${name}`
const save = (file: string, content: string) => writeFileSync(join(dir, file), content)
const read = (query = '怎么设置我家窗帘的布料颜色', limit = 5, offset = 0) =>
  handleCoreSearch({ agentId: 'sample', query, limit, offset, sessionEnv: env, interactive: true })

const original = globalThis.fetch
const decisions: string[] = []
let respond: () => Promise<Response>
const ratings = (a: number, b: number) => Response.json({ answers: {
  item_0: { type: 'score', score: a },
  item_1: { type: 'score', score: b },
} })
beforeEach(async () => {
  await writeMemoryTurnPolicy(session, { allowed: true, reason: 'explicit_continuity' })
  save('alpha.md', note('Alpha', 'office curtains are silver'))
  save('beta.md', note('Beta', 'residential curtains are blue'))
  save('gamma.md', note('Gamma', 'far below threshold'))
  decisions.length = 0
  respond = async () => ratings(0.1, 2.95)
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body))
    if (String(url) === 'https://generativelanguage.googleapis.com/v1beta/decisions') {
      decisions.push(body.input)
      assert.equal(body.model, 'gemini-decision-2')
      assert.ok(Object.keys(body.questions).length >= 1)
      assert.equal(new Headers(init?.headers).get('x-goog-api-key'), env.EMBEDDING_API_KEY)
      return respond()
    }
    assert.match(String(url), /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-embedding-2:/)
    const vectors = (body.requests ?? [body]).map((request: typeof body) => {
      const values = Array(1536).fill(0)
      const text = request.content.parts[0].text
      values[0] = text.includes('Gamma') ? 0 : 1
      values[1] = text.includes('Gamma') ? 1 : text.includes('Beta') ? 0.1 : 0
      return { values }
    })
    return Response.json(body.requests ? { embeddings: vectors } : { embedding: vectors[0] })
  }
})
after(() => {
  globalThis.fetch = original
  rmSync(home, { recursive: true, force: true })
})

test('Core ranks only close Gemini files using verified summaries; never sends excerpts to Decisions', async () => {
  const output = await read()
  assert.equal(decisions.length, 1)
  assert.match(decisions[0]!, /residential curtains are blue/)
  assert.doesNotMatch(decisions[0]!, /body-|\.md|agents\/|Gamma|below threshold/)
  assert.match(output.content[0]!.text, /beta\.md/)
  assert.doesNotMatch(output.content[0]!.text, /alpha\.md|gamma\.md/)
  assert.match(output.telemetry!.topMatchKey!, /beta\.md$/)
  const lexical = await read('Alpha')
  assert.match(lexical.content[0]!.text, /alpha\.md/)
  assert.equal(decisions.length, 1)
})

test('complementary results retain pagination after reranking; all rejected is not a weak lexical match', async () => {
  respond = async () => ratings(2.1, 2.9)
  const second = await read(undefined, 1, 1)
  assert.match(second.content[0]!.text, /alpha\.md/)
  assert.match(second.telemetry!.topMatchKey!, /beta\.md$/)
  respond = async () => ratings(0.05, 0.1)
  const neither = await read()
  assert.equal(neither.telemetry?.outcome, 'no_match')
  assert.doesNotMatch(neither.content[0]!.text, /body-|\.md/)
})

test('an unavailable decision keeps the original page; missing summaries skip only that doc without exposing body', async () => {
  respond = async () => new Response(null, { status: 429 })
  const prior = await read()
  assert.equal(decisions.length, 1)
  assert.match(prior.telemetry!.topMatchKey!, /alpha\.md$/)
  save('beta.md', note('Beta', ''))
  const mixed = await read()
  assert.match(mixed.content[0]!.text, /beta\.md/)
  assert.equal(decisions.length, 2)
  assert.doesNotMatch(decisions[1]!, /body-Beta/)
  assert.match(decisions[1]!, /office curtains are silver/)
})

test('an eliminated neighbour edit does not fail the winner with isError; revoked grant still denies', async () => {
  respond = async () => {
    save('alpha.md', note('Alpha', 'changed after submit'))
    return ratings(0, 3)
  }
  const kept = await read()
  assert.notEqual(kept.isError, true)
  assert.match(kept.content[0]!.text, /beta\.md/)
  assert.doesNotMatch(kept.content[0]!.text, /alpha\.md/)
  respond = async () => {
    await writeMemoryTurnPolicy(session, { allowed: false, reason: 'explicit_ignore' })
    return ratings(3, 0)
  }
  const denied = await read()
  assert.equal(denied.telemetry?.outcome, 'denied')
  assert.doesNotMatch(JSON.stringify(denied), /body-|alpha\.md|beta\.md/)
})

test('cancelling a live rerank discards even a late successful result', async () => {
  const { coreSemanticPage } = await import('../coreMemoryDecision.js')
  const { SearchBudget } = await import('../searchBudget.js')
  const ctl = new AbortController()
  const docs = ['Alpha', 'Beta'].map(label => ({
    label, path: `${label}.md`, content: note(label, `summary of ${label}`), size: 20,
  }))
  const hits = docs.map((doc, i) => ({
    ...doc, headingPath: '', startOffset: 0, endOffset: 20, excerpt: doc.content,
    score: 1, bm25Rank: null, bm25Score: null, vecRank: i + 1, vecScore: 0.8, chunkId: doc.path,
  }))
  respond = async () => {
    ctl.abort()
    return ratings(0, 3)
  }
  const selected = await coreSemanticPage('布料颜色', docs, {
    hits, vectorEnabled: true, mode: 'vector', bm25Count: 0, vecCount: 2,
    modelId: 'gemini-embedding-2', semanticBackend: 'gemini-embedding-2',
    resolvedModelDir: null, fallbackReason: null,
  }, async () => true, env, new SearchBudget(5000, ctl))
  assert.equal(decisions.length, 1)
  assert.equal(selected, null)
})

test('confirmed live hit beats archive; rejecting unrelated active hits opens archive while deep policy gates it', async () => {
  const topic = '远洋航线时间'
  save('past.md', note('Retired', topic))
  const archived = await archiveMemoryFiles(paths.agentDir('sample'), ['past.md'], {
    reason: 'expired_ttl', actor: 'test',
  })
  assert.equal(archived.archived.length, 1)
  // A positive applicability decision is also authoritative: exact old
  // wording must not displace an explicitly confirmed living paraphrase.
  const confirmed = await read(topic)
  assert.match(confirmed.content[0]!.text, /beta\.md/)
  assert.doesNotMatch(confirmed.content[0]!.text, /Retired|past\.md/)
  assert.equal(decisions.length, 1)
  decisions.length = 0
  respond = async () => ratings(0, 0)
  const fallbackHit = await read(topic)
  assert.equal(decisions.length, 1)
  assert.equal(fallbackHit.telemetry?.policyReason, 'archived_fallback_hit')
  assert.equal(fallbackHit.telemetry?.coreOrigin, 'archive')
  assert.equal(fallbackHit.telemetry?.coreDecision?.stage, 'rejected')
  assert.match(fallbackHit.content[0]!.text, /Historical evidence only/)
  assert.match(fallbackHit.content[0]!.text, /past\.md/)
  const args = { agentId: 'sample', sessionEnv: env, query: topic, hybridIndexOptions: { disableLocalModel: true } }
  assert.match((await handleCoreSearch(args)).content[0]!.text, /past\.md/)
  const restricted = { ...env, OPENCLAUDE_SESSION_KEY: `${session}-core` }
  await writeMemoryTurnPolicy(restricted.OPENCLAUDE_SESSION_KEY, { allowed: true, reason: 'on_demand_core' })
  const result = await handleCoreSearch({ ...args, sessionEnv: restricted })
  assert.doesNotMatch(result.content[0]!.text, /Retired|past\.md/)
  save('near.md', note('Same topic', topic))
  const weak = await handleCoreSearch({ ...args, sessionEnv: restricted, _forceWeakLexicalFallback: true })
  assert.match(weak.content[0]!.text, /near\.md/)
  assert.doesNotMatch(weak.content[0]!.text, /Retired|past\.md/)
})

test('a lone Gemini neighbour is vetoed by Decision and reveals archived topic, including punctuated Chinese and lowercase IDs', async () => {
  const topic = 'AmberRail entry protocol'
  const agentId = 'single-neighbour'
  const folder = join(paths.agentDir(agentId), 'memory')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'alpha.md'), note('Alpha', 'office curtains are silver'))
  writeFileSync(join(folder, 'old-station.md'), note('Retired', topic))
  writeFileSync(join(folder, 'old-server.md'), note('旧服务器', '旧服务器配置使用 postgresql 和 redis'))
  const archived = await archiveMemoryFiles(paths.agentDir(agentId), ['old-station.md', 'old-server.md'], {
    reason: 'superseded', actor: 'test',
  })
  assert.equal(archived.archived.length, 2)
  const result = await handleCoreSearch({ agentId, query: topic, sessionEnv: env, interactive: true })
  assert.equal(result.telemetry?.semanticBackend, 'gemini-embedding-2')
  assert.equal(result.telemetry?.policyReason, 'archived_fallback_hit')
  assert.match(result.content[0]!.text, /old-station\.md/)
  assert.doesNotMatch(result.content[0]!.text, /alpha\.md|beta\.md/)
  assert.equal(decisions.length, 1)
  assert.doesNotMatch(decisions[0]!, /Retired|old-station/)

  // Punctuated Chinese query and lowercase technical terms also recover archived memories.
  const zhResult = await handleCoreSearch({ agentId, query: '旧服务器配置？', sessionEnv: env, interactive: true })
  assert.match(zhResult.content[0]!.text, /old-server\.md/)
  const techResult = await handleCoreSearch({ agentId, query: 'postgresql redis 配置', sessionEnv: env, interactive: true })
  assert.match(techResult.content[0]!.text, /old-server\.md/)
})
