import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OFFICIAL_ACCOUNT_PROVIDERS, accountCapabilities, assertSnapshotProvider,
  hasCursorSession, isCodexAccountProvider, isOfficialAccountProvider, poolMemberIdentity,
} from '../providers/accountCapabilities.js'
import {
  glm53Efforts, glm53SwitchTarget, implicitProbeDriver, matchesCcbRoute, matchesCodexDriverRoute, remoteModelBase,
} from '../providers/engineRouting.js'

test('official account policy keeps partition, egress, identity and usage independent', () => {
  assert.deepEqual(OFFICIAL_ACCOUNT_PROVIDERS, ['claude', 'codex', 'grok', 'cursor'])
  const rows = OFFICIAL_ACCOUNT_PROVIDERS.map((provider) => {
    assert.ok(isOfficialAccountProvider(provider))
    const p = accountCapabilities(provider)
    assert.ok(Object.isFrozen(p))
    return [p.egress, p.partition, p.requiresRefresh, p.acceptsPrincipal,
      p.requiresAccountUuid, p.managesContainerBindings, p.usesSand, p.usage]
  })
  assert.deepEqual(rows, [
    ['exclusive', 'shared', false, false, true, false, false, null],
    ['required', 'codex-pool', true, false, false, true, false, null],
    ['required', 'instance', true, true, false, false, false, 'credits'],
    ['direct', 'shared', false, false, false, false, true, 'session'],
  ])
  for (const value of [undefined, null, {}, ['codex'], ['cursor'], 'constructor', '__proto__', 'Codex', ' cursor']) {
    assert.equal(isOfficialAccountProvider(value), false)
    assert.equal(isCodexAccountProvider(value), false)
    const p = accountCapabilities(value)
    assert.equal(p.egress, 'required')
    assert.equal(p.usesSand || p.acceptsPrincipal || p.managesContainerBindings, false)
    assert.equal(p.usage, null)
  }
})

test('Box display labels and session usage distinguish API keys, sessions and ordinary subscriptions', () => {
  for (const provider of [...OFFICIAL_ACCOUNT_PROVIDERS, 'box']) {
    for (const kind of ['api_key', 'session', null]) {
      const account = { provider, cursor_credential_kind: kind }
      assert.equal(hasCursorSession(account), provider === 'cursor' && kind === 'session')
      assert.deepEqual(poolMemberIdentity(account), {
        service: provider === 'cursor' ? 'box' : provider,
        credentialType: provider === 'cursor' && kind === 'api_key' ? 'api_key' : 'subscription',
      })
    }
  }
})

test('snapshot reader rejects every foreign provider even with shared refresh or partition rules', () => {
  for (const reader of ['codex', 'grok', 'cursor'] as const) {
    assert.doesNotThrow(() => assertSnapshotProvider(reader, reader, 42n))
    for (const actual of [...OFFICIAL_ACCOUNT_PROVIDERS, 'unknown', [reader]]) {
      if (actual === reader) continue
      const label = reader[0]!.toUpperCase() + reader.slice(1)
      assert.throws(() => assertSnapshotProvider(reader, actual, 42n), {
        name: 'TypeError',
        message: `get${label}TokenSnapshot called on non-${reader} account 42 (provider=${actual})`,
      })
    }
  }
})

test('catalog identity checks keep transport, upstream and context window together', () => {
  const row = { engine: 'ccb', provider_id: 'moonshot', upstream_model_id: 'm', context_window: 1_048_576 }
  assert.ok(matchesCcbRoute(row, 'moonshot', 'm', 1_048_576))
  for (const drift of [{ engine: 'codex' }, { provider_id: 'opencodego' }, { upstream_model_id: null },
    { context_window: 1_000_000 }]) {
    assert.equal(matchesCcbRoute({ ...row, ...drift }, 'moonshot', 'm', 1_048_576), false)
  }
  const source = { engine: 'ccb', provider_id: 'zai' }
  const target = { engine: 'zcode', provider_id: 'zcode' }
  assert.deepEqual(glm53SwitchTarget(source, 'ccb-to-zcode'), target)
  assert.deepEqual(glm53SwitchTarget(target, 'zcode-to-ccb'), source)
  for (const direction of ['ccb-to-zcode', 'zcode-to-ccb'] as const) {
    assert.equal(glm53SwitchTarget({ ...source, provider_id: target.provider_id }, direction), null)
    assert.equal(glm53SwitchTarget({ ...target, provider_id: source.provider_id }, direction), null)
  }
  glm53Efforts('ccb').pop()
  assert.deepEqual(glm53Efforts('ccb'), ['high', 'max'])
  assert.deepEqual(glm53Efforts('zcode'), [])
})

test('Codex remote profiles require the exact engine and both registered route IDs', () => {
  const driver = { driverId: 'codex', engineId: 'codex' }
  const profile = { engine: 'codex', driver_id: driver.driverId, engine_id: driver.engineId }
  assert.ok(matchesCodexDriverRoute(profile, driver))
  for (const drift of [
    { engine: 'cc' }, { engine: 'Codex' }, { engine: ['codex'] }, { engine: undefined },
    { driver_id: 'cc' }, { engine_id: 'ccb' },
  ]) {
    assert.equal(matchesCodexDriverRoute({ ...profile, ...drift }, driver), false)
  }
})

test('implicit remote drivers remain a strict subset and alias rules are transport-specific', () => {
  for (const engine of ['cc', 'codex', 'antigravity']) assert.equal(implicitProbeDriver(engine), engine)
  for (const engine of [null, ['codex'], 'grok-build', 'ccb', 'constructor', ' codex']) {
    assert.equal(implicitProbeDriver(engine), '')
  }
  const aliases = new Map([['gemini-pro-orchestrator-neon', 'antigravity-orchestrator-neon']])
  assert.equal(remoteModelBase('antigravity', ' Gemini-Pro-Orchestrator-neon ', aliases), 'antigravity-orchestrator-neon')
  assert.equal(remoteModelBase('antigravity', 'claude-opus-5-5-high', aliases), 'antigravity-claude-opus-5.5')
  assert.equal(remoteModelBase('cc', 'claude-opus-5-5-high', aliases), 'claude-opus-5-5-high')
})
