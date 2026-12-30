import type { SkillLearningAction } from '@openclaude/storage'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-learning-'))
// Exercise the independent opt-in contract outside personal selfhost.
delete process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
process.env.OPENCLAUDE_HOME = home
process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = join(home, 'baseline')
const {
  buildAgentSkillStore, closeSessionsDb, getSessionsDb, skillLearningSettings: manage,
  observeSkillOutcome: observe, observeSkillSuggestion,
} = await import('@openclaude/storage')
const { handleSkillSearchRead, handleSkillListRead } = await import('../skillReadTools.js')
after(async () => { await closeSessionsDb(); rmSync(home, { recursive: true, force: true }) })

const store = buildAgentSkillStore('main')
const name = 'month-close'
const term = '月度账目核查单'
const meta = { name, description: '经营对账检查清单' }
const task = (n: string) => ({
  agentId: 'main', sessionKey: 'agent:main:webchat:dm:private-' + n,
  name, query: term, startedAt: Date.now(), outcome: 'unknown' as const,
})
const change = async (action: SkillLearningAction['action'], id?: string) =>
  manage({ revision: (await manage()).revision, action, id })
async function find(env = {}, query = term, allowSideEffects = true) {
  const ctx = { agentId: 'main', allowSideEffects, env: { OPENCLAUDE_SESSION_KEY: task('query').sessionKey, ...env } }
  return (await handleSkillSearchRead(store, { query, limit: 5 }, ctx)).content[0]!.text
}

test('isolated personal discovery: no writes without consent, deterministic corroboration and rollback', async () => {
  assert.ok((await store.save(meta, '手工流程正文，不得记录')).ok)
  const original = await store.view(name)
  const first = await manage()
  assert.deepEqual(first, { revision: 0, enabled: false, items: [] })
  await observe(task('before'))
  assert.deepEqual(await manage(), first)
  await change('enable')
  await assert.rejects(manage({ action: 'clear', revision: first.revision }), { code: 'SKILL_LEARNING_CONFLICT' })
  for (const event of [
    { ...task('a'), projectId: 'project' }, { ...task('b'), agentId: 'helper' },
    { ...task('c'), sessionKey: 'agent:main:cron:system' }, { ...task('d'), startedAt: 0 },
  ]) await observe(event)
  assert.equal((await manage()).items.length, 0)
  for (const id of ['one', 'one', 'two']) await observe(task(id))
  const pending = (await manage()).items[0]!
  assert.deepEqual([pending.status, pending.verified, pending.unknown], ['candidate', 2, 2])
  assert.doesNotMatch(await find(), /按需查阅线索/)
  await observe(task('three'))
  const current = (await manage()).items[0]!
  assert.equal(current.status, 'active')
  assert.match(await find(), /按需查阅线索：month-close/)
  assert.doesNotMatch(await find({}, '经营对账'), /按需查阅线索/)
  assert.doesNotMatch(await find({}, term, false), /按需查阅线索/)
  for (const env of [
    { OPENCLAUDE_PROJECT_ID: 'project' }, { OPENCLAUDE_SKILL_EVAL_MODE: '1' },
    { OPENCLAUDE_SKILL_TRAIN_RUN_ID: 'test' }, { OPENCLAUDE_ADVISOR_READ_ONLY: '1' },
  ]) assert.doesNotMatch(await find(env), /按需查阅线索/)
  const list = await handleSkillListRead(store, { agentId: 'main', allowSideEffects: false, env: {} })
  assert.doesNotMatch(list.content[0]!.text, /按需查阅线索|月度账目核查单/)
  const db = await getSessionsDb()
  const raw = JSON.stringify(db.prepare('SELECT state FROM skill_learning_local').get())
  assert.doesNotMatch(raw, /private-|手工流程|month-close|经营对账|webchat/)
  await change('pause', current.id)
  assert.doesNotMatch(await find(), /按需查阅线索/)
  await change('resume', current.id)
  assert.match(await find(), /按需查阅线索/)
  await change('disable')
  assert.doesNotMatch(await find(), /按需查阅线索/)
  await change('enable')
  assert.equal((await manage()).items[0]?.status, 'paused')
  await change('resume', current.id)
  await observe({ ...task('failure'), outcome: 'issue', hinted: true })
  assert.equal((await manage()).items[0]?.status, 'paused')
  await assert.rejects(change('resume', current.id), { code: 'SKILL_LEARNING_INVALID' })
  await change('revert', current.id)
  for (const id of ['a', 'b', 'c']) await observe(task(id))
  assert.deepEqual((await manage()).items, [])
  assert.deepEqual(await store.view(name), original)
})

test('suggestions are not real skills; no promotion on repetition, version drift or new project binding', async () => {
  await change('clear')
  await change('enable')
  for (const id of ['a', 'a', 'b', 'c']) {
    assert.ok(await observeSkillSuggestion({ ...task(id), name: 'finance-v2', operation: 'save' }))
    await observe({ ...task(id), query: '完全无关的文件' })
  }
  const suggestions = (await manage()).items
  assert.equal(suggestions.find(row => row.kind === 'suggestion')?.status, 'candidate')
  assert.ok(suggestions.every(row => row.status !== 'active'))
  assert.equal(await store.view('finance-v2'), null)
  assert.ok((await store.save(meta, '独立的跨系统校验方法')).ok)
  for (const id of ['a', 'b', 'c']) await observe(task(id))
  assert.match(await find(), /按需查阅线索/)
  assert.ok((await store.save(meta, '用户已改写')).ok)
  assert.doesNotMatch(await find(), /按需查阅线索/)
  const drift = (await manage()).items.find(row => row.kind === 'hint')!
  assert.equal(drift.status, 'paused')
  assert.equal(drift.locked, true)
  await assert.rejects(change('resume', drift.id), { code: 'SKILL_LEARNING_INVALID' })
  await observe(task('d'))
  assert.equal((await manage()).items.find(row => row.kind === 'hint')?.status, 'paused')
  await change('clear')
  assert.deepEqual((await manage()).items, [])
})

test('deleting the source forgets evidence; a new method with the old name cannot inherit its hint', async () => {
  await change('enable')
  for (const id of ['e', 'f', 'g']) await observe(task(id))
  assert.match(await find(), /按需查阅线索/)
  assert.ok((await store.delete(name)).ok)
  assert.ok((await store.save(meta, '另一个方法')).ok)
  for (const id of ['h', 'i', 'j']) await observe(task(id))
  assert.doesNotMatch(await find(), /按需查阅线索/)
  assert.ok(!(await manage()).items.some(item => item.kind === 'hint'))
  await change('clear')
})
