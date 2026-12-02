/**
 * TEST-19 regression tests for BrokerBashJobManager output formatting & cap.
 *
 * Proves that trailing whitespace trimming on stdout/stderr runs in linear time
 * (never O(n^2) RegExp backtracking on wide space-padded tables like psql output)
 * while preserving normal formatting and the 1 MiB output truncation ceiling.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/toolBrokerBashJobs.test.ts
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { BrokerBashJobManager } from '../toolBrokerBashJobs.js'

describe('BrokerBashJobManager output formatting (TEST-19)', () => {
  const managers: BrokerBashJobManager[] = []
  const makeManager = () => {
    const m = new BrokerBashJobManager(() => Date.now(), { survivableStdioDir: null })
    managers.push(m)
    return m
  }

  afterEach(() => {
    for (const m of managers.splice(0, managers.length)) m.disposeAll()
  })

  it('formats normal stdout and stderr while stripping only trailing whitespace', async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    const res = await mgr.execute({
      sessionKey: 'test-session-normal',
      command: `printf '  lead-ok\\nmid   \\n\\n   '; printf 'warn-line\\n  \\n' >&2`,
      timeoutMs: 10_000,
      killOnTimeout: true,
      lifecycleClass: 'ephemeral_turn',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: controller.signal,
    })
    assert.equal(res.kind, 'finished')
    assert.equal(res.exitCode, 0)
    assert.equal(res.isError, false)
    assert.equal(res.truncated, false)
    assert.equal(res.text, 'exit=0\n  lead-ok\nmid\n--- stderr ---\nwarn-line')
  })

  it('formats 150k-space wide-table stdout and stderr in linear time without blocking the event loop', { timeout: 10_000 }, async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    // Old `stdout.replace(/\s+$/, '')` backtracks O(N^2) (~11B steps, >60s) on 150k spaces followed by non-whitespace.
    const cmd = `node -e 'process.stdout.write(" ".repeat(150000) + "X   \\n"); process.stderr.write(" ".repeat(120000) + "E\\t\\n");'`
    const started = performance.now()
    const res = await mgr.execute({
      sessionKey: 'test-session-wide-table',
      command: cmd,
      timeoutMs: 10_000,
      killOnTimeout: true,
      lifecycleClass: 'ephemeral_turn',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: controller.signal,
    })
    const elapsedMs = performance.now() - started
    assert.equal(res.kind, 'finished')
    assert.equal(res.exitCode, 0)
    assert.equal(res.truncated, false)
    assert.ok(elapsedMs < 5_000, `expected linear formatting (<5000ms), got ${elapsedMs.toFixed(1)}ms`)
    assert.ok(res.text.includes(' '.repeat(150_000) + 'X\n--- stderr ---\n' + ' '.repeat(120_000) + 'E'))
    assert.equal(res.text.endsWith('E'), true)
  })

  it('enforces the 1 MiB output cap without stalling on space-heavy output', { timeout: 10_000 }, async () => {
    const mgr = makeManager()
    const controller = new AbortController()
    const cmd = `node -e 'const row = " ".repeat(200000) + "Z\\n"; for (let i = 0; i < 7; i++) process.stdout.write(row);'`
    const started = performance.now()
    const res = await mgr.execute({
      sessionKey: 'test-session-cap',
      command: cmd,
      timeoutMs: 10_000,
      killOnTimeout: true,
      lifecycleClass: 'ephemeral_turn',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: controller.signal,
    })
    const elapsedMs = performance.now() - started
    assert.equal(res.kind, 'finished')
    assert.equal(res.exitCode, 0)
    assert.equal(res.truncated, true)
    assert.ok(res.text.startsWith('exit=0 truncated'))
    assert.ok(elapsedMs < 5_000, `expected capped output formatting <5000ms, got ${elapsedMs.toFixed(1)}ms`)
  })
})
