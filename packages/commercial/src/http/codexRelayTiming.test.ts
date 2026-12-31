import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { codexRequestTiming, codexResponseTiming, type TimingFields } from './codexRelayTiming.js'
import { codexSampleHint } from '../middleware/codexUsageObservation.js'

async function through(chunks: Buffer[], stream: ReturnType<typeof codexRequestTiming>): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const part of Readable.from(chunks).pipe(stream)) parts.push(part as Buffer)
  return Buffer.concat(parts)
}

test('request hints are bounded labels only, never billing or entitlement evidence', () => {
  const prediction = 'composer_predictions'
  assert.equal(codexSampleHint(undefined), 'absent')
  assert.equal(codexSampleHint('{"thread_source":"thread_sample"}'), 'sample')
  assert.equal(codexSampleHint(JSON.stringify({ thread_source: prediction, turn_trigger: prediction })), 'prediction')
  assert.equal(codexSampleHint(JSON.stringify({ thread_source: prediction })), 'partial')
  assert.equal(codexSampleHint(JSON.stringify({ turn_trigger: prediction })), 'partial')
  assert.equal(codexSampleHint('{"turn_trigger":"PRIVATE"}'), 'other')
  for (const value of ['[]', 'null', '{', ['PRIVATE'], JSON.stringify({ note: 'x'.repeat(8192) })]) {
    assert.equal(codexSampleHint(value), 'invalid')
  }
})

test('usage observation distinguishes null, missing, invalid, zero and exact values without promoting evidence', async () => {
  for (const [metadata, state, amount] of [
    [undefined, 'missing'], [{}, 'missing'], [null, 'null'], [{ amount: null }, 'null'],
    ['PRIVATE', 'invalid'], [{ amount: 'PRIVATE' }, 'invalid'], [{ amount: 0 }, 'invalid'],
    [{ amount: '1e8' }, 'invalid'], [{ amount: '9'.repeat(128) }, 'invalid'],
    [{ amount: '0', unit: 'credits' }, 'zero', '0'], [{ amount: '0.000' }, 'zero', '0.000'],
    [{ amount: '-0.00000000000000000000004' }, 'value', '-0.00000000000000000000004'],
  ] as const) {
    const rows: TimingFields[] = []
    const value = { type: 'response.completed', response: { id: 'INVALID_PRIVATE', usage_metadata: metadata,
      usage: { codex_rollout_budget_units: 0, input_tokens: 5, private: 'PRIVATE' } } }
    const source = Buffer.from('data: ' + JSON.stringify(value) + '\r\n\r\n')
    const result = await through([...source].map(x => Buffer.from([x])),
      codexResponseTiming(r => rows.push(r), undefined, undefined, undefined, false, undefined, true))
    assert.deepEqual(result, source)
    const usage = rows.find(r => r.stage === 'usage')!
    assert.equal(usage.usageAmountState, state)
    assert.equal(usage.usageAmount, amount)
    if (amount === '0') assert.equal(usage.usageAmountUnit, 'credits')
    assert.equal(usage.usageBudgetUnits, 0)
    assert.equal(usage.usageResponseHash, null)
    assert.equal(usage.nativeResponseKey, undefined)
    assert.equal(usage.nativeResponseStatus, undefined)
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/)
  }
})

test('oversized or unterminated events never yield monetary metadata from a tail; tokens are unchanged', async () => {
  for (const [limit, delimiter, state] of [
    [150, '\n\n', 'unobserved_oversize'], [150, '', 'unobserved_oversize'], [4096, '', 'unobserved_partial'],
  ] as const) {
    const rows: TimingFields[] = []
    const source = Buffer.from('data: ' + JSON.stringify({ type: 'response.completed', response: {
      data: 'x'.repeat(1800), usage: { input_tokens: 5 }, usage_metadata: { amount: '12.345678' },
    } }) + delimiter)
    const result = await through([source.subarray(0, 700), source.subarray(700)],
      codexResponseTiming(r => rows.push(r), undefined, undefined, limit, false, undefined, true))
    assert.deepEqual(result, source)
    const usage = rows.find(r => r.stage === 'usage')!
    assert.equal(usage.inputTokens, 5)
    assert.equal(usage.usageAmountState, state)
    assert.equal(usage.usageAmount, undefined)
    assert.doesNotMatch(JSON.stringify(rows), /12\.345678/)
  }
})

