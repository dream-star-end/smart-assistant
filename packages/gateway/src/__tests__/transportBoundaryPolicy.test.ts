import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CODEX_RELAY_PREFIX } from '@openclaude/protocol'
import { enginePoolSettings } from '../gatewayRuntimeSettings.js'
import { postAnnotatedImageEdit } from '../transport/masterFetch.js'
import { mimeFor } from '../files/mediaAccess.js'
import { mimeFor as httpMimeFor } from '../httpUploadStatic.js'
import { acceptsIdentityPermission, admitsNativeSwarm, freezeInboundGrokDescriptor } from '../engine/turnAdmission.js'
import { memoryConstrained, overResidentCap } from '../engine/residentRunnerPolicy.js'
import type { TurnExecutionDescriptor } from '../modelAuthority.js'
import { getSystemHelpRelay, setSystemHelpRelay } from '../contracts/systemHelpBinding.js'
import * as boot from '../systemHelpRelay.js'

test('engine selection defaults expose only the four control values', () => {
  const settings = enginePoolSettings({ OPENCLAUDE_ENGINES: 'ccb', OTHER: 'unrelated' })
  assert.deepEqual(settings, {
    OPENCLAUDE_ENGINES: 'ccb',
    OC_UNIFIED_POOL_SELFHOST_ENABLED: undefined,
    OC_SELFHOST_ENGINE_LOCAL_TURNS: undefined,
    OC_REMOTE_DELEGATE_LANE_SELFHOST_POLICY: undefined,
  })
})

test('registered identity modes fail closed outside CCB, even for native codex', () => {
  assert.ok(acceptsIdentityPermission('ccb', 'plan'))
  for (const engine of ['codex', 'codex-native', 'unknown', 'antigravity', 'grok']) {
    assert.ok(!acceptsIdentityPermission(engine, 'plan'))
    assert.ok(acceptsIdentityPermission(engine, 'bypassPermissions'))
    assert.ok(acceptsIdentityPermission(engine, undefined))
  }
})

test('turn admission reads the signed lane and freezes only Grok at the original revision', () => {
  const grok = { upstreamModelId: 'grok-4.6' }
  const authority: TurnExecutionDescriptor = {
    engine: 'grok', canonicalModel: 'grok-build', contextWindow: null,
    capabilityProfile: { grok }, capabilitySchemaVersion: 1,
    supportedEfforts: [], supportsVision: false, securityEpoch: 1,
    billingRequestId: 'a'.repeat(32), executionRevision: 'issued', authorityTurnId: 'turn-1',
    authorityEnvelope: 'fixture', leaseEnvelope: 'fixture',
  }
  assert.ok(!admitsNativeSwarm(authority))
  assert.ok(!admitsNativeSwarm())
  assert.ok(admitsNativeSwarm({ engine: 'antigravity' }))
  assert.equal(freezeInboundGrokDescriptor({ ...authority, engine: 'antigravity' }), undefined)
  assert.throws(() => freezeInboundGrokDescriptor({ ...authority, billingRequestId: '' }), /binding mismatch/)
  const frozen = freezeInboundGrokDescriptor(authority)
  grok.upstreamModelId = 'grok-4.7'
  assert.ok(Object.isFrozen(frozen))
  assert.equal(frozen?.upstreamModelId, 'grok-4.6')
  assert.equal(frozen?.authorityTurnId, 'turn-1')
  assert.equal(frozen?.executionRevision, 'issued')
})

test('one annotated-edit delivery preserves the job, bytes and AbortSignal', async () => {
  const signal = new AbortController().signal
  const response = new Response('ok')
  const delivered = await postAnnotatedImageEdit(
    { masterBaseUrl: 'https://example.invalid', containerToken: 'fixture', body: '{"x":1}' },
    'job-7', signal, async (url, init) => {
      assert.equal(url, `https://example.invalid${CODEX_RELAY_PREFIX}/backend-api/codex/images/annotated-edits`)
      assert.equal(init.signal, signal)
      assert.equal(init.body, '{"x":1}')
      assert.equal(init.method, 'POST')
      assert.deepEqual(init.headers, {
        authorization: 'Bearer fixture', 'content-type': 'application/json', 'x-openclaude-image-job': 'job-7',
      })
      return response
    },
  )
  assert.equal(delivered, response)
  assert.equal(httpMimeFor, mimeFor)
  assert.equal(mimeFor('photo.JpG'), 'image/jpeg')
  assert.equal(mimeFor('unknown'), 'application/octet-stream')
})

test('memory equality stops speculative preheat but does not retire a resident', () => {
  const reading = { currentBytes: 3, maxBytes: 4, ratio: 0.75, version: 'v2' as const }
  assert.ok(memoryConstrained(reading, 0.75, 'preheat'))
  assert.ok(!memoryConstrained(reading, 0.75, 'retire'))
  assert.ok(!memoryConstrained(null, 0.75, 'retire'))
  assert.ok(memoryConstrained(reading, 0.70, 'retire'))
  assert.ok(!overResidentCap(100, 0))
  assert.ok(!overResidentCap(6, 6))
  assert.ok(overResidentCap(7, 6))
})

test('boot and turn code share exactly one weak help registration, scoped by owner', () => {
  assert.equal(boot.getSystemHelpRelay, getSystemHelpRelay)
  assert.equal(boot.setSystemHelpRelay, setSystemHelpRelay)
  const owner = {}
  const relay = new boot.SystemHelpRelay(async () => ({}))
  boot.setSystemHelpRelay(owner, relay)
  assert.equal(getSystemHelpRelay(owner), relay)
  assert.equal(getSystemHelpRelay({}), undefined)
})
