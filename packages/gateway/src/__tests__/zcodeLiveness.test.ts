import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EngineEvent } from '../engine/engineEvents.js'
import { pickIdleTimeoutMs } from '../engine/engineIdleTimeouts.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { ZcodeAdapter } from '../engine/zcodeAdapter.js'
import { createTurnLivenessWatchdog, TurnIdleTimeoutError } from '../session/submitLifecycle.js'
import type { AgentSession } from '../sessionTypes.js'

const START = Date.UTC(2026, 11, 27)
const SESSION = 'sess_liveness'

function harness() {
  const runner = new ZcodeAdapter({
    model: 'zcode-experimental', agentId: 'main', sessionKey: 'agent:main:webchat:dm:zcode-live',
  } as EngineCreateOpts)
  // Only replace the child process. Use the real turn, session filter,
  // hook bookkeeping, relay, event stream and both activity signals.
  const host = runner as any
  host.spawnTurn = async () => {}
  const events: EngineEvent[] = []
  const pulses: number[] = []
  runner.on('activity', () => pulses.push(Date.now() - START))
  const submit = () => runner.submitTurn({
    input: 'fixture', sessionTotals: { totalCostUSD: 0, turns: 0 },
    toolUseIdToName: new Map(), onEvent: (event) => events.push(event),
  })
  const run = submit()
  const ctx = host.active
  const bind = () => host.bindZcodeSession(ctx, SESSION)
  const hook = (hookEventName: string, toolCallId = 'read-1', sessionId = SESSION) =>
    host.acceptHookRecord(ctx, {
      sessionId, hookEventName, toolCallId, toolName: 'Read',
      toolInput: {}, toolResponse: 'ok', error: 'error', timestamp: new Date().toISOString(),
    })
  const relay = (seq: number, text: string) => host.acceptRelayDelta(ctx, { seq, kind: 'thinking', text })
  return { runner, events, pulses, submit, run, bind, hook, relay }
}

test('OCV5-1648: a real ZCode tool completion at 900s survives the 915s watchdog; replay cannot keep it alive', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const h = harness()
  h.bind()
  const logicalTurnAbort = new AbortController()
  const session = { runner: h.runner, model: h.runner.model, providerTag: 'zcode' } as unknown as AgentSession
  const watchdog = createTurnLivenessWatchdog({ session, logicalTurnAbort, pickIdleTimeoutMs })
  t.after(() => { watchdog.stop(); h.run.end() })
  const timeout = assert.rejects(watchdog.promise, TurnIdleTimeoutError)
  t.mock.timers.tick(850_000)
  h.hook('PreToolUse')
  t.mock.timers.tick(50_000)
  h.hook('PostToolUse')
  t.mock.timers.tick(15_000)
  assert.equal(h.runner.pendingToolCalls, 0)
  assert.equal(h.events.filter(e => e.kind === 'tool_result_detected').length, 1)
  assert.equal(logicalTurnAbort.signal.aborted, false)
  t.mock.timers.tick(870_000)
  h.hook('PreToolUse')
  h.hook('PostToolUse')
  h.hook('PostToolUseFailure')
  h.hook('PreToolUse', 'other', 'sess_child')
  assert.deepEqual(h.pulses, [850_000, 900_000])
  assert.equal(h.runner.lastActivityAt, START + 900_000)
  t.mock.timers.tick(30_000)
  assert.equal(logicalTurnAbort.signal.aborted, true)
  await timeout
})

test('ZCode: only a bound post-only failure counts, once; late hooks cannot extend a successor', t => {
  t.mock.timers.enable({ apis: ['Date'], now: START })
  const h = harness()
  h.hook('PreToolUse', 'other', 'sess_other')
  h.hook('PostToolUseFailure')
  assert.deepEqual(h.pulses, [])
  t.mock.timers.tick(100)
  h.bind()
  assert.deepEqual(h.pulses, [100])
  assert.equal(h.events.filter(e => e.kind === 'tool_result_detected' && e.result.isError).length, 1)
  h.run.end()
  const next = h.submit()
  t.mock.timers.tick(100)
  h.hook('PreToolUse', 'late')
  h.relay(1, 'late')
  assert.equal(h.runner.lastActivityAt, START + 100)
  assert.deepEqual(h.pulses, [100])
  next.end()
})

test('ZCode: new relay data beyond the display cap is progress, empty or replayed deltas are not', t => {
  t.mock.timers.enable({ apis: ['Date'], now: START })
  const h = harness()
  t.after(() => h.run.end())
  h.relay(1, 'a'.repeat(256 * 1024))
  t.mock.timers.tick(100)
  h.relay(2, 'b')
  t.mock.timers.tick(100)
  h.relay(2, 'b')
  h.relay(3, '')
  assert.deepEqual(h.pulses, [0, 100])
  assert.equal(h.runner.lastActivityAt, START + 100)
  assert.equal(h.events.filter(e => e.kind === 'block' && e.block.kind === 'thinking').length, 1)
})
