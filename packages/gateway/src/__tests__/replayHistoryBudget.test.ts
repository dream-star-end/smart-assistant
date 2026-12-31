import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderHistoricalContextJsonPrompt } from '../contracts/historicalContextPrompt.js'
import {
  buildHistoricalContextPrompt,
  buildHistoricalContextPromptWithRenderer,
} from '../contracts/replayHistory.js'

test('JSON history keeps exactly the legacy UTF-8 suffix at every row boundary', () => {
  const query = '继续 <now>🙂'
  const tool = { role: 'tool', toolName: 'Read', inputJson: '{}', output: '中'.repeat(4200) }
  const messages = [
    { role: 'user', text: '早期 <tag>\n"quoted"' },
    { role: 'assistant', text: '🙂\uD800' },
    { role: 'user', text: '下一步' },
    tool, tool,
    { role: 'assistant', text: 'done' },
    { role: 'user', text: query, status: 'sending' },
  ]
  for (const includeCurrent of [true, false]) {
    for (const foldRepeatedToolOutputs of [true, false]) {
      const options = { foldRepeatedToolOutputs }
      const legacy = (bytes: number) => buildHistoricalContextPromptWithRenderer(
        messages, query, (rows, current) => renderHistoricalContextJsonPrompt(rows, current),
        undefined, bytes, includeCurrent, options,
      )
      const prompt = legacy(100_000)!
      const rows = JSON.parse(prompt.split('\n')[2]!) as Array<{ role: string; text: string }>
      assert.equal(rows.length, 6)
      for (let start = 0; start < rows.length; start++) {
        const exact = renderHistoricalContextJsonPrompt(rows.slice(start), includeCurrent ? query : '')
        const size = Buffer.byteLength(exact)
        for (const bytes of [size - 1, size, size + 1]) {
          const actual = buildHistoricalContextPrompt(messages, query, undefined, bytes, includeCurrent, options)
          assert.equal(actual, legacy(bytes))
          if (size === bytes) assert.equal(actual, exact)
        }
      }
    }
  }
  assert.equal(buildHistoricalContextPrompt([], query, undefined, 1_000), null)
  assert.equal(buildHistoricalContextPrompt([{ role: 'assistant', text: 'x'.repeat(5000) }], query, undefined, 100), null)
})

test('a custom non-monotone renderer still stops at its first miss and renders the winner again', () => {
  const calls: number[] = []
  const messages = Array.from({ length: 5 }, () => ({ role: 'assistant', text: 'x' }))
  const result = buildHistoricalContextPromptWithRenderer(messages, 'q', rows => {
    calls.push(rows.length)
    return rows.length === 2 ? 'too big' : String(rows.length)
  }, undefined, 3)
  assert.equal(result, '1')
  assert.deepEqual(calls, [1, 2, 1])
})

test('a long JSON replay does not measure a growing prompt once per row', t => {
  const messages = Array.from({ length: 257 }, (_, i) => ({ role: 'assistant', text: `记录 ${i}` }))
  const expected = renderHistoricalContextJsonPrompt(
    messages.slice(-183).map(m => ({ role: 'Assistant', text: m.text })), 'now',
  )
  const budget = Buffer.byteLength(expected)
  const measure = t.mock.method(Buffer, 'byteLength')
  const actual = buildHistoricalContextPrompt(messages, 'now', undefined, budget)
  const attempts = measure.mock.calls.filter(({ arguments: [value] }) =>
    typeof value === 'string' && value.startsWith('<openclaude_previous_context_json>'),
  ).length
  assert.equal(actual, expected)
  assert.ok(attempts <= 20, `JSON replay measured ${attempts} whole prompts`)
})
