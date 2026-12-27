/**
 * Real PostgreSQL integration tests for PR-4 (P0 v2.1 §3.1-3.5, §6.4, §7.1, §7.2 Gate #4 & #7, §7.3):
 *   1. First PG write dark-path E2E (`preferences.update` prepare->detail->challenge->confirm & applyDirect),
 *      `system_action_receipts` v2 columns, zero SQLite writes, and ProposalKeyring key rotation.
 *   2. Cross-instance concurrency on identical `(user_id, idempotency_key)` with distinct candidate IDs:
 *      exactly 1 business effect, 1 proposal, 1 receipt, 1 same-connection audit; CONFLICT on differing
 *      args, commandKind (`prepare` vs `apply`), or `tenantOrgId`.
 *   3. Two-connection cross-transaction revocation barrier:
 *      3a. Revocation before commit rejects with `EPOCH_MISMATCH` / `AUTHORIZATION_REVOKED` (0 effects/receipts).
 *      3b. Commit before revocation permanently preserves `succeeded` fact.
 *      3c. §3.5 canonical ascending lock ordering incurs 0 `40P01` deadlocks.
 *   4. Concurrent HTTP `RemoteMcpService.createServer` and Agent `mcp.remote.create` share domain quota lock
 *      and enforce `MAX_SERVERS_PER_USER = 50` with zero oversubscription.
 *   5. Three crash windows & §3.4 `unknown` convergence:
 *      - Window A: crash before PG commit + `observe='gone' && txProvenUncommitted && leaseFenced` ->
 *        controlled close to `failed` (`EXECUTOR_CRASHED_UNCOMMITTED`) + recovery audit + fence released.
 *      - Window B: crash after PG receipt commit -> `reconcile` produces byte-for-byte identical `succeeded` receipt.
 *      - Window C: no PG receipt and `observe='live'` / `'unknown'` / missing proof -> keeps `unknown` +
 *        resource fence + triggers `onUnknownP1Alert` with flavor SLA (`dogfood: 24h` / `prod: 2h`).
 *   6. Domain-level write kill switch (`OC_SYSTEM_ACTIONS_DISABLED_DOMAINS=preferences`) blocks writes with 503
 *      while keeping PG `lookupByKey`, `result`, `deny`, and `reconcile` 100% functional.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
import { z } from 'zod'
import type { SystemActionResult } from '@openclaude/protocol'
import { SystemActionStore } from '@openclaude/storage'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { issueRefresh, signAccess } from '../auth/jwt.js'
import {
  bumpAuthzEpoch,
  ensureAuthzEpochRow,
  lockAuthzEpochRowsInOrder,
  recordRevokedActionScope,
} from '../auth/revocationEpochs.js'
import { getPool } from '../db/index.js'
import { query, type QueryRunner } from '../db/queries.js'
import { HttpError } from '../http/util.js'
import { RemoteMcpError } from '../mcp/remoteMcpClient.js'
import { RemoteMcpService } from '../mcp/remoteMcpService.js'
import { createOrg } from '../org/orgs.js'
import { makeAuthorizeSystemActor } from '../system-assistant/assemble.js'
import {
  allowedKindsForSource,
  type SystemHelpAdmissionSnapshot,
} from '../system-assistant/helpGrant.js'
import {
  SystemOperationRegistry,
  SystemOperationRejected,
  type SystemActor,
  type SystemOperation,
} from '../system-assistant/operations.js'
import {
  PgProposalStore,
  type ExecutorGoneRecoveryEvidence,
  type UnknownP1AlertEvent,
} from '../system-assistant/pgProposalStore.js'
import {
  buildDeterministicActionResult,
  encodeBoundedPgReceiptResult,
  getPgActionReceipt,
  withPgActionReceipt,
} from '../system-assistant/pgReceipts.js'
import { preferenceOperations } from '../system-assistant/preferenceOperations.js'
import { ProposalKeyring } from '../system-assistant/proposalKeyring.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { makeSystemActionsBrowserHandler } from '../system-assistant/browserHttp.js'
import { openSystemActionsRuntime } from '../system-assistant/runtime.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { resolveSystemActionWriteControls } from '../system-assistant/writeControls.js'
import { getVersionedPreferences } from '../user/preferences.js'
import { useDedicatedTestDatabase } from './helpers/db.js'
import { TEST_KMS_KEY } from './helpers/nativeAuthFakes.js'

const db = useDedicatedTestDatabase('oc_p0_pr4_pg_authority_test', {
  requireByDefault: true,
})

const JWT_SECRET = randomBytes(48).toString('hex')
const FIRST_PARTY_ORIGIN = 'https://synthetic-pr4-integ.example'
const PREVIOUS_KMS_KEY = process.env.OPENCLAUDE_KMS_KEY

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

async function createTestUser(
  pool: Pool,
  email: string,
  role: 'user' | 'admin' = 'user',
): Promise<{
  userId: string
  role: 'user' | 'admin'
  principal: BrowserConfirmationPrincipal
  accessToken: string
  refreshToken: string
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
  const access = await signAccess({ sub: userId, role }, JWT_SECRET)
  const principal: BrowserConfirmationPrincipal = {
    id: userId,
    role,
    accessJti: `jti-${randomUUID()}`,
    accessExpiresAt: 9_999_999_999,
    refreshFamilyId: rtRows[0]!.family_id,
    refreshSessionId: rtRows[0]!.id,
  }
  return {
    userId,
    role,
    principal,
    accessToken: access.token,
    refreshToken: refresh.token,
  }
}

async function makeAdmissionForUser(
  pool: Pool,
  userId: string,
  role: 'user' | 'admin',
  sessionId: string,
  overrides: Partial<SystemHelpAdmissionSnapshot> = {},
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
    containerGeneration: 'cg-pr4-integ-1',
    ...overrides,
  }
}

async function waitForPgLockWaiter(pool: Pool, querySubstring: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const res = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND wait_event_type = 'Lock'
         AND state = 'active'
         AND query LIKE $1`,
      [`%${querySubstring}%`],
    )
    if ((res.rows[0]?.n ?? 0) > 0) return
    await new Promise(resolveWait => setTimeout(resolveWait, 20))
  }
  throw new Error(`Timed out waiting for PG lock waiter matching ${querySubstring}`)
}

async function listenHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(err => {
      if (err instanceof HttpError) {
        res.statusCode = err.status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: { code: err.code, message: err.message } }))
        return
      }
      res.statusCode = 500
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: { code: 'INTERNAL', message: 'internal error' } }))
    })
  })
  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', () => resolveReady()))
  const addr = server.address() as AddressInfo
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` }
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.()
  return new Promise<void>(resolveClose => server.close(() => resolveClose()))
}

describe('P0 PR-4 real PostgreSQL single-authority, concurrency, revocation & crash recovery', () => {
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

  test('Case 1: preferences.update PG dark-path E2E (prepare->confirm & applyDirect), v2 receipts, zero SQLite proposals, and keyring rotation', async t => {
    const pool = getPool()
    const stateParent = createTempDir('oc-pr4-case1-')
    t.after(() => rmSync(stateParent, { recursive: true, force: true }))

    const user = await createTestUser(pool, `case1-${randomUUID()}@pr4.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmissionForUser(pool, user.userId, 'user', sessionId)
    const writeControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_DARK_OPS: 'preferences.update',
    })

    // Keyring v1 -> v2 rotation (k2 is active in v2, k1 kept for decrypting prior proposals)
    const k1 = randomBytes(32)
    const k2 = randomBytes(32)
    const keyringV1 = new ProposalKeyring('k1', new Map([['k1', k1]]))
    const keyringV2 = new ProposalKeyring('k2', new Map([['k1', k1], ['k2', k2]]))

    const authorize = makeAuthorizeSystemActor(pool)
    const registry = new SystemOperationRegistry([
      ...preferenceOperations({ authorize, privacySupported: async () => true }),
    ])

    const runtime1 = openSystemActionsRuntime({
      makeBrowserHandler: makeSystemActionsBrowserHandler,
      stateParent,
      registry,
      jwtSecret: JWT_SECRET,
      firstPartyOrigin: FIRST_PARTY_ORIGIN,
      runner: pool,
      pool,
      keyring: keyringV1,
      writeControls,
    })

    // 1. Medium-risk prepare sealed under k1
    const prepKey = `case1-prep-${randomUUID()}`
    const prepared = await runtime1.service.prepare(
      actor,
      'preferences.update',
      { default_effort: 'high' },
      prepKey,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    assert.equal(prepared.state, 'prepared')

    const propBeforeRow = await pool.query<{
      state: string
      sealed_payload_key_id: string | null
    }>(
      'SELECT state, sealed_payload_key_id FROM system_action_proposals WHERE id = $1::uuid',
      [prepared.id],
    )
    assert.equal(propBeforeRow.rows[0]?.state, 'prepared')
    assert.equal(propBeforeRow.rows[0]?.sealed_payload_key_id, 'k1')

    await runtime1.closeAndDrain()

    // 2. Rotate keyring to k2 active, keep k1 readable -> complete detail/challenge/confirm
    const runtime2 = openSystemActionsRuntime({
      makeBrowserHandler: makeSystemActionsBrowserHandler,
      stateParent,
      registry,
      jwtSecret: JWT_SECRET,
      firstPartyOrigin: FIRST_PARTY_ORIGIN,
      runner: pool,
      pool,
      keyring: keyringV2,
      writeControls,
    })
    t.after(async () => {
      await runtime2.closeAndDrain()
      keyringV1.dispose()
      keyringV2.dispose()
    })

    const detail = await runtime2.service.detail(user.userId, prepared.id, 'user')
    assert.equal(detail.id, prepared.id)
    assert.equal(detail.state, 'prepared')

    const deviceId = randomUUID()
    const challenged = await runtime2.service.challenge(
      user.principal,
      prepared.id,
      deviceId,
      detail.previewHash,
    )
    const confirmed = await runtime2.service.confirm(user.principal, prepared.id, {
      deviceId,
      previewHash: detail.previewHash,
      nonce: challenged.nonce,
    })
    assert.equal('state' in confirmed && confirmed.state, 'succeeded')

    // 3. Single-field notify_email preferences.update now rejects applyDirect (L2) and completes prepare->confirm under k2
    await assert.rejects(
      runtime2.service.applyDirect(
        actor,
        'preferences.update',
        { notify_email: false },
        randomUUID(),
        { admission, sourceScope: admission.source, tenantOrgId: null },
      ),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
    )
    const applyKey = `case1-apply-${randomUUID()}`
    const prepared2 = await runtime2.service.prepare(
      actor,
      'preferences.update',
      { notify_email: false },
      applyKey,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const detail2 = await runtime2.service.detail(user.userId, prepared2.id, 'user')
    const deviceId2 = randomUUID()
    const challenged2 = await runtime2.service.challenge(
      user.principal,
      prepared2.id,
      deviceId2,
      detail2.previewHash,
    )
    const appliedRaw = await runtime2.service.confirm(user.principal, prepared2.id, {
      deviceId: deviceId2,
      previewHash: detail2.previewHash,
      nonce: challenged2.nonce,
    })
    const applied = 'action' in appliedRaw ? appliedRaw.action : appliedRaw
    assert.equal(applied.state, 'succeeded')

    // Verify business preferences actually persisted
    const prefsSnap = await getVersionedPreferences(user.userId)
    assert.equal(prefsSnap.prefs.default_effort, 'high')
    assert.equal(prefsSnap.prefs.notify_email, false)

    // Verify PG system_action_proposals & system_action_receipts v2 metadata
    const proposalsRes = await pool.query<{
      id: string
      state: string
      sealed_payload_key_id: string | null
      sealed_payload_ciphertext: Buffer | null
      request_binding_hash: string
      frozen_input_hash: string
      receipt_bytes: number | null
    }>(
      `SELECT id::text, state, sealed_payload_key_id, sealed_payload_ciphertext,
              request_binding_hash, frozen_input_hash,
              octet_length(receipt_json::text) AS receipt_bytes
       FROM system_action_proposals
       WHERE user_id = $1::bigint
       ORDER BY created_at ASC`,
      [user.userId],
    )
    assert.equal(proposalsRes.rows.length, 2)
    for (const p of proposalsRes.rows) {
      assert.equal(p.state, 'succeeded')
      assert.equal(p.sealed_payload_key_id, null)
      assert.equal(p.sealed_payload_ciphertext, null)
      assert.match(p.request_binding_hash, /^[a-f0-9]{64}$/)
      assert.match(p.frozen_input_hash, /^[a-f0-9]{64}$/)
      assert.ok((p.receipt_bytes ?? 0) > 0 && (p.receipt_bytes ?? 0) <= 8192)
    }

    const prepLookup = await runtime2.service.lookupByKey(actor, prepKey)
    assert.equal(prepLookup.found, true)
    assert.equal(prepLookup.proposalId, prepared.id)
    assert.equal(prepLookup.state, 'succeeded')
    const applyLookup = await runtime2.service.lookupByKey(actor, applyKey)
    assert.equal(applyLookup.found, true)
    assert.equal(applyLookup.proposalId, applied.id)
    assert.equal(applyLookup.state, 'succeeded')

    const receiptsRes = await pool.query<{
      action_id: string
      schema_version: number
      proposal_id: string | null
      idempotency_key: string | null
      request_binding_hash: string | null
      frozen_input_hash: string | null
      receipt_bytes: number | null
    }>(
      `SELECT action_id::text, schema_version, proposal_id::text, idempotency_key,
              request_binding_hash, frozen_input_hash, receipt_bytes
       FROM system_action_receipts
       WHERE user_id = $1::bigint
       ORDER BY committed_at ASC`,
      [user.userId],
    )
    assert.equal(receiptsRes.rows.length, 2)
    for (const r of receiptsRes.rows) {
      assert.equal(r.schema_version, 2)
      assert.ok(r.proposal_id === prepared.id || r.proposal_id === applied.id)
      assert.equal(r.proposal_id, r.action_id)
      assert.ok(r.idempotency_key === prepKey || r.idempotency_key === applyKey)
      assert.match(r.request_binding_hash ?? '', /^[a-f0-9]{64}$/)
      assert.match(r.frozen_input_hash ?? '', /^[a-f0-9]{64}$/)
      assert.ok((r.receipt_bytes ?? 0) > 0 && (r.receipt_bytes ?? 0) <= 8192)
    }

    // Verify SQLite ledger has ZERO new proposal rows
    const sqliteDb = new Database(join(stateParent, 'system-actions', 'ledger.sqlite'), {
      readonly: true,
    })
    try {
      const sqliteCount = sqliteDb.prepare('SELECT count(*) AS n FROM system_actions').get() as {
        n: number
      }
      assert.equal(sqliteCount.n, 0)
    } finally {
      sqliteDb.close()
    }
  })

  test('Case 2: two independent instances racing on same (user_id, idempotency_key) produce exactly 1 effect/proposal/receipt/audit and CONFLICT on mismatch', async t => {
    const poolA = new Pool({ connectionString: db.url, max: 6 })
    const poolB = new Pool({ connectionString: db.url, max: 6 })
    const dirA = createTempDir('oc-pr4-case2-a-')
    const dirB = createTempDir('oc-pr4-case2-b-')
    t.after(async () => {
      await poolA.end()
      await poolB.end()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    })

    const user = await createTestUser(poolA, `case2-${randomUUID()}@pr4.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmissionForUser(poolA, user.userId, 'user', sessionId)
    const keyring = makeKeyring('k1', ['k1'])
    t.after(() => keyring.dispose())

    const writeControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
    })

    let businessEffectCount = 0
    const buildInstance = (dir: string, instancePool: Pool) => {
      const ledger = new SystemActionStore({
        dbPath: join(dir, 'ledger.sqlite'),
        key: randomBytes(32),
      })
      t.after(() => ledger.close())
      const pgStore = new PgProposalStore({ pool: instancePool, keyring })

      const auditInputSchema = z.object({ notify_email: z.boolean() }).strict()
      const auditFrozenSchema = z
        .object({ notify_email: z.boolean(), candidateId: z.string().uuid() })
        .strict()
      const op: SystemOperation = {
        id: 'preferences.update',
        version: 1,
        title: '更改偏好设置',
        topic: 'preferences',
        effect: 'write',
        executor: 'master',
        riskTier: 'low',
        roles: ['user', 'admin'],
        input: { notify_email: 'boolean' },
        schema: auditInputSchema,
        frozenSchema: auditFrozenSchema,
        authorize: makeAuthorizeSystemActor(instancePool),
        authorizeExecution: async () => {},
        prepare: async (_a, raw) => {
          const parsed = auditInputSchema.parse(raw)
          const candidateId = randomUUID()
          return {
            args: { ...parsed, candidateId },
            resourceKey: `preferences:${user.userId}`,
            expectedVersion: '1',
            preview: {
              title: '更改偏好设置',
              description: '双实例并发测试',
              scope: '本人账号偏好',
              before: [{ label: '邮件通知', value: '开启' }],
              after: [{ label: '邮件通知', value: parsed.notify_email ? '开启' : '关闭' }],
              consequences: [],
              destructive: false,
              price: { kind: 'none', label: '无费用' },
            },
          }
        },
        execute: async (a, execution) =>
          withPgActionReceipt(
            a,
            execution,
            async runner => {
              const frozen = auditFrozenSchema.parse(execution.args)
              businessEffectCount += 1
              await runner.query(
                `INSERT INTO user_preferences (user_id, prefs, updated_at)
                 VALUES ($1::bigint, $2::jsonb, NOW())
                 ON CONFLICT (user_id) DO UPDATE SET prefs = user_preferences.prefs || $2::jsonb, updated_at = NOW()`,
                [a.userId, JSON.stringify({ notify_email: frozen.notify_email })],
              )
              return {
                summary: '并发偏好已保存。',
                completion: 'done',
                effectReference: `candidate:${frozen.candidateId}`,
              }
            },
            instancePool,
            {
              preCommitAudit: async runner => {
                await runner.query(
                  `INSERT INTO admin_audit (admin_id, action, target, after)
                   VALUES ($1::bigint, 'system_action.preferences.update', $2, $3::jsonb)`,
                  [
                    a.userId,
                    `proposal:${execution.id}`,
                    JSON.stringify({ proposalId: execution.id }),
                  ],
                )
              },
            },
          ),
      }

      const registry = new SystemOperationRegistry([op])
      const service = new SystemActionsService(
        ledger,
        registry,
        randomUUID(),
        binding => getPgActionReceipt(binding, instancePool),
        { runner: instancePool, pgStore, writeControls },
      )
      return { service, pgStore }
    }

    const instA = buildInstance(dirA, poolA)
    const instB = buildInstance(dirB, poolB)

    const sharedKey = `race-apply-${randomUUID()}`
    const [resA, resB] = await Promise.all([
      instA.service.applyDirect(actor, 'preferences.update', { notify_email: false }, sharedKey, {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      instB.service.applyDirect(actor, 'preferences.update', { notify_email: false }, sharedKey, {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
    ])

    assert.equal(resA.state, 'succeeded')
    assert.equal(resB.state, 'succeeded')
    assert.equal(resA.id, resB.id)
    assert.equal(resA.result?.effectReference, resB.result?.effectReference)
    assert.match(resA.result?.effectReference ?? '', /^candidate:[0-9a-f-]{36}$/)
    assert.equal(businessEffectCount, 1)

    const proposals = await poolA.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_proposals WHERE user_id = $1::bigint AND idempotency_key = $2',
      [user.userId, sharedKey],
    )
    assert.equal(proposals.rows[0]?.n, 1)

    const receipts = await poolA.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_receipts WHERE user_id = $1::bigint AND proposal_id = $2::uuid',
      [user.userId, resA.id],
    )
    assert.equal(receipts.rows[0]?.n, 1)

    const audits = await poolA.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM admin_audit WHERE admin_id = $1::bigint AND target = $2",
      [user.userId, `proposal:${resA.id}`],
    )
    assert.equal(audits.rows[0]?.n, 1)
    const totalUserAudits = await poolA.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM admin_audit WHERE admin_id = $1::bigint',
      [user.userId],
    )
    assert.equal(totalUserAudits.rows[0]?.n, 1)

    // Concurrent prepare on same key from two instances also produces exactly 1 proposal
    const sharedPrepKey = `race-prep-${randomUUID()}`
    const [prepA, prepB] = await Promise.all([
      instA.service.prepare(actor, 'preferences.update', { notify_email: true }, sharedPrepKey, {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      instB.service.prepare(actor, 'preferences.update', { notify_email: true }, sharedPrepKey, {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
    ])
    assert.equal(prepA.id, prepB.id)
    assert.equal(prepA.state, 'prepared')
    const prepRows = await poolA.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_proposals WHERE user_id = $1::bigint AND idempotency_key = $2',
      [user.userId, sharedPrepKey],
    )
    assert.equal(prepRows.rows[0]?.n, 1)

    // Same key with different args, different commandKind ('prepare' vs 'apply'), or different tenantOrgId MUST reject CONFLICT
    await assert.rejects(
      instA.service.applyDirect(actor, 'preferences.update', { notify_email: true }, sharedKey, {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
    )
    await assert.rejects(
      instB.service.prepare(actor, 'preferences.update', { notify_email: false }, sharedKey, {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
    )
    await assert.rejects(
      instA.service.applyDirect(actor, 'preferences.update', { notify_email: false }, sharedKey, {
        admission,
        sourceScope: admission.source,
        tenantOrgId: '10',
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
    )
  })

  test('Case 3: two-connection revocation barrier (revoke before commit rejects; commit before revoke preserves; §3.5 lock order 0 deadlocks)', async t => {
    const poolA = new Pool({ connectionString: db.url, max: 6 })
    const poolB = new Pool({ connectionString: db.url, max: 6 })
    const dir = createTempDir('oc-pr4-case3-')
    t.after(async () => {
      await poolA.end()
      await poolB.end()
      rmSync(dir, { recursive: true, force: true })
    })

    const user = await createTestUser(poolA, `case3-${randomUUID()}@pr4.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmissionForUser(poolA, user.userId, 'user', sessionId)
    const keyring = makeKeyring('k1', ['k1'])
    t.after(() => keyring.dispose())
    const pgStore = new PgProposalStore({ pool: poolA, keyring })
    const writeControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
    })

    const ledger = new SystemActionStore({
      dbPath: join(dir, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => ledger.close())

    let workExecuted = 0
    const schema = z.object({ notify_email: z.boolean() }).strict()
    const registry = new SystemOperationRegistry([
      ...preferenceOperations({
        authorize: makeAuthorizeSystemActor(poolA),
        privacySupported: async () => true,
        effect: (a, e, work) =>
          withPgActionReceipt(
            a,
            e,
            async runner => {
              workExecuted += 1
              return work(runner)
            },
            poolA,
          ),
      }),
    ])
    const service = new SystemActionsService(
      ledger,
      registry,
      randomUUID(),
      binding => getPgActionReceipt(binding, poolA),
      { runner: poolA, pgStore, writeControls },
    )

    // 3a: Connection B holds authz_revocation_epochs lock while Connection A enters confirm/withPgActionReceipt,
    // then Connection B bumps epoch and commits -> Connection A sees EPOCH_MISMATCH with 0 effects & 0 receipts.
    const key3a = `case3a-${randomUUID()}`
    const prep3a = await service.prepare(
      actor,
      'preferences.update',
      { notify_email: false },
      key3a,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const det3a = await service.detail(user.userId, prep3a.id)
    const dev3a = randomUUID()
    const chal3a = await service.challenge(user.principal, prep3a.id, dev3a, det3a.previewHash)

    const clientB = await poolB.connect()
    try {
      await clientB.query('BEGIN')
      await lockAuthzEpochRowsInOrder(clientB, [{ scopeKind: 'user', scopeId: user.userId }])

      const confirmPromise = service.confirm(user.principal, prep3a.id, {
        deviceId: dev3a,
        previewHash: det3a.previewHash,
        nonce: chal3a.nonce,
      })

      await waitForPgLockWaiter(poolA, 'authz_revocation_epochs')
      await bumpAuthzEpoch(clientB, 'user', user.userId)
      await clientB.query('COMMIT')

      const outcome3a = await confirmPromise
      assert.equal('state' in outcome3a && outcome3a.state, 'failed')
      assert.equal(
        'result' in outcome3a &&
          (outcome3a.result?.code === 'EPOCH_MISMATCH' ||
            outcome3a.result?.code === 'AUTHORIZATION_REVOKED'),
        true,
      )
      assert.equal(workExecuted, 0)
    } finally {
      clientB.release()
    }

    // Also verify revoked_action_scopes fails closed with AUTHORIZATION_REVOKED
    const freshAdmission = await makeAdmissionForUser(poolA, user.userId, 'user', sessionId)
    const execRevoked = {
      id: randomUUID(),
      userId: user.userId,
      executorId: randomUUID(),
      operationId: 'preferences.update',
      operationVersion: 1,
      sessionId,
      agentId: 'main',
      executionNonce: randomUUID(),
      requestHash: 'a'.repeat(64),
      inputHash: 'b'.repeat(64),
      args: { notify_email: false },
      preview: det3a.preview!,
      quoteHash: null,
      expectedVersion: 'missing',
    }
    await recordRevokedActionScope(poolB, {
      scopeKey: `session:${sessionId}`,
      reason: 'case3a-scope-revoked',
      actorId: user.userId,
    })
    await assert.rejects(
      withPgActionReceipt(
        actor,
        execRevoked,
        async () => {
          workExecuted += 1
          return { summary: 'should not run', completion: 'done' }
        },
        poolA,
        { admissionSnapshot: freshAdmission },
      ),
      (e: unknown) =>
        e instanceof SystemOperationRejected &&
        (e.code === 'AUTHORIZATION_REVOKED' || e.code === 'EPOCH_MISMATCH'),
    )
    assert.equal(workExecuted, 0)
    assert.equal(
      (
        await poolA.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM system_action_receipts WHERE user_id = $1::bigint',
          [user.userId],
        )
      ).rows[0]?.n,
      0,
    )

    // 3b: Commit BEFORE revocation -> succeeded fact is permanently preserved, never turned to failed
    const session3b = `sess-${randomUUID()}`
    const actor3b: SystemActor = { ...actor, sessionId: session3b }
    const admission3b = await makeAdmissionForUser(poolA, user.userId, 'user', session3b)
    await assert.rejects(
      service.applyDirect(actor3b, 'preferences.update', { notify_email: false }, randomUUID(), {
        admission: admission3b,
        sourceScope: admission3b.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
    )
    assert.equal(workExecuted, 0)
    const key3b = `case3b-${randomUUID()}`
    const prep3b = await service.prepare(
      actor3b,
      'preferences.update',
      { notify_email: false },
      key3b,
      { admission: admission3b, sourceScope: admission3b.source, tenantOrgId: null },
    )
    const det3b = await service.detail(user.userId, prep3b.id)
    const dev3b = randomUUID()
    const chal3b = await service.challenge(user.principal, prep3b.id, dev3b, det3b.previewHash)
    const committed3bRaw = await service.confirm(user.principal, prep3b.id, {
      deviceId: dev3b,
      previewHash: det3b.previewHash,
      nonce: chal3b.nonce,
    })
    const committed3b = 'action' in committed3bRaw ? committed3bRaw.action : committed3bRaw
    assert.equal(committed3b.state, 'succeeded')
    assert.equal(workExecuted, 1)

    await bumpAuthzEpoch(poolB, 'user', user.userId)
    await recordRevokedActionScope(poolB, {
      scopeKey: `user:${user.userId}`,
      reason: 'post-commit-revoke',
      actorId: user.userId,
    })

    const persisted3b = await service.result(user.userId, committed3b.id)
    assert.equal(persisted3b.state, 'succeeded')
    const propRow3b = await poolA.query<{ state: string }>(
      'SELECT state FROM system_action_proposals WHERE id = $1::uuid',
      [committed3b.id],
    )
    assert.equal(propRow3b.rows[0]?.state, 'succeeded')

    // 3c: §3.5 canonical ascending lock order prevents deadlocks across concurrent multi-user/org txs
    const u1 = await createTestUser(poolA, `case3c-u1-${randomUUID()}@pr4.test`)
    const u2 = await createTestUser(poolA, `case3c-u2-${randomUUID()}@pr4.test`)
    const orgSetupClient = await poolA.connect()
    let org1Id = ''
    let org2Id = ''
    try {
      await orgSetupClient.query('BEGIN')
      const org1 = await createOrg(
        { name: `Org-1-${randomUUID()}`, ownerUserId: u1.userId },
        orgSetupClient,
      )
      const org2 = await createOrg(
        { name: `Org-2-${randomUUID()}`, ownerUserId: u2.userId },
        orgSetupClient,
      )
      org1Id = org1.id
      org2Id = org2.id
      await orgSetupClient.query(
        `INSERT INTO org_memberships (org_id, user_id, org_role, status, billing_enabled)
         VALUES ($1::bigint, $2::bigint, 'member', 'suspended', TRUE),
                ($3::bigint, $4::bigint, 'member', 'suspended', TRUE)`,
        [org1Id, u2.userId, org2Id, u1.userId],
      )
      await orgSetupClient.query('COMMIT')
    } catch (err) {
      await orgSetupClient.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      orgSetupClient.release()
    }
    await ensureAuthzEpochRow(poolA, 'user', u1.userId)
    await ensureAuthzEpochRow(poolA, 'user', u2.userId)
    await ensureAuthzEpochRow(poolA, 'org', org1Id)
    await ensureAuthzEpochRow(poolA, 'org', org2Id)
    await ensureAuthzEpochRow(poolA, 'org_membership', `${org1Id}:${u1.userId}`)
    await ensureAuthzEpochRow(poolA, 'org_membership', `${org2Id}:${u2.userId}`)

    for (let round = 0; round < 12; round += 1) {
      const txAActor: SystemActor = {
        userId: u1.userId,
        role: 'user',
        sessionId: `sess-3c-${round}`,
        agentId: 'main',
      }
      const txAExec = {
        id: randomUUID(),
        userId: u1.userId,
        executorId: randomUUID(),
        operationId: 'preferences.update',
        operationVersion: 1,
        sessionId: txAActor.sessionId,
        agentId: 'main',
        executionNonce: randomUUID(),
        requestHash: 'a'.repeat(64),
        inputHash: 'b'.repeat(64),
        args: { notify_email: true },
        preview: det3a.preview!,
        quoteHash: null,
        expectedVersion: null,
      }

      const txAPromise = withPgActionReceipt(
        txAActor,
        txAExec,
        async () => ({ summary: `round-${round}`, completion: 'done' }),
        poolA,
        {
          enforceRevocationEpochs: true,
          lockUsers: [u2.userId, u1.userId],
          lockOrgIds: [org2Id, org1Id],
          lockMemberships: [
            { orgId: org2Id, userId: u2.userId },
            { orgId: org1Id, userId: u1.userId },
          ],
        },
      )

      const txBPromise = (async () => {
        const client = await poolB.connect()
        try {
          await client.query('BEGIN')
          await lockAuthzEpochRowsInOrder(client, [
            { scopeKind: 'org_membership', scopeId: `${org2Id}:${u2.userId}` },
            { scopeKind: 'org', scopeId: org2Id },
            { scopeKind: 'user', scopeId: u2.userId },
            { scopeKind: 'user', scopeId: u1.userId },
            { scopeKind: 'org', scopeId: org1Id },
            { scopeKind: 'org_membership', scopeId: `${org1Id}:${u1.userId}` },
          ])
          await client.query(
            'SELECT id FROM users WHERE id = ANY($1::bigint[]) ORDER BY id ASC FOR UPDATE',
            [[u1.userId, u2.userId]],
          )
          await client.query(
            'SELECT id FROM orgs WHERE id = ANY($1::bigint[]) ORDER BY id ASC FOR UPDATE',
            [[org1Id, org2Id]],
          )
          await client.query(
            'SELECT org_id, user_id FROM org_memberships WHERE org_id = ANY($1::bigint[]) ORDER BY org_id ASC, user_id ASC FOR UPDATE',
            [[org1Id, org2Id]],
          )
          await bumpAuthzEpoch(client, 'org', org2Id)
          await client.query('COMMIT')
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {})
          throw err
        } finally {
          client.release()
        }
      })()

      const [resA, resB] = await Promise.all([txAPromise, txBPromise])
      assert.equal(resA.completion, 'done')
      void resB
    }
  })

  test('Case 4: concurrent HTTP RemoteMcpService.createServer and Agent mcp.remote.create enforce exact quota MAX_SERVERS_PER_USER=50', async t => {
    const poolHttp = new Pool({ connectionString: db.url, max: 6 })
    const poolAgent = new Pool({ connectionString: db.url, max: 6 })
    const dir = createTempDir('oc-pr4-case4-')
    t.after(async () => {
      await poolHttp.end()
      await poolAgent.end()
      rmSync(dir, { recursive: true, force: true })
    })

    const user = await createTestUser(poolAgent, `case4-${randomUUID()}@pr4.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmissionForUser(poolAgent, user.userId, 'user', sessionId)

    // Pre-seed 49 (MAX_SERVERS_PER_USER - 1) remote MCP servers
    for (let i = 0; i < 49; i += 1) {
      await poolAgent.query(
        `INSERT INTO user_remote_mcp_servers (
           id, user_id, name, slug, url, transport, auth_type, credential_header_keys, enabled
         ) VALUES ($1, $2::bigint, $3, $4, $5, 'streamable-http', 'none', '[]'::jsonb, true)`,
        [
          randomUUID(),
          user.userId,
          `Seed Server ${i}`,
          `seed-server-${i}`,
          `https://seed-${i}.example.com/mcp`,
        ],
      )
    }

    const keyring = makeKeyring('k1', ['k1'])
    t.after(() => keyring.dispose())
    const pgStore = new PgProposalStore({ pool: poolAgent, keyring })
    const writeControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
    })
    const ledger = new SystemActionStore({
      dbPath: join(dir, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => ledger.close())

    const registry = new SystemOperationRegistry([
      ...remoteMcpOperations({
        authorize: makeAuthorizeSystemActor(poolAgent),
        runner: poolAgent,
      }),
    ])
    const service = new SystemActionsService(
      ledger,
      registry,
      randomUUID(),
      binding => getPgActionReceipt(binding, poolAgent),
      { runner: poolAgent, pgStore, writeControls },
    )

    // Prepare + challenge the Agent proposal while count is 49
    const prep = await service.prepare(
      actor,
      'mcp.remote.create',
      { name: 'Agent Contender', url: 'https://agent-contender.example.com/mcp' },
      `case4-agent-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const det = await service.detail(user.userId, prep.id)
    const devId = randomUUID()
    const chal = await service.challenge(user.principal, prep.id, devId, det.previewHash)

    const remoteMcpSvc = new RemoteMcpService({ pool: poolHttp })

    // Race HTTP createServer against Agent confirm for the 50th and final slot
    const [httpOutcome, agentOutcome] = await Promise.allSettled([
      remoteMcpSvc.createServer(Number(user.userId), {
        name: 'HTTP Contender',
        url: 'https://http-contender.example.com/mcp',
        authType: 'none',
        autoProbe: false,
      }),
      service.confirm(user.principal, prep.id, {
        deviceId: devId,
        previewHash: det.previewHash,
        nonce: chal.nonce,
      }),
    ])

    const httpWon = httpOutcome.status === 'fulfilled'
    const agentWon =
      agentOutcome.status === 'fulfilled' &&
      'state' in agentOutcome.value &&
      agentOutcome.value.state === 'succeeded'

    assert.notEqual(httpWon, agentWon, 'exactly one of HTTP or Agent must win the 50th slot')

    if (!httpWon) {
      assert.equal(httpOutcome.status, 'rejected')
      assert.ok(
        httpOutcome.reason instanceof RemoteMcpError,
        `expected RemoteMcpError, got: ${String(httpOutcome.reason)}`,
      )
      assert.equal(httpOutcome.reason.code, 'LIMIT_EXCEEDED', httpOutcome.reason.message)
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

  test('Case 5: three crash windows & §3.4 unknown convergence (gone+uncommitted, committed receipt byte-identical, live/unknown P1 alert)', async t => {
    const pool = getPool()
    const dir = createTempDir('oc-pr4-case5-')
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const user = await createTestUser(pool, `case5-${randomUUID()}@pr4.test`)
    const admin = await createTestUser(pool, `case5-admin-${randomUUID()}@pr4.test`, 'admin')
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmissionForUser(pool, user.userId, 'user', sessionId)
    const keyring = makeKeyring('k1', ['k1'])
    t.after(() => keyring.dispose())

    const alerts: UnknownP1AlertEvent[] = []
    const writeControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
    })

    const buildSvc = (opts: {
      executorId?: string
      flavor?: 'dogfood' | 'prod'
      effectOverride?: NonNullable<Parameters<typeof preferenceOperations>[0]['effect']>
    }) => {
      const ledger = new SystemActionStore({
        dbPath: join(dir, `ledger-${randomUUID()}.sqlite`),
        key: randomBytes(32),
      })
      t.after(() => ledger.close())
      const pgStore = new PgProposalStore({
        pool,
        keyring,
        flavor: opts.flavor ?? 'dogfood',
        onUnknownP1Alert: ev => alerts.push(ev),
      })
      const registry = new SystemOperationRegistry([
        ...preferenceOperations({
          authorize: makeAuthorizeSystemActor(pool),
          privacySupported: async () => true,
          ...(opts.effectOverride ? { effect: opts.effectOverride } : {}),
        }),
      ])
      return {
        pgStore,
        service: new SystemActionsService(
          ledger,
          registry,
          opts.executorId ?? randomUUID(),
          binding => getPgActionReceipt(binding, pool),
          {
            runner: pool,
            pgStore,
            writeControls,
            flavor: opts.flavor ?? 'dogfood',
            onUnknownP1Alert: ev => alerts.push(ev),
          },
        ),
      }
    }

    // Window A: crash BEFORE PG commit -> markExecutorLost sets unknown ->
    // closeUnknownAsUncommitted with gone+txProvenUncommitted+leaseFenced closes to failed + recovery audit + releases fence
    const crashedExecutorA = randomUUID()
    const svcCrashBefore = buildSvc({
      executorId: crashedExecutorA,
      effectOverride: async () => {
        throw new Error('simulated process kill before PG commit')
      },
    })
    const prepA = await svcCrashBefore.service.prepare(
      actor,
      'preferences.update',
      { default_effort: 'high' },
      `case5-a-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const detA = await svcCrashBefore.service.detail(user.userId, prepA.id)
    const devA = randomUUID()
    const nonceA = await svcCrashBefore.pgStore.issueChallenge(
      user.userId,
      prepA.id,
      devA,
      detA.previewHash,
    )
    const claimA = await svcCrashBefore.pgStore.confirm(
      user.userId,
      prepA.id,
      { deviceId: devA, previewHash: detA.previewHash, nonce: nonceA },
      crashedExecutorA,
    )
    assert.equal('executionNonce' in claimA, true)

    const lostCountA = await svcCrashBefore.pgStore.markExecutorLost(crashedExecutorA)
    assert.equal(lostCountA, 1)

    // Resource fence blocks new write while unknown
    await assert.rejects(
      svcCrashBefore.service.prepare(
        actor,
        'preferences.update',
        { default_effort: 'low' },
        `case5-a-blocked-${randomUUID()}`,
        { admission, sourceScope: admission.source, tenantOrgId: null },
      ),
      (e: unknown) =>
        e instanceof SystemOperationRejected && e.code === 'RECONCILIATION_REQUIRED',
    )

    // Window C check first on the same unknown proposal: missing proof, observe='live', and observe='unknown' MUST NOT mark failed!
    const afterMissingProof = await svcCrashBefore.service.reconcile(user.userId, prepA.id)
    assert.equal(afterMissingProof.state, 'unknown')
    assert.equal(alerts.at(-1)?.executorObservation, 'unprovided')

    const liveEvidence: ExecutorGoneRecoveryEvidence = {
      executorObservation: 'live',
      txProvenUncommitted: true,
      leaseFenced: true,
      recoveryActorId: admin.userId,
      reason: 'still-running',
    }
    const afterLive = await svcCrashBefore.service.reconcile(user.userId, prepA.id, 'user', {
      executorGoneEvidence: liveEvidence,
    })
    assert.equal(afterLive.state, 'unknown')

    const unknownObsEvidence: ExecutorGoneRecoveryEvidence = {
      ...liveEvidence,
      executorObservation: 'unknown',
    }
    const svcProd = buildSvc({ flavor: 'prod' })
    const afterUnknownObs = await svcProd.service.reconcile(user.userId, prepA.id, 'user', {
      executorGoneEvidence: unknownObsEvidence,
    })
    assert.equal(afterUnknownObs.state, 'unknown')
    assert.ok(alerts.length >= 2, 'unknown without gone proof must trigger P1 alerts')
    assert.equal(alerts.some(a => a.slaHours === 24), true)
    assert.equal(alerts.some(a => a.slaHours === 2), true)

    // Resource fence STILL active after live/unknown checks
    await assert.rejects(
      svcCrashBefore.service.prepare(
        actor,
        'preferences.update',
        { default_effort: 'low' },
        `case5-a-still-blocked-${randomUUID()}`,
        { admission, sourceScope: admission.source, tenantOrgId: null },
      ),
      (e: unknown) =>
        e instanceof SystemOperationRejected && e.code === 'RECONCILIATION_REQUIRED',
    )

    // Now supply valid gone + uncommitted + fenced evidence -> closes to failed + recovery audit + unlocks fence
    const goneEvidence: ExecutorGoneRecoveryEvidence = {
      executorObservation: 'gone',
      txProvenUncommitted: true,
      leaseFenced: true,
      recoveryActorId: admin.userId,
      reason: 'proc-gone-uncommitted',
    }
    const closedA = await svcCrashBefore.service.reconcile(user.userId, prepA.id, 'user', {
      executorGoneEvidence: goneEvidence,
    })
    assert.equal(closedA.state, 'failed')
    assert.equal(closedA.result?.code, 'EXECUTOR_CRASHED_UNCOMMITTED')

    const auditA = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM admin_audit WHERE target = $1 AND action = 'system_action.unknown.close_uncommitted'",
      [`system_action_proposal:${prepA.id}`],
    )
    assert.equal(auditA.rows[0]?.n, 1)

    // Subsequent new write on the same resourceKey succeeds now that the unknown fence is released
    const afterRecoveryWrite = await svcCrashBefore.service.prepare(
      actor,
      'preferences.update',
      { default_effort: 'medium' },
      `case5-a-unlocked-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    assert.equal(afterRecoveryWrite.state, 'prepared')
    await svcCrashBefore.service.deny(user.principal, afterRecoveryWrite.id)

    // Window B: crash AFTER PG receipt commit before proposal finish (`markExecutorLost` -> `reconcile`)
    // must reconcile to `succeeded` byte-for-byte identical to normal completion
    let expectedCommittedJson = ''
    const crashedExecutorB = randomUUID()
    const svcWindowB = buildSvc({
      executorId: crashedExecutorB,
    })

    const prepB = await svcWindowB.service.prepare(
      actor,
      'preferences.update',
      { default_effort: 'high' },
      `case5-b-${randomUUID()}`,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const detB = await svcWindowB.service.detail(user.userId, prepB.id)
    const devB = randomUUID()
    const nonceB = await svcWindowB.pgStore.issueChallenge(
      user.userId,
      prepB.id,
      devB,
      detB.previewHash,
    )
    const claimB = await svcWindowB.pgStore.confirm(
      user.userId,
      prepB.id,
      { deviceId: devB, previewHash: detB.previewHash, nonce: nonceB },
      crashedExecutorB,
    )
    assert.equal('executionNonce' in claimB, true)
    if ('executionNonce' in claimB) {
      const committedRes = await svcWindowB.service.registry.execute(actor, claimB)
      expectedCommittedJson = encodeBoundedPgReceiptResult(
        buildDeterministicActionResult(committedRes, claimB.preview),
      ).json
    }
    assert.ok(expectedCommittedJson.length > 0)
    // Simulate process death between PG receipt commit and pgStore.finish
    assert.equal(await svcWindowB.pgStore.markExecutorLost(crashedExecutorB), 1)

    const reconciledB = await svcWindowB.service.reconcile(user.userId, prepB.id)
    assert.equal(reconciledB.state, 'succeeded')
    assert.ok(reconciledB.result)
    assert.equal(
      encodeBoundedPgReceiptResult(reconciledB.result).json,
      expectedCommittedJson,
      'reconcile result must be byte-for-byte identical to committed receipt',
    )
  })

  test('Case 6: domain write kill switch OC_SYSTEM_ACTIONS_DISABLED_DOMAINS=preferences blocks writes (503) while PG lookupByKey/result/deny/reconcile work', async t => {
    const pool = getPool()
    const dir = createTempDir('oc-pr4-case6-')
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const user = await createTestUser(pool, `case6-${randomUUID()}@pr4.test`)
    const sessionId = `sess-${randomUUID()}`
    const actor: SystemActor = {
      userId: user.userId,
      role: 'user',
      sessionId,
      agentId: 'main',
    }
    const admission = await makeAdmissionForUser(pool, user.userId, 'user', sessionId)
    const keyring = makeKeyring('k1', ['k1'])
    t.after(() => keyring.dispose())
    const pgStore = new PgProposalStore({ pool, keyring })

    const ledger = new SystemActionStore({
      dbPath: join(dir, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => ledger.close())

    const registry = new SystemOperationRegistry([
      ...preferenceOperations({
        authorize: makeAuthorizeSystemActor(pool),
        privacySupported: async () => true,
        effect: async (a, execution, work) => {
          const res = await withPgActionReceipt(a, execution, work, pool, {
            defaultChangesFromPreview: execution.preview,
          })
          throw new Error(`lost reply after commit: ${res.summary}`)
        },
      }),
    ])

    // 1. Seed a prepared proposal and an unknown proposal (with committed PG receipt) before circuit break
    const activeSvc = new SystemActionsService(
      ledger,
      registry,
      randomUUID(),
      binding => getPgActionReceipt(binding, pool),
      {
        runner: pool,
        pgStore,
        writeControls: resolveSystemActionWriteControls({
          OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
        }),
      },
    )

    const prepKey = `case6-prep-${randomUUID()}`
    const prepProposal = await activeSvc.prepare(
      actor,
      'preferences.update',
      { default_effort: 'medium' },
      prepKey,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const det = await activeSvc.detail(user.userId, prepProposal.id)
    const devId = randomUUID()
    const chal = await activeSvc.challenge(user.principal, prepProposal.id, devId, det.previewHash)

    const unkKey = `case6-unk-${randomUUID()}`
    const unkPrep = await activeSvc.prepare(
      actor,
      'preferences.update',
      { notify_email: false },
      unkKey,
      { admission, sourceScope: admission.source, tenantOrgId: null },
    )
    const unkDet = await activeSvc.detail(user.userId, unkPrep.id)
    const unkDev = randomUUID()
    const unkChal = await activeSvc.challenge(user.principal, unkPrep.id, unkDev, unkDet.previewHash)
    const unkProposalRaw = await activeSvc.confirm(user.principal, unkPrep.id, {
      deviceId: unkDev,
      previewHash: unkDet.previewHash,
      nonce: unkChal.nonce,
    })
    const unkProposal = 'action' in unkProposalRaw ? unkProposalRaw.action : unkProposalRaw
    assert.equal(unkProposal.state, 'unknown')

    // 2. Enable domain write kill switch OC_SYSTEM_ACTIONS_DISABLED_DOMAINS=preferences
    const brokenControls = resolveSystemActionWriteControls({
      OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1',
      OC_SYSTEM_ACTIONS_DISABLED_DOMAINS: 'preferences',
    })
    const blockedSvc = new SystemActionsService(
      ledger,
      registry,
      randomUUID(),
      binding => getPgActionReceipt(binding, pool),
      { runner: pool, pgStore, writeControls: brokenControls },
    )

    await assert.rejects(
      blockedSvc.prepare(actor, 'preferences.update', { notify_email: true }, randomUUID(), {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )
    await assert.rejects(
      blockedSvc.applyDirect(actor, 'preferences.update', { notify_email: true }, randomUUID(), {
        admission,
        sourceScope: admission.source,
        tenantOrgId: null,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )
    await assert.rejects(
      blockedSvc.challenge(user.principal, prepProposal.id, devId, det.previewHash),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )
    await assert.rejects(
      blockedSvc.confirm(user.principal, prepProposal.id, {
        deviceId: devId,
        previewHash: det.previewHash,
        nonce: chal.nonce,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )

    // Verify browser HTTP returns 503 on confirm/challenge and 200 on result/deny/reconcile
    const browserHandler = makeSystemActionsBrowserHandler({
      service: blockedSvc,
      runner: pool,
      jwtSecret: JWT_SECRET,
      firstPartyOrigin: FIRST_PARTY_ORIGIN,
    })
    const { server, baseUrl } = await listenHttp(browserHandler)
    t.after(() => closeServer(server))

    const headers = {
      authorization: `Bearer ${user.accessToken}`,
      cookie: `oc_rt=${user.refreshToken}`,
      origin: FIRST_PARTY_ORIGIN,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    }

    const challengeHttp = await fetch(`${baseUrl}/api/auth/system-actions/${prepProposal.id}/challenge`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ deviceId: devId, previewHash: det.previewHash }),
    })
    assert.equal(challengeHttp.status, 503)

    const confirmHttp = await fetch(`${baseUrl}/api/auth/system-actions/${prepProposal.id}/confirm`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ deviceId: devId, previewHash: det.previewHash, nonce: chal.nonce }),
    })
    assert.equal(confirmHttp.status, 503)

    const lookupRes = await blockedSvc.lookupByKey(actor, prepKey)
    assert.equal(lookupRes.found, true)
    assert.equal(lookupRes.proposalId, prepProposal.id)
    assert.equal(lookupRes.state, 'prepared')

    const resultHttp = await fetch(`${baseUrl}/api/me/system-actions/${prepProposal.id}/result`, {
      headers,
    })
    assert.equal(resultHttp.status, 200)
    assert.equal(((await resultHttp.json()) as { state: string }).state, 'prepared')

    const denyHttp = await fetch(`${baseUrl}/api/auth/system-actions/${prepProposal.id}/deny`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    assert.equal(denyHttp.status, 200)
    assert.equal(((await denyHttp.json()) as { state: string }).state, 'denied')

    const reconcileHttp = await fetch(
      `${baseUrl}/api/auth/system-actions/${unkProposal.id}/reconcile`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      },
    )
    assert.equal(reconcileHttp.status, 200)
    assert.equal(((await reconcileHttp.json()) as { state: string }).state, 'succeeded')
  })
})
