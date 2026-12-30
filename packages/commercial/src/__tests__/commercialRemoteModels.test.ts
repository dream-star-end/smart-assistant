import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import type { Pool } from 'pg'
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import { publishRemoteModelOffers } from '../account-pool/remoteBrainPool.js'
import { computeProbeFingerprintTs } from '../account-pool/remotePool/driftCoordinator.js'
import { syncProfileOffersCatalogState } from '../account-pool/remotePool/verificationCatalog.js'
import { loadRemoteDriverRegistry } from '../account-pool/remotePool/registry.js'
import { signAccess } from '../auth/jwt.js'
import { patchPricing } from '../admin/pricing.js'
import { canUseModel } from '../billing/authzModels.js'
import { ModelCatalogSnapshot, type ModelCatalogEntry, type ModelCatalogPricing } from '../billing/modelCatalog.js'
import { PricingCache } from '../billing/pricing.js'
import { configRegistry } from '../configRegistry/index.js'
import { initializeModelAvailability, isCommercialRemotePoolEnabled } from '../configRegistry/modelAvailability.js'
import { handleSessionPreheat, type SessionPreheatHttpDeps } from '../http/admin/remotePool.js'
import { projectDeveloperApiModels } from '../http/proxy/externalModels.js'

const local = 'gpt-6.2-astra'
const remote = `${local}-remote`
const alias = 'other-name'
const placementOnly = 'opaque-model'
const suffixOnly = 'legacy-remote'
const entries = [local, remote, placementOnly, suffixOnly].map((modelId, i): ModelCatalogEntry => ({
  entryId: i + 1, modelId, engine: 'codex', providerId: 'codex', upstreamModelId: local,
  contextWindow: 200_000, state: 'active', lockVersion: 0, capabilitySchemaVersion: 1,
  placement: modelId === local || modelId === suffixOnly ? 'local' : 'remote_pool',
  capabilityProfile: { supportsVision: false, reasoning: { supported: [], codexModelDefault: null },
    ccb: { capabilityZero: false, supportsThinking: false } },
}))
const user = { uid: 42, role: 'user' as const, grantedModelIds: new Set<string>() }
const admin = { ...user, uid: 1, role: 'admin' as const }
const granted = { ...user, grantedModelIds: new Set([remote]) }

function catalog(epoch = 1n, attrs: Partial<ModelCatalogPricing> = {}) {
  const pricing = new Map<string, ModelCatalogPricing>()
  for (const { modelId } of entries) {
    pricing.set(modelId, {
      modelId, displayName: modelId, inputPerMtok: 1n, outputPerMtok: 2n, cacheReadPerMtok: 0n,
      cacheWritePerMtok: 0n, multiplier: '1.000', visibility: 'public', sortOrder: 1, defaultEffort: null,
      ...(modelId === remote ? attrs : {}),
    })
  }
  return new ModelCatalogSnapshot({ entries, aliases: new Map([[alias, 2]]), pricing, securityEpoch: epoch })
}

function boot(enabled = true, allowedUids: string[] = []) {
  initializeModelAvailability({
    status: 'ok', flavor: 'commercial', manifestPath: '/fixture/flavor.manifest.json',
    manifest: {
      flavor: 'commercial', schema: 1, builder: 'deploy-v5.sh', sourceCommit: 'a'.repeat(40),
      expectedHosts: [], expectedRoots: [], expectedDbNames: [], guardGeneration: 1,
    },
  }, () => assert.fail('commercial must not load selfhost policy'))
  configRegistry.applyDbSnapshot(new Map([
    ['remote_pool_v4_enabled', { value: { enabled, allowedUids }, updatedAt: new Date(0).toISOString(), updatedBy: '1' }],
  ]), 1n)
}

test('commercial rollout and explicit canonical grants are independent; disabled defaults fail closed', () => {
  const snapshot = catalog()
  assert.equal(isCommercialRemotePoolEnabled(), false)
  assert.equal(snapshot.canUseModel(admin, remote), false)
  boot(false)
  assert.equal(snapshot.canUseModel(admin, alias), false)
  boot(true, ['42'])
  assert.equal(snapshot.canUseModel(admin, remote), false)
  assert.equal(snapshot.canUseModel(user, remote), false)
  assert.equal(snapshot.canUseModel(granted, alias), true)
  boot()
  assert.equal(snapshot.canUseModel(admin, remote), true)
  assert.equal(snapshot.canUseModel({ ...admin, uid: 0 }, remote), false)
  assert.equal(snapshot.canUseModel({ ...granted, deniedModelIds: new Set([remote]) }, alias), false)
})

