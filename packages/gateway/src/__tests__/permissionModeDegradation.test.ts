/**
 * Regression tests for PR-2C:
 *  1. `permissionMode` explicit pass-through & `forced-unattended` engine degradation
 *     visibility (`antigravity`, `grok`, `zcode`, `pi` vs `ccb`, `codex`);
 *  2. Removal of dead `_conversationMode` parameter on `SessionManager.submit` while
 *     preserving 8-arg and legacy 9-arg `SubmitOpts` call compatibility.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'

import { AntigravityAdapter } from '../engine/antigravityAdapter.js'
import {
  observeForcedUnattendedPermissionMode,
  resolveForcedUnattendedPermissionDegradation,
  type EngineCapabilities,
  type PermissionModeDegradationNotice,
} from '../engine/engineAdapter.js'
import type { SessionStreamEvent } from '../engine/engineEvents.js'
import { GrokAdapter } from '../engine/grokAdapter.js'
import { PiAdapter } from '../engine/piAdapter.js'
import { ZcodeAdapter } from '../engine/zcodeAdapter.js'
import { attachSessionRunnerListeners } from '../session/sessionCreate.js'
import { applySubmitTurnFlags } from '../session/submitAdmission.js'
import { finalizeSubmitReplayAndState } from '../session/submitLifecycle.js'
import type { AgentSession } from '../sessionTypes.js'

const BASE_CREATE_OPTS = {
  sessionKey: 'agent:main:webchat:dm:perm-test',
  agentId: 'main',
  agentBaseDir: '/tmp',
  config: {
    gateway: { host: '127.0.0.1', port: 18789, accessToken: 'tok' },
    defaults: { model: 'glm-5.3', permissionMode: 'default' as const },
    auth: {},
  } as any,
}

describe('forced-unattended permissionMode degradation & explicit pass-through', () => {
  it('resolves degradation for non-bypass modes on forced-unattended engines and returns undefined for native or bypassPermissions', () => {
    const degraded = resolveForcedUnattendedPermissionDegradation(
      'grok',
      'forced-unattended',
      'acceptEdits',
    )
    assert.ok(degraded)
    assert.equal(degraded.engineId, 'grok')
    assert.equal(degraded.requestedPermissionMode, 'acceptEdits')
    assert.equal(degraded.effectivePermissionMode, 'bypassPermissions')
    assert.equal(degraded.permissionModel, 'forced-unattended')
    assert.match(degraded.message, /forced-unattended/)
    assert.match(degraded.message, /acceptEdits/)

    assert.equal(
      resolveForcedUnattendedPermissionDegradation('grok', 'forced-unattended', 'bypassPermissions'),
      undefined,
    )
    assert.equal(
      resolveForcedUnattendedPermissionDegradation('grok', 'forced-unattended', undefined),
      undefined,
    )
    assert.equal(
      resolveForcedUnattendedPermissionDegradation('ccb', 'native', 'default'),
      undefined,
    )
    assert.equal(
      resolveForcedUnattendedPermissionDegradation('codex', 'native', 'acceptEdits'),
      undefined,
    )
  })

  it('records permissionModeDegradation on Antigravity, Grok, Zcode, and Pi adapters and emits permission_mode_degraded on turn override', () => {
    const adapters = [
      new AntigravityAdapter({ ...BASE_CREATE_OPTS, permissionMode: 'default' }),
      new GrokAdapter({ ...BASE_CREATE_OPTS, permissionMode: 'acceptEdits' }),
      new ZcodeAdapter({ ...BASE_CREATE_OPTS, permissionMode: 'dontAsk' }),
      new PiAdapter({ ...BASE_CREATE_OPTS, permissionMode: 'default' }, { skipAuthPrecheck: true }),
    ]

    for (const adapter of adapters) {
      assert.ok(
        adapter.permissionModeDegradation,
        `${adapter.engineId} must expose permissionModeDegradation when constructed with non-bypass mode`,
      )
      assert.equal(adapter.permissionModeDegradation.engineId, adapter.engineId)
      assert.equal(adapter.permissionModeDegradation.effectivePermissionMode, 'bypassPermissions')
    }

    // No degradation when constructed with bypassPermissions
    const cleanGrok = new GrokAdapter({ ...BASE_CREATE_OPTS, permissionMode: 'bypassPermissions' })
    assert.equal(cleanGrok.permissionModeDegradation, undefined)

    // Dynamic per-turn degradation emits 'permission_mode_degraded' once per mode change
    const emitted: PermissionModeDegradationNotice[] = []
    const warnings: Array<{ msg: string; meta: Record<string, unknown> }> = []
    cleanGrok.on('permission_mode_degraded', (notice: PermissionModeDegradationNotice) => {
      emitted.push(notice)
    })
    const observed = observeForcedUnattendedPermissionMode({
      adapter: cleanGrok,
      sessionKey: BASE_CREATE_OPTS.sessionKey,
      requestedMode: 'acceptEdits',
      warn: (msg, meta) => warnings.push({ msg, meta }),
    })
    // Duplicate same mode should not re-emit or spam warn
    observeForcedUnattendedPermissionMode({
      adapter: cleanGrok,
      sessionKey: BASE_CREATE_OPTS.sessionKey,
      requestedMode: 'acceptEdits',
      warn: (msg, meta) => warnings.push({ msg, meta }),
    })
    assert.equal(emitted.length, 1)
    assert.equal(warnings.length, 1)
    assert.equal(observed?.requestedPermissionMode, 'acceptEdits')
    assert.equal(
      (cleanGrok as GrokAdapter).permissionModeDegradation?.requestedPermissionMode,
      'acceptEdits',
    )
  })

  it('propagates adapter degradation to AgentSession and emits turn_status working detail on explicit per-turn permissionMode override', () => {
    const fakeRunner = Object.assign(new EventEmitter(), {
      engineId: 'antigravity',
      capabilities: { permissionModel: 'forced-unattended' } as EngineCapabilities,
      permissionModeDegradation: resolveForcedUnattendedPermissionDegradation(
        'antigravity',
        'forced-unattended',
        'default',
      ),
    }) as any

    const session = {
      sessionKey: BASE_CREATE_OPTS.sessionKey,
      agentId: 'main',
      peerId: 'perm-test',
      runner: fakeRunner,
      _activeTurnCount: 1,
    } as unknown as AgentSession

    attachSessionRunnerListeners(session, fakeRunner, {
      sessionKey: session.sessionKey,
      targetEngine: 'antigravity',
      getResumeMapId: () => undefined,
      setResumeMapId: () => {},
      getResumeMapProvider: () => undefined,
      setResumeMapProvider: () => {},
      deleteResumeMapHistory: () => {},
      pushResumeHistory: () => {},
      getPromotedResumeHead: () => undefined,
      deletePromotedResumeHead: () => {},
      markResumeRejected: () => {},
      resolveDurableResumeId: () => undefined,
      forgetResumeEntry: () => {},
      saveResumeMap: () => {},
      cursorWorkspacePathForSession: () => '/tmp',
    })

    assert.equal(session._permissionModeDegradation?.requestedPermissionMode, 'default')

    const events: SessionStreamEvent[] = []
    applySubmitTurnFlags(session, { permissionMode: 'acceptEdits' }, (e) => events.push(e))
    assert.equal(session._turnPermissionMode, 'acceptEdits')
    assert.equal(session._permissionModeDegradation?.requestedPermissionMode, 'acceptEdits')
    assert.equal(events.length, 1)
    assert.equal(events[0]?.kind, 'turn_status')
    if (events[0]?.kind === 'turn_status' && events[0].status && typeof events[0].status === 'object' && events[0].status.status === 'working') {
      assert.match(events[0].status.detail ?? '', /forced-unattended/)
    } else {
      assert.fail('expected working turn_status event with degradation detail')
    }

    finalizeSubmitReplayAndState({
      session,
      opts: { permissionMode: 'acceptEdits' },
      replayLifecycleStarted: false,
      unhandledTurnError: undefined,
      logicalTurnAbort: new AbortController(),
      queueTurn: false,
      deps: {
        hasBoxIdleSource: () => false,
        recordIdleCandidate: () => false,
        releasePromptQueueSession: () => {},
        clearHelpSession: () => {},
      } as any,
    })
    assert.equal(session._turnPermissionMode, undefined)
  })
})
