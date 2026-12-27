import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'pg'
import {
  normalizeGroupIdForAccount, patchAccountCredential, prepareAccountCredential, resolveNewAccountUuid,
  validateAccountPatch,
} from '../../account-pool/accountEnrollment.js'
import type { AccountRow } from '../../account-pool/store.js'
import { _resetForTests, recordHostRequest } from '../../compute-pool/hostReqCounter.js'
import { readHostActivity } from '../../compute-pool/hostOperations.js'
import * as ca from '../../compute-pool/certAuthority.js'
import * as oldCrypto from '../../compute-pool/crypto.js'
import * as proof from '../../crypto/computeHostProof.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import { getBaselineVersions } from '../computeHosts.js'
import { adminPatchAccount } from '../accounts.js'

test('create and update preserve session-only constraints, quota validation order and active egress', async () => {
  const session = { provider: 'cursor', cursor_credential_kind: 'session' } as AccountRow
  assert.throws(() => prepareAccountCredential('claude', {
    oauth_token: 'unused', cursor_credential_kind: 'session',
  }), /cursor_credential_kind_requires_cursor_provider/)
  assert.throws(() => prepareAccountCredential('cursor', {
    oauth_token: 'invalid', cursor_credential_kind: 'session',
  }), /invalid_cursor_session_token/)
  assert.throws(() => patchAccountCredential(session, { oauth_token: 'invalid' }, undefined, {}),
    /invalid_cursor_session_token/)
  assert.throws(() => patchAccountCredential(session, { cursor_sand_enabled: false }, undefined, {}),
    /cursor_session_requires_sand/)
  assert.throws(() => validateAccountPatch({ health_score: -1, label: '' }), /invalid_health_score/)
  await assert.rejects(adminPatchAccount('1', { cursor_quota_class: 'bogus' as never, label: '' },
    { adminId: 1 }), /invalid_cursor_quota_class/)
  await assert.rejects(resolveNewAccountUuid('unused', '1', null), /egress_proxy_not_active/)
})

test('omitted, removed and malformed group assignments stay distinct without lookup', async () => {
  assert.equal(await normalizeGroupIdForAccount('grok', undefined), undefined)
  assert.equal(await normalizeGroupIdForAccount('grok', ''), null)
  assert.equal(await normalizeGroupIdForAccount('grok', null), null)
  await assert.rejects(normalizeGroupIdForAccount('grok', -1), /invalid_group_id/)
})

test('baseline inventory excludes revoked and self hosts; activity counters are read, not persisted', async () => {
  const queries: string[] = []
  const pool = {
    async query(sql: string) {
      queries.push(sql)
      return { rows: [
        { id: 'self-id', name: 'self', status: 'ready', active_containers: '2', placement_gate_open: true },
        { id: 'removed-id', name: 'removed', status: 'revoked', active_containers: '0', placement_gate_open: false },
      ] }
    },
    async end() {},
  } as unknown as Pool
  setPoolOverride(pool)
  try {
    recordHostRequest('self-id')
    const hosts = await readHostActivity()
    assert.deepEqual(hosts.map((h) => [h.activeContainers, h.requestCount5m, h.placementGateOpen]),
      [[2, 1, true], [0, 0, false]])
    assert.deepEqual((await getBaselineVersions()).per_host, [])
    assert.equal(queries.length, 2)
    assert.ok(queries.every((sql) => !/\b(UPDATE|INSERT|DELETE)\b/i.test(sql)))
  } finally {
    _resetForTests()
    await resetPool()
  }
})

test('compute and egress use identical host proofs; a master SAN never identifies a host', () => {
  const id = '12345678-0123-4567-8901-123456789abc'
  assert.equal(ca.hostSpiffeUri, proof.hostSpiffeUri)
  assert.equal(ca.extractHostUuidFromSpiffe(ca.hostSpiffeUri(id)), id)
  assert.equal(proof.extractHostUuidFromSpiffe(ca.MASTER_SPIFFE_URI), null)
  assert.equal(oldCrypto.encryptAgentPsk, proof.encryptAgentPsk)
  assert.equal(oldCrypto.decryptAgentPsk, proof.decryptAgentPsk)
  assert.equal(proof.isSelfPlaceholder(Buffer.alloc(0), Buffer.alloc(1)), false)
  assert.equal(proof.matchesComputeProof(Buffer.from('ab'), Buffer.from('ab')), true)
  assert.equal(proof.matchesComputeProof(Buffer.from('ab'), Buffer.from('ba')), false)
  assert.equal(proof.matchesComputeProof(Buffer.from('ab'), Buffer.from('a')), false)
})
