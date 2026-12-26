import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as auth from '../auth/revocationEpochs.js'
import type { QueryRunner } from '../db/queries.js'
import * as store from '../db/revocationEpochStore.js'

function recordingRunner(...results: unknown[][]) {
  const calls: { sql: string; params: readonly unknown[] }[] = []
  const runner = {
    async query(sql: string, params: readonly unknown[]) {
      calls.push({ sql, params })
      const rows = results.shift() ?? []
      return { rows, rowCount: rows.length }
    },
  } as unknown as QueryRunner
  return { runner, calls }
}

test('existing public entry points and session writes share one transaction-bound repository', async () => {
  assert.equal(auth.bumpAuthzEpoch, store.bumpAuthzEpoch)
  assert.equal(auth.ensureAuthzEpochRow, store.ensureAuthzEpochRow)
  assert.equal(auth.recordRevokedActionScope, store.recordRevokedActionScope)
  const { runner, calls } = recordingRunner([], [{ epoch: '8' }], [{ epoch: '9' }])
  assert.equal(await store.ensureAuthzEpochRow(runner, 'session', 's'), 8n)
  assert.match(calls[0]!.sql, /ON CONFLICT .* DO NOTHING/)
  assert.equal(await store.bumpAuthzEpoch(runner, 'session', 's', { tombstone: true }), 9n)
  assert.match(calls[2]!.sql, /tombstoned_at = NOW/)
  await store.recordRevokedActionScope(runner, { scopeKey: 'dispatch:1', reason: 'interrupted' })
  assert.deepEqual(calls[3]!.params, ['dispatch:1', 'interrupted', null, 691_200_000])
  assert.match(calls[3]!.sql, /GREATEST\(revoked_action_scopes.expires_at/)
  await auth.pruneExpiredRevokedActionScopes(runner)
  assert.deepEqual(calls[4]!.params, [500])
  await assert.rejects(auth.pruneExpiredRevokedActionScopes(runner, 10_001), RangeError)
})

test('revocation lock order remains global, numeric and deduplicated', async () => {
  const { runner, calls } = recordingRunner()
  await store.lockAuthzEpochRowsInOrder(runner, [
    { scopeKind: 'session', scopeId: 's' },
    { scopeKind: 'org_membership', scopeId: '10:2' },
    { scopeKind: 'org_membership', scopeId: '2:10' },
    { scopeKind: 'org', scopeId: '3' },
    { scopeKind: 'user', scopeId: '5' },
    { scopeKind: 'org', scopeId: '3' },
  ])
  assert.deepEqual(calls.map((c) => c.params), [
    ['user', '5'], ['org', '3'], ['org_membership', '2:10'], ['org_membership', '10:2'], ['session', 's'],
  ])
  for (const { sql } of calls) assert.match(sql, /FOR UPDATE/)
})

test('strict epoch policy rejects missing, tombstoned and stale values in their original order', async () => {
  const { runner, calls } = recordingRunner(
    [],
    [{ epoch: 'invalid', tombstoned_at: new Date(0) }],
    [{ epoch: '6', tombstoned_at: null }],
    [{ epoch: '7', tombstoned_at: null }],
  )
  const check = (value?: string) => auth.assertExpectedAuthzEpoch(runner, 'session', 's', value)
  assert.deepEqual(await check(), { ok: false, reason: 'MISSING_EXPECTED_EPOCH' })
  assert.equal(calls.length, 0)
  assert.deepEqual(await check('7'), { ok: false, reason: 'EPOCH_ROW_MISSING' })
  assert.deepEqual(await check('7'), { ok: false, reason: 'TOMBSTONED' })
  assert.deepEqual(await check('7'), { ok: false, reason: 'EPOCH_MISMATCH' })
  assert.deepEqual(await check('7'), { ok: true, currentEpoch: 7n })
})
