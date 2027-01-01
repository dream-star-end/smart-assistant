import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { invalidateMemoryHints } from '../engine/memoryPromptPolicy.js'
import { beginRecallFeedback, clearRecallFeedback } from '../taskRecallFeedback.js'

const owner = { sessionKey: 'dm:a', agentId: 'agent', projectId: 'board', userId: 'uid', allowed: true }
const json = { file: 'result.md', title: '同步结果', hook: '只输出 JSON', rank: 1 }
const table = { file: 'project:summary.md', title: '周报', hook: '使用 Markdown 表格', rank: 2 }
const answer = '|周期|金额|\n|---|---|\n|本周|3 万元|'
const begin = (query = '给我本周汇总', props: Partial<typeof owner> = {}) =>
  beginRecallFeedback({ ...owner, query, ...props })
const done = { answer, rows: [json, table], completed: true, current: true }

afterEach(() => clearRecallFeedback())

test('credit only an observed constraint; explicit next-turn rejection demotes it, not other hints', () => {
  begin().finish(done)
  const revise = begin('我不是说过不要再用表格吗？改成简报')
  assert.equal(revise.bias(json), 0)
  assert.equal(revise.bias(table), -1)
  revise.finish({ ...done, rows: [], answer: '已改好' })
  assert.equal(begin().bias(table), -1)
})

test('format adoption is not satisfaction; silence, incidental mentions and explicit task constraints earn nothing extra', () => {
  begin().finish({ ...done, answer: '这里为你总结 JSON 和 Markdown 表格的不同。' })
  assert.equal(begin('好的').bias(json), 0)
  begin('这次输出 JSON').finish({ ...done, answer: '{"ok":true}' })
  assert.equal(begin().bias(json), 0)
  begin().finish({ ...done, answer: '{"ok":true}' })
  const next = begin('继续')
  assert.equal(next.bias(json), 0.25)
  next.finish({ ...done, rows: [] })
  assert.equal(begin('不要用 JSON').bias(json), 0.25, 'no attribution across intervening turns')
})

test('explicit acceptance is bounded; negated notes and generic rework cannot trigger a penalty', () => {
  const noTable = { ...table, hook: '不要使用 Markdown 表格' }
  begin().finish({ ...done, rows: [table, noTable] })
  const next = begin('就按这个格式')
  assert.equal(next.bias(table), 0.5)
  assert.equal(next.bias(noTable), 0)
  next.finish(done)
  assert.equal(begin('重做一遍').bias(table), 0.5)
})

test('a requested replacement, ambiguous attribution or a one-off exception cannot become a rejection', () => {
  for (const query of ['不要 JSON，改为表格', '这次不要用表格', '翻译：不要用表格']) {
    begin().finish(done)
    assert.equal(begin(query).bias(table), 0.25)
  }
  const same = { ...table, file: 'duplicate.md' }
  begin().finish({ ...done, rows: [table, same] })
  const next = begin('不要表格')
  assert.equal(next.bias(table), 0.25)
  assert.equal(next.bias(same), 0.25)
})

test('a scoped follow-up cannot turn observed formatting into a standing preference', () => {
  for (const query of [
    '不要再用表格，仅此一次', '不要再用表格，只对本轮有效', '不要再用表格，今后还是照旧',
    '不要再用表格，僅此一次', '不要再用表格，就这一次', '不要再用表格，下一次照常',
    '不要再用表格，只是这一次', '不要再用表格，之后照旧', '不要再用表格，仅 此 一 次', '不要再用表格，this time only',
  ]) {
    clearRecallFeedback()
    begin().finish(done)
    const reply = begin(query)
    assert.equal(reply.bias(table), 0.25, query)
    assert.equal(reply.finish({ ...done, rows: [] })?.signal, undefined, query)
    assert.equal(begin().bias(table), 0.25, query)
  }
  clearRecallFeedback()
  begin('帮我做一份周报，限本轮生效').finish(done)
  assert.equal(begin('这个格式很好').bias(table), 0, 'do not learn from an exceptional delivery')
  begin().finish(done)
  assert.equal(begin('不要再用表格，今后都改用清单').bias(table), -1)
})

