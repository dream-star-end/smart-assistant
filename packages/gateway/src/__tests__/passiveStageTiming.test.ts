import { markFirstDisplayable, startTurnTiming } from '../engine/turnTiming.js'
import { dispatchTimingFields } from '../contracts/engineStageTiming.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PassiveStageTiming } from '../contracts/engineStageTiming.js'

test('late events retain captured process identity and emit each stage once', () => {
  const identity = { engine: 'ccb', traceId: 'old', generation: 1 }
  const events: unknown[] = []
  let now = 100
  const timer = new PassiveStageTiming(identity, event => events.push(event), () => now)
  identity.traceId = 'new'; identity.generation = 2
  now = 105; timer.once('first_stdout'); timer.once('first_stdout')
  assert.deepEqual(events, [{ engine: 'ccb', traceId: 'old', generation: 1, stage: 'first_stdout', elapsedMs: 5 }])
})

test('a telemetry sink failure never changes the engine control flow', () => {
  const timer = new PassiveStageTiming({ engine: 'grok' }, () => { throw new Error('sink failure') })
  assert.doesNotThrow(() => timer.once('spawned'))
})

test('a retried process has its own generation/timer with the same frozen turn identity', () => {
  const events: unknown[] = []
  let now = 100
  const parent = new PassiveStageTiming({ engine: 'grok', traceId: 'turn', generation: 1 },
    event => events.push(event), () => now)
  now = 200
  const retry = parent.fork(2)
  now = 205; retry.once('spawned')
  now = 210; parent.once('first_text')
  assert.deepEqual(events, [
    { engine: 'grok', traceId: 'turn', generation: 2, stage: 'spawned', elapsedMs: 5 },
    { engine: 'grok', traceId: 'turn', generation: 1, stage: 'first_text', elapsedMs: 110 },
  ])
})

test('stage events isolate dispatch attempts, local retries and fallback, without prompt or routing fields', () => {
  const events: Array<{ stage: string; generation?: number; attemptNo?: number; engineAttempt?: number }> = []
  const timingDispatch = { dispatchId: 'd1', attemptNo: 2, userId: 'sensitive', clientMessageId: 'sensitive' }
  const params = { timingDispatch, traceId: 't', engineAttempt: 3, input: 'sensitive' }
  const clock = startTurnTiming('antigravity', params, 'model', 's', row => events.push(row))
  timingDispatch.attemptNo++
  const retry = clock.fork(2)
  markFirstDisplayable(clock, { kind: 'block', block: { kind: 'thinking', text: '' } })
  markFirstDisplayable(clock, { kind: 'final' })
  assert.equal(events.length, 0)
  markFirstDisplayable(retry, { kind: 'block', block: { kind: 'thinking', text: 'sensitive' } })
  markFirstDisplayable(retry, { kind: 'block', block: { kind: 'text', text: 'second' } })
  clock.once('first_stdout')
  assert.deepEqual(events.map(e => [e.stage, e.generation, e.attemptNo, e.engineAttempt]), [
    ['first_displayable', 2, 2, 3], ['first_stdout', 1, 2, 3],
  ])
  assert.doesNotMatch(JSON.stringify(events), /sensitive/)
  assert.deepEqual(dispatchTimingFields({ dispatchId: 'd1', attemptNo: 0 }), {})
  assert.deepEqual(dispatchTimingFields(), {})
})
