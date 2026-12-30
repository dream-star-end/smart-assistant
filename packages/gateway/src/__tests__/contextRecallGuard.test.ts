import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { AstraTurnRecall, type RecallCatalog } from '../engine/astraTurnRecall.js'
import type { HintDelivery } from '../engine/memoryPromptPolicy.js'

const saved = process.env.OC_CONTEXT_GOVERNANCE
afterEach(() => {
  if (saved === undefined) delete process.env.OC_CONTEXT_GOVERNANCE
  else process.env.OC_CONTEXT_GOVERNANCE = saved
})
const enable = () => { process.env.OC_CONTEXT_GOVERNANCE = 'recallFill=on' }
const topic = '汇总报表规范'
const again = '请重新检索：' + topic
const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']
function catalog(description = topic, count = 4): RecallCatalog {
  return { skills: names.slice(0, count).map(name => ({ name, description })), directory: '' }
}
async function skills(state: AstraTurnRecall, query: string, data: RecallCatalog) {
  const release = await state.bind(query, false, async () => null)
  const block = state.append('', data)
  release?.()
  return data.skills.filter(({ name }) => block.includes(name + ' — ')).map(({ name }) => name)
}

test('default and disabled recall preserve top-three-before-dedup even on explicit re-ask', async () => {
  delete process.env.OC_CONTEXT_GOVERNANCE
  for (const mode of ['default', 'off']) {
    if (mode === 'off') process.env.OC_CONTEXT_GOVERNANCE = 'recallFill=off'
    const state = new AstraTurnRecall()
    assert.deepEqual(await skills(state, topic, catalog()), names.slice(0, 3))
    assert.deepEqual(await skills(state, again, catalog()), [])
  }
})

test('a repeated or rephrased request stays quiet; re-asking admits one unseen strong tie', async () => {
  enable()
  const state = new AstraTurnRecall()
  const data = catalog(topic, 6)
  assert.deepEqual(await skills(state, topic, data), names.slice(0, 3))
  for (const query of [topic, '帮我处理' + topic, '不要重新检索' + topic]) {
    assert.deepEqual(await skills(state, query, data), [])
  }
  assert.deepEqual(await skills(state, again, data), ['delta'])
  assert.deepEqual(await skills(state, topic, data), [])
  assert.deepEqual(await skills(state, '再问一次，' + topic, data), ['echo'])
})

test('a new task or newly relevant catalog entry can fill a seen slot; no weak tail', async () => {
  enable()
  const state = new AstraTurnRecall()
  const other = '发票归档流程'
  const data = catalog(topic + '、' + other, 3)
  data.skills.push({ name: 'delta', description: other })
  assert.deepEqual(await skills(state, topic, data), names.slice(0, 3))
  assert.deepEqual(await skills(state, other, data), ['delta'])
  data.skills.push({ name: 'echo', description: other })
  assert.deepEqual(await skills(state, other, data), ['echo'])
  data.skills.push({ name: 'foxtrot', description: other.slice(0, -1) })
  assert.deepEqual(await skills(state, '重新检索' + other, data), [])
  assert.deepEqual(await skills(state, '天气预报', data), [])
  const weak = catalog('库存核对')
  assert.deepEqual(await skills(state, '库存核对', weak), names.slice(0, 3))
  assert.deepEqual(await skills(state, '重新检索库存核对', weak), [])
})

test('personal fills freeze on retry, respect revocation, and do not expand continuity', async () => {
  enable()
  const state = new AstraTurnRecall()
  const read = async () => names.map(name => `- [${topic}](memory/${name}.md)`).join('\n')
  let current = true
  const counts: number[] = []
  const delivery: HintDelivery = {
    narrow: true, current: () => current, onProvided: n => counts.push(n), semantic: {},
  }
  await state.bind(topic, true, read, delivery)
  assert.equal(state.append('', catalog()).match(/memory\//g)?.length, 3)
  await state.bind(again, true, read, delivery)
  const suffix = state.append('', catalog())
  assert.match(suffix, /memory\/delta.md/)
  assert.match(suffix, /delta — /)
  assert.equal(state.append('', catalog(topic, 0)), suffix)
  current = false
  const revoked = state.append('', catalog())
  assert.doesNotMatch(revoked, /memory\//)
  assert.match(revoked, /delta — /)
  assert.deepEqual(counts, [3, 1, 1, 0])
  current = true
  delivery.semantic = { continuity: true }
  await state.bind(again, true, read, delivery)
  const continuity = state.append('', catalog())
  assert.equal(continuity.match(/memory\//g)?.length, 3)
  assert.doesNotMatch(continuity, /memory\/(?:delta|echo|foxtrot).md/)
})

test('conflicting versions and an unrequested expert stay out even on re-ask', async () => {
  enable()
  const state = new AstraTurnRecall()
  const data = { skills: [], directory: '- **报表师** (\x60reporter\x60) — ' + topic }
  const read = async () => names.map((name, i) =>
    `- [${topic} v${i < 3 ? 1 : 2}.0](memory/${name}.md)`).join('\n')
  await state.bind(topic + ' v1.0', true, read)
  assert.equal(state.append('', data).match(/memory\//g)?.length, 3)
  await state.bind(again + ' v1.0', true, read)
  assert.equal(state.append('', data), '')
})

test('the audit bonus alone cannot promote a fourth collaborator', async () => {
  enable()
  const state = new AstraTurnRecall()
  const data = {
    skills: [],
    directory: names.map(name => `- **${name}** (\x60${name}\x60) — 审计${topic}`).join('\n'),
  }
  await state.bind('请委派审计', false, async () => null)
  assert.match(state.append('', data), /charlie/)
  await state.bind('重新检索审计', false, async () => null)
  assert.equal(state.append('', data), '')
  await state.bind('请委派' + topic, false, async () => null)
  const filled = state.append('', data)
  assert.match(filled, /delta/)
  assert.doesNotMatch(filled, /alpha|echo/)
})

test('reserve never displaces a primary at adapter or UTF-8 suffix limits', async () => {
  enable()
  const state = new AstraTurnRecall()
  await skills(state, topic, catalog(topic, 3))
  const data = catalog()
  data.skills[2]!.name = 'beta'
  await state.bind(again, false, async () => null)
  const bounded = state.append('', data, suffix => Buffer.byteLength(suffix) <= 240)
  assert.match(bounded, /beta — /)
  assert.doesNotMatch(bounded, /delta — /)
  const large = catalog(topic, 3)
  // Two fresh primary descriptions and three memories fit, but their strong
  // reserve cannot displace them, even when tags contain four-byte characters.
  large.skills[0]!.description = large.skills[1]!.description = topic + '🧾'.repeat(250)
  large.skills.push({ name: '长'.repeat(96), description: topic + '表'.repeat(270) })
  const read = async () => names.slice(0, 3).map(name =>
    `- [${topic}${'表'.repeat(48)}](memory/${name}.md) — ${'目'.repeat(54)}`).join('\n')
  await state.bind(again, true, read)
  const result = state.append('', large)
  assert.equal(result.match(/memory\//g)?.length, 3)
  assert.equal(result.match(/skill_view/g)?.length, 2)
  assert.doesNotMatch(result, /长/)
  assert.ok(Buffer.byteLength(result) > 3_000 && Buffer.byteLength(result) <= 4_096)
})