test('native terminal needs an exact created/id/type/status match, never a close or an untrusted field', async () => {
  const frame = (type: string, id = 'resp_PRIVATE', status = type) =>
    'data: ' + JSON.stringify({ type: 'response.' + type, response: { id, status } }) + '\r\n\r\n'
  const start = frame('created')
  const end = frame('cancelled')
  for (const [body, expected] of [
    [start + end, 'cancelled'], [start + frame('incomplete'), 'incomplete'], [start + frame('failed'), 'failed'],
    [start + frame('completed'), 'completed'], [end, 'unknown'], [start + start + end, 'unknown'],
    [start + frame('cancelled', 'resp_other'), 'unknown'], [start + frame('failed', 'resp_PRIVATE', 'cancelled'), 'unknown'],
    [start + frame('completed', 'resp_PRIVATE', 'PRIVATE'), 'unknown'], [start + 'data: [DONE]\n\n', null],
  ] as const) {
    const wire = Buffer.from(body)
    const rows: TimingFields[] = []
    const out = await through([...wire].map(b => Buffer.from([b])), codexResponseTiming(e => rows.push(e), () => 1, 0, undefined, true))
    assert.deepEqual(out, wire)
    const terminal = rows.filter(r => r.nativeResponseStatus)
    assert.deepEqual(terminal.map(r => r.nativeResponseStatus), expected === null ? [] : [expected])
    assert.equal(!!terminal[0]?.nativeResponseKey, expected !== null && expected !== 'unknown')
    assert.ok(!JSON.stringify(rows).includes('PRIVATE'))
    assert.ok(!rows.some(r => r.inputTokens === 0))
  }
  const passive: TimingFields[] = []
  await through([Buffer.from(start + end)], codexResponseTiming(e => passive.push(e)))
  assert.deepEqual(passive.map(r => r.stage), ['first_body'])
})

test('absent MIME needs a complete unambiguous SSE lifecycle; truncation cannot prove a stop', async () => {
  const data = (type: string, status: string, id = 'resp_PRIVATE') => 'data: ' +
    JSON.stringify({ type: 'response.' + type, response: { id, status } }) + '\r\n\r\n'
  const start = data('created', 'in_progress')
  const end = data('cancelled', 'cancelled')
  for (const [body, status] of [
    [start + end, 'cancelled'],
    [': heartbeat\r\n\r\nevent: response.created\r\n' + start + data('completed', 'completed'), 'completed'],
    [end, 'unknown'], [start + end.trimEnd(), 'unknown'], [start + start + end, 'unknown'],
    [start + 'event: response.completed\r\n' + end, 'unknown'],
    [start + 'data: {\n\n' + end, 'unknown'], [start + 'data: [DONE]\n\n' + end, 'unknown'],
    [start + 'data: ' + 'x'.repeat(320) + '\n\n' + end, 'unknown'],
    [start + data('failed', 'completed'), 'unknown'], [start + data('failed', 'failed', 'resp_other'), 'unknown'],
    [data('created', 'failed') + end, 'unknown'], ['plain text\n\n' + start + end, 'unknown'],
  ] as const) {
    const wire = Buffer.from(body)
    const rows: TimingFields[] = []
    assert.deepEqual(await through([...wire].map(b => Buffer.from([b])),
      codexResponseTiming(e => rows.push(e), () => 1, 0, 256, 'framed')), wire)
    const proof = rows.filter(r => r.nativeResponseStatus)
    assert.deepEqual(proof.map(p => p.nativeResponseStatus), [status])
    assert.equal(proof[0].nativeStreamSource, 'framed')
    assert.equal(!!proof[0].nativeResponseKey, status !== 'unknown')
    assert.ok(!JSON.stringify(rows).includes('PRIVATE'))
  }
})

test('request context observation preserves bytes and logs only fixed numeric summaries', async () => {
  const source = Buffer.from(JSON.stringify({ instructions: 'PRIVATE_SYSTEM', service_tier: 'ultrafast', tools: [{ name: 'PRIVATE_TOOL' }],
    input: [{ role: 'developer', content: 'PRIVATE_SKILL' }, { role: 'user', content: 'PRIVATE_USER' }] }))
  const events: TimingFields[] = []
  const result = await through([source.subarray(0, 7), source.subarray(7)], codexRequestTiming(e => events.push(e)))
  assert.deepEqual(result, source)
  assert.equal(events.length, 1)
  assert.equal(events[0].stage, 'request_context')
  assert.equal(events[0].bodyBytes, source.length)
  const work = events[0].tapWorkMs
  assert.ok(typeof work === 'number' && Number.isFinite(work) && work >= 0)
  assert.equal(events[0].toolCount, 1)
  assert.equal(events[0].requestedServiceTier, 'ultrafast')
  assert.ok(Number(events[0].developerTokensEstimate) > 0)
  assert.ok(Number(events[0].userTokensEstimate) > 0)
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/)
})

test('oversize request and malformed JSON never truncate transport or expose content', async () => {
  for (const source of [Buffer.from('NOT_JSON_PRIVATE'), Buffer.alloc(120, 120)]) {
    const events: TimingFields[] = []
    const result = await through([source], codexRequestTiming(e => events.push(e), () => 42, 0, 32))
    assert.deepEqual(result, source)
    assert.equal(events[0].stage, source.length > 32 ? 'request_context_skipped' : 'request_context_unavailable')
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|xxxxx/)
  }
})

