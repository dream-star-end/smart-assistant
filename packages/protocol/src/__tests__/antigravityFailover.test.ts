/**
 * OCV5-1090 Sticky Antigravity Failover unit tests.
 *
 * Run: npx tsx --test packages/protocol/src/__tests__/antigravityFailover.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  AntigravityFailoverController,
  formatAntigravityFailoverNotice,
  isRecoverableFailoverError,
  resolveAntigravityFailoverChain,
  resolveAntigravityFailoverTier,
} from '../antigravityFailover.js'

describe('OCV5-1090 antigravityFailover', () => {
  it('cost previews cannot extend, evict, or consume a sticky route', () => {
    const ctrl = new AntigravityFailoverController({ sessionPinTtlMs: 1000 })
    const pin = ctrl.pinSessionFailover('s', 'astra', 'neon', 'no_available_account', 1000)
    assert.equal(ctrl.peekSessionFailoverPin('s', 'other', 1200), null)
    assert.equal(ctrl.peekSessionFailoverPin('s', 'astra', 1999), pin)
    assert.equal(ctrl.peekSessionFailoverPin('s', 'astra', 2000), null)
    assert.equal(ctrl.getSessionFailoverPin('s', 'astra', 2000), null)
  })

  it('maps flagship, balanced, fast, and local<->remote Antigravity models to capability-matched chains', () => {
    assert.equal(resolveAntigravityFailoverTier('gpt-6.3-astra'), 'flagship')
    assert.equal(resolveAntigravityFailoverTier('gpt-6.3-astra-1m'), 'flagship')
    assert.equal(resolveAntigravityFailoverTier('gpt-6.2-astra'), 'flagship')
    assert.equal(resolveAntigravityFailoverTier('MiniMax-M4'), 'flagship')
    assert.equal(resolveAntigravityFailoverTier('grok-build'), 'flagship')
    assert.equal(resolveAntigravityFailoverTier('gpt-6.2-sol'), 'balanced')
    assert.equal(resolveAntigravityFailoverTier('deepseek-v4-flash'), 'fast')
    assert.equal(resolveAntigravityFailoverTier('antigravity-gemini-4-neon'), 'antigravity_local')
    assert.equal(resolveAntigravityFailoverTier('antigravity-gemini-4-neon-remote'), 'antigravity_remote')

    assert.equal(resolveAntigravityFailoverChain('gpt-6.2-astra')[0], 'antigravity-gemini-4-neon')
    assert.equal(resolveAntigravityFailoverChain('gpt-6.2-astra')[1], 'antigravity-gemini-4-carbon')
    assert.equal(resolveAntigravityFailoverChain('deepseek-v4-flash')[0], 'antigravity-gemini-4-neon')
    assert.equal(resolveAntigravityFailoverChain('antigravity-gemini-4-hydrogen')[0], 'antigravity-gemini-4-neon')
    assert.equal(
      resolveAntigravityFailoverChain('antigravity-gemini-4-neon')[0],
      'antigravity-gemini-4-neon-remote',
    )
    assert.equal(
      resolveAntigravityFailoverChain('antigravity-gemini-4-neon-remote')[0],
      'antigravity-gemini-4-neon',
    )
  })

  it('classifies recoverable upstream faults vs permanent/user-caused errors', () => {
    assert.deepEqual(isRecoverableFailoverError({ status: 429, message: 'rate_limit exceeded' }), {
      recoverable: true,
      reason: 'rate_limit',
      immediateTrip: false,
    })
    assert.deepEqual(isRecoverableFailoverError('quota_exhausted for codex pool'), {
      recoverable: true,
      reason: 'quota_exhausted',
      immediateTrip: true,
    })
    assert.deepEqual(isRecoverableFailoverError({ name: 'CodexRouteUnavailable', message: 'no_available_account' }), {
      recoverable: true,
      reason: 'no_available_account',
      immediateTrip: true,
    })
    assert.deepEqual(isRecoverableFailoverError({ status: 503, message: 'service_unavailable' }), {
      recoverable: true,
      reason: 'upstream_5xx',
      immediateTrip: false,
    })

    // Must never fail over on user cancel, bad request, oversized payload, or balance errors
    assert.equal(isRecoverableFailoverError({ errorCode: 'user_cancelled' }).recoverable, false)
    assert.equal(isRecoverableFailoverError({ code: 'CONTENT_TOO_LARGE', status: 413 }).recoverable, false)
    assert.equal(isRecoverableFailoverError({ code: 'INSUFFICIENT_BALANCE', status: 402 }).recoverable, false)
    assert.equal(isRecoverableFailoverError({ code: 'UNAUTHORIZED_MODEL' }).recoverable, false)
  })

  it('opens global breaker with exponential cooldown and preserves KV cache via 30m session sticky pin', () => {
    const ctrl = new AntigravityFailoverController({
      failureThreshold: 2,
      baseCooldownMs: 60_000,
      maxCooldownMs: 300_000,
      sessionPinTtlMs: 30 * 60_000,
    })
    const routable = new Set([
      'gpt-6.2-astra',
      'antigravity-gemini-4-neon',
      'antigravity-gemini-4-carbon',
      'antigravity-gemini-4-hydrogen',
    ])
    const isRoutable = (m: string) => routable.has(m)
    const t0 = 1_000_000

    // Healthy -> no preflight failover
    assert.equal(ctrl.selectPreflightFailover({ sessionKey: 's1', requestedModel: 'gpt-6.2-astra', isRoutable, now: t0 }), null)

    // 1st transient rate_limit -> runtime failover pins session s1, global breaker not tripped yet
    const r1 = ctrl.selectRuntimeFailover({
      sessionKey: 's1',
      failedModel: 'gpt-6.2-astra',
      reason: 'rate_limit',
      immediateTrip: false,
      isRoutable,
      now: t0,
    })
    assert.equal(r1?.toModel, 'antigravity-gemini-4-neon')
    assert.equal(ctrl.isModelTripped('gpt-6.2-astra', t0 + 1000), false)

    // Next turn on s1 hits 0ms sticky pin (no flapping, preserves 94% KV cache!)
    const p1 = ctrl.selectPreflightFailover({
      sessionKey: 's1',
      requestedModel: 'gpt-6.2-astra',
      isRoutable,
      now: t0 + 5_000,
    })
    assert.equal(p1?.reason, 'session_sticky_pin')
    assert.equal(p1?.toModel, 'antigravity-gemini-4-neon')
    assert.equal(p1?.sticky, true)

    // Explicit user switch to MiniMax-M4 on s1 clears old gpt-6.2-astra pin
    assert.equal(
      ctrl.selectPreflightFailover({
        sessionKey: 's1',
        requestedModel: 'MiniMax-M4',
        isRoutable: (m) => routable.has(m) || m === 'MiniMax-M4',
        now: t0 + 6_000,
      }),
      null,
    )

    // 2nd failure trips global breaker (60s cooldown) -> other session s2 gets 0ms preflight failover
    ctrl.recordFailure('gpt-6.2-astra', 'rate_limit', { now: t0 + 10_000 })
    assert.equal(ctrl.isModelTripped('gpt-6.2-astra', t0 + 20_000), true)
    const p2 = ctrl.selectPreflightFailover({
      sessionKey: 's2',
      requestedModel: 'gpt-6.2-astra',
      isRoutable,
      now: t0 + 20_000,
    })
    assert.equal(p2?.reason, 'circuit_open')
    assert.equal(p2?.toModel, 'antigravity-gemini-4-neon')

    // After 60s cooldown, half-open allows exactly 1 probe; success resets breaker cleanly
    assert.equal(ctrl.isModelTripped('gpt-6.2-astra', t0 + 71_000, { claimHalfOpenProbe: true }), false)
    assert.equal(ctrl.isModelTripped('gpt-6.2-astra', t0 + 71_100), true)
    ctrl.recordSuccess('gpt-6.2-astra', t0 + 72_000)
    assert.equal(ctrl.isModelTripped('gpt-6.2-astra', t0 + 72_500), false)
  })

  it('formats clear human-readable notices and explicitly flags degraded cross-family audits', () => {
    const normal = formatAntigravityFailoverNotice({
      fromModel: 'gpt-6.2-astra',
      toModel: 'antigravity-gemini-4-neon',
      reason: 'quota_exhausted',
    })
    assert.match(normal, /gpt-6\.2-astra/)
    assert.match(normal, /antigravity-gemini-4-neon/)
    assert.doesNotMatch(normal, /跨家族/)

    const audit = formatAntigravityFailoverNotice({
      fromModel: 'gpt-6.2-astra',
      toModel: 'antigravity-gemini-4-neon',
      reason: 'no_available_account',
      isAudit: true,
    })
    assert.match(audit, /非原跨家族审计型号/)
  })
})
