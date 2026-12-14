/**
 * Real PostgreSQL integration tests for P0 v2.1 PR-5b (§4.2, §4.3, §4.4, Exit Gates #4, #5, #7):
 *   1. `preferences.update` real PG: `applyDirect` rejected (`CONFIRMATION_REQUIRED`, 0 writes) ->
 *      `prepare + confirm` succeeds once with bounded <= 8 KiB UTF-8 PG receipt -> version bump
 *      invalidates stale prepared proposal with CAS `CONFLICT` (`failed`).
 *   2. `notifications.read-all` real PG: 0 unread -> `CONFLICT` (0 proposals/receipts) -> 2 unread
 *      frozen by `prepare` -> 3rd unread inserted before `confirm` -> `confirm` marks ONLY the
 *      2 frozen messages read while the 3rd remains unread.
 *   3. `mcp.remote.create` real PG: enforces `enabled=false` & `auth_type='none'` (rejects `enabled=true`),
 *      concurrent HTTP `RemoteMcpService.createServer` and Agent `mcp.remote.create` at the
 *      `MAX_SERVERS_PER_USER = 50` quota boundary incur zero oversubscription and zero deadlocks.
 *   4. `admin.settings.update` real PG: security key denylist fails closed (`FORBIDDEN`, 0 writes to
 *      `system_settings`/`admin_audit`), normal allowlisted business key succeeds via `prepare + confirm`
 *      with same-connection `admin_audit`.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { Pool } from 'pg'
import { SystemActionStore } from '@openclaude/storage'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { issueRefresh } from '../auth/jwt.js'
import { ensureAuthzEpochRow } from '../auth/revocationEpochs.js'
import { getPool } from '../db/index.js'
import { RemoteMcpError } from '../mcp/remoteMcpClient.js'
import { RemoteMcpService } from '../mcp/remoteMcpService.js'
import { adminOperations } from '../system-assistant/adminOperations.js'
import { makeAuthorizeSystemActor } from '../system-assistant/assemble.js'
import {
  allowedKindsForSource,
  type SystemHelpAdmissionSnapshot,
} from '../system-assistant/helpGrant.js'
import { wrapLegacyWriteOperations } from '../system-assistant/legacyWriteAdapter.js'
import { notificationOperations } from '../system-assistant/notificationOperations.js'
import {
  type SystemActor,
  SystemOperationRegistry,
  SystemOperationRejected,
} from '../system-assistant/operations.js'
import { PgProposalStore } from '../system-assistant/pgProposalStore.js'
import { getPgActionReceipt, MAX_PG_RECEIPT_RESULT_BYTES } from '../system-assistant/pgReceipts.js'
import { preferenceOperations } from '../system-assistant/preferenceOperations.js'
import { ProposalKeyring } from '../system-assistant/proposalKeyring.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { resolveSystemActionWriteControls } from '../system-assistant/writeControls.js'
import { getVersionedPreferences, patchPreferences } from '../user/preferences.js'
import { useDedicatedTestDatabase } from './helpers/db.js'
import { TEST_KMS_KEY } from './helpers/nativeAuthFakes.js'

const db = useDedicatedTestDatabase('oc_p0_pr5b_writes_gate_test', {
  requireByDefault: true,
})

const PREVIOUS_KMS_KEY = process.env.OPENCLAUDE_KMS_KEY

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  return dir
}

function makeKeyring(): ProposalKeyring {
  const map = new Map<string, Buffer>([['k1', randomBytes(32)]])
  return new ProposalKeyring('k1', map)
}

async function createTestUser(
  pool: Pool,
  email: string,
  role: 'user' | 'admin' = 'user',
): Promise<{
  userId: string
  principal: BrowserConfirmationPrincipal
}> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, status, email_verified)
     VALUES ($1, 'stub-hash', $2, 'active', true)
     RETURNING id::text AS id`,
    [email, role],
  )
  const userId = rows[0]!.id
  const refresh = issueRefresh()
  const { rows: rtRows } = await pool.query<{ id: string; family_id: string }>(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1::bigint, $2, to_timestamp($3))
     RETURNING id::text AS id, family_id::text AS family_id`,
    [userId, refresh.hash, refresh.expires_at],
  )
  return {
    userId,
    principal: {
      id: userId,
      role,
      accessJti: `jti-${randomUUID()}`,
      accessExpiresAt: 9_999_999_999,
      refreshFamilyId: rtRows[0]!.family_id,
      refreshSessionId: rtRows[0]!.id,
    },
  }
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
    containerGeneration: 'cg-pr5b-integ-1',
  }
}

function makePgService(
  t: import('node:test').TestContext,
  pool: Pool,
  ops: ReturnType<typeof wrapLegacyWriteOperations>,
): SystemActionsService {
  const dir = createTempDir('oc-pr5b-pg-svc-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({
    dbPath: join(dir, 'ledger.sqlite'),
    key: randomBytes(32),
  })
  t.after(() => ledger.close())
  const keyring = makeKeyring()
  t.after(() => keyring.dispose())
  const pgStore = new PgProposalStore({ pool, keyring })
  const writeControls = resolveSystemActionWriteControls({
    OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
  })
  const registry = new SystemOperationRegistry(ops)
  return new SystemActionsService(
    ledger,
    registry,
    randomUUID(),
    binding => getPgActionReceipt(binding, pool),
    { runner: pool, pgStore, writeControls },
  )
}

describe('P0 PR-5b real PostgreSQL write cards, L2 upgrades, quota concurrency & security gate', () => {
  before(() => {
    assert.ok(db.available, 'PostgreSQL required')
    process.env.OPENCLAUDE_KMS_KEY = TEST_KMS_KEY.toString('base64')
  })

  after(() => {
    if (PREVIOUS_KMS_KEY === undefined) {
      Reflect.deleteProperty(process.env, 'OPENCLAUDE_KMS_KEY')
    } else {
      process.env.OPENCLAUDE_KMS_KEY = PREVIOUS_KMS_KEY
    }
  })

  test('1. preferences.update real PG: applyDirect rejected (0 writes) -> prepare+confirm <=8KiB receipt -> version change CAS CONFLICT', async t => {
    const pool = getPool()
    const user = await createTestUser(pool, `pr5b-prefs-${randomUUID()}@pr5b.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = { userId: user.userId, role: 'user', sessionId, agentId: 'main' }
    const admission = await makeAdmission(pool, user.userId, 'user', sessionId)

    const authorize = makeAuthorizeSystemActor(pool)
    const service = makePgService(
      t,
      pool,
      wrapLegacyWriteOperations(
        preferenceOperations({ authorize, runner: pool, privacySupported: async () => true }),
      ),
    )

    // Direct apply fails closed even for single-field theme, with 0 DB writes
    await assert.rejects(
      service.applyDirect(actor, 'preferences.update', { theme: 'dark' }, randomUUID(), {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
    )
    const beforePrefs = await getVersionedPreferences(user.userId, pool)
    assert.equal(beforePrefs.version, 'missing')

    // Prepare + challenge + confirm succeeds once with <= 8 KiB positive receipt
    const prep1 = await service.prepare(
      actor,
      'preferences.update',
      { theme: 'dark' },
      `prefs-ok-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const det1 = await service.detail(user.userId, prep1.id, 'user')
    assert.equal(det1.preview?.riskTier, 'medium')
    const dev1 = randomUUID()
    const chal1 = await service.challenge(user.principal, prep1.id, dev1, det1.previewHash)
    const conf1 = await service.confirm(user.principal, prep1.id, {
      deviceId: dev1,
      previewHash: det1.previewHash,
      nonce: chal1.nonce,
    })
    assert.equal('state' in conf1 && conf1.state, 'succeeded')

    const afterPrefs1 = await getVersionedPreferences(user.userId, pool)
    assert.equal(afterPrefs1.prefs.theme, 'dark')

    const receiptRow = await pool.query<{ receipt_bytes: number }>(
      'SELECT receipt_bytes FROM system_action_receipts WHERE action_id = $1::uuid',
      [prep1.id],
    )
    assert.equal(receiptRow.rows.length, 1)
    assert.ok(
      (receiptRow.rows[0]?.receipt_bytes ?? 0) > 0 &&
        (receiptRow.rows[0]?.receipt_bytes ?? 0) <= MAX_PG_RECEIPT_RESULT_BYTES,
    )

    // Stale CAS proposal fails with CONFLICT after external preference edit
    const prep2 = await service.prepare(
      actor,
      'preferences.update',
      { theme: 'light' },
      `prefs-cas-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const det2 = await service.detail(user.userId, prep2.id, 'user')
    const dev2 = randomUUID()
    const chal2 = await service.challenge(user.principal, prep2.id, dev2, det2.previewHash)

    await patchPreferences(user.userId, { notify_email: false }, afterPrefs1.version, 'user', pool)

    const conf2Raw = await service.confirm(user.principal, prep2.id, {
      deviceId: dev2,
      previewHash: det2.previewHash,
      nonce: chal2.nonce,
    })
    const conf2 = 'action' in conf2Raw ? conf2Raw.action : conf2Raw
    assert.equal(conf2.state, 'failed')
    assert.equal(conf2.result?.code, 'CONFLICT')

    const afterPrefs2 = await getVersionedPreferences(user.userId, pool)
    assert.equal(afterPrefs2.prefs.theme, 'dark')
    assert.equal(afterPrefs2.prefs.notify_email, false)
  })

  test('2. notifications.read-all real PG: 0 unread -> CONFLICT -> 2 frozen -> 3rd inserted before confirm -> only 2 marked read', async t => {
    const pool = getPool()
    const user = await createTestUser(pool, `pr5b-inbox-${randomUUID()}@pr5b.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = { userId: user.userId, role: 'user', sessionId, agentId: 'main' }
    const admission = await makeAdmission(pool, user.userId, 'user', sessionId)

    const authorize = makeAuthorizeSystemActor(pool)
    const service = makePgService(
      t,
      pool,
      wrapLegacyWriteOperations(notificationOperations({ authorize, runner: pool })),
    )

    // 0 unread -> CONFLICT (0 proposals/receipts)
    await assert.rejects(
      service.prepare(actor, 'notifications.read-all', {}, randomUUID(), {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
    )
    const zeroProps = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_proposals WHERE user_id = $1::bigint',
      [user.userId],
    )
    assert.equal(zeroProps.rows[0]?.n, 0)

    const insertUnread = async (title: string): Promise<string> => {
      const r = await pool.query<{ id: string }>(
        `INSERT INTO inbox_messages (audience, user_id, title, body_md, created_by)
         VALUES ('user', $1::bigint, $2, 'PR-5b integ body', $1::bigint)
         RETURNING id::text AS id`,
        [user.userId, title],
      )
      return r.rows[0]!.id
    }

    const msg1 = await insertUnread('Unread 1')
    const msg2 = await insertUnread('Unread 2')

    // applyDirect rejected at L2
    await assert.rejects(
      service.applyDirect(actor, 'notifications.read-all', {}, randomUUID(), {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
    )

    // Prepare freezes msg1 & msg2
    const prep = await service.prepare(actor, 'notifications.read-all', {}, randomUUID(), {
      admission,
      sourceScope: admission.source,
      tenantOrgId: null,
    })
    const det = await service.detail(user.userId, prep.id, 'user')
    assert.equal(det.preview?.riskTier, 'medium')
    const dev = randomUUID()
    const chal = await service.challenge(user.principal, prep.id, dev, det.previewHash)

    // Insert 3rd unread message after prepare, before confirm
    const msg3 = await insertUnread('Unread 3 (arrived after prepare)')

    const conf = await service.confirm(user.principal, prep.id, {
      deviceId: dev,
      previewHash: det.previewHash,
      nonce: chal.nonce,
    })
    assert.equal('state' in conf && conf.state, 'succeeded')

    const readRows = await pool.query<{ id: string }>(
      `SELECT message_id::text AS id
       FROM inbox_message_reads
       WHERE user_id = $1::bigint
       ORDER BY message_id ASC`,
      [user.userId],
    )
    assert.deepEqual(
      readRows.rows.map(r => r.id),
      [msg1, msg2].sort((a, b) => Number(a) - Number(b)),
    )
    assert.equal(readRows.rows.some(r => r.id === msg3), false)
  })

  test('3. mcp.remote.create real PG: enabled=false & auth_type=none enforced; concurrent HTTP & Agent at quota=50 have 0 oversubscription/deadlock', async t => {
    const poolHttp = new Pool({ connectionString: db.url, max: 6 })
    const poolAgent = new Pool({ connectionString: db.url, max: 6 })
    t.after(async () => {
      await poolHttp.end()
      await poolAgent.end()
    })

    const user = await createTestUser(poolAgent, `pr5b-mcp-${randomUUID()}@pr5b.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = { userId: user.userId, role: 'user', sessionId, agentId: 'main' }
    const admission = await makeAdmission(poolAgent, user.userId, 'user', sessionId)

    const authorize = makeAuthorizeSystemActor(poolAgent)
    const service = makePgService(
      t,
      poolAgent,
      wrapLegacyWriteOperations(remoteMcpOperations({ authorize, runner: poolAgent })),
    )

    // Passing enabled=true fails closed with INVALID_INPUT
    await assert.rejects(
      service.prepare(
        actor,
        'mcp.remote.create',
        { name: 'MustFail', url: 'https://mcp.example.com/sse', enabled: true },
        randomUUID(),
        { admission, sourceScope: admission.source, tenantOrgId: null },
      ),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
    )

    // Valid prepare + confirm inserts exactly enabled=false, auth_type='none'
    const firstPrep = await service.prepare(
      actor,
      'mcp.remote.create',
      { name: 'DisabledFirst', url: 'https://mcp-first.example.com/secret?token=abc' },
      randomUUID(),
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const firstDet = await service.detail(user.userId, firstPrep.id, 'user')
    const firstDev = randomUUID()
    const firstChal = await service.challenge(user.principal, firstPrep.id, firstDev, firstDet.previewHash)
    const firstConfRaw = await service.confirm(user.principal, firstPrep.id, {
      deviceId: firstDev,
      previewHash: firstDet.previewHash,
      nonce: firstChal.nonce,
    })
    const firstConf = 'action' in firstConfRaw ? firstConfRaw.action : firstConfRaw
    assert.equal(firstConf.state, 'succeeded')
    assert.equal(JSON.stringify(firstDet.preview).includes('token=abc'), false)
    assert.equal(JSON.stringify(firstConf.result).includes('token=abc'), false)

    const firstRow = await poolAgent.query<{ enabled: boolean; auth_type: string }>(
      'SELECT enabled, auth_type FROM user_remote_mcp_servers WHERE user_id = $1::bigint',
      [user.userId],
    )
    assert.equal(firstRow.rows.length, 1)
    assert.equal(firstRow.rows[0]?.enabled, false)
    assert.equal(firstRow.rows[0]?.auth_type, 'none')

    // Seed 48 more servers -> total 49 (MAX_SERVERS_PER_USER - 1)
    for (let i = 0; i < 48; i += 1) {
      await poolAgent.query(
        `INSERT INTO user_remote_mcp_servers (
           id, user_id, name, slug, url, transport, auth_type, credential_header_keys, enabled
         ) VALUES ($1, $2::bigint, $3, $4, $5, 'streamable-http', 'none', '[]'::jsonb, false)`,
        [
          randomUUID(),
          user.userId,
          `Seed ${i}`,
          `seed-pr5b-${i}`,
          `https://seed-pr5b-${i}.example.com/mcp`,
        ],
      )
    }

    const racePrep = await service.prepare(
      actor,
      'mcp.remote.create',
      { name: 'Agent50', url: 'https://agent50.example.com/mcp' },
      randomUUID(),
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const raceDet = await service.detail(user.userId, racePrep.id, 'user')
    const raceDev = randomUUID()
    const raceChal = await service.challenge(user.principal, racePrep.id, raceDev, raceDet.previewHash)

    const remoteMcpSvc = new RemoteMcpService({ pool: poolHttp })
    const [httpOutcome, agentOutcome] = await Promise.allSettled([
      remoteMcpSvc.createServer(Number(user.userId), {
        name: 'Http50',
        url: 'https://http50.example.com/mcp',
        authType: 'none',
        autoProbe: false,
      }),
      service.confirm(user.principal, racePrep.id, {
        deviceId: raceDev,
        previewHash: raceDet.previewHash,
        nonce: raceChal.nonce,
      }),
    ])

    const httpWon = httpOutcome.status === 'fulfilled'
    const agentWon =
      agentOutcome.status === 'fulfilled' &&
      'state' in agentOutcome.value &&
      agentOutcome.value.state === 'succeeded'

    assert.notEqual(httpWon, agentWon, 'exactly one of HTTP or Agent may claim the 50th slot')
    if (!httpWon) {
      assert.equal(httpOutcome.status, 'rejected')
      assert.ok(httpOutcome.reason instanceof RemoteMcpError)
      assert.equal(httpOutcome.reason.code, 'LIMIT_EXCEEDED')
    }
    if (!agentWon) {
      assert.equal(agentOutcome.status, 'fulfilled')
      assert.equal('state' in agentOutcome.value && agentOutcome.value.state, 'failed')
    }

    const finalCount = await poolAgent.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM user_remote_mcp_servers WHERE user_id = $1::bigint',
      [user.userId],
    )
    assert.equal(finalCount.rows[0]?.cnt, 50)
  })

  test('4. admin.settings.update real PG: security key FORBIDDEN (0 writes) & business key writes system_settings + same-tx admin_audit', async t => {
    const pool = getPool()
    const admin = await createTestUser(pool, `pr5b-admin-${randomUUID()}@pr5b.test`, 'admin')
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = {
      userId: admin.userId,
      role: 'admin',
      sessionId,
      agentId: 'platform-admin-ops',
    }
    const admission = await makeAdmission(pool, admin.userId, 'admin', sessionId)

    const authorize = makeAuthorizeSystemActor(pool)
    const service = makePgService(
      t,
      pool,
      wrapLegacyWriteOperations(adminOperations({ authorize, runner: pool, afterSettingChange: () => {} })),
    )

    for (const badKey of [
      'OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH',
      'disabled_domains',
      'governance_enabled',
    ]) {
      await assert.rejects(
        service.prepare(actor, 'admin.settings.update', { key: badKey, value: true }, randomUUID(), {
          admission,
          sourceScope: admission.source,
          tenantOrgId: null,
        }),
        (e: unknown) => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
      )
    }

    const preAudits = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM admin_audit WHERE admin_id = $1::bigint AND action = 'system_settings.set'",
      [admin.userId],
    )
    assert.equal(preAudits.rows[0]?.n, 0)

    const currentReg = await pool.query<{ value: unknown }>(
      "SELECT value FROM system_settings WHERE key = 'allow_registration'",
    )
    const nextAllowReg = currentReg.rows[0]?.value === true ? false : true

    const prep = await service.prepare(
      actor,
      'admin.settings.update',
      { key: 'allow_registration', value: nextAllowReg },
      randomUUID(),
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const det = await service.detail(admin.userId, prep.id, 'admin')
    assert.equal(det.preview?.riskTier, 'high')
    const dev = randomUUID()
    const chal = await service.challenge(admin.principal, prep.id, dev, det.previewHash)
    const conf = await service.confirm(admin.principal, prep.id, {
      deviceId: dev,
      previewHash: det.previewHash,
      nonce: chal.nonce,
    })
    assert.equal('state' in conf && conf.state, 'succeeded')

    const updatedSetting = await pool.query<{ value: unknown }>(
      "SELECT value FROM system_settings WHERE key = 'allow_registration'",
    )
    assert.equal(updatedSetting.rows[0]?.value, nextAllowReg)

    const postAudits = await pool.query<{ action: string; target: string | null }>(
      "SELECT action, target FROM admin_audit WHERE admin_id = $1::bigint AND action = 'system_settings.set'",
      [admin.userId],
    )
    assert.equal(postAudits.rows.length, 1)
    assert.equal(postAudits.rows[0]?.target, 'setting:allow_registration')
  })
})
