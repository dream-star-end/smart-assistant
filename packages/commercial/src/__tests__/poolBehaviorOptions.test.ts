import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  MODEL_AUTHORITY_FIELD, REMOTE_DRIVER_BACKEND, parseAuthorityKeyring, verifyAuthority,
  type ModelAuthorityBundle, type RemoteCodexOptions,
} from '@openclaude/protocol'
import { CAPABILITY_SCHEMA_VERSION, parseCapabilityProfile } from '../billing/modelCatalog.js'
import { AuthoritySigner } from '../ws/authoritySigner.js'
import { toProtocolDescriptor } from '../ws/bridge/authorityCatalog.js'
import { sealAuthorityFieldsOrReject } from '../ws/bridge/connectionAuthority.js'
import type { BridgeConnectionCtx, ResolvedTurnExecution } from '../ws/bridge/types.js'

const model = 'gpt-6.3-astra-remote'
const peerId = 'pool-options'
const sessionKey = `agent:main:webchat:dm:${peerId}`
const available: RemoteCodexOptions = { ultra: true, persistent: true, service_tiers: ['fast'] }

/** Exercise the real seal, including the failure callback, WS error and signed wire descriptor. */
async function seal(frame: Record<string, unknown>, options = available) {
  const signer = AuthoritySigner.createEphemeral()
  const errors: Array<{ code: string; clientMessageId: string; message: string }> = []
  const rejected: string[] = []
  const compensated: string[] = []
  const attempts: string[] = []
  const clientMessageId = randomUUID()
  const ctx = {
    uid: 42n, containerId: 99, containerChallenge: 'conn-seal-options', authorityDeps: { signer },
    containerHasRemoteCodexOptions: true, readEpochAtSign: async () => 1n,
    userWs: { readyState: 1, send: (wire: string) => errors.push(JSON.parse(wire)) },
    shared: { deps: {
      remoteCodexOptions: async () => { attempts.push('lookup'); return options },
      cc5BackendSelector: async () => {
        attempts.push('remote')
        return {
          kind: REMOTE_DRIVER_BACKEND, version: 4, driverId: 'codex', driverVersion: '5.0.0',
          engineId: 'codex', authorityEngine: 'codex', sessionKey, operationId: randomUUID(),
          generation: '1', profileId: 'prof-codex-1', authEpoch: 'epoch-1',
        }
      },
      crossPoolFallbackSelector: async () => { attempts.push('fallback'); return null },
    } },
  } as unknown as BridgeConnectionCtx
  const catalog = {
    canonicalModel: model, upstreamModelId: 'gpt-6.3-astra', engine: 'codex', placement: 'remote_pool',
    capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION, contextWindow: 200000, providerId: null, defaultEffort: null,
    capabilityProfile: parseCapabilityProfile(model, {
      supports_vision: true, reasoning: { supported: ['medium', 'xhigh'], codex_model_default: 'medium' },
      ccb: { capability_zero: false, supports_thinking: false },
    }),
  } as const
  const descriptor = toProtocolDescriptor(catalog)
  const exec = { ...catalog, descriptor, securityEpoch: 1, executionRevision: 'rev-options', auxModels: [] } as unknown as ResolvedTurnExecution
  const sealed = await sealAuthorityFieldsOrReject(ctx, {
    exec, log: null, turn: { peerId, clientMessageId, sessionKey },
    inboundFrame: { type: 'inbound.message', channel: 'webchat', peer: { kind: 'dm', id: peerId },
      model, clientMessageId, collabMode: 'solo', content: { text: 'check' }, ...frame },
    onReject: code => { rejected.push(code) },
    compensate: reason => { compensated.push(reason) },
  })
  const bundle = sealed?.[MODEL_AUTHORITY_FIELD] as ModelAuthorityBundle | undefined
  const payload = bundle && verifyAuthority(bundle.authority, parseAuthorityKeyring(signer.publicKeyringEnv()), Date.now())
  assert.equal(descriptor.capabilityProfile.codexTurnEffort, undefined, 'never mutate the saved model')
  return { sealed, payload, attempts, errors, rejected, compensated, clientMessageId }
}

for (const effortLevel of ['ultra', 'persistent'] as const) {
  test(`explicit ${effortLevel}: lost capability rejects and compensates once, never signs an ordinary turn`, async () => {
    const result = await seal({ effortLevel }, { ...available, [effortLevel]: false })
    assert.equal(result.sealed, null)
    assert.deepEqual(result.attempts, ['lookup'])
    assert.deepEqual(result.rejected, ['MODEL_NOT_AVAILABLE'])
    assert.deepEqual(result.compensated, ['remote_codex_option_unavailable'])
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0]?.clientMessageId, result.clientMessageId)
    assert.equal(result.errors[0]?.code, 'MODEL_NOT_AVAILABLE')
    assert.match(result.errors[0]!.message, effortLevel === 'ultra' ? /Ultra.*本轮未启动/ : /持续模式.*本轮未启动/)
  })

  test(`eligible ${effortLevel}: preserves the exact signed option without changing the default`, async () => {
    const result = await seal({ effortLevel })
    assert.equal(result.payload?.executionDescriptor.capabilityProfile.codexTurnEffort, effortLevel)
    assert.equal(result.payload?.executionDescriptor.codexDefaultEffort, 'xhigh')
    assert.equal(result.payload?.executionBackend?.kind, REMOTE_DRIVER_BACKEND)
    assert.equal(result.payload.executionBackend.driverId, 'codex')
    assert.deepEqual(result.attempts, ['lookup', 'remote'])
    assert.deepEqual(result.compensated, [])
    assert.deepEqual(result.errors, [])
  })
}

test('cleared preference and automatic recovery never silently re-enable a historical native level', async () => {
  for (const frame of [{ effortLevel: null }, { effortLevel: 'ultra', content: { recovery: { automatic: true } } }]) {
    const result = await seal(frame, { ...available, ultra: false })
    assert.ok(result.payload)
    assert.equal(result.payload.executionDescriptor.capabilityProfile.codexTurnEffort, undefined)
    assert.equal(result.payload.executionDescriptor.codexDefaultEffort, 'xhigh')
    assert.deepEqual(result.attempts, ['remote'])
    assert.deepEqual(result.errors, [])
  }
})
