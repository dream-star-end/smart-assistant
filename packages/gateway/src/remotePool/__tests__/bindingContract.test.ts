import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type RemotePoolBinding,
  assertRemotePoolBinding,
  remotePoolBackendOf,
} from '@openclaude/protocol'
import { assertRemotePoolBinding as gatewayAssert, remotePoolBackendOf as gatewayBackend } from '../types.js'

const binding: RemotePoolBinding = {
  version: 4, backendKind: 'remote-driver-v4',
  operationId: '11111111-1111-4111-8111-111111111111', runId: 'r',
  uid: '3', containerDbId: '42', dockerId: 'docker', sessionKey: 'agent:main:webchat:dm:binding-test',
  canonicalModel: 'codex-remote', upstreamModel: 'codex', engineId: 'codex', driverId: 'codex',
  authorityEngine: 'codex', driverVersion: '1.0.0',
  driverDigest: 'a'.repeat(64), coreDigest: 'b'.repeat(64),
  probeFingerprint: 'c'.repeat(64), manifestSha256: 'd'.repeat(64),
  generation: '1', profileId: 'prof-1', authEpoch: 'epoch-1',
  capability: 'e'.repeat(64), expiresAt: 1,
}

test('the legacy gateway entry and the protocol root share the same binding contract', () => {
  assert.equal(gatewayAssert, assertRemotePoolBinding)
  assert.equal(gatewayBackend, remotePoolBackendOf)
  gatewayAssert(binding)
  assert.equal(gatewayBackend(binding).operationId, binding.operationId)
})

test('wire-shape and nested execution-backend failures keep their distinct error codes', () => {
  for (const patch of [
    { uid: '' }, { driverDigest: 'invalid' }, { expiresAt: 0 }, { expiresAt: 1.25 }, { version: 5 },
  ]) {
    assert.throws(() => assertRemotePoolBinding({ ...binding, ...patch }), /REMOTE_POOL_BINDING_INVALID/)
  }
  assert.throws(() => assertRemotePoolBinding({ ...binding, generation: '0' }), /REMOTE_DRIVER_BACKEND_SCOPE_INVALID/)
})