test('commercial public pricing cannot leak remote aliases or subscription lock rows; local models unchanged', () => {
  boot()
  const snapshot = catalog()
  for (const scope of [user, { ...user, uid: 0 }, { ...user, grantedModelIds: new Set([alias, local]) }]) {
    assert.deepEqual(snapshot.listForUser(scope).map(row => row.modelId), [local])
    assert.equal(snapshot.canUseModel(scope, alias), false)
    assert.deepEqual(snapshot.aliasesForUser(scope), {})
    const api = projectDeveloperApiModels({ catalogSnapshot: snapshot, authz: scope })
    assert.deepEqual(api.map(row => row.info.canonical_id), [local])
    assert.ok(api.every(row => !row.info.aliases.includes(remote)))
  }
  assert.deepEqual(snapshot.listForUser(granted).map(row => row.modelId), [local, remote])
  assert.deepEqual(snapshot.aliasesForUser(granted), { [alias]: remote })
  const gated = catalog(2n, { visibility: 'admin', minPlanCode: 'max', minPlanTier: 5 })
  assert.deepEqual(gated.listLockedForUser(user), [])
  assert.deepEqual(gated.listLockedForUser(granted).map(row => row.modelId), [remote])
  assert.equal(gated.canUseModel(admin, remote), false)
  assert.equal(gated.canUseModel({ ...granted, userPlanTier: 5 }, remote), true)
  assert.equal(gated.canUseModel({ ...user, userPlanTier: 5 }, remote), false)
  assert.equal(catalog(3n, { visibility: 'hidden' }).canUseModel(admin, remote), false)
})

test('commercial pricing cannot turn a remote model into a public one', async () => {
  boot()
  await assert.rejects(patchPricing(remote, { visibility: 'public' }, { adminId: 1 }), /invalid_remote_model_visibility/)
})

test('fallback pricing list and direct proxy access enforce the same placement and suffix ceiling', () => {
  boot()
  const pricing = new PricingCache()
  pricing._setForTests(entries.map(row => ({
    model_id: row.modelId, display_name: row.modelId, placement: row.placement, visibility: 'public',
    enabled: true, multiplier: '1.000', input_per_mtok: 1n, output_per_mtok: 2n, cache_read_per_mtok: 0n,
    cache_write_per_mtok: 0n, sort_order: 1, default_effort: null, extra_system_prompt: null, updated_at: new Date(0),
  })))
  assert.deepEqual(pricing.listPublic().map(row => row.id), [local])
  for (const scope of [user, granted, admin]) {
    const expected = catalog().listForUser(scope).map(row => row.modelId)
    assert.deepEqual(pricing.listForUser(scope).map(row => row.id).sort(), expected.slice().sort())
    for (const { modelId } of entries) {
      assert.equal(canUseModel({ pricing }, { ...scope, modelId }), expected.includes(modelId))
    }
  }
})

test('preheat fences the physical model before either transport, including on revoke', async () => {
  boot()
  const jwtSecret = 'session-preheat-remote-fixture-'.repeat(2)
  const { token } = await signAccess({ sub: '42', role: 'admin' }, jwtSecret)
  let epoch = 10n
  const seen: string[] = []
  const deps: Partial<SessionPreheatHttpDeps> = {
    jwtSecret, isSelfhostV5: false,
    verifyActiveAccount: async uid => uid === '42',
    resolvePreheatTarget: async () => ({ isRemote: true, canonicalModelId: alias }),
    modelCatalog: { assertFresh: async () => catalog(epoch) },
    loadUserModelAuthz: async (uid, requiredEpoch) => {
      assert.equal(uid, 42n)
      assert.equal(requiredEpoch, epoch)
      return epoch === 11n ? granted : user
    },
    preheatRemoteSession: async input => {
      seen.push(input.canonicalModelId)
      return { preheated: true }
    },
    preheatUserContainer: async input => { seen.push(input.modelId ?? '') },
  }
  const dispatch = () => {
    const req = Object.assign(Readable.from([JSON.stringify({ modelId: local, sessionId: 'web_remote_1234' })]), {
      headers: { authorization: `Bearer ${token}` }, method: 'POST', url: '/api/sessions/preheat',
    }) as IncomingMessage
    const res = { setHeader() {}, end() {} } as unknown as ServerResponse
    return handleSessionPreheat(req, res, {} as never, deps as SessionPreheatHttpDeps)
  }
  await assert.rejects(dispatch(), { status: 403 })
  assert.deepEqual(seen, [])
  epoch++
  await dispatch()
  assert.deepEqual(seen, [remote, remote])
  epoch++
  await assert.rejects(dispatch(), { status: 403 })
  assert.deepEqual(seen, [remote, remote])
})

