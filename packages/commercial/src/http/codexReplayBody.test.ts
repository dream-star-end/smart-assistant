import assert from 'node:assert/strict'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import test from 'node:test'
import { createCodexReplayBody } from './codexReplayBody.js'

function tap(headers: IncomingHttpHeaders = {}, state: Partial<IncomingMessage> = {}) {
  return createCodexReplayBody({ headers, complete: true, ...state } as IncomingMessage)
}

function replay(wire: Buffer, body = tap()) {
  try {
    body.capture(wire)
    body.finish()
    return body.take()
  } finally { body.dispose() }
}

const simple = Buffer.from(' { "input": "你好" }\n')
const message = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }
const call = { type: 'function_call', call_id: 'a', name: 'check', arguments: '{}' }
const output = { type: 'function_call_output', call_id: 'a', output: 'ok' }

test('one complete snapshot, split inside UTF-8, independent of the forwarded chunk buffers', () => {
  const body = tap({ 'content-length': String(simple.length), 'content-encoding': 'identity' })
  const wire = Buffer.from(simple)
  for (let i = 0; i < wire.length; i++) body.capture(wire.subarray(i, i + 1))
  assert.deepEqual(wire, simple)
  wire.fill(0)
  body.finish()
  assert.deepEqual(body.take(), simple)
  assert.equal(body.take(), null)
  body.dispose()
})

test('a full inline Codex tool history, including reasoning and image output, replays byte-for-byte', () => {
  const wire = Buffer.from(JSON.stringify({
    tools: [{ type: 'function', parameters: { properties: { file_id: { type: 'string' } } } }],
    input: [
      message, { type: 'reasoning', id: 'rs_1', encrypted_content: 'inline', summary: [] },
      call, { type: 'custom_tool_call', call_id: 'b', name: 'patch', input: 'inline' },
      { type: 'custom_tool_call_output', call_id: 'b', output: 'ok' },
      { ...output, output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    ],
  }))
  assert.deepEqual(replay(wire), wire)
})

test('reject account-scoped dependencies, unknown references and unpaired tool results', () => {
  for (const extra of [
    { previous_response_id: 'resp_1' }, { conversation: { id: 'conv_1' } }, { prompt: { id: 'pmpt_1' } },
    { tools: [{ type: 'code_interpreter', container: 'cntr_1' }] },
    { tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] },
    { input: [{ type: 'item_reference', id: 'msg_1' }] },
    { input: [{ type: 'reasoning', id: 'rs_1', summary: [], content: [] }] },
    { input: [{ ...message, id: 'msg_1', content: [] }] },
    { input: [{ type: 'function_call', id: 'fc_1', call_id: 'a' }, output] },
    { input: [call, { type: 'function_call_output', id: 'out_1', call_id: 'a' }] },
    { input: [{ ...message, content: [{ type: 'input_file', file_id: 'file_1' }] }] },
    { input: [call, { ...output, output: [{ type: 'input_image', file_id: 'file_1' }] }] },
    { input: [message, { type: 'unknown', id: 'unknown' }] },
    { input: [output] }, { input: [call] }, { input: [output, call] }, { input: [call, output, output] },
    { input: [call, { ...output, call_id: 'b' }] }, { input: [call, { ...output, type: 'custom_tool_call_output' }] },
    { input: [] }, { input: '  ' },
  ]) assert.equal(replay(Buffer.from(JSON.stringify({ input: 'hello', ...extra }))), null)
})

test('incomplete, aborted, encoded or malformed requests are never replayed', () => {
  const early = tap()
  early.capture(simple)
  assert.equal(early.take(), null)
  early.finish()
  assert.equal(early.take(), null)
  const cancelled = tap()
  cancelled.dispose()
  assert.equal(replay(simple, cancelled), null)
  assert.equal(replay(simple, tap({}, { complete: false })), null)
  assert.equal(replay(simple, tap({}, { aborted: true })), null)
  assert.equal(replay(simple, tap({ 'content-encoding': 'zstd' })), null)
  for (const n of [simple.length + 1, simple.length - 1]) {
    assert.equal(replay(simple, tap({ 'content-length': String(n) })), null)
  }
  assert.equal(replay(Buffer.from('{"input":"oops"')), null)
  const invalid = Buffer.from(simple)
  invalid[invalid.indexOf('你')] = 0xff
  assert.equal(replay(invalid), null)
})

test('over-budget snapshots are dropped, do not truncate transport, and release reservations exactly once', () => {
  const block = Buffer.alloc(8 * 1024 * 1024, 32)
  const oversized = tap()
  oversized.capture(simple)
  oversized.capture(block)
  oversized.finish()
  assert.equal(oversized.take(), null)
  assert.equal(block[0], 32)
  const active = Array.from({ length: 8 }, () => tap())
  try {
    for (const body of active) body.capture(block)
    assert.equal(replay(simple), null)
    active[0].dispose()
    active[0].dispose()
    assert.deepEqual(replay(simple), simple)
    const replacement = tap()
    replacement.capture(block)
    assert.equal(replay(simple), null)
    replacement.dispose()
  } finally {
    for (const body of active) body.dispose()
  }
  assert.deepEqual(replay(simple), simple)
})
