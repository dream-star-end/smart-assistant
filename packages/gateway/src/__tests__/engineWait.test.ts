import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getDelegateTimeoutReason } from '../delegateTimeout.js'
import { ENGINE_IDLE_TIMEOUT_MS, pickIdleTimeoutMs } from '../engine/engineIdleTimeouts.js'
import { createTurnLivenessWatchdog, TurnIdleTimeoutError } from '../session/submitLifecycle.js'
import { applyTurnIdleTimeoutTick } from '../session/sessionUtils.js'
import type { AgentSession } from '../sessionTypes.js'

const START = Date.UTC(2026, 11, 26)
const MIN = 60_000
const config = { idleTimeoutMs: 5 * MIN, checkIntervalMs: 5_000 }

function probe(providerTag: string) {
  const runner = {
    lastActivityAt: START, pendingToolCalls: 1, waitingForUserInput: false,
    toolWaitUntil: undefined as number | undefined,
    restingUntil: undefined as number | undefined,
  }
  const session = { providerTag, runner } as unknown as AgentSession
  const abort = new AbortController()
  const watchdog = createTurnLivenessWatchdog({ session, logicalTurnAbort: abort, pickIdleTimeoutMs })
  const timeout = assert.rejects(watchdog.promise, TurnIdleTimeoutError)
  let refreshes = 0
  const backstop = (finalized = false) => applyTurnIdleTimeoutTick({
    ...runner, finalized, refresh: () => { refreshes++ },
  })
  const delegate = () => getDelegateTimeoutReason(Date.now(), runner.lastActivityAt, config, runner)
  return { runner, abort, watchdog, timeout, backstop, delegate, refreshed: () => refreshes }
}

test('OCV5-1648: a confirmed long execution protects all three timers only until its deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const h = probe('pi')
  t.after(h.watchdog.stop)
  h.runner.toolWaitUntil = START + 60 * MIN
  t.mock.timers.tick(31 * MIN)
  assert.equal(h.abort.signal.aborted, false)
  assert.equal(h.delegate(), null)
  assert.equal(h.backstop(), false)
  assert.equal(h.backstop(true), false)
  assert.equal(h.refreshed(), 1)
  t.mock.timers.tick(29 * MIN)
  assert.equal(h.backstop(), false, 'allow the queued timeout result to arrive')
  assert.equal(h.delegate(), null)
  assert.equal(h.abort.signal.aborted, false)
  t.mock.timers.tick(30_000)
  assert.equal(h.backstop(), true)
  assert.equal(h.delegate()?.kind, 'idle')
  assert.equal(h.abort.signal.aborted, true)
  await h.timeout
})

test('native sleep and user approval also protect a delegated turn; release restores the original timer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const h = probe('codex')
  t.after(h.watchdog.stop)
  h.runner.restingUntil = START + 61 * MIN
  t.mock.timers.tick(31 * MIN)
  assert.equal(h.delegate(), null)
  assert.equal(h.backstop(), false)
  h.runner.restingUntil = undefined
  h.runner.waitingForUserInput = true
  t.mock.timers.tick(31 * MIN)
  assert.equal(h.delegate(), null)
  assert.equal(h.backstop(), false)
  assert.equal(h.abort.signal.aborted, false)
  h.runner.waitingForUserInput = false
  h.runner.pendingToolCalls = 0
  h.runner.lastActivityAt = Date.now()
  t.mock.timers.tick(14 * MIN)
  assert.equal(h.abort.signal.aborted, false)
  t.mock.timers.tick(2 * MIN)
  assert.equal(h.abort.signal.aborted, true)
  await h.timeout
})

for (const engine of Object.keys(ENGINE_IDLE_TIMEOUT_MS)) {
  test(`${engine}: pending tools with invalid deadlines are bounded to 30m`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
    const h = probe(engine)
    t.after(h.watchdog.stop)
    h.runner.toolWaitUntil = Number.POSITIVE_INFINITY
    h.runner.restingUntil = Number.NaN
    t.mock.timers.tick(16 * MIN)
    assert.equal(h.abort.signal.aborted, false)
    assert.equal(h.delegate(), null)
    t.mock.timers.tick(15 * MIN)
    assert.equal(h.abort.signal.aborted, true)
    assert.equal(h.delegate()?.kind, 'idle')
    t.mock.timers.tick(30 * MIN)
    assert.equal(h.backstop(), true)
    await h.timeout
  })
}

test('an engine-owned file stall keeps its bounded 15m clock despite process heartbeats', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const h = probe('antigravity')
  t.after(h.watchdog.stop)
  Object.assign(h.runner, { idleWatchdogActivityAt: START })
  t.mock.timers.tick(14 * MIN)
  h.runner.lastActivityAt = Date.now()
  t.mock.timers.tick(2 * MIN)
  assert.equal(h.abort.signal.aborted, true)
  await h.timeout
})