test('V4 Codex publishes only verified, exactly observed models with commercial price and plan', async () => {
  boot()
  const profile = verifiedProfile()
  let priced = true
  let state = 'active'
  let drift = false
  let committed = false
  let tightened = false
  const client = {
    release() {},
    async query(raw: string, params: unknown[] = []) {
      const sql = raw.trim().replace(/\s+/g, ' ')
      if (sql === 'BEGIN') committed = false
      else if (sql === 'COMMIT') committed = true
      else if (sql === 'ROLLBACK') committed = false
      else if (sql.includes('FROM remote_agent_profiles p')) return { rows: [profile] }
      else if (sql.startsWith('SELECT COUNT(*)')) return { rows: [{ cnt: '0' }] }
      else if (sql.startsWith('SELECT p.*, o.upstream_model_id')) return { rows: [{ ...profile, upstream_model_id: local }] }
      else if (sql.startsWith('SELECT entry_id, state')) return { rows: state ? [{
        entry_id: 55, state, placement: 'remote_pool', engine: 'codex', provider_id: 'codex',
        upstream_model_id: local,
        capability_profile: {
          ccb: { supports_thinking: false, capability_zero: false },
          reasoning: { supported: ['medium', 'xhigh'], codex_model_default: 'xhigh' }, supports_vision: !drift,
        },
      }] : [] }
      else if (sql.startsWith('INSERT INTO remote_model_offers')) return { rows: [{ id: 'offer', profile_id: profile.id }] }
      else if (sql.startsWith('SELECT input_per_mtok')) {
        assert.equal(params[2], true)
        return { rows: priced ? [{
          input_per_mtok: '111', output_per_mtok: '222', cache_read_per_mtok: '11', cache_write_per_mtok: '10',
          multiplier: '1.300', visibility: 'public', min_plan_code: 'max',
        }] : [] }
      } else if (sql.startsWith('SELECT context_window')) return { rows: [{ context_window: 400000 }] }
      else if (sql.startsWith('UPDATE model_pricing')) {
        assert.match(sql, /SET visibility = 'admin'.*AND visibility = 'public'/)
        assert.deepEqual(params[0], [remote])
        tightened = true
      } else {
        assert.fail(`unexpected publisher statement: ${sql}`)
      }
      return { rows: [], rowCount: 0 }
    },
  }
  const pool = { connect: async () => client } as unknown as Pool
  const publish = (upstream = local, canonical = `${upstream}-remote`) => publishRemoteModelOffers({
    profile_id: profile.id,
    offers: [{ upstream_model_id: upstream, canonical_model_id: canonical, base_display_name: upstream }],
  }, pool)
  const result = await publish()
  assert.equal(result[0]?.catalog_state, 'active')
  assert.ok(committed && tightened)
  await assert.rejects(publish(local, 'other-remote'), /CODEX_CANONICAL_MODEL_MISMATCH/)
  await assert.rejects(publish('future-model'), /CODEX_MODEL_NOT_OBSERVED/)
  assert.equal(committed, false)
  for (state of ['', 'disabled', 'staged']) {
    await assert.rejects(publish(), /REMOTE_CONTROLLED_STAGING_REQUIRED/)
  }
  state = 'active'
  drift = true
  await assert.rejects(publish(), /REMOTE_CONTROLLED_STAGING_REQUIRED/)
  drift = false
  priced = false
  await assert.rejects(publish(), /REMOTE_ACTIVE_BASE_PRICE_REQUIRED/)
  priced = true
  profile.execution_ready = false
  await assert.rejects(publish(), /CODEX_EXECUTION_NOT_READY/)
  profile.execution_ready = true
  profile.verified_fingerprint = '0'.repeat(64)
  await assert.rejects(publish(), /CODEX_EXECUTION_NOT_READY/)
  assert.equal(committed, false)
})


