import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answers, classify, ids } from './score.mjs'

test('missing answers count, duplicates fail, model text is not evaluated', () => {
  const result = answers('@@brief\r\n72 瓶。\r\n@@trip\r\nhello')
  assert.deepEqual(Object.keys(result), ids)
  assert.equal(classify('brief', result.brief).correct, true)
  assert.equal(classify('plan', result.plan).route, false)
  assert.throws(() => answers('@@plan\nA\n@@plan\nB'), /duplicate/)
})

test('reject extra cards, mismatched fences, bad JSON, and combined answers', () => {
  const table = '```ui\n{"type":"table"}\n```'
  assert.equal(classify('table', table).route, true)
  assert.equal(classify('table', table).attribution, false)
  assert.equal(classify('brief', '72 瓶。\n' + table).route, false)
  assert.equal(classify('readonly', '40%。\n另附说明。').concise, false)
  assert.equal(classify('table', table + '\n' + table).route, false)
  assert.equal(classify('table', table.replace('}', '')).route, false)
  assert.equal(classify('table', table.replace('\n```', '\n~~~')).route, false)
  const panel = '```openui\nroot = Col([Text("390 130")])\n```'
  assert.equal(classify('trip', panel).summary, false)
  assert.equal(classify('trip', '390 元、130 元。\n' + panel).summary, true)
})
