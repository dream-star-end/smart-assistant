import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-archive-shadow-'))
after(() => rmSync(home, { recursive: true, force: true }))
const key = 'shadow-turn'
const sessionEnv = { OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_SESSION_KEY: key }
Object.assign(process.env, {
  HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home,
  OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_SESSION_KEY: 'shadow-ambient',
  OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '0', OPENCLAUDE_CORE_MEMORY_LLM_RERANK: '0',
})
const { archiveMemoryFiles, paths, writeMemoryTurnPolicy } = await import('@openclaude/storage')
assert.equal(paths.home, home)
const { handleCoreSearch } = await import('../memoryTools.js')
// Ambient access cannot authorize the caller's turn.
before(async () => { await writeMemoryTurnPolicy('shadow-ambient', { allowed: true, reason: 'explicit_continuity' }) })
beforeEach(async () => { await writeMemoryTurnPolicy(key, { allowed: true, reason: 'explicit_continuity' }) })

const query = 'QuartzHarbor refund checklist'
const archived = /retired\.md|OLD-EVIDENCE|decoy\.md|UNRELATED/
function note(body: string) {
  return '---\nname: logistics\ndescription: shipping notes\ntype: project\n---\n' + body
}
async function seed(agentId: string, active = 'CURRENT: delivery schedule', code = 'qz-r12-eu') {
  const dir = join(paths.agentDir(agentId), 'memory')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'live.md'), note(active))
  writeFileSync(join(dir, 'retired.md'), note(`OLD-EVIDENCE: QuartzHarbor refund checklist. 岩湾仓夜班交接清单。批次 ${code}。`))
  writeFileSync(join(dir, 'decoy.md'), note('UNRELATED: refund checklist for another warehouse.'))
  const r = await archiveMemoryFiles(paths.agentDir(agentId), ['retired.md', 'decoy.md'], {
    reason: 'superseded', actor: 'test',
  })
  assert.equal(r.archived.length, 2)
  return dir
}

async function relay(agentId: string, text: string, duringRank?: () => Promise<void>, expectRank = true) {
  let ranked = false
  const result = await handleCoreSearch({
    agentId, query: text, sessionEnv, deep: true, hybridIndexOptions: { disableLocalModel: true },
    semanticOptions: {
      baseUrl: 'http://localhost', token: 'fixture',
      async postImpl(_url, _token, body) {
        const docs = JSON.parse(body).documents.map((d: { id: string }) => ({ id: d.id, score: 0.96 }))
        await duringRank?.()
        ranked = docs.length > 0
        return { statusCode: 200, body: JSON.stringify({ ok: true, ranked: docs }) }
      },
    },
  })
  assert.equal(ranked, expectRank)
  return result
}

function onlyArchive(result: Awaited<ReturnType<typeof handleCoreSearch>>) {
  assert.equal(result.telemetry?.policyReason, 'archived_fallback_hit')
  assert.match(result.content[0]!.text, /retired\.md/)
  assert.doesNotMatch(JSON.stringify(result), /CURRENT|live\.md|decoy\.md|UNRELATED/)
}

test('independent archive evidence beats an unrelated relay neighbour, without dragging in partial matches', async () => {
  await seed('shadow-relay')
  for (const text of [query, 'qz-r12-eu', '岩湾仓夜班交接清单']) onlyArchive(await relay('shadow-relay', text))
})

test('the same rule applies to a perfect hybrid vector neighbour', async () => {
  const agentId = 'shadow-hybrid'
  await seed(agentId)
  let embedded = false
  const result = await handleCoreSearch({
    agentId, query, sessionEnv, deep: true, semanticOptions: { baseUrl: '', token: '' },
    hybridIndexOptions: { dbPath: join(home, 'shadow.db'), embedder: {
      modelId: 'mock:shadow', dimensions: 384,
      async embed(texts: string[]) {
        embedded = true
        return texts.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
      },
    } },
  })
  assert.ok(embedded)
  onlyArchive(result)
})

test('current exact evidence wins; generic words and embedded ID fragments cannot displace semantic matches', async () => {
  await seed('shadow-active', 'CURRENT: ' + query)
  await seed('shadow-near', 'CURRENT: fee adjustments', 'xqz-r12-eu / qz-r12-eu7')
  for (const [id, text, rank] of [['shadow-active', query, false], ['shadow-near', 'refund routing exceptions', true],
    ['shadow-near', 'qz-r12-eu', true]] as const) {
    const result = await relay(id, text, undefined, rank)
    assert.match(result.content[0]!.text, /CURRENT/)
    assert.doesNotMatch(JSON.stringify(result), archived)
  }
})

