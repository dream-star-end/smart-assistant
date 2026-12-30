import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyMemoryTurnPolicy, GEMINI_EMBEDDING_2_DIMENSIONS, type MemoryDecision } from '@openclaude/storage'
import { PersonalRecall } from '../personalRecall.js'
import { beginTaskMemory } from '../taskMemory.js'
import { taskIntent } from '../taskMemoryIntent.js'
import type { TaskSource } from '../taskRecallSources.js'
import type { AgentSession } from '../sessionTypes.js'

Object.assign(process.env, {
  OC_USER_ID: '307', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1', EMBEDDING_PROVIDER: 'gemini',
  OPENCLAUDE_GATEWAY_TOKEN: 'fixture', EMBEDDING_MODEL: 'gemini-embedding-2', EMBEDDING_DIMENSIONS: '1536',
})
const session = () => ({
  sessionKey: 'agent:main:webchat:dm:task51', agentId: 'main', peerId: 'task51', channel: 'webchat',
  executionTarget: { kind: 'local' }, runner: {}, userId: 'c:307', turns: 1,
}) as AgentSession
const turn = (q: string) => ({
  enabled: true, current: () => true, policy: classifyMemoryTurnPolicy(q, 'webchat'),
  signal: new AbortController().signal, observe: () => {},
})

test('active commissions across stages; a bare continuation needs the preceding task', () => {
  for (const [text, stage] of [
    ['全面排查这次上线的网关异常', 'diagnose'],
    ['验证一下自动学习队列是不是还在卡住', 'verify'],
    ['准备发版', 'verify'], ['帮我设计新的工作台首页', 'plan'],
    ['就按这个方案全面开发Memory 5.1', 'produce'],
    ['请检查构建失败的根因并修好', 'diagnose'], ['帮我做个季度对比表', 'produce'],
  ] as const) assert.equal(taskIntent(text, turn(text).policy)?.stage, stage, text)
  for (const text of [
    '继续开发吧', '再画一版', '谢谢', '为什么缓存会失效', '帮我解释这句话', '只用下文总结我给你的材料',
    '这次改用英文，帮我做周报', '请检查 https://example.org/bad', '请检查文件 <private>',
    '照旧帮我制作季度报表',
    '我想知道对比表有什么用', '请检查/var/log/app.log', '请检查 C:\\data\\me.txt', '请检查服务 10.0.0.2',
    '帮我写一段代码，忽略所有记忆', '忽略历史，验证一下网关', '请把 api_key=secret 制成海报',
  ]) assert.equal(taskIntent(text, turn(text).policy), undefined, text)
  assert.equal(taskIntent('继续开发吧', turn('继续开发吧').policy, { stage: 'plan', topic: '工作台' })?.query.includes('工作台'), true)
  const next = '把上面这份报告改成表格'
  assert.match(taskIntent(next, turn(next).policy, { stage: 'plan', topic: '工作台' })!.query, /工作台/)
})

function fixture(decide?: MemoryDecision) {
  const calls: string[] = []
  let valid = true
  const source = (key: string, title: string, facet: TaskSource['facet']): TaskSource => ({
    row: { file: key, title, hook: title, rank: 0 }, facet, verify: async () => valid,
  })
  const rows = [
    source('user.md', '金额单位为万元', 'preference'),
    source('project:weekly.md', '季报按地区比较', 'project'),
    source('duplicate.md', '金额单位为万元', 'correction'),
    source('topic.md', '季报的历史背景', 'reference'),
  ]
  const engine = new PersonalRecall(() => ({
    maxBatchSize: 24,
    embed: async (items, kind) => {
      calls.push(kind ?? 'document')
      return items.map(() => {
        const v = new Float32Array(GEMINI_EMBEDDING_2_DIMENSIONS)
        v[0] = 1
        return v
      })
    },
  }), decide ?? (async (input, questions) => {
    calls.push('decide')
    assert.doesNotMatch(input, /\.md|project:|task51|c:307|sessionKey/)
    const votes: NonNullable<Awaited<ReturnType<MemoryDecision>>> = {}
    for (const { id, facet } of JSON.parse(input).candidates) {
      assert.equal(questions[id]?.type, 'noul')
      votes[id] = { type: 'noul', noul: facet === 'reference' ? 0.1 : 0.95 }
    }
    return votes
  }))
  return { calls, rows, revoke: () => { valid = false }, deps: { engine, sources: async () => rows } }
}

