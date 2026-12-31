import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { modelReasoningPolicy } from '@openclaude/protocol'
import { randomUUID } from 'node:crypto'
import { sealAuthorityFieldsOrReject, withRemoteCodexTurnOptions } from '../ws/bridge/connectionAuthority.js'
import { toProtocolDescriptor } from '../ws/bridge/authorityCatalog.js'
import { projectCodexRemoteCapabilities, readRemoteCodexOptions, remoteCodexOptionsForProbe } from '../account-pool/codexRemoteProfile.js'
import { parseCapabilityProfile } from '../billing/modelCatalog.js'

// Actual node model/list records from the OCV5-746 rollout, not platform seed models.
const models = JSON.parse(readFileSync(new URL('./fixtures/codex-remote-model-list.json', import.meta.url), 'utf8'))
function profile(model: Record<string, any>) {
  return { probe_snapshot: { execution_snapshot: {
    version: 1, modelList: [model], modelCatalog: { models: [{ slug: model.model }] },
    cliSha256: 'a'.repeat(64), nativeSha256: 'b'.repeat(64), controllerSha256: 'c'.repeat(64),
  } } }
}
function project(supported: string[], def: string | null = 'low') {
  const model = { ...models[0], supportedReasoningEfforts: supported.map(reasoningEffort => ({ reasoningEffort })),
    defaultReasoningEffort: def }
  return projectCodexRemoteCapabilities(profile(model), model.model)
}

for (const model of models) test(`native ${model.model} projects only platform efforts and preserves its observed default`, () => {
  const input = profile(model), before = structuredClone(input)
  const projected = parseCapabilityProfile(`${model.model}-remote`, projectCodexRemoteCapabilities(input, model.model))
  assert.deepEqual(projected.reasoning.supported, modelReasoningPolicy(model.model).supported)
  assert.equal(projected.reasoning.codexModelDefault, model.defaultReasoningEffort)
  assert.equal(projected.supportsVision, false)
  assert.equal(projected.remote?.supports_fast, false)
  assert.equal(projected.remote?.observed_vision, true)
  assert.deepEqual(input, before, 'projection must not rewrite the native execution snapshot')
})

test('ultra filtering also applies if Luna starts advertising it', () => {
  const model = structuredClone(models.find((m: any) => m.model === 'gpt-6-luna'))
  model.supportedReasoningEfforts.push({ reasoningEffort: 'ultra', description: 'Automatic task delegation' })
  assert.deepEqual(projectCodexRemoteCapabilities(profile(model), model.model).reasoning,
    { supported: ['low', 'medium', 'high', 'xhigh', 'max'], codex_model_default: 'medium' })
})

test('turn-only levels are removed: observed subsets are neither expanded nor reordered', () => {
  assert.deepEqual(project(['max', 'persistent', 'low'], 'low').reasoning.supported, ['max', 'low'])
  assert.deepEqual(project(['max', 'ultra', 'low'], 'max').reasoning,
    { supported: ['max', 'low'], codex_model_default: 'max' })
  assert.deepEqual(project(['low']).reasoning, { supported: ['low'], codex_model_default: 'low' })
  assert.deepEqual(project([], null).reasoning, { supported: [], codex_model_default: null })
})

for (const supported of [['low', 'future'], ['low', 'ultra', 'future'], ['low', 'low'], ['low', 'ultra', 'ultra']]) {
  test(`unknown or duplicate native efforts remain rejected: ${supported}`, () => {
    assert.throws(() => project(supported), /CODEX_REASONING_PROFILE_INVALID/)
  })
}
for (const def of ['ultra', 'high', 'future']) test(`unusable observed default remains rejected: ${def}`, () => {
  assert.throws(() => project(['low', 'ultra'], def), /CODEX_REASONING_PROFILE_INVALID/)
})
test('ultra-only models cannot publish an ultra default', () => {
  assert.throws(() => project(['ultra'], 'ultra'), /CODEX_REASONING_PROFILE_INVALID/)
})

