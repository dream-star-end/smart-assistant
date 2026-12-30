import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ACTIVE_TOOL_IDLE_TIMEOUT_MS,
  getDelegateTimeoutReason,
  resolveDelegateTimeoutConfig,
} from '../delegateTimeout.js'

describe('delegate timeout config and activity reset', () => {
  it('defaults to a 15m idle timeout and clamps env overrides', () => {
    assert.deepEqual(resolveDelegateTimeoutConfig({}), {
      idleTimeoutMs: 900_000,
      checkIntervalMs: 5_000,
    })
    assert.deepEqual(
      resolveDelegateTimeoutConfig({
        OPENCLAUDE_DELEGATE_IDLE_TIMEOUT_MS: '10',
        OPENCLAUDE_DELEGATE_CHECK_INTERVAL_MS: '50',
      }),
      {
        idleTimeoutMs: 60_000,
        checkIntervalMs: 1_000,
      },
    )
    assert.equal(resolveDelegateTimeoutConfig({}, 9_999_999).idleTimeoutMs, 2_700_000)
  })

  it('resets the idle timeout when child activity advances', () => {
    const cfg = { idleTimeoutMs: 300_000, checkIntervalMs: 5_000 }
    const startedAt = 1_000

    assert.equal(getDelegateTimeoutReason(startedAt + 350_000, startedAt, cfg)?.kind, 'idle')

    const childOutputAt = startedAt + 250_000
    assert.equal(
      getDelegateTimeoutReason(startedAt + 350_000, childOutputAt, cfg),
      null,
    )
  })

  it('does not impose a wall-clock cap while activity keeps arriving', () => {
    const cfg = { idleTimeoutMs: 300_000, checkIntervalMs: 5_000 }
    const startedAt = 1_000
    const lastActivityAt = startedAt + 12 * 60 * 60_000
    const reason = getDelegateTimeoutReason(lastActivityAt + 1_000, lastActivityAt, cfg)
    assert.equal(reason, null)
  })

  it('ODF-11: relaxes idle timeout to 30m and honors heartbeats while tools or background jobs are active', () => {
    const cfg = resolveDelegateTimeoutConfig({})
    assert.equal(ACTIVE_TOOL_IDLE_TIMEOUT_MS, 30 * 60_000)
    const startedAt = 1_000

    // At 16 minutes: idle without active tools/jobs times out, but active tool or bg job stays alive
    const at16m = startedAt + 16 * 60_000
    assert.equal(getDelegateTimeoutReason(at16m, startedAt, cfg)?.kind, 'idle')
    assert.equal(getDelegateTimeoutReason(at16m, startedAt, cfg, { pendingToolCalls: 1 }), null)
    assert.equal(
      getDelegateTimeoutReason(at16m, startedAt, cfg, { hasActiveBackgroundJobs: true }),
      null,
    )

    // Tool/job heartbeat refreshes the idle clock even past 30m from initial output
    const at35m = startedAt + 35 * 60_000
    assert.equal(
      getDelegateTimeoutReason(at35m, startedAt, cfg, {
        hasActiveBackgroundJobs: true,
        lastToolOrJobHeartbeatAt: at35m - 60_000,
      }),
      null,
    )

    // Still bounded: genuinely hung tool with no heartbeat past ACTIVE_TOOL_IDLE_TIMEOUT_MS (30m) times out
    const pastActiveCap = startedAt + ACTIVE_TOOL_IDLE_TIMEOUT_MS + 1_000
    assert.equal(getDelegateTimeoutReason(pastActiveCap, startedAt, cfg, { hasActiveBackgroundJobs: true })?.kind, 'idle')
    assert.equal(
      getDelegateTimeoutReason(pastActiveCap, startedAt, cfg, { pendingToolCalls: 1 })?.kind,
      'idle',
    )
  })
})
