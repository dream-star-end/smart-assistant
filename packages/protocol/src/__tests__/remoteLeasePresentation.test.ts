import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getUserError } from '../userErrorCatalog.js'

test('remote execution interruption is not proof of account revocation', () => {
  const entry = getUserError('REMOTE_LEASE_REVOKED')
  assert.equal(entry.category, 'execution')
  assert.equal(entry.retryable, false)
  assert.match(entry.message, /复验.*核对已有结果/)
  assert.ok(!entry.actions.includes('relogin'))
})
