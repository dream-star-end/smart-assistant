import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyMemoryTurnPolicy, MemoryDir } from '@openclaude/storage'
import { PersonalRecall } from '../personalRecall.js'
import { contextAuthorities } from '../contextAuthority.js'
import { readTurnRecallIndex } from '../assistant/contextPort.js'
import { TurnSemanticIndex } from '../engine/semanticIndex.js'

const query = '按我的老习惯，航班值机时选哪一侧？'
const sessionId = 'agent:main:webchat:dm:trial'
const rows = [
  { file: 'flight.md', title: '出行安排', hook: '临窗座位', rank: 0 },
  { file: 'lunch.md', title: '工作午餐', hook: '不加糖', rank: 0 },
]

function fixture(delay?: () => Promise<void>) {
  const calls: string[][] = []
  const primary = new PersonalRecall(() => ({
    maxBatchSize: 10,
    async embed(texts) {
      calls.push(texts)
      if (delay) await delay()
      return texts.map(text => {
        const vector = new Float32Array(1536)
        vector[text.includes('午餐') ? 1 : 0] = 2
        return vector
      })
    },
  }))
  let fallback = 0
  const index = new TurnSemanticIndex(async () => { fallback++; return undefined }, primary.rank.bind(primary))
  return { calls, primary, index, fallback: () => fallback }
}

test('Gemini wins on a live eligible note including concise MEMORY.md hooks; stale, private or revoked inputs never leave', async () => {
  const dir = new MemoryDir('main')
  await mkdir(dir.dirPath(), { recursive: true })
  const notes = [
    ...rows, { file: 'old.md', title: '过期', hook: '旧配置' },
    { file: 'secret.md', title: '隐私', hook: '密码：模拟' },
    { file: 'superseded.md', title: '已替代', hook: '旧规则' },
  ]
  for (const r of notes) {
    const expiry = r.file === 'old.md' ? 'expires: 2000-01-01\n' : ''
    const status = r.file === 'superseded.md' ? 'status: superseded\n' : ''
    await writeFile(join(dir.dirPath(), r.file), `---\nname: ${r.title}\ndescription: ${r.hook}\n${expiry}${status}type: feedback\n---\nhidden-body`)
  }
  await dir.reconcileIndex()
  // Real production MEMORY.md uses compact categorized titles & hooks that differ from frontmatter.
  await writeFile(
    join(dir.dirPath(), 'flight.md'),
    '---\nname: 个人出行与航班值机选座偏好\ndescription: 2026-12-20 用户明确确认国内与国际航班均优先选靠窗位置\ntype: feedback\n---\nhidden-body',
  )
  const f = fixture()
  const read = (sid = sessionId) => readTurnRecallIndex(sid, query, {}, f.index.find.bind(f.index))
  assert.equal(await read(), null)
  const turn = contextAuthorities.beginTurn({
    sessionId, agentId: 'main', chatProjectId: null, promptPrivacyFingerprint: 'trial',
    memoryPolicy: classifyMemoryTurnPolicy(query, 'webchat'),
  })
  try {
    assert.match((await read()) ?? '', /flight\.md/)
    assert.deepEqual(f.calls.flat().sort(), [query, '出行安排\n临窗座位', '工作午餐\n不加糖'].sort())
    assert.match((await read()) ?? '', /flight\.md/)
    assert.equal(f.calls.length, 2)
    // Superseded or expired file is still rejected on live verify.
    await writeFile(join(dir.dirPath(), 'flight.md'), '---\nname: 改口\nstatus: superseded\n---\nnew')
    assert.equal(await read(), null)
  } finally { turn.end() }
  // Personal IM DM channels (e.g. wechat) are also eligible for primary semantic recall.
  await writeFile(join(dir.dirPath(), 'flight.md'), '---\nname: 个人出行与航班值机选座偏好\ndescription: 优先靠窗\ntype: feedback\n---\nhidden-body')
  const imSession = 'agent:main:wechat:dm:im-trial'
  const imTurn = contextAuthorities.beginTurn({
    sessionId: imSession, agentId: 'main', chatProjectId: null, promptPrivacyFingerprint: 'trial',
    memoryPolicy: classifyMemoryTurnPolicy(query, 'wechat'),
  })
  try {
    assert.match((await read(imSession)) ?? '', /flight\.md/)
  } finally { imTurn.end() }
})

