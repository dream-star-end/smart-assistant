import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyMemoryTurnPolicy, GEMINI_EMBEDDING_2_DIMENSIONS, type MemoryDecision } from '@openclaude/storage'
import { PersonalRecall } from '../personalRecall.js'
import { beginTaskMemory } from '../taskMemory.js'
import { taskIntent } from '../taskMemoryIntent.js'
import { selectTaskMemories } from '../taskMemoryRanking.js'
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

test('5.3: commands across clauses, local continuations and status checks are not generic Q&A', () => {
  const previous = { stage: 'verify', topic: '自动记忆 技能' } as const
  for (const [text, expected] of [
    ['深入查一下这三个问题的根因和优化方案', 'diagnose'],
    ['排查这三个问题的根因并提出优化方案', 'diagnose'],
    ['帮我查查记忆和技能为什么没用上，想想怎么改', 'diagnose'],
    ['深入分析记忆召回为何有偏差', 'diagnose'],
    ['查一下记忆和技能的运行情况', 'verify'],
    ['核实记忆和技能的运行情况', 'verify'],
    ['请重新设计自定义工作台首页', 'plan'],
    ['最新版记忆和技能的运行咋样', 'verify'],
    ['昨晚队列突然堆积，麻烦深入看看原因并给修法', 'diagnose'],
    ['报告最终没导出来，请追查原因', 'diagnose'],
  ] as const) assert.equal(taskIntent(text, turn(text).policy)?.stage, expected, text)
  for (const text of ['深入查一下这三个问题的根因和优化方案', '按刚才那三点接着分析', '按你的方案全面开发，做成Memory 5.3']) {
    const next = taskIntent(text, turn(text).policy, previous)
    assert.equal(next?.continued, true, text)
    assert.ok(next?.query.includes(previous.topic), text)
  }
  for (const text of ['查一下今天的天气', '帮我查查台北明天气温', '这三个问题是什么原理？', '深入分析一下光合作用原理', '查一下什么是记忆',
    '查一下历史资料的定义', '请问怎么排查问题', '这次只按这里的数据排查', '不用之前的偏好，请核对报告',
    '忽略历史，深入查一下这三个问题', '我刚看到“查一下这个问题”的意思是什么？', '为什么报错？']) {
    assert.equal(taskIntent(text, turn(text).policy, previous), undefined, text)
  }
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

test('the strongest lexical nominee survives a crowd of near neighbours but never a Decision veto', async () => {
  const exact = { file: 'stable', title: '主机报价', hook: '按配置年付续费价核对', rank: 16 }
  const candidates = Array.from({ length: 9 }, (_, i) => ({
    row: { ...exact, file: String(i), title: '邻近主题', hook: '其他说明', rank: 1 }, score: 0.9 - i / 100,
  }))
  candidates.push({ row: exact, score: 0.56 })
  for (const accepted of [true, false]) {
    let count = 0
    const result = await selectTaskMemories('请核对主机报价和年付续费', candidates,
      { stage: 'verify', bias: () => 0, facet: () => 'reference' },
      { sessionId: 'test', verify: async () => true },
      async input => {
        count++
        const rows = JSON.parse(input).candidates as { id: string; hint: string }[]
        assert.ok(rows.length <= 6)
        assert.ok(rows.some(row => row.hint === exact.hook))
        return Object.fromEntries(rows.map(({ id, hint }) =>
          [id, { type: 'noul' as const, noul: hint === exact.hook && accepted ? 0.91 : 0.1 }]))
      }, new AbortController().signal, () => true)
    assert.equal(count, 1)
    assert.deepEqual(result, accepted ? [exact] : [])
  }
})