test('OCV5-1620: verified V4 options match observed capabilities, never the global efforts', () => {
  const probe = {
    schemaVersion: 4, driverId: 'codex', engineId: 'codex', driverVersion: '1.0.0', cliVersion: '0.180.0',
    source: 'codex-app-server:model/list', freshness: 'cli-observed', authPresent: true, accountObserved: true,
    observedAt: new Date().toISOString(), planType: 'pro', cliSha256: 'b'.repeat(64), rawResponseSha256: 'c'.repeat(64),
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'].map(upstreamModelId => ({
      upstreamModelId, displayName: upstreamModelId, defaultEffort: 'medium', supportsAdaptiveThinking: false,
      supportsVision: true, supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'persistent', 'ultra'],
    })),
  }
  const id = 'gpt-6.3-astra-remote'
  assert.deepEqual(remoteCodexOptionsForProbe(id, probe), { ultra: true, persistent: true, service_tiers: ['fast'] })
  assert.deepEqual(remoteCodexOptionsForProbe('gpt-6.2-sol-remote', probe),
    { ultra: true, persistent: false, service_tiers: ['fast', 'ultrafast'] })
  assert.deepEqual(remoteCodexOptionsForProbe('gpt-6-luna-remote', probe),
    { ultra: false, persistent: false, service_tiers: ['fast'] })
  assert.deepEqual(remoteCodexOptionsForProbe(id, { ...probe, cliVersion: '0.177.2' }),
    { ultra: false, persistent: false, service_tiers: ['fast'] })
  assert.equal(remoteCodexOptionsForProbe(id, { ...probe, models: probe.models.slice(1) }), undefined)
  assert.equal(remoteCodexOptionsForProbe(id, { ...probe, authPresent: false }), undefined)
  assert.equal(remoteCodexOptionsForProbe('gpt-6.3-astra', probe), undefined)
})

test('OCV5-1620: bridge binds per-turn options without changing the canonical route or saved effort', () => {
  const model = 'gpt-6.3-astra-remote'
  const input = { engine: 'codex', placement: 'remote_pool', canonicalModel: model,
    upstreamModelId: 'gpt-6.3-astra', capabilitySchemaVersion: 1, contextWindow: 200000,
    capabilityProfile: parseCapabilityProfile(model, project(['medium', 'xhigh', 'max'], 'medium')) }
  const descriptor = toProtocolDescriptor(input as never)
  assert.equal(descriptor.codexDefaultEffort, 'xhigh')
  assert.equal(toProtocolDescriptor({ ...input, capabilityProfile: parseCapabilityProfile(model,
    project(['medium'], 'medium')) } as never).codexDefaultEffort, 'medium')
  const frame = { model, clientMessageId: randomUUID(), channel: 'webchat', peer: { kind: 'dm' }, collabMode: 'solo' }
  const options = { ultra: true, persistent: true, service_tiers: ['fast'] as const }
  const run = (patch: object, allowed = options) => withRemoteCodexTurnOptions(
    { ...input, descriptor } as never, { ...frame, ...patch }, allowed)
  for (const effortLevel of ['ultra', 'persistent']) {
    assert.equal(run({ effortLevel })?.descriptor.capabilityProfile.codexTurnEffort, effortLevel)
    assert.equal(run({ effortLevel, model: 'gpt-6.3-astra' }), null)
    for (const patch of [{ channel: 'cron' }, { peer: { kind: 'group' } }, { collabMode: 'advisor' },
      { serviceTier: 'fast' }, { conversationMode: 'plan' }]) {
      assert.equal(run({ effortLevel, ...patch })?.descriptor, descriptor)
    }
  }
  // A lost capability on an otherwise eligible turn is not a stale cross-mode preference.
  assert.equal(run({ effortLevel: 'persistent' }, { ...options, persistent: false }), null)
  assert.equal(run({ effortLevel: 'ultra' }, { ...options, ultra: false }), null)
  assert.equal(run({ serviceTier: 'fast' })?.descriptor.capabilityProfile.codexServiceTier, 'fast')
  assert.equal(run({ serviceTier: 'ultrafast' }), null)
  assert.equal(descriptor.capabilityProfile.codexServiceTier, undefined)
  assert.equal(descriptor.capabilityProfile.codexTurnEffort, undefined)
  assert.deepEqual(descriptor.supportedEfforts, ['medium', 'xhigh', 'max'])
})

