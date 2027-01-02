import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-sections-'))
const prev = process.env.OPENCLAUDE_HOME
process.env.OPENCLAUDE_HOME = home
const { closeSessionsDb, getLocalSkillUsageMap, SkillStore, SKILL_AGENT_SCOPE_FILE } = await import('@openclaude/storage')
const { handleSkillListRead, handleSkillSearchRead, handleSkillViewRead } = await import('../skillReadTools.js')
const { buildMcpSkillStore } = await import('../skillStoreContext.js')
const { projectSections, sectionArm } = await import('../skillSections.js')

after(async () => {
  await closeSessionsDb()
  if (prev === undefined) delete process.env.OPENCLAUDE_HOME
  else process.env.OPENCLAUDE_HOME = prev
  rmSync(home, { recursive: true, force: true })
})

const name = 'slice-test'
const flag = join(home, 'runtime-flags', 'skill-sections.json')
const evidence = join(home, 'skill-sections.jsonl')
const file = join(home, 'skills', name, 'SKILL.md')
const prefix = '---\nname: slice-test\ndescription: test case\n---\n## Always\nCOMMON\n'
const cold = '## Special\nMUST KEEP\n```md\n## Fake\n```\n' + 'COLD '.repeat(300) + '\n'
const raw = prefix + cold + '## Final\nKEEP TOO'
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const plan = {
  layer: 'shared' as const, sha256: digest(raw), percent: 100,
  sections: [{ id: 'special', line: 7, retain: [8] }],
}
const on = { OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', OPENCLAUDE_SESSION_KEY: 'sample-private' }

test('complete sections only: no code-fence, out-of-range, overlapping or colliding references', () => {
  const render = (sections: typeof plan.sections) => projectSections(name, 'shared', raw, { ...plan, sections })
  const valid = render(plan.sections)!
  assert.equal([...valid.parts.values()][0], cold)
  assert.ok(valid.root.startsWith(prefix) && valid.root.endsWith('KEEP TOO'))
  assert.match(valid.root, /MUST KEEP/)
  assert.doesNotMatch(valid.root, /COLD/)
  for (const line of [1, 4, 8, 10, 100]) assert.equal(render([{ line, id: 'x', retain: [] }]), undefined)
  assert.equal(render([...plan.sections, ...plan.sections]), undefined)
  assert.equal(render([{ line: 7, id: '../x', retain: [] }]), undefined)
  assert.equal(render([{ line: 7, id: 'special', retain: [13] }]), undefined)
  assert.equal(projectSections(name, 'project', raw, plan), undefined)
  assert.equal(projectSections(name, 'shared', raw, plan, ['@section/a']), undefined)
  assert.equal(projectSections(name, 'shared', raw + 'changed', plan), undefined)
  const broken = raw + '\n~~~\n'
  assert.equal(projectSections(name, 'shared', broken, { ...plan, sha256: digest(broken) }), undefined)
  const windows = raw.replaceAll('\n', '\r\n')
  const win = projectSections(name, 'shared', windows, { ...plan, sha256: digest(windows) })!
  assert.equal([...win.parts.values()][0], cold.replaceAll('\n', '\r\n'))
})

test('cohort choice survives process restarts, no session = baseline; zero percent is shadow', () => {
  const arms = new Set<string>()
  for (let i = 0; i < 100; i++) {
    const key = 'session-' + i
    const arm = sectionArm({ OPENCLAUDE_SESSION_KEY: key }, 25)
    assert.equal(arm, sectionArm({ OC_SESSION_KEY: key }, 25))
    arms.add(arm)
  }
  assert.deepEqual([...arms].sort(), ['control', 'pilot'])
  assert.equal(sectionArm({}, 25), 'control')
  assert.equal(sectionArm(on, 0), 'shadow')
})

test('real store + MCP/CLI handler: unchanged catalog, one heat hit, version lock and opt-out', async () => {
  mkdirSync(join(home, 'runtime-flags'))
  mkdirSync(join(home, 'skills', name, 'references'), { recursive: true })
  writeFileSync(file, raw)
  writeFileSync(join(home, 'skills', name, 'references', 'other.md'), 'regular')
  const store = buildMcpSkillStore({ OPENCLAUDE_AGENT_ID: 'main' })
  const read = (subfile?: string, env: NodeJS.ProcessEnv = on, allowSideEffects = false) =>
    handleSkillViewRead(store, { name, subfile }, { agentId: 'main', env, allowSideEffects })
  const baseline = await read()
  const list = await store.list()
  assert.equal(baseline.content[0].text, '[source: user]\n\n' + raw)
  const set = (percent: number) => writeFileSync(flag, JSON.stringify({ version: 1, skills: { [name]: { ...plan, percent } } }))
  set(0)
  assert.deepEqual(await read(), baseline)
  set(100)
  assert.deepEqual(await read(undefined, {}), baseline)
  for (const key of ['OPENCLAUDE_SKILL_EVAL_MODE', 'OPENCLAUDE_SKILL_TRAIN_RUN_ID', 'OPENCLAUDE_ADVISOR_READ_ONLY']) {
    assert.deepEqual(await read(undefined, { ...on, [key]: '1' }), baseline)
  }
  const pilot = await read()
  assert.deepEqual(await read(undefined, { OPENCLAUDE_DOGFOOD_SKILL_SECTIONS: '1' }), pilot)
  assert.doesNotMatch(pilot.content[0].text, /COLD/)
  const path = pilot.content[0].text.match(/@section\/[a-f0-9]{16}\/special/)![0]
  assert.equal((await read(path)).content[0].text, cold)
  assert.equal((await read('references/other.md')).content[0].text, 'regular')
  assert.equal((await read('SKILL.md')).content[0].text, raw)
  assert.equal((await read(path + '/../bad')).isError, true)
  assert.equal((await read(path, { ...on, OPENCLAUDE_SKILL_EVAL_EXCLUDE: name })).isError, true)
  assert.equal(existsSync(join(home, 'sessions.db')), false)
  assert.equal(existsSync(evidence), false)
  assert.deepEqual(await read(undefined, on, true), pilot)
  assert.equal((await read(path, on, true)).content[0].text, cold)
  assert.equal((await getLocalSkillUsageMap()).get(name)?.useCount, 1)
  assert.deepEqual(await store.list(), list)
  const log = readFileSync(evidence, 'utf8')
  assert.doesNotMatch(log, /sample-private|COLD|MUST KEEP/)
  const rows = log.trim().split('\n').map(x => JSON.parse(x))
  assert.deepEqual(rows.map(x => x.part), ['root', 'special'])
  assert.equal(rows[0].sample, digest('skill-section-sample:' + rows[0].stamp + ':sample-private').slice(0, 24))
  assert.equal(rows[1].sample, rows[0].sample)
  const last = () => JSON.parse(readFileSync(evidence, 'utf8').trim().split('\n').at(-1)!)
  await read(undefined, { ...on, OPENCLAUDE_SESSION_KEY: 'different' }, true)
  assert.notEqual(last().sample, rows[0].sample)
  set(0)
  assert.deepEqual(await read(undefined, on, true), baseline)
  assert.equal(last().sample, undefined)
  set(100)
  writeFileSync(file, raw + 'newer')
  assert.match((await read()).content[0].text, /COLD.*\n## Final\nKEEP TOOnewer/)
  assert.equal((await read(path)).isError, true)
  writeFileSync(file, raw)
  writeFileSync(flag, '{broken')
  assert.deepEqual(await read(), baseline)
  rmSync(flag)
  symlinkSync(file, flag)
  assert.deepEqual(await read(), baseline)
  rmSync(flag)
  assert.deepEqual(await read(), baseline)
  assert.equal((await read(path)).isError, true)
})

test('folded names resolve once in the visible catalog; real entries and eval arms win', async () => {
  const folder = join(home, 'skills', 'merged-guide')
  const nested = join(folder, 'references', 'old-guide', 'references')
  mkdirSync(nested, { recursive: true })
  const guide = (slug: string, alias: string) =>
    `---\nname: ${slug}\ndescription: case\ntags: [alias:${alias}]\n---\n${slug} content\n`
  writeFileSync(join(folder, 'SKILL.md'), guide('merged-guide', 'old-guide'))
  writeFileSync(join(nested, 'one.md'), 'nested evidence')
  const store = buildMcpSkillStore({ OPENCLAUDE_AGENT_ID: 'main' })
  const read = (subfile?: string, env: NodeJS.ProcessEnv = {}) =>
    handleSkillViewRead(store, { name: 'old-guide', subfile }, { agentId: 'main', env, allowSideEffects: false })
  assert.equal((await store.list()).some(s => s.name === 'old-guide'), false)
  assert.match((await read()).content[0]!.text, /merged-guide content/)
  assert.equal((await read('references/one.md')).content[0]!.text, 'nested evidence')
  assert.equal((await read('references/../../SKILL.md')).isError, true)
  for (const target of ['merged-guide', 'old-guide']) {
    assert.equal((await read(undefined, { OPENCLAUDE_SKILL_EVAL_EXCLUDE: target })).isError, true)
    assert.equal((await read(undefined, { OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: target })).isError, true)
  }
  const second = join(home, 'skills', 'another-guide')
  mkdirSync(second)
  writeFileSync(join(second, 'SKILL.md'), guide('another-guide', 'old-guide'))
  assert.equal((await read()).isError, true)
  rmSync(second, { recursive: true })
  const exact = join(home, 'skills', 'old-guide')
  mkdirSync(exact)
  writeFileSync(join(exact, 'SKILL.md'), guide('old-guide', 'some-other-name'))
  assert.match((await read()).content[0]!.text, /old-guide content/)
  assert.equal((await read('references/one.md')).isError, true)
})

test('reference chapters stay searchable and readable only within their own scope', async () => {
  const sharedDir = mkdtempSync(join(home, 'catalog-'))
  const put = (slug: string, agentIds: string[], description: string, tags = '') => {
    const folder = join(sharedDir, slug)
    mkdirSync(folder)
    writeFileSync(join(folder, SKILL_AGENT_SCOPE_FILE), JSON.stringify({ agentIds }))
    writeFileSync(join(folder, 'SKILL.md'),
      `---\nname: ${slug}\ndescription: ${description}\ntags: [${tags}]\n---\n# ${slug} body\n`)
  }
  put('handbook', ['both', 'reader'], 'overview')
  const tags = 'reference-for:handbook, alias:old-receipts'
  put('receipts', ['both', 'specialist'], '重复送达', tags)
  const tools = (agentId: string, env: NodeJS.ProcessEnv = {}) => {
    const store = new SkillStore(agentId, { sharedDir })
    const ctx = { agentId, env, allowSideEffects: false }
    return {
      store,
      list: async () => (await handleSkillListRead(store, ctx)).content[0]!.text,
      search: async (query: string) => (await handleSkillSearchRead(store, { query }, ctx)).content[0]!.text,
      view: (slug: string) => handleSkillViewRead(store, { name: slug }, ctx),
    }
  }
  const both = tools('both')
  assert.deepEqual((await both.store.list()).map(s => s.name), ['handbook', 'receipts'])
  const menu = await both.list()
  assert.match(menu, /^### handbook\b/m)
  assert.match(menu, /^on_demand: receipts$/m)
  assert.doesNotMatch(menu, /^### receipts\b/m)
  assert.match(await both.search('handbook'), /On demand .*receipts/)
  assert.match(await both.search('Handbook'), /On demand .*receipts/)
  assert.match(await both.search('HANDBOOK'), /On demand .*receipts/)
  assert.doesNotMatch(await tools('reader').search('handbook'), /receipts/)
  for (const query of ['receipts', '重复送达', 'old-receipts']) {
    const result = await both.search(query)
    assert.match(result, /\breceipts\b/)
    assert.match(result, /重复送达/)
    assert.match(result, /reference for handbook/)
    assert.doesNotMatch(result, /reference-for:/)
  }
  assert.match((await both.view('receipts')).content[0]!.text, /receipts body/)
  assert.deepEqual(await both.view('old-receipts'), await both.view('receipts'))
  assert.match(await tools('specialist').list(), /^### receipts\b/m)
  for (const denied of [tools('reader'), tools('both', { OPENCLAUDE_SKILL_EVAL_EXCLUDE: 'receipts' })]) {
    assert.doesNotMatch(await denied.list(), /receipts|重复送达/)
    assert.doesNotMatch(await denied.search('重复送达'), /receipts/)
    assert.equal((await denied.view('receipts')).isError, true)
    assert.equal((await denied.view('old-receipts')).isError, true)
  }
  const dir = mkdtempSync(join(home, 'catalog-draft-'))
  writeFileSync(join(dir, 'SKILL.md'),
    `---\nname: receipts\ndescription: draft-only\ntags: [${tags}]\n---\n# revision\n`)
  const trial = tools('both', { OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: 'receipts', OPENCLAUDE_SKILL_EVAL_DRAFT_DIR: dir })
  assert.match(await trial.list(), /draft-only/)
  assert.match((await trial.view('receipts')).content[0]!.text, /# revision/)
  assert.equal((await trial.view('old-receipts')).isError, true)
})

test('one skill_view pins the guide index and folded chapter even when the release moves mid-read', async () => {
  const revisions = ['first', 'second'].map(label => {
    const root = mkdtempSync(join(home, 'revision-'))
    const parent = join(root, 'manual')
    const chapter = join(parent, 'references', 'prior-topic', 'references')
    mkdirSync(chapter, { recursive: true })
    writeFileSync(join(parent, 'SKILL.md'),
      `---\nname: manual\ndescription: ${label}\ntags: [alias:prior-topic]\n---\n${label}\n`)
    writeFileSync(join(chapter, 'chapter.md'), label)
    return root
  })
  let active = revisions[0]!
  class ChangingStore extends SkillStore {
    protected override publishedBaseline() { return active }
    override async list(...args: Parameters<InstanceType<typeof SkillStore>['list']>) {
      const rows = await super.list(...args)
      active = revisions[1]!
      return rows
    }
  }
  const store = new ChangingStore('main', { baselineDir: revisions[0] })
  const view = () => handleSkillViewRead(store, { name: 'prior-topic', subfile: 'references/chapter.md' },
    { agentId: 'main', env: {}, allowSideEffects: false })
  assert.equal((await view()).content[0]!.text, 'first')
  assert.equal((await view()).content[0]!.text, 'second')
})