test('SSE split at every byte preserves UTF8/CRLF and separates body, reasoning, text, usage', async () => {
  const event = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`
  const source = Buffer.from(`: keepalive\r\n\r\n${event({type:'response.created'})}${event({type:'response.output_text.delta',delta:'  '})}${event({type:'response.reasoning_summary_text.delta',delta:'PRIVATE_THINKING'})}${event({type:'response.output_text.delta',delta:'你好PRIVATE_TEXT'})}${event({type:'response.output_text.delta',delta:'more'})}${event({type:'response.completed',response:{service_tier:'ultrafast',usage:{input_tokens:17000,output_tokens:22,
      input_tokens_details:{cached_tokens:15000}, output_tokens_details:{reasoning_tokens:12},
      secret:'PRIVATE_USAGE',attribution:{request_fields:{instructions:{input_tokens:9000}}}}}})}`)
  const events: TimingFields[] = []
  let clock = 0
  const result = await through([...source].map(x => Buffer.from([x])),
    codexResponseTiming(e => events.push(e), () => ++clock, 0))
  assert.deepEqual(result, source)
  assert.deepEqual(events.map(e => e.stage), ['first_body','first_reasoning_delta','first_text_delta','usage'])
  assert.ok(Number(events[0].elapsedMs) < Number(events[1].elapsedMs))
  assert.ok(Number(events[1].elapsedMs) < Number(events[2].elapsedMs))
  assert.equal(events[3].inputTokens, 17000)
  assert.equal(events[3].cachedInputTokens, 15000)
  assert.equal(events[3].instructionsTokens, 9000)
  assert.equal(events[3].responseServiceTier, 'ultrafast')
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/)
})

test('oversize SSE event skips observation, resumes next event, and leaves stream unchanged', async () => {
  const source = Buffer.from(`data: ${'x'.repeat(150)}\n\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n`)
  const events: TimingFields[] = []
  const result = await through([source.subarray(0,90),source.subarray(90)],
    codexResponseTiming(e => events.push(e), () => 1, 0, 80))
  assert.deepEqual(result, source)
  assert.deepEqual(events.map(e => e.stage), ['first_body','sse_observation_skipped','first_text_delta'])
})

test('observer failure cannot fail a successful model stream', async () => {
  const source = Buffer.from('data: {"type":"response.output_text.delta","delta":"ok"}\n\n')
  assert.deepEqual(await through([source], codexResponseTiming(() => { throw new Error('logger unavailable') })), source)
})

test('allowlisted service_tier observation strips non-allowlisted strings without altering bytes', async () => {
  const source = Buffer.from(JSON.stringify({ service_tier: 'PRIVATE_TIER_LEAK', input: [] }))
  const events: TimingFields[] = []
  assert.deepEqual(await through([source], codexRequestTiming(e => events.push(e))), source)
  assert.equal(events[0].requestedServiceTier, null)
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/)

  const sse = Buffer.from('data: {"type":"response.completed","response":{"service_tier":"PRIVATE_RESP","usage":{"input_tokens":1,"output_tokens":1}}}\n\n')
  const respEvents: TimingFields[] = []
  assert.deepEqual(await through([sse], codexResponseTiming(e => respEvents.push(e))), sse)
  const usageEv = respEvents.find(e => e.stage === 'usage')
  assert.equal(usageEv?.responseServiceTier, null)
  assert.doesNotMatch(JSON.stringify(respEvents), /PRIVATE/)
})

test('oversize response.completed still extracts trailing deeply-nested usage without altering bytes', async () => {
  const payload = JSON.stringify({
    type: 'response.completed',
    response: {
      model: 'gpt-6.3-astra',
      service_tier: 'priority',
      output: [{ type: 'message', text: 'A'.repeat(240) }],
      usage: {
        input_tokens: 500,
        input_tokens_details: { cached_tokens: 100 },
        output_tokens: 80,
        output_tokens_details: { reasoning_tokens: 30 },
        attribution: { request_fields: { instructions: { input_tokens: 400 } } },
      },
    },
  })
  const source = Buffer.from(`data: ${payload}\n\n`)
  const events: TimingFields[] = []
  const result = await through([source.subarray(0, 120), source.subarray(120)],
    codexResponseTiming(e => events.push(e), () => 1, 0, 100))
  assert.deepEqual(result, source)
  const usageEv = events.find(e => e.stage === 'usage')
  assert.ok(usageEv, 'expected trailing usage extracted from oversize response.completed')
  assert.equal(usageEv.inputTokens, 500)
  assert.equal(usageEv.cachedInputTokens, 100)
  assert.equal(usageEv.outputTokens, 80)
  assert.equal(usageEv.reasoningTokens, 30)
  assert.equal(usageEv.responseModel, 'gpt-6.3-astra')
  assert.equal(usageEv.responseServiceTier, 'priority')
})

test('fragmented SSE data only measures the completed prefix a bounded number of times', async t => {
  const value = { type: 'response.output_text.delta', delta: '中🙂x'.repeat(480) }
  const source = Buffer.from(`data: ${JSON.stringify(value)}\r\n\r\n`)
  const chunks: Buffer[] = []
  for (let i = 0; i < source.length; i += 31) chunks.push(source.subarray(i, i + 31))
  const events: TimingFields[] = []
  const measure = t.mock.method(Buffer, 'byteLength')
  const output = await through(chunks, codexResponseTiming(e => events.push(e)))
  const rescans = measure.mock.calls.filter(({ arguments: [text] }) =>
    typeof text === 'string' && text.startsWith('data:') && text.length > 31,
  ).length
  measure.mock.restore()
  assert.deepEqual(output, source)
  assert.deepEqual(events.map(e => e.stage), ['first_body', 'first_text_delta'])
  assert.ok(rescans <= 4, `measured a growing prefix ${rescans} times`)
})

test('fragmented SSE preserves byte overflow, partial forwarding and the terminal budget fence', async () => {
  const line = Buffer.from(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '中🙂'.repeat(18) })}`)
  const terminal = Buffer.from('data: {"type":"response.completed","response":{"usage":{"input_tokens":15}}}\n\n')
  for (const limit of [line.length, line.length - 1]) {
    const parts: Buffer[] = []
    const events: TimingFields[] = []
    let pending = false
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const tap = codexResponseTiming(e => {
      events.push(e)
      if (e.stage === 'usage') pending = true
    }, () => 1, 0, limit, false, flushing => !flushing && pending ? wait : undefined)
    tap.on('data', (part: Buffer) => parts.push(part))
    const done = new Promise<void>((resolve, reject) => {
      tap.once('end', resolve)
      tap.once('error', reject)
    })
    for (const byte of line) tap.write(Buffer.from([byte]))
    assert.deepEqual(Buffer.concat(parts), line)
    assert.equal(events.some(e => e.stage === 'sse_observation_skipped'), limit < line.length)
    tap.write(Buffer.from('\r\n\r\n'))
    assert.equal(events.some(e => e.stage === 'first_text_delta'), limit === line.length)
    tap.end(terminal)
    assert.equal(pending, true)
    const leading = Buffer.concat([line, Buffer.from('\r\n\r\n')])
    assert.deepEqual(Buffer.concat(parts), leading)
    release()
    await done
    assert.deepEqual(Buffer.concat(parts), Buffer.concat([leading, terminal]))
  }
})

