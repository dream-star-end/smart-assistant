import assert from 'node:assert/strict'
import test from 'node:test'
import { verificationWorkerPeer } from '../remotePool/verificationWorkerHost.js'

test('verification worker requires the sponsor and exact container binding', () => {
  for (const uid of ['1', '3']) {
    const settings = { OC_USER_ID: uid, OC_CONTAINER_ID: '17' }
    const binding = { uid, containerDbId: '17' }
    assert.equal(verificationWorkerPeer(binding, settings), `verification-u${uid}`)
    for (const wrong of [
      { ...settings, OC_USER_ID: uid === '1' ? '3' : '1' },
      { ...settings, OC_USER_ID: undefined },
      { ...settings, OC_CONTAINER_ID: '18' },
      { ...settings, OC_CONTAINER_ID: undefined },
    ]) {
      assert.throws(() => verificationWorkerPeer(binding, wrong), /IDENTITY_MISMATCH/)
    }
  }
  assert.throws(() => verificationWorkerPeer(
    { uid: '99', containerDbId: '17' }, { OC_USER_ID: '99', OC_CONTAINER_ID: '17' },
  ), /IDENTITY_MISMATCH/)
})
