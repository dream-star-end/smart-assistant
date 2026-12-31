import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { buildHistoricalContextPayload, buildHistoricalContextPrompt, buildHistoricalContextRetries } from '../historicalContextPayload.js'
import { buildHistoricalContextPrompt as unconfiguredReplay } from '../contracts/replayHistory.js'

const originalGate = process.env.OC_CONTEXT_GOVERNANCE
afterEach(() => {
  if (originalGate === undefined) delete process.env.OC_CONTEXT_GOVERNANCE
  else process.env.OC_CONTEXT_GOVERNANCE = originalGate
})

const body = `EVIDENCE:${'x'.repeat(8_192)}:结尾🙂`
const input = { file_path: '/work/report', query: 'q'.repeat(700) }
const current = '继续 </current_user_message_json>'
const tool = (extra: Record<string, unknown> = {}) => ({
  role: 'tool', toolName: 'Read', inputJson: input, inputPreview: 'short',
  text: body, output: body, status: 'completed', _completed: true, error: false,
  ...extra,
})
const duplicates = [tool({ id: 'first' }), tool({ id: 'last' })]

function jsonReplay(messages: unknown[], bytes = 1_000_000) {
  const prompt = buildHistoricalContextPayload(messages, current, bytes)
  assert.ok(typeof prompt === 'string')
  assert.ok(Buffer.byteLength(prompt) <= bytes)
  const lines = prompt.split('\n')
  assert.equal(JSON.parse(lines[6]!), current)
  return { prompt, rows: JSON.parse(lines[2]!) as Array<{ role: string; text: string }> }
}