for (const change of ['core-only', 'downgrade', 'deny', 'edit']) {
  test('no archive exposure after ' + change, async () => {
    const id = 'shadow-' + change
    const dir = await seed(id)
    const coreOnly = async () => { await writeMemoryTurnPolicy(key, { allowed: true, reason: 'on_demand_core' }) }
    if (change === 'core-only') await coreOnly()
    const result = await relay(id, query, async () => {
      if (change === 'downgrade') await coreOnly()
      if (change === 'deny') await writeMemoryTurnPolicy(key, { allowed: false, reason: 'explicit_ignore' })
      if (change === 'edit') writeFileSync(join(dir, 'live.md'), note('replacement: ' + query))
    })
    assert.doesNotMatch(JSON.stringify(result), archived)
    if (change === 'edit') assert.equal(result.telemetry?.policyReason, 'core_source_changed')
    else if (change === 'deny') assert.equal(result.telemetry?.outcome, 'denied')
    else assert.match(result.content[0]!.text, /CURRENT/)
  })
}

test('full-width identifiers are normalized, but an active subject blocks the archive even with low coverage', async () => {
  await seed('shadow-width')
  onlyArchive(await relay('shadow-width', 'ｑｚ－ｒ１２－ｅｕ'))
  await seed('shadow-weak', 'CURRENT: qz-r12-eu policy changed', 'qz-r12-eu detailed release instructions')
  const current = await relay('shadow-weak', 'qz-r12-eu detailed release instructions')
  assert.match(current.content[0]!.text, /CURRENT/)
  assert.doesNotMatch(JSON.stringify(current), archived)
})

test('all evidence must belong to one scanned document, even beyond its displayed excerpt', async () => {
  const id = 'shadow-long'
  await seed(id, undefined, 'ax-7-pier ' + 'cargo '.repeat(120) + 'roadmap')
  onlyArchive(await relay(id, 'ax-7-pier roadmap'))
  const partial = await relay(id, 'ax-7-pier blueprint')
  assert.match(partial.content[0]!.text, /CURRENT/)
  assert.doesNotMatch(JSON.stringify(partial), archived)
})

test('archive probe cannot borrow time after parent cancellation or cancel the parent itself', async () => {
  const { SearchBudget } = await import('../searchBudget.js')
  const ctl = new AbortController()
  const parent = new SearchBudget(5000, ctl)
  const child = SearchBudget.archiveProbe(parent)
  await assert.rejects(child.run(() => new Promise<void>(() => {})))
  assert.ok(child.signal.aborted)
  assert.ok(!parent.signal.aborted)
  ctl.abort()
  let entered = false
  await assert.rejects(SearchBudget.archiveProbe(parent).run(async () => { entered = true }))
  assert.equal(entered, false)
})

test('case-folded names need evidence of a name, not just a long generic word', async () => {
  await seed('shadow-fold', undefined, 'configuration checklist')
  onlyArchive(await relay('shadow-fold', query.toLowerCase()))
  const generic = await relay('shadow-fold', 'configuration checklist')
  assert.match(generic.content[0]!.text, /CURRENT/)
  assert.doesNotMatch(JSON.stringify(generic), archived)
})

test('an empty active store cannot turn another version or common words into a matching subject', async () => {
  const agentId = 'shadow-empty'
  const dir = await seed(agentId)
  rmSync(join(dir, 'live.md'))
  const read = (text: string) => handleCoreSearch({
    agentId, query: text, sessionEnv, hybridIndexOptions: { disableLocalModel: true },
  })
  onlyArchive(await read(query))
  onlyArchive(await read('qz-r12-eu 交接记录'))
  const wrong = await read('qz-r12-eu-2 refund checklist')
  assert.equal(wrong.telemetry?.outcome, 'no_match')
  assert.doesNotMatch(JSON.stringify(wrong), archived)
})

test('interactive named archive hits do not require starting a cold local model; a miss still ranks', async () => {
  const agentId = 'shadow-cold'
  await seed(agentId)
  let embedded = false
  const read = (text: string) => handleCoreSearch({
    agentId, query: text, sessionEnv, interactive: true,
    hybridIndexOptions: { dbPath: join(home, 'cold.db'), embedder: {
      modelId: 'mock:cold', dimensions: 384,
      async embed(texts: string[]) {
        embedded = true
        return texts.map(() => Float32Array.of(1, ...new Array(383).fill(0)))
      },
    } },
  })
  for (const text of [query, 'qz-r12-eu']) {
    const result = await read(text)
    onlyArchive(result)
    assert.equal(result.telemetry?.retrievalMode, 'lexical')
    assert.match(result.content[0]!.text, /Historical evidence only/)
  }
  assert.equal(embedded, false)
  const miss = await read('qz-r12-eu missing detail')
  assert.equal(embedded, true)
  assert.match(miss.content[0]!.text, /CURRENT/)
  assert.doesNotMatch(JSON.stringify(miss), archived)
  await writeMemoryTurnPolicy(key, { allowed: true, reason: 'on_demand_core' })
  assert.doesNotMatch(JSON.stringify(await read(query)), archived)
})
