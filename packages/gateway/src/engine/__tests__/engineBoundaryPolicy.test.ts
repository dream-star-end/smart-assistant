import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ANTIGRAVITY_ENGINE_MODEL_IDS, STATIC_KEY_INBOUND_MODEL_IDS } from '@openclaude/protocol'
import { preheatRequiresRoute } from '../../contracts/enginePreheat.js'
import {
  getCatalogEngineCapabilities,
  isRemoteCodexEffortBackend,
  supportsLocalNativeEffortTarget,
  supportsNativeEffortEngine,
} from '../engineAdapter.js'
import { isBilledAdvisorMasterAdmittedEngine, isDeliberationCandidate } from '../engineDelegateCapabilities.js'
import { nativeHookTool } from '../nativeDelegation.js'
import { nativeReceiptMode } from '../nativeReceiptPolicy.js'

test('catalog-only policies never promote a provider alias or an unknown engine', () => {
  for (const engine of ['codex-native', 'claude-subscription', 'unknown', 'constructor', '__proto__', '']) {
    assert.equal(getCatalogEngineCapabilities(engine), undefined)
    assert.equal(isBilledAdvisorMasterAdmittedEngine(engine), false)
    assert.equal(supportsNativeEffortEngine(engine), false)
    assert.equal(supportsLocalNativeEffortTarget(engine, undefined), false)
    assert.equal(preheatRequiresRoute(engine), false)
    assert.equal(nativeReceiptMode(engine), 'observed')
  }
  assert.equal(preheatRequiresRoute(undefined), false)
})

test('route-pinned preheat and native effort do not conflate local and remote execution', () => {
  for (const engine of ['ccb', 'codex', 'antigravity', 'grok', 'cursor', 'zcode', 'pi']) {
    assert.equal(preheatRequiresRoute(engine), engine === 'codex')
    assert.equal(supportsNativeEffortEngine(engine), engine === 'codex')
    assert.equal(supportsLocalNativeEffortTarget(engine, undefined), engine === 'codex')
    assert.equal(supportsLocalNativeEffortTarget(engine, { lane: 'remote' }), false)
    assert.equal(getCatalogEngineCapabilities(engine)?.billingMode === 'proxy', engine === 'ccb')
    assert.equal(isBilledAdvisorMasterAdmittedEngine(engine), engine === 'codex' || engine === 'antigravity')
    assert.equal(isDeliberationCandidate({ engine, available: true }), engine !== 'cursor')
    assert.equal(isDeliberationCandidate({ engine, available: false }), false)
  }
})

test('Codex effort options require a v4 Codex transport; the local gate remains local-only', () => {
  const remote = { kind: 'remote-driver-v4', driverId: 'codex' } as const
  assert.equal(isRemoteCodexEffortBackend(undefined), false)
  assert.equal(isRemoteCodexEffortBackend(remote), true)
  assert.equal(supportsLocalNativeEffortTarget('codex', remote), false)
  assert.equal(isRemoteCodexEffortBackend({ ...remote, driverId: 'cc' }), false)
  assert.equal(isRemoteCodexEffortBackend({ ...remote, kind: 'codex-app-server-v1' }), false)
})

test('native tool signatures distinguish early parser receipts from late managed evidence', () => {
  for (const tool of ['Agent', 'task', 'TASK']) {
    const signature = nativeHookTool(tool)
    assert.ok(signature?.requiresCallId)
    assert.equal(signature.engine, 'ccb')
    assert.equal(signature.matchesModel(STATIC_KEY_INBOUND_MODEL_IDS[0]!), true)
    assert.equal(nativeReceiptMode(signature.engine), 'parsed-placeholder')
  }
  const agy = nativeHookTool('INVOKE_SUBAGENT')
  assert.ok(agy)
  assert.equal(agy.engine, 'antigravity')
  assert.equal(agy.requiresCallId, false)
  assert.equal(agy.matchesModel(ANTIGRAVITY_ENGINE_MODEL_IDS[0]!), true)
  assert.equal(nativeReceiptMode(agy.engine), 'observed')
  assert.equal(nativeReceiptMode('codex'), 'managed-evidence')
  assert.equal(nativeHookTool('spawn_agent'), undefined)
  assert.equal(nativeHookTool('Agent '), undefined)
})
