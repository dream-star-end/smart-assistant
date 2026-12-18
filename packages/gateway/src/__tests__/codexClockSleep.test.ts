import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CodexAdapter } from '../engine/codexAdapter.js'
import { CodexAppServerRunner } from '../engine/codexAppServerRunner.js'
import type { EngineEvent } from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { pickIdleTimeoutMs } from '../engine/engineIdleTimeouts.js'
import { createTurnLivenessWatchdog, TurnIdleTimeoutError } from '../session/submitLifecycle.js'
import { applyTurnIdleTimeoutTick } from '../session/sessionUtils.js'
import type { AgentSession } from '../sessionTypes.js'

const MIN = 60_000
const START = Date.UTC(2026, 11, 18)
const policy = { effort: 'persistent', team: false, limits: { minutes: 120, tokens: 1_000_000 } } as const

function harness(persistent = true) {
  const opts = { sessionKey: 'agent:main:webchat:dm:sleep', agentId: 'main',
    model: 'gpt-6.3-astra', resumeSessionId: 'thread' }
  const runner = new CodexAppServerRunner({ ...opts, cwd: process.cwd() })
  const host = runner as any
  // Replace only the transport. Real notifications feed the real parser and turn context.
  host.submit = async () => {}
  host.interrupt = () => true
  host.activeTurnId = 'turn'
  host.currentTurnCompleter = { resolve() {}, reject() {} }
  host.currentCollabAgentPolicy = persistent ? policy : undefined
  const adapter = new CodexAdapter(opts as EngineCreateOpts, runner)
  const events: EngineEvent[] = []
  const submit = () => adapter.submitTurn({
    input: 'test clock', collabAgentPolicy: host.currentCollabAgentPolicy,
    toolUseIdToName: new Map(), sessionTotals: { totalCostUSD: 0, turns: 0 },
    onEvent: e => events.push(e),
  })
  const feed = (phase: 'started' | 'completed', id = 'sleep-1', durationMs = 50 * MIN, extra = {}) => {
    host.handleNotification(`item/${phase}`, {
      threadId: 'thread', turnId: 'turn', item: { type: 'sleep', id, durationMs, startedAtMs: START },
      ...(phase === 'started' ? { startedAtMs: START } : { completedAtMs: Date.now() }), ...extra,
    })
  }
  const session = { runner: adapter, providerTag: 'codex', model: opts.model } as unknown as AgentSession
  return { adapter, feed, submit, session, events, run: submit() }
}

test('native clock.sleep survives both silence clocks and early wake restores the normal idle limit', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const h = harness()
  const abort = new AbortController()
  const watchdog = createTurnLivenessWatchdog({ session: h.session, logicalTurnAbort: abort, pickIdleTimeoutMs })
  t.after(() => { watchdog.stop(); h.run.end() })
  h.feed('started')
  assert.equal(h.adapter.restingUntil, START + 50 * MIN)
  assert.equal(h.adapter.waitingForUserInput, false)
  assert.equal(h.adapter.pendingToolCalls, 1)
  assert.ok(h.events.some(e => e.kind === 'tool_use_detected' && e.tool.name === 'codex:sleep'))
  t.mock.timers.tick(31 * MIN)
  assert.equal(abort.signal.aborted, false)
  let refresh = 0
  const tick = () => applyTurnIdleTimeoutTick({ waitingForUserInput: false, finalized: false,
    restingUntil: h.adapter.restingUntil, refresh: () => { refresh++ } })
  assert.equal(tick(), false)
  assert.equal(refresh, 1)
  h.feed('completed', 'sleep-1', 50 * MIN, { threadId: 'child' })
  assert.equal(h.adapter.restingUntil, START + 50 * MIN)
  h.feed('completed')
  assert.equal(h.adapter.restingUntil, undefined)
  assert.equal(h.adapter.pendingToolCalls, 0)
  assert.equal(tick(), true)
  h.adapter.lastActivityAt = Date.now()
  t.mock.timers.tick(14 * MIN)
  assert.equal(abort.signal.aborted, false)
  t.mock.timers.tick(2 * MIN)
  await assert.rejects(watchdog.promise, TurnIdleTimeoutError)
})

test('only a valid native sleep on the active Persistent root can exempt a turn', t => {
  t.mock.timers.enable({ apis: ['Date'], now: START })
  const h = harness()
  const ordinary = harness(false)
  t.after(() => { ordinary.run.end(); h.run.end() })
  ordinary.feed('started')
  assert.equal(ordinary.adapter.restingUntil, undefined)
  h.feed('started', 'other', MIN, { turnId: 'old' })
  h.feed('started', 'other', MIN, { threadId: 'child' })
  for (const ms of [0, -1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, 12 * 60 * MIN + 1]) h.feed('started', 'invalid', ms)
  assert.equal(h.adapter.restingUntil, undefined)
  assert.equal(h.adapter.pendingToolCalls, 0)
  h.feed('started')
  t.mock.timers.tick(MIN)
  h.feed('started')
  assert.equal(h.adapter.restingUntil, START + 50 * MIN)
  assert.equal(h.adapter.pendingToolCalls, 1)
  h.adapter.interrupt()
  assert.equal(h.adapter.restingUntil, undefined)
  h.run.end()
  const next = h.submit()
  assert.equal(h.adapter.restingUntil, undefined)
  next.end()
})

test('missing item/completed cannot suspend liveness forever', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const h = harness()
  const abort = new AbortController()
  const watchdog = createTurnLivenessWatchdog({ session: h.session, logicalTurnAbort: abort, pickIdleTimeoutMs })
  t.after(() => { watchdog.stop(); h.run.end() })
  h.feed('started')
  t.mock.timers.tick(50 * MIN)
  assert.equal(abort.signal.aborted, false)
  t.mock.timers.tick(16 * MIN)
  await assert.rejects(watchdog.promise, TurnIdleTimeoutError)
})
