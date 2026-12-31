import './helpers/selfhostRemoteModels.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteReleaseDrainCoordinator } from '../account-pool/remotePool/drainGate.js'
import { createRemoteRelayRpcServer } from '../remoteRelay/server.js'
import { createRemoteRelayClient } from '../agent-sandbox/remoteRelayClient.js'
import { selectMasterCc5Backend } from '../agent-sandbox/cc5Runtime.js'
import {
  ACTIVE_CODEX_ENGINE_MODEL_IDS, remoteCodexBaseId, MODEL_AUTHORITY_FIELD, REMOTE_DRIVER_BACKEND, type ModelAuthorityBundle,
  type RemoteExecutionBackend, type RemotePoolBinding, validateRemoteProbeSnapshot, verifyAuthority,
} from '@openclaude/protocol'
import { selectedLaneBackend } from '@openclaude/gateway/cc5-container-runtime'
import { computeProbeFingerprintTs } from '../account-pool/remotePool/driftCoordinator.js'
import { deriveLogicalModelCapabilityFromCatalogEntry } from '../account-pool/remotePool/logicalModelBindingDerivation.js'
import { loadRemoteDriverRegistry } from '../account-pool/remotePool/registry.js'
import { ModelCatalogSnapshot, parseCapabilityProfile, type ModelCatalogEntry } from '../billing/modelCatalog.js'
import { projectPublicModels } from '../billing/modelPublicProjection.js'
import { annotateVerifiedRemoteCodex } from '../http/routes/publicCatalogRoutes.js'
import { AuthoritySigner } from '../ws/authoritySigner.js'
import { resolveTurnExecution } from '../ws/bridge/authorityCatalog.js'
import { sealAuthorityFieldsOrReject } from '../ws/bridge/connectionAuthority.js'
import type { UserChatBridgeDeps } from '../ws/bridge/publicTypes.js'

const reg = loadRemoteDriverRegistry().get('codex')!
const digest = 'c'.repeat(64)
const sessionKey = 'agent:main:webchat:dm:vision_twin'
const signer = AuthoritySigner.createEphemeral()
// Follow the product's exact pair mapping, not a second list in the test.
const rows = ACTIVE_CODEX_ENGINE_MODEL_IDS.filter(model => remoteCodexBaseId(`${model}-remote`) === model)
assert.ok(rows.length > 0, 'no Codex pair was exercised')

function observed(upstream: string, supportsVision = true) {
  return validateRemoteProbeSnapshot({
    schemaVersion: 4, driverId: reg.driverId, engineId: reg.engineId, driverVersion: reg.driverVersion,
    cliVersion: '0.180.0', source: 'codex-app-server:model/list', freshness: 'cli-observed',
    authPresent: true, accountObserved: true, planType: 'pro', observedAt: new Date().toISOString(),
    cliSha256: digest, rawResponseSha256: digest,
    models: [{ upstreamModelId: upstream, displayName: upstream, defaultEffort: 'medium',
      supportsVision, supportedEfforts: ['medium', 'xhigh'], supportsAdaptiveThinking: false }],
  })
}

function fixture(upstream: string, previouslyObserved = true) {
  const id = `${upstream}-remote`
  const entry: ModelCatalogEntry = {
    entryId: 1, engine: 'codex', providerId: 'codex', modelId: id, upstreamModelId: upstream,
    contextWindow: 200000, placement: 'remote_pool', state: 'active', lockVersion: 1,
    capabilitySchemaVersion: 1, capabilityProfile: parseCapabilityProfile(id, {
      supports_vision: false, reasoning: { supported: ['medium', 'xhigh'], codex_model_default: 'medium' },
      ccb: { capability_zero: false, supports_thinking: false },
      remote: { source: 'codex-app-server:model/list', observed_vision: previouslyObserved,
        observed_service_tiers: [], service_tiers: [], supports_fast: false },
    }),
  }
  const snapshot = new ModelCatalogSnapshot({ entries: [entry], aliases: new Map(), securityEpoch: 1n,
    pricing: new Map([[id, { modelId: id, displayName: id, visibility: 'public', inputPerMtok: 1n,
      outputPerMtok: 1n, cacheReadPerMtok: 1n, cacheWritePerMtok: 1n, multiplier: '1', sortOrder: 1,
      defaultEffort: 'medium' }]]) })
  const execution_manifest = { driverDigest: reg.driverDigest, coreDigest: reg.coreDigest,
    backendKind: REMOTE_DRIVER_BACKEND, policySha256: digest }
  const probe = observed(upstream)
  const row = { id, upstream, current_driver: true, healthy_active: true, probe, engine: 'codex',
    driver_id: reg.driverId, engine_id: reg.engineId, execution_ready: true, last_probe_ok_at: new Date(),
    verified_fingerprint: computeProbeFingerprintTs(probe, execution_manifest), execution_manifest }
  const binding: RemotePoolBinding = {
    version: 4, backendKind: REMOTE_DRIVER_BACKEND, operationId: randomUUID(), runId: randomUUID(),
    uid: '3', containerDbId: '11', dockerId: digest, sessionKey, canonicalModel: id, upstreamModel: upstream,
    driverId: reg.driverId, engineId: reg.engineId, authorityEngine: reg.authorityEngine,
    driverVersion: reg.driverVersion, driverDigest: reg.driverDigest, coreDigest: reg.coreDigest,
    probeFingerprint: row.verified_fingerprint, manifestSha256: digest, generation: '2',
    profileId: 'fixture', authEpoch: 'epoch-1', capability: digest, expiresAt: Date.now() + 60000,
  }
  const lane = { binding, canonicalModel: id, verifiedProbe: probe }
  const picker = async (...profiles: object[]) => {
    const visible = projectPublicModels(snapshot, { uid: 3, role: 'user', grantedModelIds: new Set() }, new Set())
    assert.equal(visible[0]?.supports_vision, false)
    await annotateVerifiedRemoteCodex({ query: async () => ({ rows: profiles }) } as never, snapshot, visible)
    return visible[0]?.supports_vision
  }
  async function signed(cc5BackendSelector: NonNullable<UserChatBridgeDeps['cc5BackendSelector']>) {
    const catalog = { assertFresh: async () => snapshot }
    const exec = await resolveTurnExecution(catalog as never, id)
    const ctx = {
      uid: 3n, containerId: 11, containerChallenge: 'fixture-connection', readEpochAtSign: async () => 1n,
      shared: { deps: { cc5BackendSelector } }, authorityDeps: { catalog, signer }, userWs: { readyState: 3 },
    }
    const sealed = await sealAuthorityFieldsOrReject(ctx as never, {
      exec, inboundFrame: { model: id, content: { media: [{ kind: 'image' }] } },
      turn: { sessionKey } as never, log: null,
    })
    assert.ok(sealed)
    const bundle = sealed[MODEL_AUTHORITY_FIELD] as ModelAuthorityBundle
    const actual = verifyAuthority(bundle.authority, signer.publicKeyring(), Date.now()).executionDescriptor
    assert.equal(actual.supportsVision, actual.capabilityProfile.supportsVision)
    assert.equal(exec.descriptor.supportsVision, false, 'never mutate the saved catalog descriptor')
    return actual.supportsVision
  }
  return { entry, picker, row, signed, lane, snapshot }
}

