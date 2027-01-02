import assert from 'node:assert/strict'
import { test } from 'node:test'
import { skillDeliveryHint, type SkillMetadata, type SkillStore } from '@openclaude/storage'
import { handleSkillListRead, handleSkillSearchRead, handleSkillViewRead } from '../skillReadTools.js'

function row(name: string, layer: SkillMetadata['layer'] = 'platform'): SkillMetadata {
  return {
    name, layer, description: '原始说明', path: '/unused', writable: false, agentIds: [],
    source: layer === 'platform' ? 'platform' : 'user',
  }
}
const ctx = { agentId: 'main', env: {}, allowSideEffects: false }
function store(...items: SkillMetadata[]) {
  return {
    withPlatformRead: <T>(read: () => T) => read(),
    list: async () => items,
    view: async (name: string) => {
      const item = items.find(x => x.name === name)
      return item && { ...item, rawContent: '完整正文', body: '完整正文' }
    },
  } as unknown as SkillStore
}
async function search(item: SkillMetadata, env: NodeJS.ProcessEnv = {}) {
  return (await handleSkillSearchRead(store(item), { query: item.name }, { ...ctx, env })).content[0]!.text
}

test('delivery hints only annotate scoped search results; list/view and unrelated skills stay intact', async () => {
  const item = row('flow-media')
  const fast = await search(item)
  assert.match(fast, /原始说明\n快查：.*oc-flow status --json.*（完整参数与排障见 skill_view）/)
  assert.doesNotMatch(fast, /积分|[0-9]+ Flow|快查仅适用简单只读|复杂或执行前|涉及变更前/)
  assert.match(await search(row('coding-suite')), /双击跨回执.*（完整参数与排障见 skill_view）/)
  assert.match(await search(row('blog-writer')), /blog_draft 正文用 body/)
  // Billing-sensitive production switches must still lead to the full guide.
  assert.match(await search(row('minimax-media')), /call .*skill_view/)
  assert.match(await search(row('v5-release-train-wait-resume', 'shared')), /唯一派发（详见 skill_view）/)
  assert.doesNotMatch(await search(row('ths')), /快查：/)
  const list = await handleSkillListRead(store(item), ctx)
  assert.doesNotMatch(list.content[0]!.text, /oc-flow status/)
  const view = await handleSkillViewRead(store(item), { name: item.name }, ctx)
  assert.equal(view.content[0]!.text, '[source: platform]\n\n完整正文')
  assert.equal(item.description, '原始说明')
})
test('do not manufacture hints across project, private, plugin or evaluation overlays', async () => {
  for (const layer of ['project', 'legacy', 'agent-seed', 'hub', 'codex-plugin', 'shared'] as const) {
    assert.doesNotMatch(await search(row('openui', layer)), /Slider|快查：/)
  }
  assert.equal(skillDeliveryHint(row('v5-commercial-release-workflow', 'project')), undefined)
  assert.equal(skillDeliveryHint(row('constructor')), undefined)
  const item = row('openui')
  assert.doesNotMatch(await search(item, { OPENCLAUDE_SKILL_EVAL_EXCLUDE: 'another' }), /Slider|快查：/)
  assert.doesNotMatch(await search(item, { OPENCLAUDE_SKILL_EVAL_EXCLUDE: 'openui' }), /Slider|原始说明/)
  assert.doesNotMatch(await search(item, { OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: 'openui' }), /Slider|快查：/)
  const r = await handleSkillSearchRead(store(item), { query: 'Slider' }, ctx)
  assert.doesNotMatch(r.content[0]!.text, /### openui/)
})

test('folded workflows retain scoped cues without annotating the parent or evaluation arm', async () => {
  const root = row('main-guide')
  const topic = { ...row('blog-writer'), tags: ['reference-for:main-guide', 'recall-topic'] }
  const rules = { ...row('office-spreadsheet'), tags: ['reference-for:main-guide'] }
  const items = store(root, topic, rules)
  const find = async (query: string, env = {}) =>
    (await handleSkillSearchRead(items, { query, limit: 1 }, { ...ctx, env })).content[0]!.text
  const result = await find(topic.name)
  assert.match(result, /reference for main-guide.*原始说明\n快查：blog_draft 正文用 body/)
  assert.match(result, /完整参数与排障按需调用/)
  assert.doesNotMatch(result, /快查仅适用简单只读|recall-topic|reference-for:/)
  assert.match(await find(rules.name), /验收：.*改输入重算/)
  assert.doesNotMatch(await find(root.name), /正文用 body|验收：/)
  assert.doesNotMatch(await find(topic.name, { OPENCLAUDE_SKILL_EVAL_EXCLUDE: 'another' }), /正文用 body/)
  assert.doesNotMatch(await find('改输入重算'), /### office-spreadsheet/)
  assert.doesNotMatch(await search({ ...topic, layer: 'project', source: 'user' }), /正文用 body/)
})
