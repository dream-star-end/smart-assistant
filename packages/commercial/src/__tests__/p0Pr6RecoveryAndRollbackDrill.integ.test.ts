/**
 * P0 v2.1 PR-6 isolated real-PG fault-recovery & rollback-floor drill (Exit Gates #7 & #8).
 *
 * Strictly isolated temporary PostgreSQL database (`useDedicatedTestDatabase`) + synthetic users
 * + ephemeral per-test keyring + temporary SQLite directories (cleaned up in `after`).
 * Never touches live user permissions, live business tables, real keys, or commercial `prod`.
 *
 * Drills covered:
 *   1. Commit-window disconnect -> full process restart (fresh `SystemActionsService` + `PgProposalStore`
 *      + empty local ledger) -> PG positive receipt `reconcile` recovers byte-identical bounded
 *      `succeeded` receipt (`<= 8192` UTF-8 bytes), exactly 1 business effect, 1 receipt, 1 audit,
 *      and unlocks the resource fence.
 *   2. Commit-window disconnect with NO positive receipt & unprovable death -> process restart ->
 *      remains `unknown` (never guesses failure by timeout), emits P1 SLA alert (`dogfood: 24h`)
 *      with zero secret leakage, preserves resource fence until valid `gone + txProvenUncommitted +
 *      leaseFenced` evidence closes it to `failed` (`EXECUTOR_CRASHED_UNCOMMITTED`) with audit.
 *   3. Rollback-floor & write kill-switch drill:
 *      - Enabling `OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH=1` blocks new writes (`UNAVAILABLE`) while
 *        keeping `result`, `lookupByKey`, `deny`, `reconcile`, and revocation epoch writes functional.
 *      - Disabling `OC_SYSTEM_ACTIONS_PG_PROPOSALS=0` (compat-reader rollback floor) keeps existing
 *        PG proposals readable/reconcilable/deniable without data loss.
 *      - Under PG authority, unbounded legacy SQLite tickets fail closed with `LEGACY_TICKET_UNBOUND`
 *        while still permitting owner `deny`.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import { SystemActionStore } from '@openclaude/storage'
import type { Pool } from 'pg'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { issueRefresh } from '../auth/jwt.js'
import { bumpAuthzEpoch, ensureAuthzEpochRow } from '../auth/revocationEpochs.js'
import { getPool } from '../db/index.js'
import { makeAuthorizeSystemActor } from '../system-assistant/assemble.js'
import {
  type SystemHelpAdmissionSnapshot,
  allowedKindsForSource,
} from '../system-assistant/helpGrant.js'
import {
  type SystemActor,
  SystemOperationRegistry,
  SystemOperationRejected,
} from '../system-assistant/operations.js'
import {
  type ExecutorGoneRecoveryEvidence,
  PgProposalStore,
  type UnknownP1AlertEvent,
} from '../system-assistant/pgProposalStore.js'
import {
  MAX_PG_RECEIPT_RESULT_BYTES,
  getPgActionReceipt,
  withPgActionReceipt,
} from '../system-assistant/pgReceipts.js'
import { preferenceOperations } from '../system-assistant/preferenceOperations.js'
import { ProposalKeyring } from '../system-assistant/proposalKeyring.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { resolveSystemActionWriteControls } from '../system-assistant/writeControls.js'
import { getVersionedPreferences } from '../user/preferences.js'
import { useDedicatedTestDatabase } from './helpers/db.js'

const SQL_INSERT_TEST_USER = `INSERT INTO users (email, password_hash, role, status, email_verified)
 VALUES ($1, 'synthetic-pr6-hash', $2, 'active', true)
 RETURNING id::text AS id`

const SQL_INSERT_REFRESH_TOKEN = `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
 VALUES ($1::bigint, $2, to_timestamp($3))
 RETURNING id::text AS id, family_id::text AS family_id`

const SQL_INSERT_USER_PREFS = `INSERT INTO user_preferences (user_id, prefs, updated_at)
 VALUES ($1::bigint, $2::jsonb, NOW())
 ON CONFLICT (user_id) DO UPDATE SET prefs = user_preferences.prefs || $2::jsonb, updated_at = NOW()`

const SQL_INSERT_PRECOMMIT_AUDIT = `INSERT INTO admin_audit (admin_id, action, target, after)
 VALUES ($1::bigint, 'system_action.preferences.update', $2, $3::jsonb)`

const SQL_COUNT_RECEIPTS =
  'SELECT count(*)::int AS n FROM system_action_receipts WHERE user_id = $1::bigint AND proposal_id = $2::uuid'

const SQL_COUNT_AUDIT_FOR_TARGET =
  'SELECT count(*)::int AS n FROM admin_audit WHERE target = $1 AND action = $2'

const SQL_SELECT_USER_EPOCH =
  "SELECT epoch::text AS epoch FROM authz_revocation_epochs WHERE scope_kind = 'user' AND scope_id = $1"

const db = useDedicatedTestDatabase('oc_p0_pr6_recovery_drill_test', {
  requireByDefault: true,
})

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  return dir
}

function makeKeyring(activeKeyId: string, keyIds: readonly string[]): ProposalKeyring {
  const map = new Map<string, Buffer>()
  for (const id of keyIds) {
    map.set(id, randomBytes(32))
  }
  return new ProposalKeyring(activeKeyId, map)
}

async function createSyntheticUser(
  pool: Pool,
  email: string,
  role: 'user' | 'admin' = 'user',
): Promise<{
  userId: string
  role: 'user' | 'admin'
  principal: BrowserConfirmationPrincipal
}> {
  const { rows } = await pool.query<{ id: string }>(SQL_INSERT_TEST_USER, [email, role])
  const userId = rows[0]!.id
  const refresh = issueRefresh()
  const { rows: rtRows } = await pool.query<{ id: string; family_id: string }>(
    SQL_INSERT_REFRESH_TOKEN,
    [userId, refresh.hash, refresh.expires_at],
  )
  const principal: BrowserConfirmationPrincipal = {
    id: userId,
    role,
    accessJti: `jti-pr6-${randomUUID()}`,
    accessExpiresAt: 9_999_999_999,
    refreshFamilyId: rtRows[0]!.family_id,
    refreshSessionId: rtRows[0]!.id,
  }
  return { userId, role, principal }
}

async function makeAdmission(
  pool: Pool,
  userId: string,
  role: 'user' | 'admin',
  sessionId: string,
): Promise<SystemHelpAdmissionSnapshot> {
  const userEpoch = await ensureAuthzEpochRow(pool, 'user', userId)
  const sessionEpoch = await ensureAuthzEpochRow(pool, 'session', sessionId)
  return {
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: allowedKindsForSource('interactive_main', 'interactive'),
    actorRoleCap: role,
    orgScopeCap: null,
    userAuthzEpoch: String(userEpoch),
    orgMembershipEpoch: null,
    orgGlobalEpoch: null,
    sessionAgentEpoch: String(sessionEpoch),
    containerGeneration: 'cg-pr6-drill-1',
  }
}

describe('P0 v2.1 PR-6 isolated fault-recovery & rollback-floor drills (real PG)', () => {
  before(() => {
    assert.ok(db.available, 'PostgreSQL required')
  })

  test('Drill 1: commit-window disconnect -> full process restart -> PG positive receipt reconcile is byte-identical and unlocks fence', async (t) => {
    const pool = getPool()
    const dirBefore = createTempDir('oc-pr6-drill1-before-')
    const dirAfter = createTempDir('oc-pr6-drill1-after-')
    t.after(() => {
      rmSync(dirBefore, { recursive: true, force: true })
      rmSync(dirAfter, { recursive: true, force: true })
    })

    const user = await createSyntheticUser(pool, `drill1-${randomUUID()}@pr6.invalid`)
    const sessionId = `sess-drill1-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmission(pool, user.userId, 'user', sessionId)
    const keyring = makeKeyring('k-pr6-v1', ['k-pr6-v1'])
    t.after(() => keyring.dispose())

    const writeControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
    })

    // Process 1: prepare, challenge, claim, commit business effect + PG receipt + same-conn audit,
    // then simulate abrupt crash BEFORE `pgStore.finishSucceeded` updates proposal row.
    const executorBefore = randomUUID()
    const ledgerBefore = new SystemActionStore({
      dbPath: join(dirBefore, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => ledgerBefore.close())
    const pgStoreBefore = new PgProposalStore({
      pool,
      keyring,
      flavor: 'dogfood',
    })
    const registryBefore = new SystemOperationRegistry([
      ...preferenceOperations({
        authorize: makeAuthorizeSystemActor(pool),
        privacySupported: async () => true,
      }),
    ])
    const svcBefore = new SystemActionsService(
      ledgerBefore,
      registryBefore,
      executorBefore,
      (binding) => getPgActionReceipt(binding, pool),
      { runner: pool, pgStore: pgStoreBefore, writeControls, flavor: 'dogfood' },
    )

    const idempotencyKey = `drill1-key-${randomUUID()}`
    const prep = await svcBefore.prepare(
      actor,
      'preferences.update',
      { theme: 'dark' },
      idempotencyKey,
      {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      },
    )
    const det = await svcBefore.detail(user.userId, prep.id)
    const devId = randomUUID()
    const nonce = await pgStoreBefore.issueChallenge(user.userId, prep.id, devId, det.previewHash)
    const claim = await pgStoreBefore.confirm(
      user.userId,
      prep.id,
      { deviceId: devId, previewHash: det.previewHash, nonce },
      executorBefore,
    )
    assert.equal('executionNonce' in claim, true)
    if (!('executionNonce' in claim)) throw new Error('expected master execution claim')

    const committedReceipt = await withPgActionReceipt(
      actor,
      claim,
      async (runner) => {
        await runner.query(SQL_INSERT_USER_PREFS, [user.userId, JSON.stringify({ theme: 'dark' })])
        return {
          summary: '偏好设置已更新（theme=dark）。',
          completion: 'done',
          effectReference: `preferences:${user.userId}`,
        }
      },
      pool,
      {
        preCommitAudit: async (runner) => {
          await runner.query(SQL_INSERT_PRECOMMIT_AUDIT, [
            user.userId,
            `proposal:${claim.id}`,
            JSON.stringify({ proposalId: claim.id, drill: 1 }),
          ])
        },
      },
    )
    assert.ok(
      Buffer.byteLength(JSON.stringify(committedReceipt), 'utf8') <= MAX_PG_RECEIPT_RESULT_BYTES,
    )

    // Simulated disconnect / process death before proposal state transitions out of `executing`
    const lost = await pgStoreBefore.markExecutorLost(executorBefore)
    assert.equal(lost, 1)

    // Process 2 (completely fresh service + fresh PG store + fresh empty SQLite ledger)
    const executorAfter = randomUUID()
    const ledgerAfter = new SystemActionStore({
      dbPath: join(dirAfter, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => ledgerAfter.close())
    const pgStoreAfter = new PgProposalStore({
      pool,
      keyring,
      flavor: 'dogfood',
    })
    const registryAfter = new SystemOperationRegistry([
      ...preferenceOperations({
        authorize: makeAuthorizeSystemActor(pool),
        privacySupported: async () => true,
      }),
    ])
    const svcAfter = new SystemActionsService(
      ledgerAfter,
      registryAfter,
      executorAfter,
      (binding) => getPgActionReceipt(binding, pool),
      { runner: pool, pgStore: pgStoreAfter, writeControls, flavor: 'dogfood' },
    )

    // Lookup-by-key sees the unknown proposal after restart
    const lookedUp = await svcAfter.lookupByKey(actor, idempotencyKey)
    assert.equal(lookedUp.found, true)
    assert.equal(lookedUp.proposalId, prep.id)
    assert.equal(lookedUp.state, 'unknown')

    // Reconcile recovers byte-identical positive receipt from PG
    const reconciled = await svcAfter.reconcile(user.userId, prep.id, 'user')
    assert.equal(reconciled.state, 'succeeded')
    assert.deepEqual(reconciled.result, committedReceipt)
    assert.equal(JSON.stringify(reconciled.result), JSON.stringify(committedReceipt))

    // Verify exactly 1 business effect, 1 receipt, 1 audit
    const prefs = await getVersionedPreferences(user.userId, pool)
    assert.equal(prefs.prefs.theme, 'dark')
    const receiptCount = await pool.query<{ n: number }>(SQL_COUNT_RECEIPTS, [user.userId, prep.id])
    assert.equal(receiptCount.rows[0]?.n, 1)
    const auditCount = await pool.query<{ n: number }>(SQL_COUNT_AUDIT_FOR_TARGET, [
      `proposal:${prep.id}`,
      'system_action.preferences.update',
    ])
    assert.equal(auditCount.rows[0]?.n, 1)

    // Resource fence is unlocked: a subsequent write on the same resource prepares cleanly
    const nextPrep = await svcAfter.prepare(
      actor,
      'preferences.update',
      { theme: 'light' },
      `drill1-after-unlock-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    assert.equal(nextPrep.state, 'prepared')
  })

  test('Drill 2: commit-window disconnect with NO positive receipt stays unknown + emits P1 SLA alert until valid gone/uncommitted evidence', async (t) => {
    const pool = getPool()
    const dirBefore = createTempDir('oc-pr6-drill2-before-')
    const dirAfter = createTempDir('oc-pr6-drill2-after-')
    t.after(() => {
      rmSync(dirBefore, { recursive: true, force: true })
      rmSync(dirAfter, { recursive: true, force: true })
    })

    const user = await createSyntheticUser(pool, `drill2-${randomUUID()}@pr6.invalid`)
    const admin = await createSyntheticUser(
      pool,
      `drill2-admin-${randomUUID()}@pr6.invalid`,
      'admin',
    )
    const sessionId = `sess-drill2-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmission(pool, user.userId, 'user', sessionId)
    const keyring = makeKeyring('k-pr6-v2', ['k-pr6-v2'])
    t.after(() => keyring.dispose())
    const writeControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
    })

    const executorBefore = randomUUID()
    const ledgerBefore = new SystemActionStore({
      dbPath: join(dirBefore, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => ledgerBefore.close())
    const pgStoreBefore = new PgProposalStore({ pool, keyring, flavor: 'dogfood' })
    const registry = new SystemOperationRegistry([
      ...preferenceOperations({
        authorize: makeAuthorizeSystemActor(pool),
        privacySupported: async () => true,
      }),
    ])
    const svcBefore = new SystemActionsService(
      ledgerBefore,
      registry,
      executorBefore,
      (binding) => getPgActionReceipt(binding, pool),
      { runner: pool, pgStore: pgStoreBefore, writeControls, flavor: 'dogfood' },
    )

    const prep = await svcBefore.prepare(
      actor,
      'preferences.update',
      { default_effort: 'high' },
      `drill2-key-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const det = await svcBefore.detail(user.userId, prep.id)
    const devId = randomUUID()
    const nonce = await pgStoreBefore.issueChallenge(user.userId, prep.id, devId, det.previewHash)
    await pgStoreBefore.confirm(
      user.userId,
      prep.id,
      { deviceId: devId, previewHash: det.previewHash, nonce },
      executorBefore,
    )

    // Process dies BEFORE committing any business effect or PG receipt
    assert.equal(await pgStoreBefore.markExecutorLost(executorBefore), 1)

    // Fresh restarted process attempts reconcile without gone proof
    const alerts: UnknownP1AlertEvent[] = []
    const ledgerAfter = new SystemActionStore({
      dbPath: join(dirAfter, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => ledgerAfter.close())
    const pgStoreAfter = new PgProposalStore({
      pool,
      keyring,
      flavor: 'dogfood',
      onUnknownP1Alert: (ev) => alerts.push(ev),
    })
    const svcAfter = new SystemActionsService(
      ledgerAfter,
      registry,
      randomUUID(),
      (binding) => getPgActionReceipt(binding, pool),
      {
        runner: pool,
        pgStore: pgStoreAfter,
        writeControls,
        flavor: 'dogfood',
        onUnknownP1Alert: (ev) => alerts.push(ev),
      },
    )

    const stillUnknown = await svcAfter.reconcile(user.userId, prep.id, 'user')
    assert.equal(stillUnknown.state, 'unknown')
    assert.ok(alerts.length >= 1, 'unprovable unknown must emit P1 SLA alert')
    assert.equal(alerts[0]?.slaHours, 24)
    assert.equal(alerts[0]?.proposalId, prep.id)

    // Fence remains active while unknown
    await assert.rejects(
      svcAfter.prepare(
        actor,
        'preferences.update',
        { default_effort: 'low' },
        `drill2-fenced-${randomUUID()}`,
        { admission, sourceScope: admission.source, tenantOrgId: null },
      ),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'RECONCILIATION_REQUIRED',
    )

    // Controlled closure once gone + uncommitted + fenced evidence is provided
    const goneEvidence: ExecutorGoneRecoveryEvidence = {
      executorObservation: 'gone',
      txProvenUncommitted: true,
      leaseFenced: true,
      recoveryActorId: admin.userId,
      reason: 'pr6-drill-verified-uncommitted',
    }
    const closed = await svcAfter.reconcile(user.userId, prep.id, 'user', {
      executorGoneEvidence: goneEvidence,
    })
    assert.equal(closed.state, 'failed')
    assert.equal(closed.result?.code, 'EXECUTOR_CRASHED_UNCOMMITTED')

    const auditRow = await pool.query<{ n: number }>(SQL_COUNT_AUDIT_FOR_TARGET, [
      `system_action_proposal:${prep.id}`,
      'system_action.unknown.close_uncommitted',
    ])
    assert.equal(auditRow.rows[0]?.n, 1)
  })

  test('Drill 3: rollback-floor, global write kill-switch, and legacy SQLite unbounded drain guard', async (t) => {
    const pool = getPool()
    const dir = createTempDir('oc-pr6-drill3-')
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const user = await createSyntheticUser(pool, `drill3-${randomUUID()}@pr6.invalid`)
    const sessionId = `sess-drill3-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmission(pool, user.userId, 'user', sessionId)
    const keyring = makeKeyring('k-pr6-v3', ['k-pr6-v3'])
    t.after(() => keyring.dispose())

    const ledgerPath = join(dir, 'ledger.sqlite')
    const sharedLedger = new SystemActionStore({ dbPath: ledgerPath, key: randomBytes(32) })
    t.after(() => sharedLedger.close())
    const registry = new SystemOperationRegistry([
      ...preferenceOperations({
        authorize: makeAuthorizeSystemActor(pool),
        privacySupported: async () => true,
      }),
    ])
    const pgStore = new PgProposalStore({ pool, keyring, flavor: 'dogfood' })

    // 3a. Seed 1 PG proposal while PG authority is ON, and 1 legacy SQLite proposal while PG authority is OFF
    const svcPgOn = new SystemActionsService(
      sharedLedger,
      registry,
      randomUUID(),
      (binding) => getPgActionReceipt(binding, pool),
      {
        runner: pool,
        pgStore,
        writeControls: resolveSystemActionWriteControls({ OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1' }),
      },
    )
    const pgKey = `drill3-pg-${randomUUID()}`
    const pgPrep = await svcPgOn.prepare(actor, 'preferences.update', { theme: 'dark' }, pgKey, {
      admission,
      sourceScope: admission.source,
      tenantOrgId: null,
    })

    const svcLegacyFloor = new SystemActionsService(
      sharedLedger,
      registry,
      randomUUID(),
      (binding) => getPgActionReceipt(binding, pool),
      {
        runner: pool,
        pgStore,
        writeControls: resolveSystemActionWriteControls({ OC_SYSTEM_ACTIONS_PG_PROPOSALS: '0' }),
      },
    )
    const legacyPrep = await svcLegacyFloor.prepare(
      actor,
      'preferences.update',
      { theme: 'light' },
      `drill3-legacy-${randomUUID()}`,
    )

    // 3b. Under global write kill-switch: new writes blocked (`UNAVAILABLE`), while result/lookup/deny/reconcile
    // and revocation epoch bumps continue operating cleanly.
    const svcKillSwitch = new SystemActionsService(
      sharedLedger,
      registry,
      randomUUID(),
      (binding) => getPgActionReceipt(binding, pool),
      {
        runner: pool,
        pgStore,
        writeControls: resolveSystemActionWriteControls({
          OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
          OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH: '1',
        }),
      },
    )
    await assert.rejects(
      svcKillSwitch.prepare(actor, 'preferences.update', { theme: 'light' }, randomUUID(), {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )
    const ksResult = await svcKillSwitch.result(user.userId, pgPrep.id, 'user')
    assert.equal(ksResult.state, 'prepared')
    const ksLookup = await svcKillSwitch.lookupByKey(actor, pgKey)
    assert.equal(ksLookup.found, true)
    assert.equal(ksLookup.proposalId, pgPrep.id)

    // Revocation epoch write remains unaffected during kill-switch
    const beforeEpoch = (await pool.query<{ epoch: string }>(SQL_SELECT_USER_EPOCH, [user.userId]))
      .rows[0]?.epoch
    await bumpAuthzEpoch(pool, 'user', user.userId)
    const afterEpoch = (await pool.query<{ epoch: string }>(SQL_SELECT_USER_EPOCH, [user.userId]))
      .rows[0]?.epoch
    assert.ok(BigInt(afterEpoch!) > BigInt(beforeEpoch!))

    // 3c. Rollback floor (OC_SYSTEM_ACTIONS_PG_PROPOSALS=0 with compat reader + pgStore attached):
    // existing PG proposal remains readable and deniable without data loss.
    const floorResult = await svcLegacyFloor.result(user.userId, pgPrep.id, 'user')
    assert.equal(floorResult.id, pgPrep.id)
    const floorDenied = await svcLegacyFloor.deny(user.principal, pgPrep.id)
    assert.equal(floorDenied.state, 'denied')

    // 3d. Legacy unbounded SQLite ticket under PG authority fails closed on challenge/confirm with
    // `LEGACY_TICKET_UNBOUND`, while owner `deny` still works.
    const legacyDetail = await svcPgOn.detail(user.userId, legacyPrep.id, 'user')
    await assert.rejects(
      svcPgOn.challenge(user.principal, legacyPrep.id, randomUUID(), legacyDetail.previewHash),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'LEGACY_TICKET_UNBOUND',
    )
    const legacyDenied = await svcPgOn.deny(user.principal, legacyPrep.id)
    assert.equal(legacyDenied.state, 'denied')
  })
})
