/**
 * OCV5-1090 Gateway integration tests for:
 *  - Sticky Antigravity Failover in decideLocalExecution (pre-flight circuit breaker,
 *    session sticky pin, retired Cursor/Grok automatic failover, typo fail-loud);
 *  - Antigravity-first DELEGATE_DEFAULT_PREFERRED_MODELS;
 *  - Self-healing retired Grok/Cursor/Claude pointers to Antigravity;
 *  - Selfhost vision backend defaulting to MiniMax-M4 instead of retired Grok.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/antigravityFailoverIntegration.test.ts
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { LEGACY_MODEL_POINTER_ALIASES } from '@openclaude/storage'
import { AntigravityFailoverController } from '../antigravityFailoverRuntime.js'
import { DELEGATE_DEFAULT_PREFERRED_MODELS } from '../delegatePolicy.js'
import { decideLocalExecution } from '../localExecution.js'
import { FLAGSHIP_STATIC_VISION_MODELS, STATIC_VISION_MODEL, visionBackend } from '../mcpVisionServer.js'
import { LocalExecutionRejected, parseCatalogResponse } from '../modelCatalogClient.js'

function row(model_id: string, engine: string, available = true, supports_vision = true): Record<string, unknown> {
  return {
    model_id,
    display_name: model_id,
    engine,
    provider_id: engine,
    context_window: 1_048_576,
    supported_efforts: ['low', 'medium', 'high'],
    supports_vision,
    capability_zero: false,
    supports_thinking: true,
    default_effort: 'high',
    available,
  }
}

const SELFHOST_ENV: NodeJS.ProcessEnv = {
  OC_MODEL_AUTHORITY: '1',
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
}

describe('OCV5-1090 gateway Antigravity defaults & sticky failover', () => {
  it('defaults delegate preferred pool to Antigravity Gemini 4 and heals retired Cursor/Grok/Claude pointers', () => {
    assert.deepEqual([...DELEGATE_DEFAULT_PREFERRED_MODELS], [
      'antigravity-gemini-4-neon',
      'antigravity-gemini-4-carbon',
    ])
    assert.equal(LEGACY_MODEL_POINTER_ALIASES['grok-build'], 'antigravity-gemini-4-neon')
    assert.equal(LEGACY_MODEL_POINTER_ALIASES['grok-build-fast'], 'antigravity-gemini-4-neon')
    assert.equal(LEGACY_MODEL_POINTER_ALIASES['box-gpt-6-astra-pro'], 'antigravity-gemini-4-neon')
    assert.equal(LEGACY_MODEL_POINTER_ALIASES['cursor-auto'], 'antigravity-gemini-4-neon')
    assert.equal(LEGACY_MODEL_POINTER_ALIASES['antigravity-gemini-4-hydrogen'], 'antigravity-gemini-4-neon')
    assert.equal(LEGACY_MODEL_POINTER_ALIASES['antigravity-claude-sonnet-5.5'], 'antigravity-gemini-4-neon')
    assert.equal(LEGACY_MODEL_POINTER_ALIASES['antigravity-claude-opus-5.5'], 'antigravity-gemini-4-carbon')
  })

  it('switches selfhost vision default from retired Grok to MiniMax-M4', () => {
    assert.equal(STATIC_VISION_MODEL, 'MiniMax-M4')
    assert.equal(FLAGSHIP_STATIC_VISION_MODELS[0], 'MiniMax-M4')
    const prevSelfhost = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    const prevVision = process.env.OPENCLAUDE_VISION_BACKEND
    try {
      Reflect.deleteProperty(process.env, 'OPENCLAUDE_VISION_BACKEND')
      process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
      assert.equal(visionBackend(), 'minimax')
      Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      assert.equal(visionBackend(), 'grok')
    } finally {
      if (prevSelfhost === undefined) {
        Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      } else {
        process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevSelfhost
      }
      if (prevVision === undefined) {
        Reflect.deleteProperty(process.env, 'OPENCLAUDE_VISION_BACKEND')
      } else {
        process.env.OPENCLAUDE_VISION_BACKEND = prevVision
      }
    }
  })

  it('seamlessly fails over tripped or disabled non-Antigravity models to capability-matched Antigravity backups while keeping typos fail-loud', () => {
    const view = parseCatalogResponse({
      models: [
        row('gpt-6.2-astra', 'codex', true),
        row('MiniMax-M4', 'ccb', true),
        row('deepseek-v4-flash', 'ccb', false, false),
        row('antigravity-gemini-4-neon', 'antigravity', true),
        row('antigravity-gemini-4-carbon', 'antigravity', true),
        row('antigravity-gemini-4-hydrogen', 'antigravity', true),
      ],
      projection_revision: 'p-failover',
      security_epoch: '1',
    })
    const ctrl = new AntigravityFailoverController({ failureThreshold: 1 })
    const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = []

    // 1. Disabled/unavailable fast model (deepseek-v4-flash) -> auto-failover to Neon
    const d1 = decideLocalExecution({
      view,
      agent: { id: 'main', model: 'antigravity-gemini-4-neon' },
      kind: 'turn',
      model: 'deepseek-v4-flash',
      sessionKey: 'sess-fast',
      failoverController: ctrl,
      env: SELFHOST_ENV,
      warn: (msg, fields) => warnings.push({ msg, fields }),
    })
    assert.equal(d1.canonicalModel, 'antigravity-gemini-4-neon')
    assert.equal(d1.failover?.fromModel, 'deepseek-v4-flash')
    assert.equal(d1.failover?.reason, 'model_unroutable')

    // 2. Tripped flagship model (gpt-6.2-astra) -> 0ms failover to Neon + sticky pin
    ctrl.recordFailure('gpt-6.2-astra', 'quota_exhausted', { immediateTrip: true })
    const d2 = decideLocalExecution({
      view,
      agent: { id: 'main', model: 'antigravity-gemini-4-neon' },
      kind: 'billed_delegate',
      model: 'gpt-6.2-astra',
      sessionKey: 'sess-flagship',
      failoverController: ctrl,
      env: SELFHOST_ENV,
    })
    assert.equal(d2.canonicalModel, 'antigravity-gemini-4-neon')
    assert.equal(d2.failover?.reason, 'circuit_open')

    // Even after global breaker recovers, sess-flagship stays pinned on Neon (KV cache preservation)
    ctrl.recordSuccess('gpt-6.2-astra')
    const d2Sticky = decideLocalExecution({
      view,
      agent: { id: 'main', model: 'antigravity-gemini-4-neon' },
      kind: 'billed_delegate',
      model: 'gpt-6.2-astra',
      sessionKey: 'sess-flagship',
      failoverController: ctrl,
      env: SELFHOST_ENV,
    })
    assert.equal(d2Sticky.canonicalModel, 'antigravity-gemini-4-neon')
    assert.equal(d2Sticky.failover?.reason, 'session_sticky_pin')
    assert.equal(d2Sticky.failover?.sticky, true)

    // 3. Retired cursor model (box-gpt-6-astra-pro) on foreground turn -> auto-failover to Neon
    const d3 = decideLocalExecution({
      view,
      agent: { id: 'main', model: 'antigravity-gemini-4-neon' },
      kind: 'turn',
      model: 'box-gpt-6-astra-pro',
      sessionKey: 'sess-cursor-retired',
      failoverController: ctrl,
      env: SELFHOST_ENV,
    })
    assert.equal(d3.canonicalModel, 'antigravity-gemini-4-neon')
    assert.equal(d3.failover?.reason, 'model_unroutable')

    // 4. Genuine typo must still fail loud with DELEGATE_MODEL_UNKNOWN
    assert.throws(
      () =>
        decideLocalExecution({
          view,
          agent: { id: 'main', model: 'antigravity-gemini-4-neon' },
          kind: 'billed_delegate',
          model: 'gpt-6.2-typo-nonexistent',
          sessionKey: 'sess-typo',
          failoverController: ctrl,
          env: SELFHOST_ENV,
        }),
      (err: unknown) => err instanceof LocalExecutionRejected && err.code === 'DELEGATE_MODEL_UNKNOWN',
    )

    // 5. MiniMax-M4 is now admitted for billed_delegate
    const d4 = decideLocalExecution({
      view,
      agent: { id: 'main', model: 'antigravity-gemini-4-neon' },
      kind: 'billed_delegate',
      model: 'MiniMax-M4',
      sessionKey: 'sess-mm4',
      failoverController: ctrl,
      env: SELFHOST_ENV,
    })
    assert.equal(d4.canonicalModel, 'MiniMax-M4')
    assert.equal(d4.engine, 'ccb')
    assert.ok(warnings.some((w) => w.msg === 'antigravity_preflight_failover'))
  })
})
