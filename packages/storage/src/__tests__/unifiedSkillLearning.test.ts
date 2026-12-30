import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'unified-learning-'))
process.env.OPENCLAUDE_HOME = home
process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = join(home, 'baseline')
process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
const { getSessionsDb, closeSessionsDb, skillLearningSettings: settings,
  maintainPersonalSkill, watchSkillLearning } = await import('../index.js')
const { learningSnapshot } = await import('../skillLearningLedger.js')
const proposal = { name: 'review-batches', description: '分批校对回执',
  body: '按批次校对，找出缺失回执并明确列出。', verification: '两批混合回执仅计入当前批次' }
after(async () => {
  await closeSessionsDb()
  await rm(home, { recursive: true, force: true })
})

test('personal: first real use without visiting settings can create and maintain; one revocable switch', async () => {
  const initial = await new Promise<string | undefined>(resolve => {
    const stop = watchSkillLearning((enabled, generation) => {
      stop()
      resolve(enabled ? generation : undefined)
    })
  })
  assert.ok(initial)
  assert.equal(await maintainPersonalSkill(proposal, initial, Date.now()), 'created')
  const changed = { ...proposal, body: proposal.body + ' 给出不一致的批次。' }
  assert.equal(await maintainPersonalSkill(changed, initial, Date.now()), 'updated')
  const first = await settings()
  assert.deepEqual(first, { enabled: true, unified: true, autoMaintain: true, revision: 0, items: [] })
  await closeSessionsDb()
  assert.equal((await learningSnapshot()).generation, initial)
  const off = await settings({ action: 'disable', revision: first.revision })
  assert.deepEqual(off, { ...first, enabled: false, autoMaintain: false, revision: 1 })
  await closeSessionsDb()
  assert.deepEqual(await settings(), off)
  assert.equal(await maintainPersonalSkill(proposal, initial, Date.now()), 'disabled')
  await assert.rejects(settings({ action: 'enable', revision: 0 }), { code: 'SKILL_LEARNING_CONFLICT' })
  const on = await settings({ action: 'enable', revision: off.revision })
  assert.deepEqual(on, { ...first, revision: 2 })
  assert.equal(await maintainPersonalSkill(proposal, initial, Date.now()), 'disabled')
  const current = await learningSnapshot()
  assert.notEqual(current.generation, initial)
  assert.equal(await maintainPersonalSkill(proposal, current.generation, Date.now()), 'updated')
  const veto = await settings({ action: 'disable-auto', revision: on.revision })
  assert.deepEqual(veto, { ...off, revision: 3 })
  assert.equal(await maintainPersonalSkill(proposal, current.generation, Date.now()), 'disabled')
})

test('legacy personal learning follows existing choice, including explicit veto of either switch', async () => {
  const db = await getSessionsDb()
  const replace = db.prepare('UPDATE skill_learning_local SET state=? WHERE id=1')
  const old = { revision: 7, items: [], since: 1, generation: 'existing', enabled: true }
  replace.run(JSON.stringify(old))
  const first = await settings()
  assert.deepEqual(first, { revision: 7, enabled: true, unified: true, autoMaintain: true, items: [] })
  assert.equal((await learningSnapshot()).generation, old.generation)
  assert.equal(await maintainPersonalSkill({ ...proposal, name: 'legacy-proof',
    description: '识别旧批次的凭据' }, old.generation, Date.now()), 'created')
  for (const prior of [{ enabled: false }, { enabled: true, autoMaintain: false },
    { enabled: false, autoMaintain: true }]) {
    replace.run(JSON.stringify({ ...old, ...prior }))
    assert.deepEqual(await settings(), { ...first, enabled: false, autoMaintain: false })
    assert.equal(await maintainPersonalSkill(proposal, old.generation, Date.now()), 'disabled')
    assert.deepEqual(await settings({ action: 'enable', revision: old.revision }), { ...first, revision: 8 })
  }
  replace.run(JSON.stringify({ ...old, autoMaintain: 'false' }))
  await assert.rejects(settings(), { code: 'SKILL_LEARNING_INVALID' })
})