test('check line counts and monetary units in the deliverable, not in the echoed instructions', () => {
  const units = { ...table, hook: '金额统一用万元' }
  const lines = { ...json, hook: '只写 2 行' }
  begin().finish({ ...done, rows: [units, lines], answer: '金额统一用万元，以下写 2 行' })
  const second = begin()
  assert.equal(second.bias(units), 0)
  assert.equal(second.bias(lines), 0)
  second.finish({ ...done, rows: [units, lines], answer: '收入 13 万元\n支出 4 万元' })
  const correction = begin('不要再用万元')
  assert.equal(correction.bias(units), -1)
  assert.equal(correction.bias(lines), 0.25)
})

test('agent, user, project, session and note version are isolated', () => {
  for (const field of ['sessionKey', 'userId', 'agentId', 'projectId']) {
    begin().finish(done)
    assert.equal(begin('不要表格', { [field]: 'different' }).bias(table), 0)
    clearRecallFeedback()
  }
  begin().finish(done)
  assert.equal(begin().bias({ ...table, hook: '使用纯文本' }), 0)
})

test('a superseded correction can influence that request but must not escape it', () => {
  begin().finish(done)
  const abandoned = begin('不要用表格')
  assert.equal(abandoned.bias(table), -1)
  const latest = begin()
  abandoned.finish(done)
  assert.equal(latest.bias(table), 0.25)
})

test('late, cancelled, disallowed and superseded observations never update rank', () => {
  for (const status of [{ current: false }, { completed: false }, { answer: '' }]) {
    begin().finish({ ...done, ...status })
    assert.equal(begin().bias(table), 0)
  }
  const stale = begin()
  begin('不使用记忆', { allowed: false }).finish(done)
  stale.finish(done)
  assert.equal(begin().bias(table), 0)
  const once = begin()
  once.finish({ ...done, rows: [] })
  once.finish(done)
  assert.equal(begin().bias(table), 0)
  begin().finish(done)
  const scoped = begin()
  invalidateMemoryHints(owner.agentId)
  assert.equal(scoped.bias(table), 0)
  scoped.finish(done)
  assert.equal(begin().bias(table), 0)
})

test('feedback expires and an explicit clear also invalidates in-flight reads', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  begin().finish(done)
  const scoped = begin()
  assert.ok(scoped.bias(table) > 0)
  clearRecallFeedback(owner.agentId)
  assert.equal(scoped.bias(table), 0)
  begin().finish(done)
  now += 24 * 60 * 60_000
  assert.equal(begin().bias(table), 0)
})

test('native table delivery is observable locally, not a Markdown match or a vote for an example', () => {
  const generic = { ...table, hook: '优先用表格' }
  const widget = (body: string) => `\x60\x60\x60ui\n${body}\n\x60\x60\x60`
  const valid = widget('{"type":"table","columns":["地区","金额"],"rows":[["西部",30]]}')
  for (const [query, value] of [
    ['列一个表格', valid],
    ['给我本周汇总', widget('{"type":"table","columns":["地区","金额"],"rows":[]}')],
    ['给我本周汇总', widget('{"type":"table","columns":["地区","金额"],"rows":[["西部"]]}')],
    ['给我本周汇总', widget('{"type":"table","columns":["地区","金额"],"rows":[["西部",30]]')],
    ['给我本周汇总', `示例：\n${valid}`],
  ] as const) {
    const outcome = begin(query).finish({ ...done, rows: [generic], answer: value })
    assert.deepEqual(outcome?.matches, [])
  }
  const outcome = begin().finish({ ...done, rows: [generic, table], answer: valid })
  assert.equal(outcome?.matches.length, 1)
  assert.equal(begin('不要表格').bias(generic), -1)
  assert.equal(begin().bias(table), 0)
})
