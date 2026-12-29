import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { buildCatalogReport, deliveredSkills, readSkillCatalog } from './catalog.mjs'

const home = await mkdtemp(join(tmpdir(), 'oc-catalog-test-'))
after(() => rm(home, { recursive: true, force: true }))
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
globalThis.fetch = async () => { throw Error('unexpected fetch') }
const storage = await import('@openclaude/storage')
assert.equal(storage.paths.home, home)
const { AstraTurnRecall } = await import('../../packages/gateway/src/engine/astraTurnRecall.ts')
const hash = data => createHash('sha256').update(data).digest('hex')

test('CLI reports complete checked-in corpus, local top3 lists and consistent weak-label counts', async t => {
  const r = await buildCatalogReport()
  assert.equal(r.schemaVersion, 1)
  assert.ok(r.dataset.catalogSize >= 20, `expected non-trivial catalog, got ${r.dataset.catalogSize}`)
  assert.ok(r.dataset.skillsWithEvals >= 1, `expected skills with evals, got ${r.dataset.skillsWithEvals}`)
  assert.ok(r.dataset.cases >= r.dataset.skillsWithEvals, `expected eval cases, got ${r.dataset.cases}`)
  assert.equal(r.skills.length, r.dataset.catalogSize)
  assert.equal(r.cases.length, r.dataset.cases)
  assert.equal(r.fingerprint, hash(JSON.stringify(r.skills)))
  const names = new Set(r.skills.map(s => s.name))
  assert.equal(names.size, r.skills.length)
  assert.equal(new Set(r.cases.map(row => row.id)).size, r.cases.length)
  assert.equal(r.skills.filter(s => s.evalSha256).length, r.dataset.skillsWithEvals)
  for (const s of r.skills) {
    assert.equal(s.cases, r.cases.filter(row => row.skill === s.name).length)
    assert.equal(s.evalSha256 !== null, s.cases > 0)
  }
  const routes = ['existing_keyword_fallback', 'zh_lexical', 'char_ngram', 'bm25_multiquery', 'astra_turn_recall']
  assert.deepEqual(Object.keys(r.routes), routes)
  for (const row of r.cases) {
    assert.ok(names.has(row.skill) && row.id.startsWith(`${row.skill}/`))
    assert.equal('prompt' in row, false)
    for (const route of routes) {
      const top = row.top3[route]
      assert.ok(top.length <= 3 && new Set(top).size === top.length && top.every(s => names.has(s)))
      assert.equal(row.hits[route], top.includes(row.skill))
    }
    assert.equal(row.disagreement, new Set(Object.values(row.hits)).size > 1)
  }
  for (const route of routes) {
    const hits = r.cases.filter(row => row.hits[route]).length
    assert.deepEqual(r.routes[route], { hitsAt3: hits, recallAt3: hits / r.cases.length })
  }
  assert.ok(r.cases.some(c => c.disagreement))
  assert.ok(r.cases.some(c => !c.hits.astra_turn_recall))
  assert.ok(r.routes.astra_turn_recall.hitsAt3 > 0)
  assert.match(r.limitations.join(''), /弱标签/)
  t.diagnostic(JSON.stringify({ fingerprint: r.fingerprint, routes: r.routes }))
})

test('a wrong snapshot pin fails instead of returning incomparable metrics', async () => {
  await assert.rejects(buildCatalogReport({ expectedFingerprint: '0'.repeat(64) }), /fingerprint mismatch/)
})

test('actual Astra delivery: direct match, fresh turn, irrelevant follow-up and a hard top-three cap', async () => {
  const skills = ['delta', 'gamma', 'beta', 'alpha'].map(name => ({ name, description: 'office' }))
  const query = prompt => deliveredSkills(AstraTurnRecall, skills, prompt)
  assert.deepEqual(await query('alpha'), ['alpha'])
  assert.deepEqual(await query('alpha'), ['alpha'])
  assert.deepEqual(await query('继续'), [])
  assert.deepEqual(await query('alpha beta gamma delta'), ['alpha', 'beta', 'delta'])
})

const skill = '---\nname: alpha\ndescription: Synthetic manual\n---\nA short manual.'
const question = { id: 'a1', prompt: 'Explain alpha', assertions: ['A definition.'] }
async function fixture() {
  const root = await mkdtemp(join(home, 'skills-'))
  const dir = join(root, 'alpha')
  const body = join(dir, 'SKILL.md')
  const file = join(dir, 'evals/evals.json')
  const save = cases => writeFile(file, JSON.stringify({ version: 1, cases }))
  await mkdir(join(dir, 'evals'), { recursive: true })
  await writeFile(body, skill)
  await save([question])
  return { root, body, file, save, load: () => readSkillCatalog(root, storage) }
}

test('skill body and assertion drift both change the digest even for identical queries', async () => {
  const f = await fixture()
  const first = await f.load()
  assert.equal(first.skills[0].skillSha256, hash(skill))
  await writeFile(f.body, `${skill} New guidance.`)
  const second = await f.load()
  assert.notEqual(second.fingerprint, first.fingerprint)
  await f.save([{ ...question, assertions: ['Different evidence.'] }])
  assert.notEqual((await f.load()).fingerprint, second.fingerprint)
})

test('rejects empty corpus, malformed/missing files, duplicated IDs, near-identical prompts and symlinks', async () => {
  const empty = await mkdtemp(join(home, 'empty-'))
  await assert.rejects(readSkillCatalog(empty, storage), /empty catalog/)
  const f = await fixture()
  for (const cases of [[], [{ ...question, prompt: '   ' }], [question, question], [{ ...question, assertions: [] }]]) {
    await f.save(cases)
    await assert.rejects(f.load(), /alpha\/evals.json/)
  }
  await f.save([question, { ...question, id: 'a2', prompt: 'Explain  alpha' }])
  await assert.rejects(f.load(), /duplicate prompt/)
  await writeFile(f.file, '{')
  await assert.rejects(f.load(), /alpha\/evals.json/)
  await rm(f.file)
  await assert.rejects(f.load(), /ENOENT/)
  await f.save([question])
  await writeFile(f.body, skill.replace('name: alpha', 'name: beta'))
  await assert.rejects(f.load(), /invalid SKILL.md/)
  await rm(f.body)
  await symlink(f.file, f.body)
  await assert.rejects(f.load(), /not a regular file/)
})