test('personal fetch milestones survive fragmentation, are not deltas and never expose arbitrary labels', async () => {
  for (const personal of [false, true]) {
    for (const kind of ['reasoning', 'message', 'function_call', 'PRIVATE_ITEM']) {
      const rows: TimingFields[] = []
      const request = Buffer.from(JSON.stringify({ reasoning: { effort: kind === 'reasoning' ? 'ultra' : 'PRIVATE_EFFORT' } }))
      const tap = codexRequestTiming(row => rows.push(row), () => 2, 1, undefined, undefined, personal)
      assert.deepEqual(await through([request], tap), request)
      assert.equal(rows[0].requestEffort, personal ? kind === 'reasoning' ? 'ultra' : null : undefined)
      assert.equal(rows[0].elapsedMs, 1)
      let tick = 10
      const wire = Buffer.from([
        { type: 'response.created', response: { status: 'in_progress' } },
        { type: 'response.output_item.added', item: { type: kind } },
        { type: 'response.output_item.added', item: { type: 'message' } },
        { type: 'response.output_text.delta', delta: 'PRIVATE_TEXT' },
        { type: 'response.completed', response: { usage: { input_tokens: 3 } } },
      ].map(ev => `data: ${JSON.stringify(ev)}\r\n\r\n`).join(''))
      assert.deepEqual(await through([...wire].map(b => Buffer.from([b])),
        codexResponseTiming(row => rows.push(row), () => ++tick, 10, undefined, false, undefined, personal)), wire)
      assert.deepEqual(rows.map(row => row.stage), ['request_context', 'first_body', 'first_text_delta', 'usage'])
      for (const row of rows.slice(2)) {
        assert.equal(row.createdMs, personal ? 2 : undefined)
        assert.equal(row.firstItemMs, personal ? 3 : undefined)
        assert.equal(row.firstItemKind, personal ? kind === 'PRIVATE_ITEM' ? 'other' : kind : undefined)
      }
      assert.equal(rows[2].elapsedMs, personal ? 4 : 2)
      assert.equal(rows[3].inputTokens, 3)
      assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/)
    }
  }
})
