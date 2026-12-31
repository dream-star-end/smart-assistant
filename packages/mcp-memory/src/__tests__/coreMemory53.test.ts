import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'core53-'))
const session = 'agent:sample:webchat:dm:core53'
Object.assign(process.env, { OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
const { paths, writeMemoryTurnPolicy } = await import('@openclaude/storage')
const { handleCoreSearch } = await import('../memoryTools.js')
const { MarkdownHybridIndex } = await import('../markdownHybridIndex.js')
const env = {
  OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_SESSION_KEY: session,
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
  EMBEDDING_API_KEY: 'fixture-only', EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_DIMENSIONS: '1536',
}
const original = globalThis.fetch
const query = 'archipelago guidance travel reservation details'
const note = (name: string, summary: string, body: string) =>
  `---\nname: ${name}\ndescription: ${summary}\ntype: feedback\n---\n${body}`
const save = (agentId: string, file: string, content: string) => {
  assert.equal(paths.home, home)
  const dir = join(paths.agentDir(agentId), 'memory')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), content)
}
const seed = (agentId: string, target = note('Target', 'archipelago briefing', 'unpublished material')) => {
  save(agentId, 'goal.md', target)
  for (let i = 0; i < 8; i++) save(agentId, `peer-${i}.md`, note(`Peer ${i}`, 'general supplies', 'private notes'))
}
const search = (agentId: string, text = query) => handleCoreSearch({
  agentId, query: text, limit: 10, interactive: true, sessionEnv: env,
})
const decisions: string[] = []
let ballot: (summary: string) => number
let beforeEmbeddingReturns: (() => void) | undefined
beforeEach(async () => {
  await writeMemoryTurnPolicy(session, { allowed: true, reason: 'explicit_continuity' })
  decisions.length = 0
  ballot = summary => summary.includes('Target') ? 3 : 0
  beforeEmbeddingReturns = undefined
  globalThis.fetch = async (url, init) => {
    const data = JSON.parse(String(init?.body))
    if (String(url).endsWith('/decisions')) {
      const { summaries } = JSON.parse(data.input) as { summaries: Record<string, string> }
      decisions.push(data.input)
      return Response.json({ answers: Object.fromEntries(Object.keys(data.questions).map(id =>
        [id, { type: 'score', score: ballot(summaries[id]!) }])) })
    }
    const vectors = (data.requests ?? [data]).map((request: typeof data) => {
      const text = request.content.parts[0].text as string
      const x = text.includes('Target') ? text.includes('strongest-vector') ? 0.95 : 0.65
        : text.includes('Peer') ? 0.70 : 1
      const values = Array(1536).fill(0)
      values[0] = x
      values[1] = Math.sqrt(1 - x * x)
      return { values }
    })
    if (data.requests) beforeEmbeddingReturns?.()
    return Response.json(data.requests ? { embeddings: vectors } : { embedding: vectors[0] })
  }
})
after(() => {
  globalThis.fetch = original
  rmSync(home, { recursive: true, force: true })
})

test('a genuine FTS/RRF leader at vector rank nine gets one applicability vote', async t => {
  seed('leader')
  const observations: Array<[string, number | null, number | null]> = []
  const actual = MarkdownHybridIndex.prototype.search
  t.mock.method(MarkdownHybridIndex.prototype, 'search', async function (this: InstanceType<typeof MarkdownHybridIndex>, ...args: Parameters<typeof actual>) {
    const result = await actual.apply(this, args)
    const top = result.hits[0]!
    observations.push([top.label, top.bm25Rank, top.vecRank])
    return result
  })
  const r = await search('leader')
  assert.deepEqual(observations, [['Target (feedback)', 1, 9]])
  assert.equal(decisions.length, 1)
  assert.match(decisions[0]!, /archipelago briefing/)
  assert.doesNotMatch(decisions[0]!, /unpublished|private notes|\.md/)
  assert.match(r.content[0]!.text, /goal\.md/)
  assert.doesNotMatch(r.content[0]!.text, /peer-/)
  assert.equal(r.telemetry?.resultCount, 1)
  assert.equal(r.telemetry?.coreDecision?.confirmedAdditional, 1)
  assert.equal(r.telemetry?.coreOrigin, 'current')
  assert.doesNotMatch(JSON.stringify(r.telemetry?.coreDecision), /Target|goal|briefing|guidance/)
})

test('local rollback uses the existing vector ballot without supplemental clauses', async () => {
  seed('rollback')
  const r = await handleCoreSearch({
    agentId: 'rollback', query, limit: 10, interactive: true,
    sessionEnv: { ...env, OC_CONTEXT_GOVERNANCE: 'memory53Ranking=off' },
  })
  assert.equal(decisions.length, 1)
  assert.doesNotMatch(decisions[0]!, /archipelago briefing/)
  assert.equal(r.telemetry?.coreDecision?.additional, 0)
  assert.equal(r.telemetry?.coreDecision?.clauses, 0)
  assert.match((await search('rollback')).content[0]!.text, /goal\.md/)
})