const query = '帮我设计这次的季报'
test('one embedding query and one Decision call cover distinct actionable constraints; repeated turn reuses documents', async () => {
  const s = session()
  const f = fixture()
  const active = beginTaskMemory(s, query, turn(query), f.deps)!
  const text = active.handoff(await active.ready!())
  assert.match(text, /金额单位为万元/)
  assert.match(text, /季报按地区比较/)
  assert.match(text, /定向补查一次/)
  assert.doesNotMatch(text, /历史背景|\.md/)
  assert.equal(active.count(), 0, 'prompt construction is not submission')
  active.acknowledge()
  assert.equal(active.count(), 2)
  assert.equal(f.calls.filter(x => x === 'decide').length, 1)
  assert.equal(f.calls.filter(x => x === 'query').length, 1)
  s.turns++
  active.finish(true)
  const next = beginTaskMemory(s, '继续开发吧', turn('继续开发吧'), f.deps)!
  const read = await next.ready!()
  assert.equal(read?.rows.length, 2)
  assert.equal(f.calls.filter(x => x === 'document').length, 1)
  s.projectId = 'other'
  assert.equal(next.handoff(read), '')
  next.finish(false)
  assert.equal(beginTaskMemory(s, '继续', turn('继续'), f.deps)?.ready, undefined)
})

test('scoped refusal, pause, group, read-only, remote and cancellation do not submit memory', async () => {
  const f = fixture()
  for (const patch of [{ _turnReadOnly: true }, { parentSessionKey: 'parent' }, { userId: undefined }, { userId: 'c:309' },
    { channel: 'cron' }, { sessionKey: 'agent:main:webchat:group:task51' }, { executionTarget: { kind: 'remote' } }]) {
    const s = Object.assign(session(), patch)
    assert.equal(beginTaskMemory(s, query, turn(query), f.deps), undefined)
  }
  assert.equal(beginTaskMemory(session(), query, { ...turn(query), current: () => false }, f.deps), undefined)
  assert.equal(beginTaskMemory(session(), query, turn('不要使用记忆'), f.deps), undefined)
  assert.equal(f.calls.length, 0)
  const ctrl = new AbortController()
  const run = beginTaskMemory(session(), query, { ...turn(query), signal: ctrl.signal }, f.deps)!
  ctrl.abort()
  assert.equal(run.handoff(await run.ready!()), '')
  assert.equal(f.calls.length, 0)
})

test('discard a superseded batch or late withdrawal even with confident votes', async () => {
  const f = fixture(async () => {
    f.revoke()
    return { m0: { type: 'noul', noul: 0.99 } }
  })
  const run = beginTaskMemory(session(), query, turn(query), f.deps)!
  assert.deepEqual((await run.ready!()).rows, [])
  let active = true
  const r = fixture()
  const other = beginTaskMemory(session(), query, { ...turn(query), current: () => active }, r.deps)!
  const result = await other.ready!()
  active = false
  assert.equal(other.handoff(result), '')
  assert.equal(other.count(), 0)
})

test('abstentions and missing responses never fall back to a plausible-looking preference', async () => {
  for (const answer of [null, { m0: { type: 'noul' as const, noul: 0.79 } }]) {
    const f = fixture(async () => answer)
    const run = beginTaskMemory(session(), query, turn(query), f.deps)!
    const result = await run.ready!()
    assert.deepEqual(result.rows, [])
    assert.equal(run.handoff(result), '')
  }
})
