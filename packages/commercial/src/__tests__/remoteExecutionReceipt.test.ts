import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withinForegroundAck } from '../billing/remoteExecutionReceipt.js'
import { decideRecoveryEligibility } from '../db/sessions/automaticRecoveryDecision.js'

test('slow financial proof can finish once after the foreground returns', async () => {
  let finish!: (value: boolean) => void
  const proof = new Promise<boolean>(resolve => { finish = resolve })
  assert.equal(await withinForegroundAck(proof, 5), false)
  finish(true)
  assert.equal(await proof, true)
  assert.equal(await withinForegroundAck(Promise.resolve(true)), true)
})

test('OCV5-1390: durable text can resume; a later tool delivery in the live tail blocks automatic continuation', () => {
  const assess = (leftoverRecords: unknown[]) => decideRecoveryEligibility({
    status: 'interrupted', errorCode: 'REMOTE_LEASE_EXPIRED',
    assessment: { mode: 'checkpoint', checkpointSafe: true, leftoverBacked: false },
    recoveryRecords: [{ role: 'assistant', text: 'first part' }],
    leftoverRecords, sourceIsAutomaticRecovery: false, hasSuccessfulUpstreamUsage: false,
    confirmedContainerRebuildServiceRestart: false, leftoverTruncated: false,
  })
  const safe = assess([])
  assert.ok(safe.ok)
  assert.equal(safe.eligibility.mode, 'checkpoint')
  assert.deepEqual(assess([{ role: 'tool', _completed: false }]), { ok: false, reason: 'checkpoint_unsafe' })
})
