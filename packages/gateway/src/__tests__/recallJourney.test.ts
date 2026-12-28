import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyMemoryTurnPolicy, MemoryDir } from '@openclaude/storage'
import { readTurnRecallIndex } from '../assistant/contextPort.js'
import { contextAuthorities } from '../contextAuthority.js'
import { AstraTurnRecall } from '../engine/astraTurnRecall.js'
import { TurnSemanticIndex, wantsPersonalRecall } from '../engine/semanticIndex.js'

const agentId = 'passenger'
const sessionId = `agent:${agentId}:webchat:dm:journey`
const cat = { skills: [], directory: '' }

test('preference reuse is a hint decision, not a change to history authorization', () => {
  for (const question of [
    '请按老规矩修复这次的问题。', '咱们过去何时交班？', '我原来把票根存哪里来着？', '我每回到站都先确认什么？',
    'Where do I normally put the spare parts?', '我往常到家要先做哪几件事？',
    '地毯护理，照我的喜好决定多久清洁一次', '出行还是按老规矩。', '新曲目按咱们原来的办法练。',
    '准备下周简报，形式照旧', '我平时先做哪一步？', 'as usual, prepare the slides',
    '照我一贯的安排，分成几次？', '这次也沿用上次的配色', 'Use my usual layout for the tutorial.',
  ]) {
    const policy = classifyMemoryTurnPolicy(question, 'webchat')
    assert.equal(policy.reason, 'on_demand_session', question)
    assert.ok(wantsPersonalRecall(question, policy), question)
    for (const reason of ['trusted_cron', 'inherited_parent_allow', 'on_demand_core', 'explicit_ignore']) {
      assert.equal(wantsPersonalRecall(question, { allowed: true, reason }), false)
    }
    assert.equal(wantsPersonalRecall(question, { allowed: false, reason: 'explicit_continuity' }), false)
  }
  for (const question of [
    '我经常遇到超时，怎么排查？', '之前我出门了一趟。', '我以前喜欢篮球，现在喜欢游泳。',
    '我每次打开页面都白屏，为什么？', 'Why do I normally see a rainbow after rain?',
    '一般人平时应该吃多少水果？', '介绍一下大家常用的方法', '你喜欢什么颜色？', '如何培养早起的习惯？',
    '常用的排序算法有什么区别？', '上次课讲的是什么原理？', '按我今天给你的清单写',
    '解释“照旧”这个词', '翻译这段话：我平时先做什么？', 'Why do people prefer loose clothes?',
  ]) assert.equal(wantsPersonalRecall(question, classifyMemoryTurnPolicy(question, 'webchat')), false, question)
  for (const question of ['别照我的喜好，随机挑一个', '不要再按老规矩，继续处理上次的任务', '不用照旧，重新设计',
    '不要照我平时的方式写', 'Do not use my usual format.']) {
    assert.equal(classifyMemoryTurnPolicy(question, 'webchat').allowed, false, question)
  }
})

