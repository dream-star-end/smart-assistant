import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type AutoDreamPolicyReads, readAutoDreamFeature, readAutoDreamPolicy } from '../user/autoDream.js'

function sources(prefs: { auto_dream_enabled?: boolean; auto_optimizer_enabled?: boolean; auto_dream_enhanced?: boolean }) {
  const calls: string[] = []
  const reads: AutoDreamPolicyReads = {
    async eligible(id) { calls.push(`eligible:${id}`); return true },
    async model(mode) { calls.push(mode); return { modelId: mode, model: { label: 'model' } } },
    async telemetry(id) { calls.push(`telemetry:${id}`); return { ready: true, blockers: [] } },
    async installed(id) { calls.push(`installed:${id}`); return [{ slug: 'demo', kind: 'skill', private: true }] },
    async snapshot(id) {
      calls.push(`snapshot:${id}`)
      return { prefs, updated_at: '', authorizationEpoch: 'a'.repeat(32), learningEpoch: 'b'.repeat(32) }
    },
  }
  return { calls, reads }
}

test('a disabled run never consults entitlements, readiness or installed plugins', async () => {
  const { calls, reads } = sources({})
  assert.deepEqual(await readAutoDreamPolicy(reads, 9n), { enabled: false })
  assert.deepEqual(calls, ['snapshot:9'])
})

test('legacy feature and policy agree on the model and never consult optimizer data', async () => {
  const { calls, reads } = sources({ auto_dream_enabled: true, auto_dream_enhanced: true })
  const feature = await readAutoDreamFeature(reads, 17n, true)
  assert.equal(feature.effective, true)
  assert.equal(feature.telemetry_ready, null)
  const policy = await readAutoDreamPolicy(reads, 17n)
  assert.ok(policy.enabled)
  assert.equal(policy.mode, 'legacy_memory_v1')
  assert.equal(policy.authorizationEpoch, 'a'.repeat(32))
  assert.equal(policy.learningEpoch, 'b'.repeat(32))
  assert.equal(policy.auditContext, undefined)
  assert.equal(policy.minIntervalHours, feature.min_interval_hours)
  assert.deepEqual(calls, ['eligible:17', 'legacy_memory_v1', 'snapshot:17', 'eligible:17', 'legacy_memory_v1'])
})

test('an unavailable readiness reader blocks both optimizer projections before a run touches plugins', async () => {
  const { calls, reads } = sources({ auto_optimizer_enabled: true })
  reads.telemetry = async () => { throw new Error('read failed') }
  const feature = await readAutoDreamFeature(reads, '31', false, true)
  assert.equal(feature.effective, false)
  assert.deepEqual(feature.telemetry_blockers, ['telemetry_unavailable'])
  assert.deepEqual(await readAutoDreamPolicy(reads, '31'), { enabled: false })
  assert.deepEqual(calls, ['eligible:31', 'optimizer_v2', 'snapshot:31'])
})

test('optimizer reads an owned snapshot before entitlement and exposes only slug and kind', async () => {
  const { calls, reads } = sources({ auto_optimizer_enabled: true })
  const policy = await readAutoDreamPolicy(reads, 11)
  assert.ok(policy.enabled)
  assert.equal(policy.mode, 'optimizer_v2')
  assert.equal(policy.authorizationEpoch, undefined)
  assert.deepEqual(policy.auditContext, { preferences: {}, installedPlugins: [{ slug: 'demo', kind: 'skill' }] })
  assert.deepEqual(calls, ['snapshot:11', 'telemetry:11', 'eligible:11', 'optimizer_v2', 'installed:11'])
})

test('non-eligible, catalog miss and telemetry blockers never read the optimizer audit context', async () => {
  for (const reason of ['plan', 'catalog', 'telemetry']) {
    const { calls, reads } = sources({ auto_optimizer_enabled: true })
    if (reason === 'plan') reads.eligible = async () => false
    if (reason === 'catalog') reads.model = async () => ({ modelId: 'missing', model: null })
    if (reason === 'telemetry') reads.telemetry = async () => ({ ready: false, blockers: ['link'] })
    assert.deepEqual(await readAutoDreamPolicy(reads, 2), { enabled: false })
    assert.ok(!calls.includes('installed:2'))
  }
})