test('a fresh vector is not a grant; another session cannot reuse a question and expiry wins in flight', async () => {
  const f = fixture()
  const proof = { sessionId, verify: async () => true }
  const find = (text: string) => f.index.find('main:1', text, rows, () => true, proof)
  assert.equal(await find(query), 'flight.md')
  assert.equal(f.fallback(), 0)
  assert.equal(await find('继续上次 ABC-1001'), undefined)
  assert.equal(await find('为什么飞机会飞？'), undefined)
  assert.equal(f.calls.length, 2)
  await f.primary.rank('main:1', query, rows, () => true, { ...proof, sessionId: 'other' })
  assert.equal(f.calls.length, 3)
  let allowed = true
  const delayed = fixture(async () => { allowed = false })
  assert.equal(await delayed.index.find('s', query, rows, () => allowed, proof), undefined)
  const failed = fixture(async () => { throw Error('offline') })
  assert.equal(await failed.index.find('s', query, rows, () => true, proof), undefined)
  assert.equal(failed.fallback(), 1)
})

test('a new continuity question waits for the primary decision before the first prompt, not the fastest local guess', async () => {
  const { AstraTurnRecall } = await import('../engine/astraTurnRecall.js')
  const dir = new MemoryDir('main')
  await mkdir(dir.dirPath(), { recursive: true })
  for (const r of rows) {
    await writeFile(join(dir.dirPath(), r.file),
      `---\nname: ${r.title}\ndescription: ${r.hook}\ntype: feedback\n---\nnot-in-prompt`)
  }
  await dir.reconcileIndex()
  const memoryPolicy = classifyMemoryTurnPolicy(query, 'webchat')
  assert.equal(memoryPolicy.reason, 'explicit_continuity')
  for (const outcome of ['match', 'ambiguous', 'offline', 'revoke']) {
    let active = true
    let fallback = 0
    let attempts = 0
    const index = new TurnSemanticIndex(async (kind, texts) => {
      fallback++
      return {
        modelId: 'fallback',
        vectors: texts.map(t => kind === 'query' || t.startsWith('工作午餐') ? [1, 0] : [0, 1]),
      }
    }, async () => {
      attempts++
      await new Promise(resolve => setTimeout(resolve, outcome === 'match' ? 550 : 100))
      if (outcome === 'revoke') active = false
      if (outcome === 'offline') throw Error('offline')
      return outcome === 'ambiguous' ? {} : { file: 'flight.md' }
    })
    const turn = contextAuthorities.beginTurn({
      sessionId, agentId: 'main', chatProjectId: null, promptPrivacyFingerprint: 'trial', memoryPolicy,
    })
    const state = new AstraTurnRecall()
    const semantic = { file: undefined, continuity: memoryPolicy.reason === 'explicit_continuity' }
    const deliver = { current: () => active, narrow: outcome !== 'match', onProvided() {}, semantic }
    const read = () => readTurnRecallIndex(sessionId, query, semantic, index.find.bind(index))
    const append = () => state.append('', { skills: [], directory: '' })
    try {
      const close = await state.bind(query, true, read, deliver)
      const first = append()
      assert.equal(attempts, 1)
      assert.equal(fallback > 0, outcome === 'offline')
      if (outcome === 'match') assert.match(first, /flight\.md/)
      else if (outcome === 'offline') assert.match(first, /lunch\.md/)
      else assert.equal(first, '')
      assert.doesNotMatch(first, /not-in-prompt/)
      assert.equal(append(), first)
      close?.()
    } finally { turn.end() }
  }
})

test('cancelling a turn releases a pending read and a late hit cannot mutate the first prompt', async () => {
  const { AstraTurnRecall } = await import('../engine/astraTurnRecall.js')
  const controller = new AbortController()
  const state = new AstraTurnRecall()
  let complete!: (index: string) => void
  const pending = new Promise<string>(resolve => { complete = resolve })
  const semantic = { file: undefined, continuity: true, signal: controller.signal }
  const binding = state.bind(query, true, () => pending, {
    current: () => !controller.signal.aborted, narrow: false, onProvided() {}, semantic,
  })
  controller.abort()
  const close = await binding
  const append = () => state.append('plain', { skills: [], directory: '' })
  assert.equal(append(), 'plain')
  complete('- [航班值机](memory/flight.md) — 不应使用')
  await pending
  assert.equal(append(), 'plain')
  close?.()
})
