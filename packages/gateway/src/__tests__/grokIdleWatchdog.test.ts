import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { GrokAdapter } from '../engine/grokAdapter.js'
import { pickIdleTimeoutMs, pickTurnSilentBackstopMs } from '../engine/engineIdleTimeouts.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { createTurnLivenessWatchdog, TurnIdleTimeoutError } from '../session/submitLifecycle.js'
import type { AgentSession } from '../sessionTypes.js'

const MINUTE = 60_000
const START = Date.UTC(2026, 11, 26)
const LIMIT = pickTurnSilentBackstopMs('grok')

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: START })
  const adapter = new GrokAdapter({
    sessionKey: 'agent:main:webchat:dm:grok-keepalive', agentId: 'main', model: 'grok-build',
  } as EngineCreateOpts)
  // Substitute only process launch. The real PID probe, timer, parser and
  // submit watchdog run on the same clock without requiring a Grok account.
  type Turn = { proc: { pid: number }; replacingProc: boolean; interrupted: boolean }
  const host = adapter as unknown as {
    active: Turn
    spawnTurn(ctx: Turn): Promise<void>
    ensureProcessKeepalive(): void
    noteStdout(ctx: Turn): void
    handleLine(ctx: Turn, line: string): void
  }
  host.spawnTurn = async ctx => {
    ctx.proc = { pid: process.pid }
    host.ensureProcessKeepalive()
  }
  const run = adapter.submitTurn({
    input: 'think', toolUseIdToName: new Map(),
    sessionTotals: { totalCostUSD: 0, turns: 0 }, onEvent: () => {},
  })
  const abort = new AbortController()
  const session = { runner: adapter, providerTag: 'grok', model: adapter.model } as unknown as AgentSession
  const watchdog = createTurnLivenessWatchdog({ session, logicalTurnAbort: abort, pickIdleTimeoutMs })
  t.after(() => { watchdog.stop(); run.end() })
  const stdout = () => {
    host.noteStdout(host.active)
    host.handleLine(host.active, JSON.stringify({ type: 'thought', data: 'thinking' }))
  }
  const advance = (duration: number) => {
    // Let both recurring timers observe the intervening ticks, not a single
    // apparent event-loop stall spanning the entire silence window.
    for (let ms = 0; ms < duration; ms += 15_000) t.mock.timers.tick(15_000)
  }
  return { host, adapter, stdout, advance, abort, watchdog }
}

test('Grok: a live PID protects long thinking but cannot renew its own silence budget', async t => {
  const h = harness(t)
  h.stdout()
  h.advance(16 * MINUTE)
  assert.equal(h.abort.signal.aborted, false)
  h.advance(LIMIT - 16 * MINUTE)
  assert.equal(h.abort.signal.aborted, false)
  h.advance(15_000)
  assert.equal(h.abort.signal.aborted, true)
  await assert.rejects(h.watchdog.promise, TurnIdleTimeoutError)
})

test('Grok: genuine output and child progress each reopen the bounded silence window', async t => {
  const h = harness(t)
  h.stdout()
  h.advance(LIMIT - MINUTE)
  h.stdout()
  h.advance(LIMIT - MINUTE)
  assert.equal(h.abort.signal.aborted, false)
  h.adapter.lastActivityAt = Date.now() // delegated child progress
  h.advance(LIMIT - MINUTE)
  assert.equal(h.abort.signal.aborted, false)
  h.advance(MINUTE + 15_000)
  assert.equal(h.abort.signal.aborted, true)
  await assert.rejects(h.watchdog.promise, TurnIdleTimeoutError)
})

test('Grok: late stdout from a replaced turn or stopped process cannot renew liveness', t => {
  const h = harness(t)
  h.stdout()
  const stale = { ...h.host.active }
  h.advance(MINUTE)
  h.advance(15_000)
  const last = h.adapter.lastActivityAt
  h.host.noteStdout(stale)
  assert.equal(h.adapter.lastActivityAt, last)
  h.host.active.replacingProc = true
  h.host.noteStdout(h.host.active)
  assert.equal(h.adapter.lastActivityAt, last)
  h.host.active.replacingProc = false
  h.host.active.interrupted = true
  h.advance(MINUTE)
  h.host.noteStdout(h.host.active)
  assert.equal(h.adapter.lastActivityAt, last)
})
