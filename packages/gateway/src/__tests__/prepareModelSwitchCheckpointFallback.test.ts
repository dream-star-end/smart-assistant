/**
 * Regression tests for:
 *  - Feature P0-1: `prepareModelSwitch` Rolling Checkpoint Reset fallback for engines with
 *    `supportsNativeCompact === false` (Antigravity / Zcode).
 *  - ODF-01: `ToolBrokerApprovalCoordinator` timeout closes the approval card immediately
 *    with `expiresAt = clock + detachedFallbackAfterMs` (never a fake 24h clickable card).
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/prepareModelSwitchCheckpointFallback.test.ts
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getEngineCapabilities } from '../engine/engineAdapter.js'
import { prepareModelSwitch, type SessionLifecycleHost } from '../sessionLifecycle.js'
import type { AgentSession } from '../sessionTypes.js'
import {
  ToolBrokerApprovalCoordinator,
  type ToolBrokerApprovalBridge,
  type ToolBrokerApprovalCardContext,
} from '../toolBrokerApprovals.js'
import { ExecEnvLeaseManager } from '../execEnv/index.js'

function makeSession(engine: 'antigravity' | 'zcode' | 'ccb', model: string): AgentSession {
  const caps = getEngineCapabilities(engine)
  return {
    sessionKey: `agent:main:webchat:dm:sess-${engine}-1`,
    agentId: 'main',
    channel: 'webchat',
    peerId: `sess-${engine}-1`,
    userId: 'u1',
    providerTag: engine,
    model,
    turns: 3,
    totalInputTokens: 12_000,
    lock: Promise.resolve(),
    runner: {
      engineId: engine,
      model,
      capabilities: caps,
      isRunning: true,
    },
  } as unknown as AgentSession
}

function makeHost(): SessionLifecycleHost {
  return {
    submit: async () => {
      // No-op native `/compact` stub (leaves `_lastNativeCompactionSummary` empty)
    },
  } as unknown as SessionLifecycleHost
}

describe('Feature P0-1: prepareModelSwitch Rolling Checkpoint fallback for AGY / Zcode', () => {
  const sampleHistory = [
    { role: 'user', content: '请帮我排查 packages/gateway/src/sessionLifecycle.ts 的模型切换失败问题，不要改动安全底线。' },
    { role: 'assistant', content: '已定位根因：Antigravity 与 Zcode 声明 supportsNativeCompact=false，prepareModelSwitch 未回退到 Rolling Checkpoint Reset。' },
    { role: 'user', content: '决定复用 buildRollingCheckpointSummary 生成交接摘要并补齐单测。' },
  ]

  for (const [engine, sourceModel] of [
    ['antigravity', 'antigravity-gemini-3.8-flash'],
    ['zcode', 'glm-5.3'],
  ] as const) {
    it(`prepares model switch via Rolling Checkpoint Reset for ${engine} without throwing MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE`, async () => {
      const session = makeSession(engine, sourceModel)
      const res = await prepareModelSwitch.call(
        makeHost(),
        session,
        sourceModel,
        'claude-sonnet-4-6',
        `switch-${engine}-001`,
        { loadHistoryMessages: async () => sampleHistory },
      )
      assert.deepEqual(res, { sourceModel, targetModel: 'claude-sonnet-4-6' })
      assert.equal(session._modelSwitchTransition?.state, 'prepared')
      assert.equal(session._modelSwitchTransition?.id, `switch-${engine}-001`)
      assert.ok((session._modelSwitchTransition?.summaryText?.length ?? 0) > 20)
      assert.match(session._modelSwitchTransition?.summaryText ?? '', /sessionLifecycle\.ts|Rolling Checkpoint/)
    })
  }

  it('still fails closed when non-native-compact session has no persisted history to summarize', async () => {
    const session = makeSession('antigravity', 'antigravity-gemini-3.8-flash')
    await assert.rejects(
      () =>
        prepareModelSwitch.call(
          makeHost(),
          session,
          'antigravity-gemini-3.8-flash',
          'claude-sonnet-4-6',
          'switch-agy-empty-001',
          { loadHistoryMessages: async () => [] },
        ),
      /MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE/,
    )
    assert.equal(session._modelSwitchTransition, undefined)
  })

  it('keeps fail-closed native compaction error for engines that claim native compact support', async () => {
    const session = makeSession('ccb', 'claude-opus-4-6')
    await assert.rejects(
      () =>
        prepareModelSwitch.call(
          makeHost(),
          session,
          'claude-opus-4-6',
          'claude-sonnet-4-6',
          'switch-ccb-fail-001',
          { loadHistoryMessages: async () => sampleHistory },
        ),
      /MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE/,
    )
    assert.equal(session._modelSwitchTransition, undefined)
  })
})

describe('ODF-01: ToolBrokerApprovalCoordinator timeout card semantics', () => {
  it('sets expiresAt to the blocking window (not +24h), immediately settles card on timeout, and ignores duplicate late clicks', async () => {
    const fixedNow = 1_700_000_000_000
    const timeoutMs = 40
    const opened: ToolBrokerApprovalCardContext[] = []
    const settled: Array<{ requestId: string; behavior: string; reason: string }> = []
    const detached: Array<{ requestId: string; reason: string }> = []

    const bridge: ToolBrokerApprovalBridge = {
      openApprovalCard(ctx) {
        opened.push(ctx)
      },
      settleApprovalCard(input) {
        settled.push({ requestId: input.requestId, behavior: input.behavior, reason: input.reason })
      },
      markDetachedCard(card) {
        detached.push({ requestId: card.requestId, reason: card.reason })
      },
    }

    const leaseManager = new ExecEnvLeaseManager({ clock: () => fixedNow })
    const lease = leaseManager.issueLease({
      execEnvId: 'test-env',
      incarnationId: 'inc-1',
      sessionKey: 'agent:main:webchat:dm:odf01-timeout',
      hostKind: 'local-docker',
    })
    const coordinator = new ToolBrokerApprovalCoordinator({
      approvalBridge: bridge,
      detachedFallbackAfterMs: timeoutMs,
      leaseManager,
      clock: () => fixedNow,
    })

    const result = await coordinator.resolveHookHumanApproval({
      lease,
      sessionKey: 'agent:main:webchat:dm:odf01-timeout',
      callId: 'call-1',
      effectiveName: 'Bash',
      effectiveArgs: { command: 'git push --force' },
      command: 'git push --force',
      policyEval: {
        tier: 'human_approval',
        initialTier: 'human_approval',
        matchedRuleId: 'default-destructive-shell-approval',
        category: 'destructive_shell',
        reason: 'Force push requires approval',
      },
    })

    assert.ok(result)
    assert.equal(result.body.decision, 'deny')
    assert.equal(result.body.code, 'APPROVAL_DEFERRED_DETACHED')
    assert.match(result.body.reason ?? '', /Retry or continue/i)
    assert.equal(opened.length, 1)
    // Must match real blocking timeout window, NOT fake +24h expiry
    assert.equal(opened[0]!.expiresAt, fixedNow + timeoutMs)

    // Card MUST already be settled as timed out immediately upon timeout (before any user click)
    assert.equal(settled.length, 1)
    assert.equal(settled[0]!.behavior, 'deny')
    assert.equal(settled[0]!.reason, 'timeout')
    assert.equal(detached.length, 1)
    assert.match(detached[0]!.reason, /超时.*重试|继续/)

    // A stale late click from an offline tab is absorbed without duplicate settle
    const handled = coordinator.handlePermissionResponse({
      requestId: opened[0]!.requestId,
      behavior: 'allow',
    })
    assert.equal(handled, true)
    assert.equal(settled.length, 1)
  })
})