function verifiedProfile() {
  const driver = loadRemoteDriverRegistry().get('codex')!
  const probe: RemoteProbeSnapshot = {
    schemaVersion: 4, engineId: driver.engineId, driverId: driver.driverId, driverVersion: driver.driverVersion,
    source: 'codex-app-server:model/list', freshness: 'cli-observed', authPresent: true, accountObserved: true,
    cliVersion: '1.0.0', cliSha256: 'b'.repeat(64), rawResponseSha256: 'c'.repeat(64),
    observedAt: new Date().toISOString(),
    models: [{
      upstreamModelId: local, displayName: local, supportedEfforts: ['medium', 'xhigh', 'ultra', 'persistent'],
      defaultEffort: 'xhigh', supportsAdaptiveThinking: false, supportsVision: true,
    }],
  }
  const manifest = {
    backendKind: 'remote-driver-v4', policySha256: 'a'.repeat(64),
    coreDigest: driver.coreDigest, driverDigest: driver.driverDigest,
    pendingModelAdditions: { upstreamModelIds: ['future-model'] },
  }
  const profile = {
    id: 'profile', engine: 'codex', engine_id: driver.engineId, driver_id: driver.driverId,
    last_probe_ok_at: new Date(), execution_manifest: manifest, execution_ready: true,
    verified_fingerprint: computeProbeFingerprintTs(probe, manifest), probe_snapshot: probe,
  }
  return profile
}

test('commercial activation only through verified admin-priced staging, never catalog DML', async () => {
  boot()
  const profile = verifiedProfile()
  let visibility = 'admin'
  let state = 'staged'
  let denyTrigger = false
  let activated = 0
  let outcome = ''
  const query = async (raw: string, params: unknown[] = []) => {
    const sql = raw.trim().replace(/\s+/g, ' ')
    if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT') outcome = sql
    else if (sql.startsWith('SELECT DISTINCT canonical_model_id')) return { rows: [{ canonical_model_id: remote }] }
    else if (sql.startsWith('SELECT c.entry_id')) {
      assert.match(sql, /FOR UPDATE OF m$/)
      return { rows: [{ entry_id: '55', state, visibility, enabled: state === 'active' }] }
    } else if (sql.startsWith('SELECT p.*, o.upstream_model_id')) {
      return { rows: [{ ...profile, upstream_model_id: local }] }
    } else if (sql.startsWith('UPDATE model_pricing')) {
      assert.deepEqual(params, [remote, '55'])
      assert.match(sql, /NOT m.enabled AND m.visibility = 'admin'/)
      if (!denyTrigger) activated++
      return { rows: [{ enabled: !denyTrigger }] }
    } else if (sql.startsWith('SELECT 1 FROM model_catalog')) {
      assert.deepEqual(params, ['55'])
      return { rows: [{ ok: 1 }] }
    } else if (!sql.startsWith('UPDATE model_logical_pool_bindings')) {
      assert.fail(`unexpected commercial sync SQL: ${sql}`)
    }
    return { rows: [], rowCount: 0 }
  }
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool
  const sync = () => syncProfileOffersCatalogState(pool, profile.id)
  profile.execution_ready = false
  assert.equal((await sync())[0]?.catalogState, 'staged')
  profile.execution_ready = true
  state = 'disabled'
  assert.equal((await sync())[0]?.catalogState, 'disabled')
  state = 'staged'
  visibility = 'public'
  await assert.rejects(sync(), /MODEL_DENIED/)
  assert.equal(outcome, 'ROLLBACK')
  visibility = 'admin'
  denyTrigger = true
  await assert.rejects(sync(), /ACTIVATION_DENIED/)
  assert.equal(outcome, 'ROLLBACK')
  assert.equal(activated, 0)
  denyTrigger = false
  assert.equal((await sync())[0]?.catalogState, 'active')
  assert.equal(outcome, 'COMMIT')
  assert.equal(activated, 1)
})
