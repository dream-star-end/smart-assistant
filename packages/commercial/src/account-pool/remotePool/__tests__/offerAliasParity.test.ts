import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RemoteProbeSnapshot, RequiredTurnCapabilities } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { resolveProbedUpstreamModel } from '../modelResolution.js'
import { loadRemoteDriverRegistry } from '../registry.js'
import {
  doesRemoteProfileSatisfyCapabilities,
  selectSelfhostRemoteDriverViaUnifiedRouter,
} from '../remoteDriverRouterSelection.js'

// OCV5-1624: admins can publish an upstream alias, whereas the probe lists transport IDs.
// Use the real candidate router and the capability recheck; only offer storage is in memory.
const canonicalModel = 'antigravity-orchestrator-neon-remote'
const alias = 'antigravity-orchestrator-neon'
const exact = 'gemini-pro-orchestrator-neon'
const observedAt = '2026-12-03T05:27:00Z'
const registry = loadRemoteDriverRegistry()
const reg = registry.get('antigravity')!
const target = {
  upstreamModelId: exact,
  displayName: 'Orchestrator Neon',
  supportedEfforts: ['low', 'medium', 'high'],
  defaultEffort: 'high',
  supportsAdaptiveThinking: true,
  supportsVision: false,
}
const other = {
  ...target,
  upstreamModelId: 'gemini-4-neon-high',
  displayName: 'Neon High',
  supportedEfforts: [...target.supportedEfforts, 'xhigh'],
  supportsVision: true,
}

function offer(upstreamModelId: string, reverse: boolean) {
  const probeSnapshot: RemoteProbeSnapshot = {
    schemaVersion: 4,
    driverId: reg.driverId,
    engineId: reg.engineId,
    driverVersion: reg.driverVersion,
    source: 'cli:models',
    freshness: 'cli-observed',
    authPresent: true,
    accountObserved: true,
    cliVersion: '1.5.18',
    cliSha256: 'a'.repeat(64),
    rawResponseSha256: 'b'.repeat(64),
    observedAt,
    models: reverse ? [target, other] : [other, target],
  }
  const row = {
    driver_id: reg.driverId,
    profile_id: 'profile-neon',
    node_id: 'node-neon',
    execution_ready: true,
    canonical_model_id: canonicalModel,
    upstream_model_id: upstreamModelId,
    probe_snapshot: probeSnapshot,
  }
  const pool = {
    async query(sql: string) {
      if (sql.includes('FROM remote_model_offers')) return { rows: [row] }
      if (sql.includes('remote_agent_bindings') || sql.includes('model_logical_pool_bindings'))
        return { rows: [] }
      throw new Error('Unexpected storage read')
    },
  } as unknown as Pool
  return {
    signedModel: resolveProbedUpstreamModel(reg.driverId, upstreamModelId, probeSnapshot),
    route: (requiredCapabilities: RequiredTurnCapabilities) =>
      selectSelfhostRemoteDriverViaUnifiedRouter(pool, {
        remotePoolV4: true,
        engine: reg.authorityEngine,
        canonicalModel,
        uid: 42,
        sessionKey: 'agent:main:webchat:dm:offer_alias_parity',
        requiredCapabilities,
      }),
    recheck: (requiredCapabilities: RequiredTurnCapabilities) =>
      doesRemoteProfileSatisfyCapabilities({
        canonicalModel,
        upstreamModelId,
        probeSnapshot,
        reg,
        requiredCapabilities,
        observedAt,
      }),
  }
}

for (const id of [alias, exact]) {
  for (const reverse of [false, true]) {
    test(`upstream ${id} / reverse=${reverse}: selection and recheck agree with signing`, async () => {
      const candidate = offer(id, reverse)
      assert.equal(candidate.signedModel, exact)
      assert.equal(candidate.recheck({ reasoningEffort: 'high' }), true)
      const selected = await candidate.route({ reasoningEffort: 'high' })
      assert.equal(selected.source, 'unified_placement_router')
      assert.ok(selected.routeResult?.ok)
      const capability = selected.routeResult.matchedCapability.matchedModel
      assert.deepEqual(capability?.supportedEfforts, target.supportedEfforts)
      assert.equal(capability?.upstreamModelId, candidate.signedModel)
      for (const required of [{ reasoningEffort: 'xhigh' }, { needsVision: true }] as const) {
        assert.equal(candidate.recheck(required), false)
        await assert.rejects(candidate.route(required), /CAPABILITY_UNSATISFIED/)
      }
    })
  }
}

test('unknown offer cannot borrow capabilities even with an unrelated model in first position', async () => {
  const candidate = offer('not-a-probed-model', false)
  assert.equal(candidate.signedModel, null)
  assert.equal(candidate.recheck({ needsVision: true }), false)
  assert.equal((await candidate.route({})).driverId, null)
})