for (const model of rows) test(`${model}: authorized picker, routing and actual signed V4 vision agree`, async () => {
  const { entry, picker, row, signed, lane } = fixture(model)
  assert.equal(await picker(row), true)
  assert.equal(deriveLogicalModelCapabilityFromCatalogEntry(model, entry, 'codex').supportsVision, true)
  assert.equal(await signed(async req => {
    assert.equal(req.requiredCapabilities?.needsVision, true)
    return selectedLaneBackend(lane, req.canonicalModel, req.onVerifiedVision)
  }), true)
})

test('legacy text, old relay, wrong upstream, no evidence, or a swapped lane cannot inherit vision', async () => {
  const { picker, row, signed, lane, snapshot } = fixture('gpt-6.3-astra')
  assert.deepEqual(projectPublicModels(snapshot, {
    uid: 3, role: 'user', grantedModelIds: new Set(), deniedModelIds: new Set([row.id]),
  }, new Set()), [])
  assert.equal(await picker({ ...row, last_probe_ok_at: new Date(0) }), false)
  assert.equal(await picker({ ...row, verified_fingerprint: digest }), false)
  assert.equal(await picker({ ...row, current_driver: false }), false)
  assert.equal(await picker({ ...row, upstream: 'gpt-6-luna' }), false)
  assert.equal(await signed(async req => selectedLaneBackend(lane, req.canonicalModel)), false)
  for (const probe of [undefined, observed('gpt-6-luna'), observed(row.upstream, false)]) {
    assert.equal(await signed(async req => selectedLaneBackend(
      { ...lane, verifiedProbe: probe }, req.canonicalModel, req.onVerifiedVision,
    )), false)
  }
  assert.equal(await signed(async req => {
    const original = selectedLaneBackend(lane, req.canonicalModel, req.onVerifiedVision)
    return { ...original, generation: '3' } as RemoteExecutionBackend
  }), false)
  const denied = fixture(row.upstream, false)
  assert.equal(await denied.picker(row), false)
  assert.equal(await denied.signed(async req => selectedLaneBackend(lane, req.canonicalModel, req.onVerifiedVision)), false)
})

test('standalone relay forwards a reply-only receipt from the selected profile; legacy reply cannot inherit it', async t => {
  const { lane, signed } = fixture('gpt-6.2-sol')
  const dir = await mkdtemp(join(tmpdir(), 'vision-v4-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 'relay.sock')
  const secret = randomUUID()
  const unused = async (): Promise<never> => { throw new Error('unexpected call') }
  let acknowledge = true
  const server = await createRemoteRelayRpcServer({
    socketPath, secret, slot: 'A', instanceId: 'fixture', drainGate: new RemoteReleaseDrainCoordinator(),
    pool: () => ({ query: unused }),
    runtime: {
      prepare: unused, bindCreated: unused, activate: unused, release: unused, releaseChat: unused,
      async ensureLane(req, receipt) {
        assert.equal(req.requiredCapabilities?.needsVision, true)
        return selectedLaneBackend(lane, req.canonicalModel, acknowledge ? receipt : undefined)
      },
    },
  })
  t.after(() => server.close())
  const runtime = createRemoteRelayClient({ socketPath, secret })
  const select: NonNullable<UserChatBridgeDeps['cc5BackendSelector']> = req => selectMasterCc5Backend(
    runtime, req, true, { OC_SELFHOST_REMOTE_POOL_V4_ENABLED: '1', OC_SELFHOST_REMOTE_POOL_V4_UID: '3' },
  )
  assert.equal(await signed(select), true)
  acknowledge = false
  assert.equal(await signed(select), false)
})
