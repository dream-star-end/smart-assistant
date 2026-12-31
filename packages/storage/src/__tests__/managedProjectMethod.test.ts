import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectMethodScope } from '../managedProjectMethod.js'

const home = await mkdtemp(join(tmpdir(), 'project-method-'))
Object.assign(process.env, {
  OPENCLAUDE_HOME: home, OPENCLAUDE_BASELINE_SKILLS_DIR: join(home, 'baseline'),
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
})
const { learningSnapshot } = await import('../skillLearningLedger.js')
const storage = await import('../index.js')
const { maintainProjectMethod: save, readProjectMethods: read } = storage
const board = 'cccccccc-0000-1111-2222-333333333333'
const owner = '307'
const chat = 'authorized-chat'
const source = 'f'.repeat(32)
const proposal = { name: 'quote-recheck', description: '核对月度报价',
  body: '区分包月报价和续费价，并复验成本小计。', verification: '测试套餐的月付总额和明细相符。' }
const scope = async (extra: Partial<ProjectMethodScope> = {}): Promise<ProjectMethodScope> => ({
  board, owner, chat, source, generation: (await learningSnapshot()).generation, current: () => true,
  confirm: async (rows: string[]) => new Set(rows), ...extra,
})
after(async () => {
  await storage.closeSessionsDb()
  await rm(home, { recursive: true, force: true })
})

test('project methods survive reopening but never become formal overlays or personal skills', async () => {
  const s = await scope()
  assert.equal(await save(s, proposal, Date.now()), 'created')
  await storage.closeSessionsDb()
  assert.match(await read(s, 'search', '月度报价') ?? '', /quote-recheck/)
  assert.match(await read(s, 'view', proposal.name) ?? '', /复验成本/)
  assert.doesNotMatch(await read(s, 'view', proposal.name) ?? '', /测试套餐/)
  for (const wrong of [{ owner: '308' }, { chat: 'switched' }, { board: board.replace('cc', 'aa') },
    { current: () => false }, { confirm: async () => new Set<string>() }]) {
    assert.equal(await read({ ...s, ...wrong }, 'view', proposal.name), undefined)
  }
  assert.equal(await storage.buildAgentSkillStore('main').view(proposal.name), null)
  assert.equal(await storage.buildRunSkillStore({ agentId: 'main', projectId: board }).view(proposal.name), null)
  assert.equal((await storage.loadProjectContext(board)).skillOverlay.length, 0)
  const db = await storage.getSessionsDb()
  const raw = JSON.stringify(db.prepare('SELECT * FROM skill_project_methods').all())
  for (const marker of [board, chat, proposal.verification]) assert(!raw.includes(marker))
  assert(!JSON.stringify(await learningSnapshot()).includes(proposal.name))
})

test('same-name maintenance is revision guarded and requires every original source', async () => {
  const s = await scope({ source: 'a'.repeat(32) })
  const view = () => read(s, 'view', proposal.name)
  const start = Date.now()
  const next = { ...proposal, body: '报表还要核对税费。' }
  assert.equal(await save({ ...s, confirm: async () => new Set([s.source]) }, next, start), 'scope-unverified')
  assert.match(await view() ?? '', /复验成本/)
  const races = await Promise.all([save(s, next, start), save(s, { ...next, body: '第二个并发版本。' }, start)])
  assert.deepEqual(races.sort(), ['protected', 'updated'])
  assert.equal(await read({ ...s, confirm: async () => new Set([source]) }, 'view', proposal.name), undefined)
  assert.equal(await save(s, proposal, start), 'protected')
  const manual = { name: 'manual-guide', description: '手写专项说明' }
  const store = storage.buildAgentSkillStore('main')
  assert.ok((await store.save(manual, '手写正文保持不变')).ok)
  assert.equal(await save(s, { ...proposal, ...manual }, Date.now()), 'protected')
  assert.match(JSON.stringify(await store.view(manual.name)), /手写正文保持不变/)
  assert.equal(await save(s, { ...proposal, body: 'https://example.invalid/raw' }, Date.now()), 'invalid')
})

test('a rotation during the membership read vetoes writes and reads; clearing revokes learned methods', async () => {
  const s = await scope()
  const rotate = async (action: 'disable' | 'enable' | 'clear') =>
    storage.skillLearningSettings({ action, revision: (await learningSnapshot()).revision })
  const race = { ...s, confirm: async (rows: string[]) => { await rotate('disable'); return new Set(rows) } }
  assert.equal(await save(race, { ...proposal, body: '撤回后不能写入' }, Date.now()), 'disabled')
  assert.equal(await read(s, 'view', proposal.name), undefined)
  await rotate('enable')
  assert.equal(await save(s, proposal, Date.now()), 'disabled')
  assert.equal(await read({ ...await scope(), confirm: async rows => { await rotate('clear'); return new Set(rows) } },
    'view', proposal.name), undefined)
  assert.equal(await read(await scope(), 'view', proposal.name), undefined)
})