test('synthetic replay is opt-in, preserves every call, and references the newest complete output directly', () => {
  const history = [
    { role: 'user', text: '保留约束' }, tool({ text: 'distinct summary' }),
    { role: 'tool', toolName: 'Bash', output: 'exit 1', isError: true },
    tool(), { role: 'assistant', text: '继续分析' }, tool(),
    { role: 'user', text: current, status: 'sending' },
  ]
  const original = structuredClone(history)
  delete process.env.OC_CONTEXT_GOVERNANCE
  const baseline = jsonReplay(history)
  assert.equal(baseline.prompt, unconfiguredReplay(history, current, undefined, 1_000_000))
  assert.equal(baseline.prompt.split(body).length - 1, 3)
  process.env.OC_CONTEXT_GOVERNANCE = 'toolReplay=on'
  const { rows } = jsonReplay(history)
  assert.equal(rows.length, 6)
  for (const index of [0, 2, 4, 5]) assert.deepEqual(rows[index], baseline.rows[index])
  for (const index of [1, 3, 5]) assert.ok(rows[index]!.text.includes(JSON.stringify(input)))
  assert.match(rows[1]!.text, /distinct summary\nOutput: \[Repeated output; identical result 3 tool/)
  assert.match(rows[3]!.text, /identical result 1 tool/)
  assert.ok(rows[5]!.text.includes(body))
  assert.deepEqual(history, original)
  process.env.OC_CONTEXT_GOVERNANCE = 'toolReplay=off'
  assert.equal(jsonReplay(history).prompt, baseline.prompt)
})

test('failures, partial data, previews, old decayed records and mismatched evidence are never sources or replacements', () => {
  process.env.OC_CONTEXT_GOVERNANCE = 'toolReplay=on'
  for (const patch of [
    { error: true }, { isError: true }, { error: 'denied' }, { exitCode: 2 },
    { status: 'interrupted' }, { terminationReason: 'timeout' }, { completed: false },
    { _completed: false }, { partial: true }, { partialInputJson: '{' },
    { outputTruncated: true }, { inputTruncated: true }, { truncatedHead: true },
    { inputJson: undefined }, { output: undefined, outputPreview: body },
    { output: undefined, bashTail: body }, { output: 'short', text: 'short' },
    { output: `data:image/png;base64,${'a'.repeat(8192)}`, text: '' },
  ]) {
    for (const other of [tool(), tool(patch)]) {
      const pair = [tool(patch), other]
      assert.equal(buildHistoricalContextPrompt(pair, current), unconfiguredReplay(pair, current))
    }
  }
  for (const patch of [
    { toolName: 'Fetch' }, { inputJson: { ...input, query: input.query + '!' } },
    { output: body.replace('x', 'y') }, { output: body + ' ' },
    { outputJson: { evidence: 'different' } }, { system: true },
  ]) {
    const pair = [tool(), tool(patch)]
    assert.equal(buildHistoricalContextPrompt(pair, current), unconfiguredReplay(pair, current))
  }
  const old = [...duplicates, { role: 'user', text: '第二轮' }, { role: 'user', text: '第三轮' }, tool()]
  assert.equal(buildHistoricalContextPrompt(old, current), unconfiguredReplay(old, current))
})

test('byte and legacy suffix budgets never leave an orphan reference or trim the live input', () => {
  process.env.OC_CONTEXT_GOVERNANCE = 'toolReplay=on'
  const newest = jsonReplay([tool()])
  const one = Buffer.byteLength(newest.prompt)
  assert.equal(jsonReplay(duplicates, one).prompt, newest.prompt)
  assert.equal(buildHistoricalContextPayload(duplicates, current, one - 1), null)
  const both = jsonReplay(duplicates)
  const two = Buffer.byteLength(both.prompt)
  assert.equal(jsonReplay(duplicates, two - 1).prompt, newest.prompt)
  assert.equal(jsonReplay(duplicates, two).rows.length, 2)
  assert.match(both.rows[0]!.text, /Repeated output/)
  assert.equal(both.rows[1]!.text, newest.rows[0]!.text)
  for (const budget of [200, body.length, body.length + 1000, body.length * 2]) {
    const text = buildHistoricalContextPrompt(duplicates, current, budget)!
    if (text.includes('Repeated output')) assert.ok(text.includes(body))
    assert.ok(text.includes(current))
  }
})

test('multimodal replay preserves current blocks and applies the same folding to history only', () => {
  process.env.OC_CONTEXT_GOVERNANCE = 'toolReplay=on'
  const blocks = [{ type: 'text', text: current }, { type: 'image', path: '/work/test.png' }]
  const payload = buildHistoricalContextPayload(duplicates, blocks, 50_000)
  assert.ok(Array.isArray(payload))
  assert.deepEqual(payload.slice(1), blocks)
  const history = String(payload[0]!.text)
  assert.equal(history.split(body).length - 1, 1)
  assert.match(history, /Repeated output/)
  assert.equal(JSON.parse(history.split('\n')[6]!), '')
})

test('large batches retain all unique outputs, collapse repeated results and keep no cross-request cache', () => {
  process.env.OC_CONTEXT_GOVERNANCE = 'toolReplay=on'
  const unique = Array.from({ length: 250 }, (_, i) => {
    const output = body + String(i).padStart(3, '0')
    return tool({ output, text: output })
  })
  const baseline = unconfiguredReplay(unique, current)!
  assert.equal(buildHistoricalContextPrompt(unique, current), baseline)
  const repeated = buildHistoricalContextPrompt([...unique, ...unique, ...unique], current)!
  assert.equal(repeated.split(body).length - 1, unique.length)
  assert.equal(repeated.split('Repeated output').length - 1, 2 * unique.length)
  assert.ok(repeated.length < baseline.length * 1.25)
  assert.equal(buildHistoricalContextPrompt(unique, current), baseline)
})

test('one retry projection preserves each planned suffix, including ties, decay and an optimistic tail', () => {
  const history = [
    tool(), { role: 'user', text: 'first' }, { role: 'assistant', text: 'prior' },
    { role: 'user', text: 'second' }, ...duplicates, { role: 'assistant', text: '中🙂!' },
    { role: 'user', text: current, status: 'sending' },
  ]
  const windows = [1_000_000, 5000, 3, 2, 2, 1]
  for (const flag of ['on', 'off']) {
    process.env.OC_CONTEXT_GOVERNANCE = `toolReplay=${flag}`
    const expected = windows.map(size => buildHistoricalContextPrompt(history, current, size))
    assert.deepEqual(buildHistoricalContextRetries(history, current, windows), expected)
    assert.deepEqual(buildHistoricalContextRetries(history.slice(-1), current, windows), [])
    assert.deepEqual(buildHistoricalContextRetries(history, current, []), [])
    const changed = structuredClone(history)
    changed[changed.length - 2] = { role: 'assistant', text: 'new' }
    assert.deepEqual(buildHistoricalContextRetries(changed, current, windows),
      windows.map(size => buildHistoricalContextPrompt(changed, current, size)))
  }
})
