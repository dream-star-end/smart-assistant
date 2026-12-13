/**
 * Real PG isolated-schema integration test for PR-2a:
 * - Forward migration 20261213033000_p0_authz_revocation_and_system_action_proposals.sql
 * - system_action_receipts additive compat columns & append-only ACL preservation
 * - system_action_proposals UNIQUE (user_id, idempotency_key) cross-connection mutual exclusion
 * - authz_revocation_epochs ABA proofs (A->empty->A, A->B->A, suspend->resume, fail-closed)
 * - revoked_action_scopes 7-prefix enforcement & expiry GC
 * - Rolling-upgrade compatibility (old writer -> new compat reader; new extended writer -> compat reader)
 * - readPgProposalCompat / lookupPgProposalByIdempotencyKey user isolation
 * - Rollback script cleanliness in an independent isolated schema
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { Pool } from 'pg'
import {
  assertExpectedAuthzEpoch,
  bumpAuthzEpoch,
  ensureAuthzEpochRow,
  isAnyActionScopeRevoked,
  lockAuthzEpochRowsInOrder,
  pruneExpiredRevokedActionScopes,
  readAuthzEpochStrict,
  recordRevokedActionScope,
} from '../auth/revocationEpochs.js'
import type { QueryRunner } from '../db/queries.js'
import {
  PgActionOutcomeUnknown,
  getPgActionReceipt,
  parseCompatPgActionResult,
} from '../system-assistant/pgReceipts.js'
import {
  type AdmissionAuthzSnapshot,
  lookupPgProposalByIdempotencyKey,
  readPgProposalCompat,
} from '../system-assistant/proposalCompatReader.js'
import { readMigrationSource } from './helpers/migrationSource.js'

const target = new URL(
  process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55432/openclaude_test',
)
if (
  !['127.0.0.1', 'localhost'].includes(target.hostname) ||
  !target.pathname.endsWith('_test')
) {
  throw new Error('isolated local test database required')
}

const MIGRATION_FILE = '20261213033000_p0_authz_revocation_and_system_action_proposals.sql'
const forwardSql = readFileSync(
  new URL(`../db/migrations/${MIGRATION_FILE}`, import.meta.url),
  'utf8',
)
const rollbackSql = readFileSync(
  new URL(`../db/rollbacks/${MIGRATION_FILE}`, import.meta.url),
  'utf8',
)

const schema = `oc_p0_pr2a_${randomUUID().replaceAll('-', '')}`
const rollbackSchema = `oc_p0_pr2a_rb_${randomUUID().replaceAll('-', '')}`
const admin = new Pool({ connectionString: target.toString(), max: 2 })
const pool = new Pool({
  connectionString: target.toString(),
  max: 8,
  options: `-c search_path=${schema}`,
})
const runner = pool as unknown as QueryRunner

function sha256Hex(seed: string): string {
  return createHash('sha256').update(seed).digest('hex')
}

async function applyBaseAndForward(targetPool: Pool): Promise<void> {
  await targetPool.query(
    'CREATE TABLE users (id bigint PRIMARY KEY, role text NOT NULL, status text NOT NULL, deleted_at timestamptz)',
  )
  await targetPool.query(
    "INSERT INTO users VALUES (1001, 'user', 'active', NULL), (1002, 'user', 'active', NULL)",
  )
  await targetPool.query(readMigrationSource('0327_system_action_receipts'))
  const client = await targetPool.connect()
  try {
    await client.query('BEGIN')
    await client.query(forwardSql)
    await client.query('COMMIT')
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // ignore rollback error
    }
    throw err
  } finally {
    client.release()
  }
}

before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`)
  await applyBaseAndForward(pool)
})

after(async () => {
  await pool.end()
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  await admin.query(`DROP SCHEMA IF EXISTS ${rollbackSchema} CASCADE`)
  await admin.end()
})

test('forward migration creates all three new tables, adds compat columns on system_action_receipts, and preserves append-only ACL', async () => {
  const tables = await pool.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = current_schema()
       AND table_name IN (
         'authz_revocation_epochs',
         'revoked_action_scopes',
         'system_action_proposals',
         'system_action_receipts'
       )
     ORDER BY table_name`,
  )
  assert.deepEqual(
    tables.rows.map(r => r.table_name),
    [
      'authz_revocation_epochs',
      'revoked_action_scopes',
      'system_action_proposals',
      'system_action_receipts',
    ],
  )

  const receiptCols = await pool.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'system_action_receipts'`,
  )
  const colSet = new Set(receiptCols.rows.map(r => r.column_name))
  for (const col of [
    'schema_version',
    'proposal_id',
    'idempotency_key',
    'request_binding_hash',
    'frozen_input_hash',
    'receipt_bytes',
  ]) {
    assert.equal(colSet.has(col), true, `missing compat column on system_action_receipts: ${col}`)
  }

  // Verify append-only ACL on system_action_receipts is untouched
  const aclRows = await pool.query<{ privilege_type: string }>(
    `SELECT acl.privilege_type
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL aclexplode(c.relacl) acl
     WHERE n.nspname = current_schema()
       AND c.relname = 'system_action_receipts'
       AND acl.grantee = (SELECT oid FROM pg_roles WHERE rolname = current_user)`,
  )
  const granted = new Set(aclRows.rows.map(r => r.privilege_type))
  assert.equal(granted.has('SELECT'), true)
  assert.equal(granted.has('INSERT'), true)
  for (const forbidden of ['UPDATE', 'DELETE', 'TRUNCATE']) {
    assert.equal(
      granted.has(forbidden),
      false,
      `system_action_receipts must keep ${forbidden} revoked`,
    )
  }
})

test('system_action_proposals enforces UNIQUE (user_id, idempotency_key) across separate PG connections while allowing same key for distinct users', async () => {
  const sharedIdempotencyKey = `idem-${randomUUID()}`
  const proposalA = randomUUID()
  const proposalADup = randomUUID()
  const proposalB = randomUUID()
  const snapshot: AdmissionAuthzSnapshot = {
    source: 'interactive_main',
    execMode: 'interactive',
    userId: '1001',
    role: 'user',
    orgId: null,
    orgRole: null,
    sessionId: 'sess-1',
    agentId: 'main',
    userAuthzEpoch: '1',
    orgMembershipEpoch: null,
    orgGlobalEpoch: null,
    sessionAgentEpoch: '1',
    maxRiskTier: 'medium',
  }

  const insertSql = `INSERT INTO system_action_proposals (
    id, user_id, session_id, agent_id, idempotency_key, command_kind,
    operation_id, operation_title, operation_version, executor, risk_tier, state,
    admission_snapshot_json, scope_summary_json,
    request_binding_hash, frozen_input_hash, preview_hash, preview_json,
    resource_key, sealed_payload_key_id, sealed_payload_ciphertext,
    sealed_payload_iv, sealed_payload_tag, expires_at
  ) VALUES (
    $1::uuid, $2::bigint, $3, $4, $5, 'prepare',
    'preferences.update', 'Update preferences', 1, 'master', 'medium', 'prepared',
    $6::jsonb, '{}'::jsonb,
    $7, $8, $9, '{"summary":"ok"}'::jsonb,
    'user:1001:preferences', 'k1', $10, $11, $12, now() + interval '1 day'
  )`

  const c1 = await pool.connect()
  const c2 = await pool.connect()
  try {
    await c1.query(insertSql, [
      proposalA,
      '1001',
      'sess-1',
      'main',
      sharedIdempotencyKey,
      JSON.stringify(snapshot),
      sha256Hex('req-a'),
      sha256Hex('in-a'),
      sha256Hex('prev-a'),
      Buffer.from('ct'),
      Buffer.alloc(12, 1),
      Buffer.alloc(16, 2),
    ])

    // Separate connection inserting same (user_id, idempotency_key) must hit 23505
    await assert.rejects(
      c2.query(insertSql, [
        proposalADup,
        '1001',
        'sess-1',
        'main',
        sharedIdempotencyKey,
        JSON.stringify(snapshot),
        sha256Hex('req-a2'),
        sha256Hex('in-a2'),
        sha256Hex('prev-a2'),
        Buffer.from('ct'),
        Buffer.alloc(12, 3),
        Buffer.alloc(16, 4),
      ]),
      (err: unknown) =>
        typeof err === 'object' && err !== null && 'code' in err && err.code === '23505',
    )

    // Distinct user with same idempotency_key must succeed
    await c2.query(insertSql, [
      proposalB,
      '1002',
      'sess-2',
      'main',
      sharedIdempotencyKey,
      JSON.stringify({ ...snapshot, userId: '1002', sessionId: 'sess-2' }),
      sha256Hex('req-b'),
      sha256Hex('in-b'),
      sha256Hex('prev-b'),
      Buffer.from('ct'),
      Buffer.alloc(12, 5),
      Buffer.alloc(16, 6),
    ])
  } finally {
    c1.release()
    c2.release()
  }
})

test('authz_revocation_epochs ABA proofs: A->empty->A tombstone/restore, A->B->A cross-org switch, org suspend->resume, and fail-closed on missing row/epoch', async () => {
  // 1. Fail-closed on missing row & missing expected epoch
  const missingStrict = await readAuthzEpochStrict(runner, 'user', '99999')
  assert.equal(missingStrict, null)

  const missingRowCheck = await assertExpectedAuthzEpoch(runner, 'user', '99999', 1n)
  assert.deepEqual(missingRowCheck, { ok: false, reason: 'EPOCH_ROW_MISSING' })

  const missingExpectedNull = await assertExpectedAuthzEpoch(runner, 'user', '99999', null)
  assert.deepEqual(missingExpectedNull, { ok: false, reason: 'MISSING_EXPECTED_EPOCH' })

  const missingExpectedUndef = await assertExpectedAuthzEpoch(runner, 'user', '99999', undefined)
  assert.deepEqual(missingExpectedUndef, { ok: false, reason: 'MISSING_EXPECTED_EPOCH' })

  // 2. A -> empty -> A (org_membership persistent tombstone, never DELETE row)
  const memScopeA = 'org-10:1001'
  const epochA1 = await ensureAuthzEpochRow(runner, 'org_membership', memScopeA)
  assert.equal(epochA1, 1n)
  // Idempotent ensure keeps 1n
  assert.equal(await ensureAuthzEpochRow(runner, 'org_membership', memScopeA), 1n)
  assert.deepEqual(await assertExpectedAuthzEpoch(runner, 'org_membership', memScopeA, epochA1), {
    ok: true,
    currentEpoch: 1n,
  })

  // Remove member -> tombstone (row preserved, epoch bumped to 2n, tombstoned_at set)
  const epochATomb = await bumpAuthzEpoch(runner, 'org_membership', memScopeA, { tombstone: true })
  assert.equal(epochATomb, 2n)
  const tombDbRow = await pool.query<{ epoch: string; tombstoned_at: Date | null }>(
    `SELECT epoch::text, tombstoned_at
     FROM authz_revocation_epochs
     WHERE scope_kind = 'org_membership' AND scope_id = $1`,
    [memScopeA],
  )
  assert.equal(tombDbRow.rows.length, 1, 'tombstone must preserve row without DELETE')
  assert.equal(tombDbRow.rows[0]?.epoch, '2')
  assert.notEqual(tombDbRow.rows[0]?.tombstoned_at, null)

  // Old ticket (epochA1) AND even matching epoch (epochATomb) must be rejected as TOMBSTONED while removed
  assert.deepEqual(await assertExpectedAuthzEpoch(runner, 'org_membership', memScopeA, epochA1), {
    ok: false,
    reason: 'TOMBSTONED',
  })
  assert.deepEqual(
    await assertExpectedAuthzEpoch(runner, 'org_membership', memScopeA, epochATomb),
    { ok: false, reason: 'TOMBSTONED' },
  )

  // Re-invite member into same org -> restore clears tombstoned_at AND increments epoch to 3n
  const epochARestored = await bumpAuthzEpoch(runner, 'org_membership', memScopeA, {
    restore: true,
  })
  assert.equal(epochARestored, 3n)
  const restoredDbRow = await pool.query<{ epoch: string; tombstoned_at: Date | null }>(
    `SELECT epoch::text, tombstoned_at
     FROM authz_revocation_epochs
     WHERE scope_kind = 'org_membership' AND scope_id = $1`,
    [memScopeA],
  )
  assert.equal(restoredDbRow.rows[0]?.tombstoned_at, null)
  assert.equal(restoredDbRow.rows[0]?.epoch, '3')

  // Pre-removal old ticket (epochA1 = 1n) is permanently rejected with EPOCH_MISMATCH!
  assert.deepEqual(await assertExpectedAuthzEpoch(runner, 'org_membership', memScopeA, epochA1), {
    ok: false,
    reason: 'EPOCH_MISMATCH',
  })
  // Fresh post-restore ticket (epochARestored = 3n) succeeds
  assert.deepEqual(
    await assertExpectedAuthzEpoch(runner, 'org_membership', memScopeA, epochARestored),
    { ok: true, currentEpoch: 3n },
  )

  // 3. A -> B -> A (cross-org switch bumps old org and new org membership epochs)
  const orgAlpha = 'org-alpha:1001'
  const orgBeta = 'org-beta:1001'
  const alphaInitial = await ensureAuthzEpochRow(runner, 'org_membership', orgAlpha)
  assert.equal(alphaInitial, 1n)
  // Switch A -> B: tombstone Alpha, restore/bump Beta
  await bumpAuthzEpoch(runner, 'org_membership', orgAlpha, { tombstone: true })
  const betaActive = await bumpAuthzEpoch(runner, 'org_membership', orgBeta, { restore: true })
  assert.equal(betaActive >= 1n, true)
  // Switch B -> A: tombstone Beta, restore Alpha
  await bumpAuthzEpoch(runner, 'org_membership', orgBeta, { tombstone: true })
  const alphaReturn = await bumpAuthzEpoch(runner, 'org_membership', orgAlpha, { restore: true })
  assert.equal(alphaReturn > alphaInitial, true)
  // Ticket issued in Alpha before switching to Beta must fail on return to Alpha
  assert.deepEqual(
    await assertExpectedAuthzEpoch(runner, 'org_membership', orgAlpha, alphaInitial),
    { ok: false, reason: 'EPOCH_MISMATCH' },
  )
  assert.deepEqual(
    await assertExpectedAuthzEpoch(runner, 'org_membership', orgAlpha, alphaReturn),
    { ok: true, currentEpoch: alphaReturn },
  )

  // 4. Org suspend -> resume (each increments org global epoch; pre-suspend ticket rejected)
  const orgId = 'org-suspend-1'
  const orgInitial = await ensureAuthzEpochRow(runner, 'org', orgId)
  assert.equal(orgInitial, 1n)
  const orgSuspended = await bumpAuthzEpoch(runner, 'org', orgId)
  assert.equal(orgSuspended, 2n)
  const orgResumed = await bumpAuthzEpoch(runner, 'org', orgId)
  assert.equal(orgResumed, 3n)
  assert.deepEqual(await assertExpectedAuthzEpoch(runner, 'org', orgId, orgInitial), {
    ok: false,
    reason: 'EPOCH_MISMATCH',
  })
  assert.deepEqual(await assertExpectedAuthzEpoch(runner, 'org', orgId, orgSuspended), {
    ok: false,
    reason: 'EPOCH_MISMATCH',
  })
  assert.deepEqual(await assertExpectedAuthzEpoch(runner, 'org', orgId, orgResumed), {
    ok: true,
    currentEpoch: 3n,
  })

  // 5. lockAuthzEpochRowsInOrder enforces canonical ascending lock order (user -> org -> org_membership -> session, numeric ID order)
  await ensureAuthzEpochRow(runner, 'user', '10')
  await ensureAuthzEpochRow(runner, 'user', '2')
  await ensureAuthzEpochRow(runner, 'session', 'sess-lock-1')
  const lockClient = await pool.connect()
  try {
    await lockClient.query('BEGIN')
    const locked = await lockAuthzEpochRowsInOrder(lockClient as unknown as QueryRunner, [
      { scopeKind: 'session', scopeId: 'sess-lock-1' },
      { scopeKind: 'org_membership', scopeId: memScopeA },
      { scopeKind: 'user', scopeId: '10' },
      { scopeKind: 'org', scopeId: orgId },
      { scopeKind: 'user', scopeId: '2' },
      { scopeKind: 'user', scopeId: '2' }, // duplicate deduped
    ])
    await lockClient.query('COMMIT')
    assert.deepEqual(
      locked.map(r => `${r.scopeKind}:${r.scopeId}`),
      [
        'user:2',
        'user:10',
        `org:${orgId}`,
        `org_membership:${memScopeA}`,
        'session:sess-lock-1',
      ],
    )
  } finally {
    lockClient.release()
  }
})

test('revoked_action_scopes enforces 7 valid prefixes and prunes only expired rows', async () => {
  const validKeys = [
    'dispatch:d-1',
    'family:f-1',
    'device:dev-1',
    'session:s-1',
    'org:o-1',
    'membership:o-1:1001',
    'user:1001',
  ]
  for (const scopeKey of validKeys) {
    await recordRevokedActionScope(runner, {
      scopeKey,
      reason: 'test_revoke',
      actorId: '1001',
    })
  }
  assert.equal(await isAnyActionScopeRevoked(runner, ['user:1001']), true)
  assert.equal(await isAnyActionScopeRevoked(runner, ['user:9999', 'dispatch:d-1']), true)
  assert.equal(await isAnyActionScopeRevoked(runner, ['user:9999', 'dispatch:nonexistent']), false)
  assert.equal(await isAnyActionScopeRevoked(runner, []), false)

  // Invalid prefixes must be rejected
  await assert.rejects(
    recordRevokedActionScope(runner, {
      scopeKey: 'invalid_prefix:123',
      reason: 'bad_prefix',
    }),
  )
  await assert.rejects(
    recordRevokedActionScope(runner, {
      scopeKey: 'user:',
      reason: 'empty_suffix',
    }),
  )

  // Verify default retention is >= 8 days
  const ttlRow = await pool.query<{ days: number }>(
    `SELECT EXTRACT(EPOCH FROM (expires_at - revoked_at)) / 86400.0 AS days
     FROM revoked_action_scopes
     WHERE scope_key = 'user:1001'`,
  )
  assert.equal(Number(ttlRow.rows[0]?.days) >= 7.99, true, 'default retention must be >= 8 days')

  // Insert an already-expired scope and verify GC deletes ONLY expired rows
  await pool.query(
    `INSERT INTO revoked_action_scopes (scope_key, revoked_at, reason, actor_id, expires_at)
     VALUES ('device:expired-dev', now() - interval '10 days', 'expired_test', 1001, now() - interval '1 minute')`,
  )
  // Expired scope must not be reported as active-revoked if query checks expires_at, and GC must delete it
  const pruned = await pruneExpiredRevokedActionScopes(runner, 100)
  assert.equal(pruned, 1)

  const remaining = await pool.query<{ scope_key: string }>(
    `SELECT scope_key FROM revoked_action_scopes WHERE scope_key = 'device:expired-dev'`,
  )
  assert.equal(remaining.rows.length, 0)
  // Active scopes remain intact
  assert.equal(await isAnyActionScopeRevoked(runner, ['user:1001']), true)
  assert.equal(await isAnyActionScopeRevoked(runner, ['membership:o-1:1001']), true)
})

test('rolling-upgrade compatibility: old-column receipts and future extended result_json receipts read cleanly without PgActionOutcomeUnknown; proposal compat reads enforce user isolation', async () => {
  // 1. Old writer inserts ONLY legacy columns into system_action_receipts
  const oldActionId = randomUUID()
  const oldReqHash = sha256Hex('old-req')
  const oldInHash = sha256Hex('old-in')
  await pool.query(
    `INSERT INTO system_action_receipts
      (action_id, user_id, session_id, agent_id, operation_id, operation_version, request_hash, input_hash, actor_role, result_json)
     VALUES ($1::uuid, 1001, 'sess-old', 'main', 'preferences.update', 1, $2, $3, 'user', $4::jsonb)`,
    [oldActionId, oldReqHash, oldInHash, JSON.stringify({ summary: 'legacy ok', completion: 'done' })],
  )
  const oldRead = await getPgActionReceipt(
    {
      id: oldActionId,
      userId: '1001',
      sessionId: 'sess-old',
      agentId: 'main',
      operationId: 'preferences.update',
      operationVersion: 1,
      requestHash: oldReqHash,
      inputHash: oldInHash,
    },
    runner,
  )
  assert.deepEqual(oldRead, { summary: 'legacy ok', completion: 'done' })

  // 2. New writer inserts schema_version=2 + extended future fields + changes: []
  const newActionId = randomUUID()
  const newReqHash = sha256Hex('new-req')
  const newInHash = sha256Hex('new-in')
  const extendedPayload = {
    summary: 'future writer ok',
    completion: 'done',
    effectReference: 'pref:1001:v9',
    changes: [],
    v2ExtensionField: { traceId: 'tr-123', schemaVersion: 2 },
  }
  await pool.query(
    `INSERT INTO system_action_receipts
      (action_id, user_id, session_id, agent_id, operation_id, operation_version,
       request_hash, input_hash, actor_role, result_json,
       schema_version, proposal_id, idempotency_key, request_binding_hash, frozen_input_hash, receipt_bytes)
     VALUES ($1::uuid, 1001, 'sess-new', 'main', 'preferences.update', 1,
       $2, $3, 'user', $4::jsonb,
       2, $1::uuid, $5, $2, $3, $6)`,
    [
      newActionId,
      newReqHash,
      newInHash,
      JSON.stringify(extendedPayload),
      `idem-new-${newActionId}`,
      Buffer.byteLength(JSON.stringify(extendedPayload), 'utf8'),
    ],
  )
  const newRead = await getPgActionReceipt(
    {
      id: newActionId,
      userId: '1001',
      sessionId: 'sess-new',
      agentId: 'main',
      operationId: 'preferences.update',
      operationVersion: 1,
      requestHash: newReqHash,
      inputHash: newInHash,
    },
    runner,
  )
  assert.deepEqual(newRead, {
    summary: 'future writer ok',
    completion: 'done',
    effectReference: 'pref:1001:v9',
  })
  assert.deepEqual(parseCompatPgActionResult(extendedPayload), newRead)

  // Corrupted required field in receipt still throws PgActionOutcomeUnknown
  const badActionId = randomUUID()
  const badReqHash = sha256Hex('bad-req')
  const badInHash = sha256Hex('bad-in')
  await pool.query(
    `INSERT INTO system_action_receipts
      (action_id, user_id, session_id, agent_id, operation_id, operation_version, request_hash, input_hash, actor_role, result_json)
     VALUES ($1::uuid, 1001, 'sess-bad', 'main', 'preferences.update', 1, $2, $3, 'user', $4::jsonb)`,
    [badActionId, badReqHash, badInHash, JSON.stringify({ completion: 'invalid_state' })],
  )
  await assert.rejects(
    getPgActionReceipt(
      {
        id: badActionId,
        userId: '1001',
        sessionId: 'sess-bad',
        agentId: 'main',
        operationId: 'preferences.update',
        operationVersion: 1,
        requestHash: badReqHash,
        inputHash: badInHash,
      },
      runner,
    ),
    PgActionOutcomeUnknown,
  )

  // 3. readPgProposalCompat & lookupPgProposalByIdempotencyKey strong user isolation
  const isoProposalId = randomUUID()
  const isoIdemKey = `iso-idem-${randomUUID()}`
  const snap: AdmissionAuthzSnapshot = {
    source: 'interactive_main',
    execMode: 'interactive',
    userId: '1001',
    role: 'user',
    orgId: null,
    orgRole: null,
    sessionId: 'sess-iso',
    agentId: 'main',
    userAuthzEpoch: '1',
    orgMembershipEpoch: null,
    orgGlobalEpoch: null,
    sessionAgentEpoch: '1',
    maxRiskTier: 'medium',
  }
  await pool.query(
    `INSERT INTO system_action_proposals (
      id, user_id, session_id, agent_id, idempotency_key, command_kind,
      operation_id, operation_title, operation_version, executor, risk_tier, state,
      admission_snapshot_json, scope_summary_json,
      request_binding_hash, frozen_input_hash, preview_hash, preview_json,
      resource_key, sealed_payload_key_id, sealed_payload_ciphertext,
      sealed_payload_iv, sealed_payload_tag, receipt_json, expires_at
    ) VALUES (
      $1::uuid, 1001, 'sess-iso', 'main', $2, 'prepare',
      'preferences.update', 'Update preferences', 1, 'master', 'medium', 'succeeded',
      $3::jsonb, '{"scope":"user"}'::jsonb,
      $4, $5, $6, '{"summary":"ok"}'::jsonb,
      'user:1001:preferences', 'k1', $7, $8, $9, $10::jsonb, now() + interval '1 day'
    )`,
    [
      isoProposalId,
      isoIdemKey,
      JSON.stringify(snap),
      sha256Hex('iso-req'),
      sha256Hex('iso-in'),
      sha256Hex('iso-prev'),
      Buffer.from('ct'),
      Buffer.alloc(12, 7),
      Buffer.alloc(16, 8),
      JSON.stringify(extendedPayload),
    ],
  )

  const ownById = await readPgProposalCompat(runner, '1001', isoProposalId)
  assert.ok(ownById)
  assert.equal(ownById.id, isoProposalId)
  assert.equal(ownById.userId, '1001')
  assert.deepEqual(ownById.receipt, newRead)

  const ownByKey = await lookupPgProposalByIdempotencyKey(runner, '1001', isoIdemKey)
  assert.ok(ownByKey)
  assert.equal(ownByKey.id, isoProposalId)

  // Cross-user access MUST return null
  assert.equal(await readPgProposalCompat(runner, '1002', isoProposalId), null)
  assert.equal(await lookupPgProposalByIdempotencyKey(runner, '1002', isoIdemKey), null)
})

test('rollback script cleanly reverts the migration in an independent isolated schema without error', async () => {
  await admin.query(`CREATE SCHEMA ${rollbackSchema}`)
  const rbPool = new Pool({
    connectionString: target.toString(),
    max: 2,
    options: `-c search_path=${rollbackSchema}`,
  })
  try {
    await applyBaseAndForward(rbPool)

    const client = await rbPool.connect()
    try {
      await client.query('BEGIN')
      await client.query(rollbackSql)
      await client.query('COMMIT')
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        // ignore
      }
      throw err
    } finally {
      client.release()
    }

    // Confirm the three new tables are gone
    const leftoverTables = await rbPool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = current_schema()
         AND table_name IN (
           'authz_revocation_epochs',
           'revoked_action_scopes',
           'system_action_proposals'
         )`,
    )
    assert.equal(leftoverTables.rows.length, 0)

    // Confirm system_action_receipts still exists without the new additive columns
    const receiptCols = await rbPool.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'system_action_receipts'`,
    )
    const colSet = new Set(receiptCols.rows.map(r => r.column_name))
    assert.equal(colSet.has('action_id'), true)
    assert.equal(colSet.has('result_json'), true)
    for (const removed of [
      'schema_version',
      'proposal_id',
      'idempotency_key',
      'request_binding_hash',
      'frozen_input_hash',
      'receipt_bytes',
    ]) {
      assert.equal(colSet.has(removed), false, `rollback did not drop ${removed}`)
    }
  } finally {
    await rbPool.end()
  }
})