test('one file with a buried vector leader can still win without disclosing arbitrary body or duplicate questions', async () => {
  seed('split', note('Target', 'general guide', '## Place\narchipelago\n## Alternative\nstrongest-vector'))
  const r = await search('split')
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0]!.match(/Target/g)?.length, 1)
  assert.doesNotMatch(decisions[0]!, /strongest-vector/)
  assert.match(r.content[0]!.text, /goal\.md/)
  assert.equal(r.telemetry?.resultCount, 1)
})

test('a weak or missing decision cannot promote a supplemental nomination', async () => {
  seed('uncertain')
  for (const [target, other] of [[1, 3], [1, 1], [0, 0]] as const) {
    ballot = summary => summary.includes('Target') ? target : other
    const r = await search('uncertain')
    assert.doesNotMatch(r.content[0]!.text, /goal\.md/)
    if (!other) assert.equal(r.telemetry?.outcome, 'no_match')
  }
  const request = globalThis.fetch
  globalThis.fetch = async (url, init) => String(url).endsWith('/decisions')
    ? new Response(null, { status: 503 }) : request(url, init)
  const r = await search('uncertain')
  assert.match(r.content[0]!.text, /peer-/)
  assert.doesNotMatch(r.content[0]!.text, /goal\.md/)
})

test('body-only rule reaches the score request as a bounded clause, not sibling prose', async () => {
  seed('clause', note('Target', '上下文治理与用户体验',
    '- **自动技能生命周期**：可复用流程应自动创建和持续维护技能，不必由用户逐一命名。\n- unrelated-unpublished-notes'))
  ballot = summary => summary.includes('维护技能') ? 3 : 0
  const r = await search('clause', '技能的正式名字应该由谁来起，之后谁负责维护？')
  assert.equal(decisions.length, 1)
  assert.match(decisions[0]!, /维护技能/)
  assert.doesNotMatch(decisions[0]!, /unpublished|\.md/)
  assert.match(r.content[0]!.text, /goal\.md/)
})

test('a changed source is not sent to Decision or emitted from the old snapshot', async () => {
  seed('changed', note('Target', 'archipelago briefing', 'strongest-vector'))
  beforeEmbeddingReturns = () => save('changed', 'goal.md', note('Revised', 'other', 'current text'))
  const r = await search('changed')
  assert.doesNotMatch(JSON.stringify(decisions), /archipelago briefing|Target/)
  assert.doesNotMatch(JSON.stringify(r), /strongest-vector|archipelago briefing/)
})

test('a relevant clause outside both shortlists may be reviewed; unrelated prose is not a fallback', async () => {
  seed('alias', note('Target', '使用约定', '- 默认将可复用流程整理并命名。\n- unrelated-unpublished-notes'))
  const r = await search('alias', '反复用的做法还要我帮你起名字么')
  assert.equal(decisions.length, 1)
  assert.ok(Object.keys(JSON.parse(decisions[0]!).summaries).length <= 8)
  assert.match(decisions[0]!, /复用流程/)
  assert.doesNotMatch(decisions[0]!, /unpublished/)
  assert.equal(r.telemetry?.coreDecision?.clauses, 1)
  assert.match(r.content[0]!.text, /goal\.md/)
})

test('a lexical signal never authorizes sending a source excluded by the personal embedding policy', async () => {
  seed('sensitive', note('Target', 'archipelago briefing', '密码：synthetic-only'))
  const r = await search('sensitive')
  assert.equal(decisions.length, 1)
  assert.doesNotMatch(decisions[0]!, /Target|briefing|synthetic/)
  assert.doesNotMatch(JSON.stringify(r), /goal\.md|briefing|synthetic/)
})

test('an edit while Decision is running cannot inherit the old clause vote', async () => {
  seed('midflight')
  ballot = summary => {
    if (!summary.includes('Target')) return 2
    save('midflight', 'goal.md', note('Revised', 'other', 'unreviewed replacement'))
    return 3
  }
  const r = await search('midflight')
  assert.equal(decisions.length, 1)
  assert.match(decisions[0]!, /Target/)
  assert.match(r.content[0]!.text, /peer-/)
  assert.doesNotMatch(JSON.stringify(r), /goal\.md|briefing|Target|unreviewed replacement/)
  assert.equal(r.telemetry?.coreDecision?.confirmedAdditional, 0)
})

test('a stale supplemental witness is dropped before judgement without disabling unrelated valid decisions', async t => {
  seed('race')
  const actual = MarkdownHybridIndex.prototype.search
  t.mock.method(MarkdownHybridIndex.prototype, 'search', async function (this: InstanceType<typeof MarkdownHybridIndex>, ...args: Parameters<typeof actual>) {
    const result = await actual.apply(this, args)
    save('race', 'goal.md', note('Revised', 'other', 'current text'))
    return result
  })
  ballot = summary => summary.includes('Peer') ? 3 : 0
  const r = await search('race')
  assert.equal(decisions.length, 1)
  assert.doesNotMatch(decisions[0]!, /Target|Revised|briefing/)
  assert.match(r.content[0]!.text, /peer-/)
  assert.doesNotMatch(JSON.stringify(r), /goal\.md|briefing|Target/)
})