test('incompatible native options do not block ordinary cross-pool fallback or pin service tier', async () => {
  const model = 'gpt-6.3-astra-remote'
  for (const effortLevel of ['persistent', 'ultra']) {
    const attempts: unknown[] = []
    const drops: Array<boolean | undefined> = []
    const ctx = {
      uid: 42n, containerId: 1, userWs: { readyState: 3 }, readEpochAtSign: async () => 1n,
      shared: { deps: {
        cc5BackendSelector: async () => { throw new Error('REMOTE_LANE_UNAVAILABLE') },
        crossPoolFallbackSelector: async (input: { requiredCapabilities?: unknown }) => {
          attempts.push(input.requiredCapabilities)
          return { fallbackPool: 'local_pool' }
        },
      } },
    }
    await sealAuthorityFieldsOrReject(ctx as never, {
      exec: { engine: 'codex', placement: 'remote_pool', canonicalModel: model, securityEpoch: 1 } as never,
      inboundFrame: { model, effortLevel, serviceTier: 'fast', conversationMode: 'plan',
        channel: 'webchat', peer: { kind: 'dm' }, clientMessageId: randomUUID(), collabMode: 'solo' },
      turn: { sessionKey: 'agent:main:webchat:dm:ordinary' } as never,
      prepareLocalFallbackTransport: async params => {
        drops.push(params.dropNativeOptions)
        return null
      },
      log: null,
    })
    assert.deepEqual(attempts, [undefined])
    assert.deepEqual(drops, [true])
  }
})

test('OCV5-1659: readRemoteCodexOptions isolates bad probes and prefers healthy active current-driver pool over degraded or old-driver rows', async () => {
  const makeProbe = (cliVersion = '0.180.0', extra: Record<string, unknown> = {}) => ({
    schemaVersion: 4, driverId: 'codex', engineId: 'codex', driverVersion: '1.0.0', cliVersion,
    source: 'codex-app-server:model/list', freshness: 'cli-observed', authPresent: true, accountObserved: true,
    observedAt: new Date().toISOString(), planType: 'pro', cliSha256: 'b'.repeat(64), rawResponseSha256: 'c'.repeat(64),
    models: ['gpt-6.3-astra', 'gpt-6.2-sol'].map(upstreamModelId => ({
      upstreamModelId, displayName: upstreamModelId, defaultEffort: 'medium', supportsAdaptiveThinking: false,
      supportsVision: true, supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'persistent', 'ultra'],
    })),
    ...extra,
  })
  const id = 'gpt-6.3-astra-remote'
  const fullOptions = { ultra: true, persistent: true, service_tiers: ['fast'] }
  const mockPool = (rows: Array<Record<string, unknown>>) => ({
    query: async (sql: string) => {
      assert.match(sql, /p\.status = 'active' AND n\.status = 'active'\) AS healthy_active/)
      return { rows }
    },
  }) as never

  // 1. Degraded node (older CLI / missing model) must not strip healthy active pool options.
  const withDegraded = await readRemoteCodexOptions(mockPool([
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: makeProbe('0.180.0') },
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: false, probe: makeProbe('0.177.2') },
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: false, probe: makeProbe('0.180.0', { authPresent: false }) },
  ]), [id])
  assert.deepEqual(withDegraded.get(id), fullOptions)

  // 2. Rolling-upgrade old-driver node must not clear healthy active pool options.
  const withOldDriver = await readRemoteCodexOptions(mockPool([
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: makeProbe('0.180.0') },
    { id, upstream: 'gpt-6.3-astra', current_driver: false, healthy_active: true, probe: makeProbe('0.177.2') },
  ]), [id])
  assert.deepEqual(withOldDriver.get(id), fullOptions)

  // 3. Corrupt/malformed probe_snapshot row must be isolated with try/catch instead of throwing or clearing options.
  const withBadProbe = await readRemoteCodexOptions(mockPool([
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: { invalid: 'snapshot' } },
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: null },
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: makeProbe('0.180.0') },
  ]), [id])
  assert.deepEqual(withBadProbe.get(id), fullOptions)

  // 4. Intersection still applies across multiple healthy active current-driver nodes.
  const healthyIntersection = await readRemoteCodexOptions(mockPool([
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: makeProbe('0.180.0') },
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: makeProbe('0.177.2') },
  ]), [id])
  assert.deepEqual(healthyIntersection.get(id), { ultra: false, persistent: false, service_tiers: ['fast'] })

  // 5. Fallback to degraded pool only when zero healthy active candidates exist; empty when all unusable.
  const degradedOnly = await readRemoteCodexOptions(mockPool([
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: false, probe: makeProbe('0.177.2') },
  ]), [id])
  assert.deepEqual(degradedOnly.get(id), { ultra: false, persistent: false, service_tiers: ['fast'] })

  const noneUsable = await readRemoteCodexOptions(mockPool([
    { id, upstream: 'gpt-6.3-astra', current_driver: false, healthy_active: true, probe: makeProbe('0.180.0') },
    { id, upstream: 'gpt-6.3-astra', current_driver: true, healthy_active: true, probe: 'corrupt' },
  ]), [id])
  assert.equal(noneUsable.has(id), false)
})
