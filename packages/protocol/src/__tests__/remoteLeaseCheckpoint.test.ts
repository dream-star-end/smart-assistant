import * as assert from 'node:assert/strict'
import { it } from 'node:test'
import {
  shouldReplayOriginalAfterEmptyExecution,
  supportsAutomaticRecoveryWithoutCheckpoint,
  supportsAutomaticTurnRecovery,
  unsafeRemoteLeaseCheckpoint,
} from '../turnErrorTaxonomy.js'

it('OCV5-1390 remote expiry continues only proven checkpoints; pending and revoked are never retried', () => {
  const code = 'REMOTE_LEASE_EXPIRED'
  assert.equal(supportsAutomaticTurnRecovery(code), true)
  assert.equal(supportsAutomaticRecoveryWithoutCheckpoint(code), false)
  assert.equal(shouldReplayOriginalAfterEmptyExecution({ errorCode: code, records: [] }), false)
  const safe = [{ role: 'assistant', text: 'prior progress' }]
  assert.equal(unsafeRemoteLeaseCheckpoint(code, safe), false)
  assert.equal(unsafeRemoteLeaseCheckpoint(code, []), true)
  assert.equal(unsafeRemoteLeaseCheckpoint(code, [...safe, { _leftoverTruncated: true }]), true)
  assert.equal(unsafeRemoteLeaseCheckpoint(code, [...safe, { role: 'tool', _completed: false }]), true)
  assert.equal(unsafeRemoteLeaseCheckpoint(code, [...safe, { role: 'tool', _completed: true }]), true)
  assert.equal(unsafeRemoteLeaseCheckpoint(code, [...safe, { role: 'tool', _completed: true,
    _toolEffect: { authority: 'gateway-v1', registryEntrySha256: 'e'.repeat(64),
      outcome: 'completed', safety: 'idempotency_committed' } }]), false)
  for (const error of ['REMOTE_LEASE_REVOKED', 'REMOTE_BILLING_PENDING', 'REMOTE_RECEIPT_CONFLICT']) {
    assert.equal(supportsAutomaticTurnRecovery(error), false)
  }
})