test('same runner delivers a verified pointer again on explicit reuse, not after expiry or opt-out', async () => {
  const dir = new MemoryDir(agentId)
  await mkdir(dir.dirPath(), { recursive: true })
  const put = (file: string, title: string, hook: string, expires = '2099-01-01') =>
    writeFile(join(dir.dirPath(), file), `---\nname: ${title}\ndescription: ${hook}\nexpires: ${expires}\ntype: feedback\n---\nprivate-body`)
  await put('trail.md', '徒步计划', '每隔一小时补水')
  await put('vacation.md', '日程', '休假日期')
  await put('obsolete.md', '高山远足准备', '旧办法', '2001-01-01')
  await dir.reconcileIndex()
  const state = new AstraTurnRecall()
  let calls = 0
  const index = new TurnSemanticIndex(async () => undefined, async (_scope, _q, rows, _current, proof) => {
    calls++
    const target = rows.find(row => row.file === 'trail.md')
    return target && await proof.verify(target) ? { file: target.file } : {}
  })
  async function send(text: string, id = sessionId) {
    const policy = classifyMemoryTurnPolicy(text, 'webchat')
    const turn = contextAuthorities.beginTurn({
      sessionId: id, agentId, chatProjectId: null, promptPrivacyFingerprint: 'trial', memoryPolicy: policy,
    })
    const semantic = { file: undefined, continuity: wantsPersonalRecall(text, policy) }
    const close = await state.bind(text, policy.allowed, () =>
      readTurnRecallIndex(id, text, semantic, index.find.bind(index)),
    { current: () => true, narrow: false, semantic, onProvided() {} })
    try {
      const first = state.append('', cat)
      assert.equal(state.append('', cat), first)
      assert.doesNotMatch(first, /private-body|obsolete\.md/)
      return first
    } finally { close?.(); turn.end() }
  }
  assert.match(await send('徒步计划'), /trail\.md/)
  assert.equal(await send('徒步计划'), '')
  for (const q of ['长途行走时，照我惯常的做法多久喝一次？', '高山远足准备，按老规矩，每次间隔多少？']) {
    assert.match(await send(q), /trail\.md/)
  }
  assert.equal(calls, 2)
  assert.equal(await send('别照我的喜好，看看徒步计划'), '')
  assert.equal(await send('茶馆一般几点开门？'), '')
  assert.equal(await send('长途行走时，照我惯常的做法多久喝一次？', 'agent:passenger:webchat:group:other'), '')
  assert.equal(calls, 2)
  await put('trail.md', '徒步计划', '每隔一小时补水', '2001-01-01')
  assert.equal(await send('行走时按老规矩怎么喝水？'), '')
})

test('only a named and delivered reference counts, for one following turn in the same session', async () => {
  const agentId = 'repeat'
  const dir = new MemoryDir(agentId)
  await mkdir(dir.dirPath(), { recursive: true })
  const note = join(dir.dirPath(), 'trip.md')
  const write = async (v: string) => {
    await writeFile(note, `---\nname: 海边徒步\ndescription: ${v}\ntype: feedback\n---\ntrail`)
    await dir.reconcileIndex()
  }
  await write('三人同行')
  const state = new AstraTurnRecall()
  const seen: boolean[] = []
  const index = new TurnSemanticIndex(async () => undefined, async (_s, _q, rows, _current, proof) => {
    const live = await proof.verify(rows[0]!)
    seen.push(proof.namedLastTurn?.(rows[0]!) === true)
    return live ? { file: rows[0]!.file } : {}
  })
  const ask = async (text: string, peer = 'one', fits = true) => {
    const sessionId = `agent:${agentId}:webchat:dm:${peer}`
    const memoryPolicy = classifyMemoryTurnPolicy(text, 'webchat')
    const turn = contextAuthorities.beginTurn({
      sessionId, agentId, chatProjectId: null, promptPrivacyFingerprint: 'test', memoryPolicy,
    })
    const semantic = { file: undefined, continuity: wantsPersonalRecall(text, memoryPolicy) }
    const close = await state.bind(text, memoryPolicy.allowed, () =>
      readTurnRecallIndex(sessionId, text, semantic, index.find.bind(index)),
    { current: () => true, narrow: false, semantic, onProvided() {} })
    try { return state.append('', cat, () => fits) } finally { close?.(); turn.end() }
  }
  const named = '还记得海边徒步吗？'
  const follow = '出发时照老规矩，应该叫几个伙伴？'
  assert.match(await ask(named), /trip\.md/)
  await ask(follow)
  await ask(follow)
  await ask(named)
  await ask(follow, 'two')
  assert.equal(await ask(named, 'one', false), '')
  await ask(follow)
  await ask(named)
  await write('四人同行')
  assert.equal(await ask(follow), '')
  assert.deepEqual(seen, [true, false, false, false, false])
})
