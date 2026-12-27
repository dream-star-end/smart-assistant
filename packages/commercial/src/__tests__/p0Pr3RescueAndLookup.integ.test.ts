import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { SystemActionStore } from '@openclaude/storage'
import type { SystemActionResult } from '@openclaude/protocol'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import type { ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { hashSecret } from '../auth/containerIdentity.js'
import { issueRefresh, signAccess } from '../auth/jwt.js'
import { NATIVE_CLIENT_MODE_HEADER, NATIVE_REAUTH_PROOF_HEADER } from '../auth/nativeAuth.js'
import { bindNativeDevice, deviceCertBindingPayload } from '../auth/nativeDeviceBinding.js'
import { reauthSigningPayload, type ReauthOperation } from '../auth/nativeReauthProof.js'
import {
  bumpAuthzEpoch,
  ensureAuthzEpochRow,
  recordRevokedActionScope,
} from '../auth/revocationEpochs.js'
import { getPool } from '../db/index.js'
import { query } from '../db/queries.js'
import { HttpError } from '../http/util.js'
import { getRuntimeChannel } from '../runtimeChannel.js'
import { makeAuthorizeSystemActor } from '../system-assistant/assemble.js'
import { allowedKindsForSource } from '../system-assistant/helpGrant.js'
import {
  INTERNAL_SYSTEM_ACTIONS_PATH,
  makeInternalSystemActionsHandler,
} from '../system-assistant/internalHttp.js'
import { SystemOperationRegistry, SystemOperationRejected, type SystemActor } from '../system-assistant/operations.js'
import { getPgActionReceipt, withPgActionReceipt } from '../system-assistant/pgReceipts.js'
import { preferenceOperations } from '../system-assistant/preferenceOperations.js'
import { systemReadOperations } from '../system-assistant/readOperations.js'
import { makeSystemActionsBrowserHandler } from '../system-assistant/browserHttp.js'
import { openSystemActionsRuntime } from '../system-assistant/runtime.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { getVersionedPreferences, patchPreferences } from '../user/preferences.js'
import { useDedicatedTestDatabase } from './helpers/db.js'
import { TEST_KMS_KEY, makeDeviceKey, makeEnrolledCert } from './helpers/nativeAuthFakes.js'

const execFileAsync = promisify(execFile)
const db = useDedicatedTestDatabase('oc_p0_pr3_rescue_lookup_test', {
  requireByDefault: true,
})

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const OC_SYSTEM_PY = resolve(
  TEST_DIR,
  '..',
  '..',
  'agent-sandbox',
  'platform-runtime',
  'bin',
  'oc-system.py',
)
const JWT_SECRET = randomBytes(48).toString('hex')
const FIRST_PARTY_ORIGIN = 'http://127.0.0.1:4173'
const PREVIOUS_KMS_KEY = process.env.OPENCLAUDE_KMS_KEY

interface UserSessionFixture {
  userId: string
  role: 'user' | 'admin'
  rawRefreshToken: string
  accessToken: string
}

interface TurnEnvFixture {
  internalId: string
  userId: string
  containerId: string
  sessionId: string
  dispatchId: string
  ownerId: string
  bootstrap: string
  token: string
}

async function createUserAndSession(
  email: string,
  role: 'user' | 'admin' = 'user',
): Promise<UserSessionFixture> {
  const { rows } = await query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, status, email_verified)
     VALUES ($1, 'stub-hash', $2, 'active', true)
     RETURNING id::text AS id`,
    [email, role],
  )
  const userId = rows[0]!.id
  const refresh = issueRefresh()
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1::bigint, $2, to_timestamp($3))`,
    [userId, refresh.hash, refresh.expires_at],
  )
  const access = await signAccess({ sub: userId, role }, JWT_SECRET)
  return { userId, role, rawRefreshToken: refresh.token, accessToken: access.token }
}

async function setupDockerTurnEnv(
  runtime: ReturnType<typeof openSystemActionsRuntime>,
  userId: string,
  role: 'user' | 'admin' = 'user',
  existingContainer?: Pick<TurnEnvFixture, 'containerId' | 'token' | 'internalId'>,
): Promise<TurnEnvFixture> {
  const pool = getPool()
  const sessionId = `sess-${randomUUID()}`
  const ownerId = `owner-${randomUUID()}`
  const dispatchId = randomUUID()

  const userEpoch = await ensureAuthzEpochRow(pool, 'user', userId)
  const sessionEpoch = await ensureAuthzEpochRow(pool, 'session', sessionId)

  await query(
    `INSERT INTO client_sessions (id, user_id, agent_id, title, created_at, last_at, updated_at)
     VALUES ($1, $2, 'main', 'PR-3 Lookup & Rescue Session', $3, $3, $3)`,
    [sessionId, `c:${userId}`, Date.now()],
  )

  const internalId = existingContainer?.internalId ?? randomBytes(32).toString('hex')
  let containerId = existingContainer?.containerId
  let token = existingContainer?.token
  if (!containerId || !token) {
    const secretHex = randomBytes(32).toString('hex')
    const { rows: ctrRows } = await query<{ id: string }>(
      `INSERT INTO agent_containers (user_id, secret_hash, state, port, image, runtime_channel, runtime_kind, container_internal_id)
       VALUES ($1::bigint, $2, 'active', 18790, 'test-image', $3, 'docker', $4)
       RETURNING id::text AS id`,
      [userId, hashSecret(secretHex), getRuntimeChannel(), internalId],
    )
    containerId = ctrRows[0]!.id
    token = `${containerId}.${secretHex}`
  }

  await query(
    `INSERT INTO turn_dispatches (
       dispatch_id, user_id, session_id, client_message_id, agent_id, attempt_no,
       request_hash, billing_request_id, owner_id, lease_epoch, lease_until,
       agent_container_id, runtime_kind, status
     ) VALUES (
       $1::uuid, $2::bigint, $3, $4, 'main', 1,
       $5, $6, $7, 7, NOW() + INTERVAL '5 minutes',
       $8::bigint, 'docker', 'accepted'
     )`,
    [
      dispatchId,
      userId,
      sessionId,
      `cm-${randomUUID()}`,
      'a'.repeat(64),
      `bill-${randomUUID()}`,
      ownerId,
      containerId,
    ],
  )

  const bootstrap = runtime.issueBootstrap({
    uid: userId,
    containerId,
    sessionId,
    agentId: 'main',
    dispatchId,
    attemptNo: 1,
    ownerId,
    dispatchLeaseEpoch: '7',
    admission: {
      source: 'interactive_main',
      execMode: 'interactive',
      allowedKinds: allowedKindsForSource('interactive_main', 'interactive'),
      actorRoleCap: role,
      orgScopeCap: null,
      userAuthzEpoch: String(userEpoch),
      orgMembershipEpoch: null,
      orgGlobalEpoch: null,
      sessionAgentEpoch: String(sessionEpoch),
      containerGeneration: createHash('sha256').update(internalId).digest('hex'),
    },
  })

  return {
    userId,
    internalId,
    containerId,
    sessionId,
    dispatchId,
    ownerId,
    bootstrap: bootstrap.token,
    token,
  }
}

function makePgContainerIdentityRepo(pool: Pool): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid: string, boundIp: string) {
      void hostUuid
      void boundIp
      return null
    },
  }
}

async function verifyFromAuthorization(
  req: IncomingMessage,
  ctx: { hostUuid: string; boundIp: string },
) {
  const auth = req.headers.authorization ?? ''
  const raw = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const dot = raw.indexOf('.')
  if (dot <= 0) throw new Error('bad token')
  const containerId = Number(raw.slice(0, dot))
  const { rows } = await query<{ id: number; user_id: number; secret_hash: Buffer }>(
    `SELECT id, user_id, secret_hash
       FROM agent_containers
      WHERE id = $1::bigint AND state = 'active'`,
    [containerId],
  )
  const row = rows[0]
  if (!row) throw new Error('missing active container')
  const candidateHash = hashSecret(raw.slice(dot + 1))
  assert.ok(candidateHash.equals(row.secret_hash))
  return {
    containerId: Number(row.id),
    userId: Number(row.user_id),
    hostUuid: ctx.hostUuid,
    boundIp: ctx.boundIp,
  }
}

async function listenHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ server: Server; baseUrl: string; port: number }> {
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
      res.end(JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'internal error' } }))
    })
  })
  await new Promise<void>(resolveReady => server.listen(0, '127.0.0.1', () => resolveReady()))
  const addr = server.address() as AddressInfo
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port }
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.()
  return new Promise<void>(done => server.close(() => done()))
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

async function postInternalMaster(
  baseUrl: string,
  containerToken: string,
  command: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${INTERNAL_SYSTEM_ACTIONS_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${containerToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(command),
  })
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  }
}

function loseCommittedReply(realPool: Pool): Pick<Pool, 'connect'> {
  return {
    async connect() {
      const client = await realPool.connect()
      return {
        query: async (sql: string, params?: unknown[]) => {
          const response = await client.query(sql, params)
          if (sql === 'COMMIT') throw new Error('synthetic reply lost after actual PG commit')
          return response
        },
        release: (discard?: boolean) => client.release(discard),
      } as unknown as PoolClient
    },
  } as unknown as Pick<Pool, 'connect'>
}

function createTempStateDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  return dir
}

describe('P0 PR-3 real PostgreSQL rescue & lookup integration tests', () => {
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

  test('lookup-by-key hits PG system_action_proposals and legacy SQLite fallback, and returns NOT_FOUND across users and sessions', async t => {
    const pool = getPool()
    const stateDir = createTempStateDir('oc-pr3-pg-lookup-')
    const freshSqliteDir = createTempStateDir('oc-pr3-fresh-sqlite-')
    const legacySqliteDir = createTempStateDir('oc-pr3-legacy-sqlite-')
    t.after(() => {
      rmSync(stateDir, { recursive: true, force: true })
      rmSync(freshSqliteDir, { recursive: true, force: true })
      rmSync(legacySqliteDir, { recursive: true, force: true })
    })

    const owner = await createUserAndSession(`lookup-owner-${randomUUID()}@pr3.test`)
    const other = await createUserAndSession(`lookup-other-${randomUUID()}@pr3.test`)

    const authorize = makeAuthorizeSystemActor(pool)
    const registry = new SystemOperationRegistry([
      ...preferenceOperations({ authorize, privacySupported: async () => true }),
      ...systemReadOperations({ authorize }),
    ])

    const runtime = openSystemActionsRuntime({
      makeBrowserHandler: makeSystemActionsBrowserHandler,
      stateParent: stateDir,
      registry,
      jwtSecret: JWT_SECRET,
      firstPartyOrigin: FIRST_PARTY_ORIGIN,
      runner: pool,
    })
    t.after(async () => {
      await runtime.closeAndDrain()
    })

    const envSessionA = await setupDockerTurnEnv(runtime, owner.userId)
    const envSessionB = await setupDockerTurnEnv(runtime, owner.userId, 'user', {
      containerId: envSessionA.containerId,
      internalId: envSessionA.internalId,
      token: envSessionA.token,
    })
    const envOtherUser = await setupDockerTurnEnv(runtime, other.userId)

    const internalHandler = makeInternalSystemActionsHandler({
      identityRepo: makePgContainerIdentityRepo(pool),
      runner: pool,
      service: runtime.service,
      grants: runtime.grants,
      track: runtime.track,
      verify: verifyFromAuthorization,
    })
    const { server, baseUrl } = await listenHttp((req, res) =>
      internalHandler(req, res, { hostUuid: 'host-pr3', boundIp: '127.0.0.1' }),
    )
    t.after(() => closeServer(server))

    // Refresh grants for session A, session B (same user), and other user.
    const refreshA = await postInternalMaster(baseUrl, envSessionA.token, {
      kind: 'refresh',
      bootstrap: envSessionA.bootstrap,
    })
    assert.equal(refreshA.status, 200)
    const grantA = String(refreshA.body.token)

    const refreshB = await postInternalMaster(baseUrl, envSessionB.token, {
      kind: 'refresh',
      bootstrap: envSessionB.bootstrap,
    })
    assert.equal(refreshB.status, 200)
    const grantB = String(refreshB.body.token)

    const refreshOther = await postInternalMaster(baseUrl, envOtherUser.token, {
      kind: 'refresh',
      bootstrap: envOtherUser.bootstrap,
    })
    assert.equal(refreshOther.status, 200)
    const grantOther = String(refreshOther.body.token)

    // 1. Seed a PG `system_action_proposals` row (completely absent from SQLite) to verify PG lookup-by-key + isolation.
    const pgProposalId = randomUUID()
    const pgKey = `pg-key-${randomUUID()}`
    const pgSnapshot = {
      source: 'interactive_main',
      execMode: 'interactive',
      userId: owner.userId,
      role: 'user',
      orgId: null,
      orgRole: null,
      sessionId: envSessionA.sessionId,
      agentId: 'main',
      userAuthzEpoch: '1',
      orgMembershipEpoch: null,
      orgGlobalEpoch: null,
      sessionAgentEpoch: '1',
      maxRiskTier: 'medium',
    }
    await query(
      `INSERT INTO system_action_proposals (
         id, user_id, session_id, agent_id, idempotency_key, command_kind,
         operation_id, operation_title, operation_version, executor, risk_tier, state,
         admission_snapshot_json, scope_summary_json,
         request_binding_hash, frozen_input_hash, preview_hash, preview_json,
         resource_key, sealed_payload_key_id, sealed_payload_ciphertext,
         sealed_payload_iv, sealed_payload_tag, expires_at
       ) VALUES (
         $1::uuid, $2::bigint, $3, 'main', $4, 'prepare',
         'preferences.update', '更改偏好设置', 1, 'master', 'medium', 'prepared',
         $5::jsonb, '{}'::jsonb,
         $6, $7, $8, '{"summary":"ok"}'::jsonb,
         $9, 'k1', $10, $11, $12, NOW() + INTERVAL '1 day'
       )`,
      [
        pgProposalId,
        owner.userId,
        envSessionA.sessionId,
        pgKey,
        JSON.stringify(pgSnapshot),
        'a'.repeat(64),
        'b'.repeat(64),
        'c'.repeat(64),
        `preferences:${owner.userId}`,
        Buffer.from('ct'),
        Buffer.alloc(12, 1),
        Buffer.alloc(16, 2),
      ],
    )

    // Same session hits PG `system_action_proposals` via internal HTTP `lookup-by-key`.
    const pgHitHttp = await postInternalMaster(baseUrl, envSessionA.token, {
      kind: 'lookup-by-key',
      grant: grantA,
      idempotencyKey: pgKey,
    })
    assert.equal(pgHitHttp.status, 200)
    assert.equal(pgHitHttp.body.found, true)
    assert.equal(pgHitHttp.body.proposalId, pgProposalId)
    assert.equal(pgHitHttp.body.state, 'prepared')
    assert.equal(pgHitHttp.body.safeCode, 'PREPARED')
    assert.equal(typeof pgHitHttp.body.updatedAt, 'number')

    // Verify PG-only lookup with a brand-new empty SQLite ledger.
    const freshLedger = new SystemActionStore({
      dbPath: join(freshSqliteDir, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => freshLedger.close())
    const freshPgService = new SystemActionsService(
      freshLedger,
      registry,
      randomUUID(),
      binding => getPgActionReceipt(binding, pool),
      { runner: pool },
    )
    const pgOnlyHit = await freshPgService.lookupByKey(
      { userId: owner.userId, role: 'user', sessionId: envSessionA.sessionId },
      pgKey,
    )
    assert.equal(pgOnlyHit.found, true)
    if (pgOnlyHit.found) {
      assert.equal(pgOnlyHit.proposalId, pgProposalId)
      assert.equal(pgOnlyHit.state, 'prepared')
      assert.equal(pgOnlyHit.safeCode, 'PREPARED')
    }

    // Cross-session & cross-user isolation against PG `system_action_proposals` row -> NOT_FOUND.
    const pgCrossSession = await postInternalMaster(baseUrl, envSessionB.token, {
      kind: 'lookup-by-key',
      grant: grantB,
      idempotencyKey: pgKey,
    })
    assert.equal(pgCrossSession.status, 200)
    assert.deepEqual(pgCrossSession.body, { found: false, safeCode: 'NOT_FOUND' })

    const pgCrossUser = await postInternalMaster(baseUrl, envOtherUser.token, {
      kind: 'lookup-by-key',
      grant: grantOther,
      idempotencyKey: pgKey,
    })
    assert.equal(pgCrossUser.status, 200)
    assert.deepEqual(pgCrossUser.body, { found: false, safeCode: 'NOT_FOUND' })

    // 2. Write proposal via session A (PR-3 live SQLite ledger + PG receipt; absent from PG `system_action_proposals`).
    // Since PR-5b upgrades preferences.update to L2, direct `apply` fails closed with CONFIRMATION_REQUIRED,
    // and completing prepare -> confirm records the SQLite proposal + PG receipt.
    const rejectedApply = await postInternalMaster(baseUrl, envSessionA.token, {
      kind: 'apply',
      grant: grantA,
      operationId: 'preferences.update',
      args: { notify_email: false },
      idempotencyKey: `rejected-apply-${randomUUID()}`,
      clientProtocolVersion: 2,
    })
    assert.equal(rejectedApply.status, 403)
    assert.equal((rejectedApply.body.error as Record<string, unknown>).code, 'CONFIRMATION_REQUIRED')

    const sqliteKey = `sqlite-key-${randomUUID()}`
    const prepared = await postInternalMaster(baseUrl, envSessionA.token, {
      kind: 'prepare',
      grant: grantA,
      operationId: 'preferences.update',
      args: { notify_email: false },
      idempotencyKey: sqliteKey,
      clientProtocolVersion: 2,
    })
    assert.equal(prepared.status, 200)
    const proposalId = String(prepared.body.id)
    assert.equal(prepared.body.state, 'prepared')

    const ownerPrincipal: BrowserConfirmationPrincipal = {
      id: owner.userId,
      role: 'user',
      accessJti: 'pr3-lookup-jti',
      accessExpiresAt: 9_999_999_999,
      refreshFamilyId: randomUUID(),
      refreshSessionId: '1',
    }
    const detail = await runtime.service.detail(owner.userId, proposalId, 'user')
    const devId = randomUUID()
    const chal = await runtime.service.challenge(ownerPrincipal, proposalId, devId, detail.previewHash)
    const confirmed = await runtime.service.confirm(ownerPrincipal, proposalId, {
      deviceId: devId,
      previewHash: detail.previewHash,
      nonce: chal.nonce,
    })
    assert.equal('state' in confirmed && confirmed.state, 'succeeded')

    const { rows: sqliteAbsenceCheck } = await query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_proposals WHERE id = $1::uuid',
      [proposalId],
    )
    assert.equal(sqliteAbsenceCheck[0]!.n, 0)

    // Same session hits legacy SQLite ledger via internal HTTP `lookup-by-key`.
    const hitHttp = await postInternalMaster(baseUrl, envSessionA.token, {
      kind: 'lookup-by-key',
      grant: grantA,
      idempotencyKey: sqliteKey,
    })
    assert.equal(hitHttp.status, 200)
    assert.equal(hitHttp.body.found, true)
    assert.equal(hitHttp.body.proposalId, proposalId)
    assert.equal(hitHttp.body.state, 'succeeded')
    assert.equal(hitHttp.body.safeCode, 'SUCCEEDED')
    assert.equal(typeof hitHttp.body.updatedAt, 'number')

    // Cross-session isolation (same user, session B != session A) -> NOT_FOUND for both lookup-by-key and result.
    const crossSessionLookup = await postInternalMaster(baseUrl, envSessionB.token, {
      kind: 'lookup-by-key',
      grant: grantB,
      idempotencyKey: sqliteKey,
    })
    assert.equal(crossSessionLookup.status, 200)
    assert.deepEqual(crossSessionLookup.body, { found: false, safeCode: 'NOT_FOUND' })

    const crossSessionResult = await postInternalMaster(baseUrl, envSessionB.token, {
      kind: 'result',
      grant: grantB,
      proposalId,
    })
    assert.equal(crossSessionResult.status, 404)
    assert.equal((crossSessionResult.body.error as Record<string, unknown>).code, 'NOT_FOUND')

    // Cross-user isolation -> identical NOT_FOUND response.
    const crossUserLookup = await postInternalMaster(baseUrl, envOtherUser.token, {
      kind: 'lookup-by-key',
      grant: grantOther,
      idempotencyKey: sqliteKey,
    })
    assert.equal(crossUserLookup.status, 200)
    assert.deepEqual(crossUserLookup.body, { found: false, safeCode: 'NOT_FOUND' })

    const crossUserResult = await postInternalMaster(baseUrl, envOtherUser.token, {
      kind: 'result',
      grant: grantOther,
      proposalId,
    })
    assert.equal(crossUserResult.status, 404)
    assert.equal((crossUserResult.body.error as Record<string, unknown>).code, 'NOT_FOUND')

    // 4. Legacy SQLite fallback (proposal exists only in legacy SQLite, absent from PG `system_action_proposals`).
    const legacyLedger = new SystemActionStore({
      dbPath: join(legacySqliteDir, 'ledger.sqlite'),
      key: randomBytes(32),
    })
    t.after(() => legacyLedger.close())
    const sqliteOnlyWriter = new SystemActionsService(legacyLedger, registry, randomUUID())
    const legacyActor: SystemActor = {
      userId: owner.userId,
      role: 'user',
      sessionId: envSessionA.sessionId,
      agentId: 'main',
    }
    const legacyKey = `legacy-sqlite-key-${randomUUID()}`
    const legacyProposal = await sqliteOnlyWriter.prepare(
      legacyActor,
      'preferences.update',
      { default_effort: 'high' },
      legacyKey,
    )
    const { rows: absentFromPg } = await query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_proposals WHERE id = $1::uuid',
      [legacyProposal.id],
    )
    assert.equal(absentFromPg[0]!.n, 0)

    const fallbackService = new SystemActionsService(
      legacyLedger,
      registry,
      randomUUID(),
      binding => getPgActionReceipt(binding, pool),
      { runner: pool },
    )
    const legacyHit = await fallbackService.lookupByKey(legacyActor, legacyKey)
    assert.equal(legacyHit.found, true)
    if (legacyHit.found) {
      assert.equal(legacyHit.proposalId, legacyProposal.id)
      assert.equal(legacyHit.state, 'prepared')
      assert.equal(legacyHit.safeCode, 'PREPARED')
    }
    const legacyCrossSession = await fallbackService.lookupByKey(
      { userId: owner.userId, role: 'user', sessionId: envSessionB.sessionId },
      legacyKey,
    )
    assert.deepEqual(legacyCrossSession, { found: false, safeCode: 'NOT_FOUND' })
  })

  test('first-response socket drop on prepare/apply recovers exact proposalId and state via oc-system.py result --request-id and pages catalog --cursor with real PG', async t => {
    const pool = getPool()
    const stateDir = createTempStateDir('oc-pr3-e2e-drop-')
    const ctxDir = createTempStateDir('oc-pr3-ctx-')
    t.after(() => {
      rmSync(stateDir, { recursive: true, force: true })
      rmSync(ctxDir, { recursive: true, force: true })
    })

    const user = await createUserAndSession(`drop-e2e-${randomUUID()}@pr3.test`)
    const authorize = makeAuthorizeSystemActor(pool)
    const l1ApplySchema = z.object({ notify_email: z.boolean() }).strict()
    const registry = new SystemOperationRegistry([
      ...preferenceOperations({ authorize, privacySupported: async () => true }),
      ...systemReadOperations({ authorize }),
      {
        id: 'fixture.l1.pref',
        version: 1,
        title: '合成 L1 偏好写入',
        topic: 'preferences',
        effect: 'write',
        executor: 'master',
        riskTier: 'low',
        roles: ['user'],
        input: { notify_email: 'boolean' },
        schema: l1ApplySchema,
        frozenSchema: l1ApplySchema,
        authorize,
        authorizeExecution: async (a, execution) => {
          await authorize(a)
          l1ApplySchema.parse(execution.args)
        },
        prepare: async (a, raw) => ({
          args: l1ApplySchema.parse(raw),
          resourceKey: `fixture-l1:${a.userId}`,
          expectedVersion: '1',
          preview: {
            title: '合成 L1 偏好写入',
            description: '隔离测试 L1 apply 断流恢复',
            scope: '测试账号',
            before: [],
            after: [{ label: '邮件通知', value: '关闭' }],
            consequences: [],
            destructive: false,
            price: { kind: 'none', label: '无费用' },
          },
        }),
        execute: async (a, execution) =>
          withPgActionReceipt(
            a,
            execution,
            async runner => {
              const args = l1ApplySchema.parse(execution.args)
              await patchPreferences(a.userId, { notify_email: args.notify_email }, undefined, undefined, runner)
              return { summary: '合成 L1 已写入。', completion: 'done' }
            },
            pool,
          ),
      },
    ])

    const runtime = openSystemActionsRuntime({
      makeBrowserHandler: makeSystemActionsBrowserHandler,
      stateParent: stateDir,
      registry,
      jwtSecret: JWT_SECRET,
      firstPartyOrigin: FIRST_PARTY_ORIGIN,
      runner: pool,
    })
    t.after(async () => {
      await runtime.closeAndDrain()
    })

    const turnEnv = await setupDockerTurnEnv(runtime, user.userId)
    const internalHandler = makeInternalSystemActionsHandler({
      identityRepo: makePgContainerIdentityRepo(pool),
      runner: pool,
      service: runtime.service,
      grants: runtime.grants,
      track: runtime.track,
      verify: verifyFromAuthorization,
    })
    const { server: masterServer, baseUrl: masterBaseUrl } = await listenHttp((req, res) =>
      internalHandler(req, res, { hostUuid: 'host-pr3', boundIp: '127.0.0.1' }),
    )
    t.after(() => closeServer(masterServer))

    // Mint live Master grant and simulate Relay `/api/internal/system-help` with configurable post-commit response drop.
    const refreshRes = await postInternalMaster(masterBaseUrl, turnEnv.token, {
      kind: 'refresh',
      bootstrap: turnEnv.bootstrap,
    })
    assert.equal(refreshRes.status, 200)
    const masterGrant = String(refreshRes.body.token)

    const expectedNonce = randomUUID()
    const expectedContext = turnEnv.bootstrap
    const contextFile = join(ctxDir, 'system-help-context.json')
    writeFileSync(
      contextFile,
      JSON.stringify({ version: 1, context: expectedContext, nonce: expectedNonce }),
      { mode: 0o600 },
    )
    chmodSync(contextFile, 0o600)

    let dropNextResponseForKind: 'prepare' | 'apply' | null = null
    const capturedIds: Partial<Record<'prepare' | 'apply', string>> = {}
    const { server: relayServer, port: relayPort } = await listenHttp(async (req, res) => {
      if (req.url !== '/api/internal/system-help') {
        res.statusCode = 404
        res.end()
        return
      }
      const payload = await readJsonBody(req)
      if (payload.nonce !== expectedNonce || payload.context !== expectedContext) {
        res.statusCode = 403
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: { code: 'INVALID_CONTEXT', message: 'bad context' } }))
        return
      }
      const command = payload.command as Record<string, unknown>
      const upstream = await postInternalMaster(masterBaseUrl, turnEnv.token, {
        ...command,
        grant: masterGrant,
      })
      const dropKind = dropNextResponseForKind
      if (upstream.status === 200 && dropKind !== null && dropKind === command.kind) {
        // Master already committed SQLite + PG receipt/proposal and returned 200 with proposal UUID; drop the response socket now.
        capturedIds[dropKind] = String(upstream.body.id)
        dropNextResponseForKind = null
        req.socket.destroy()
        return
      }
      res.statusCode = upstream.status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(upstream.body))
    })
    t.after(() => closeServer(relayServer))

    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      OPENCLAUDE_GATEWAY_PORT: String(relayPort),
      OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: contextFile,
      PYTHONIOENCODING: 'utf-8',
    }

    // A. `prepare` commits on Master, then Relay drops response socket before CLI gets proposal UUID.
    const prepareKey = `drop-prep-${randomUUID()}`
    dropNextResponseForKind = 'prepare'
    const droppedPrepare = await execFileAsync(
      'python3',
      [
        OC_SYSTEM_PY,
        'prepare',
        'preferences.update',
        '--args',
        JSON.stringify({ default_effort: 'high' }),
        '--request-id',
        prepareKey,
      ],
      { env: cliEnv, encoding: 'utf8' },
    )
      .then(res => ({ code: 0, ...res }))
      .catch(err => err as { code: number; stdout: string; stderr: string })
    assert.equal(droppedPrepare.code, 1)
    const droppedPrepareErr = JSON.parse(droppedPrepare.stderr) as {
      error: { code: string; category: string; message: string }
    }
    assert.equal(droppedPrepareErr.error.code, 'UNAVAILABLE')
    assert.equal(droppedPrepareErr.error.category, 'submission_uncertain')
    assert.match(droppedPrepareErr.error.message, /不等于未执行/)
    assert.equal(dropNextResponseForKind, null)
    assert.ok(capturedIds.prepare)

    // Recover exact proposal UUID & state via `oc-system.py result --request-id <prepareKey>`.
    const recoveredPrepare = await execFileAsync(
      'python3',
      [OC_SYSTEM_PY, 'result', '--request-id', prepareKey],
      { env: cliEnv, encoding: 'utf8' },
    )
    const recoveredPrepareJson = JSON.parse(recoveredPrepare.stdout) as {
      found: boolean
      proposalId: string
      state: string
      safeCode: string
    }
    assert.equal(recoveredPrepareJson.found, true)
    assert.equal(recoveredPrepareJson.state, 'prepared')
    assert.equal(recoveredPrepareJson.safeCode, 'PREPARED')
    assert.equal(recoveredPrepareJson.proposalId, capturedIds.prepare)

    // Confirm the recovered proposal UUID works directly via `oc-system.py result <proposalId>`.
    const recoveredDetail = await execFileAsync(
      'python3',
      [OC_SYSTEM_PY, 'result', recoveredPrepareJson.proposalId],
      { env: cliEnv, encoding: 'utf8' },
    )
    const recoveredDetailJson = JSON.parse(recoveredDetail.stdout) as {
      id: string
      operationId: string
      state: string
    }
    assert.equal(recoveredDetailJson.id, recoveredPrepareJson.proposalId)
    assert.equal(recoveredDetailJson.operationId, 'preferences.update')
    assert.equal(recoveredDetailJson.state, 'prepared')

    // B. Real L2 preferences.update rejects `apply` fail-closed; synthetic L1 `apply` commits PG preference mutation + receipt, then Relay drops response socket.
    const rejectedCliApply = await execFileAsync(
      'python3',
      [
        OC_SYSTEM_PY,
        'apply',
        'preferences.update',
        '--args',
        JSON.stringify({ notify_email: false }),
        '--request-id',
        `drop-apply-rej-${randomUUID()}`,
      ],
      { env: cliEnv, encoding: 'utf8' },
    )
      .then(res => ({ code: 0, ...res }))
      .catch(err => err as { code: number; stdout: string; stderr: string })
    assert.equal(rejectedCliApply.code, 1)
    assert.equal(JSON.parse(rejectedCliApply.stderr).error.code, 'CONFIRMATION_REQUIRED')

    const applyKey = `drop-apply-${randomUUID()}`
    dropNextResponseForKind = 'apply'
    const droppedApply = await execFileAsync(
      'python3',
      [
        OC_SYSTEM_PY,
        'apply',
        'fixture.l1.pref',
        '--args',
        JSON.stringify({ notify_email: false }),
        '--request-id',
        applyKey,
      ],
      { env: cliEnv, encoding: 'utf8' },
    )
      .then(res => ({ code: 0, ...res }))
      .catch(err => err as { code: number; stdout: string; stderr: string })
    assert.equal(droppedApply.code, 1)
    const droppedApplyErr = JSON.parse(droppedApply.stderr) as {
      error: { code: string; category: string }
    }
    assert.equal(droppedApplyErr.error.category, 'submission_uncertain')
    assert.ok(capturedIds.apply)

    const recoveredApply = await execFileAsync(
      'python3',
      [OC_SYSTEM_PY, 'result', '--request-id', applyKey],
      { env: cliEnv, encoding: 'utf8' },
    )
    const recoveredApplyJson = JSON.parse(recoveredApply.stdout) as {
      found: boolean
      proposalId: string
      state: string
      safeCode: string
    }
    assert.equal(recoveredApplyJson.found, true)
    assert.equal(recoveredApplyJson.proposalId, capturedIds.apply)
    assert.equal(recoveredApplyJson.state, 'succeeded')
    assert.equal(recoveredApplyJson.safeCode, 'SUCCEEDED')

    const prefsAfter = await getVersionedPreferences(user.userId)
    assert.equal(prefsAfter.prefs.notify_email, false)
    const { rows: receiptRows } = await query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_receipts WHERE action_id = $1::uuid',
      [recoveredApplyJson.proposalId],
    )
    assert.equal(receiptRows[0]!.n, 1)

    // C. V2 `catalog --cursor` pagination with real PG `authz_revocation_epochs` binding & HMAC verification.
    const page1 = await postInternalMaster(masterBaseUrl, turnEnv.token, {
      kind: 'catalog',
      grant: masterGrant,
      limit: 1,
      clientProtocolVersion: 2,
    })
    assert.equal(page1.status, 200)
    const page1Cursor = page1.body.nextCursor
    assert.equal(typeof page1Cursor, 'string')

    const page2 = await execFileAsync(
      'python3',
      [OC_SYSTEM_PY, 'catalog', '--cursor', String(page1Cursor), '--limit', '1'],
      { env: cliEnv, encoding: 'utf8' },
    )
    const page2Json = JSON.parse(page2.stdout) as {
      items: Array<{ id: string }>
      nextCursor?: string | null
    }
    assert.equal(page2Json.items.length, 1)
    const page1Items = page1.body.items as Array<{ id: string }>
    assert.notEqual(page2Json.items[0]!.id, page1Items[0]!.id)
    assert.equal(typeof page2Json.nextCursor, 'string')

    // Tampered cursor is rejected by Master HMAC verification.
    const badCursor = `${String(page1Cursor).slice(0, -4)}AAAA`
    const tampered = await execFileAsync(
      'python3',
      [OC_SYSTEM_PY, 'catalog', '--cursor', badCursor, '--limit', '1'],
      { env: cliEnv, encoding: 'utf8' },
    )
      .then(res => ({ code: 0, ...res }))
      .catch(err => err as { code: number; stderr: string })
    assert.equal(tampered.code, 1)
    assert.match(tampered.stderr, /INVALID_INPUT/)
  })

  test('retired operation in unknown state reconciles to succeeded via Web and Native rescue paths against real PG system_action_receipts after post-commit authz revocation with sensitive details redacted', async t => {
    const pool = getPool()
    const stateDir = createTempStateDir('oc-pr3-rescue-web-native-')
    t.after(() => {
      rmSync(stateDir, { recursive: true, force: true })
    })

    const webUser = await createUserAndSession(`rescue-web-${randomUUID()}@pr3.test`)
    const nativeUser = await createUserAndSession(`rescue-native-${randomUUID()}@pr3.test`)

    // Provision Native desktop container + enrolled cert + bound device key in PG.
    const nativeDeviceId = randomUUID()
    const desktopCert = makeEnrolledCert('ed25519')
    const nativeDeviceKey = makeDeviceKey('ed25519')
    const { rows: desktopCtrRows } = await query<{ id: string }>(
      `INSERT INTO agent_containers (user_id, secret_hash, state, port, image, runtime_channel, runtime_kind)
       VALUES ($1::bigint, $2, 'active', 18789, 'desktop-gateway', $3, 'desktop')
       RETURNING id::text AS id`,
      [nativeUser.userId, randomBytes(32), getRuntimeChannel()],
    )
    await query(
      `INSERT INTO desktop_devices (id, user_id, container_id, credential_hash, tls_client_fp, cert_serial, cert_expires_at)
       VALUES ($1::uuid, $2::bigint, $3::bigint, $4, $5, '01', NOW() + INTERVAL '1 day')`,
      [
        nativeDeviceId,
        nativeUser.userId,
        desktopCtrRows[0]!.id,
        hashSecret(randomBytes(32).toString('hex')),
        Buffer.from(desktopCert.certFp, 'hex'),
      ],
    )
    const bindAt = Date.now()
    const bindingResult = await bindNativeDevice(
      {
        userId: nativeUser.userId,
        rawRefreshToken: nativeUser.rawRefreshToken,
        deviceId: nativeDeviceId,
        publicKey: nativeDeviceKey.publicKey,
        certPem: desktopCert.certPem,
        certProof: desktopCert.signer(
          deviceCertBindingPayload({
            deviceId: nativeDeviceId,
            publicKey: nativeDeviceKey.publicKey,
            certFp: desktopCert.certFp,
            proofAt: bindAt,
          }),
        ),
        certProofAt: bindAt,
      },
      { runner: pool, key: TEST_KMS_KEY, now: () => bindAt },
    )
    assert.equal(bindingResult.trustTier, 'enrolled_cert')

    const makeNativeReauthHeader = (input: {
      operation: ReauthOperation
      actionId: string
      previewHash: string
      serverChallenge: string
      tamperSig?: boolean
    }): string => {
      const ts = Date.now()
      const unsigned = {
        v: 1 as const,
        operation: input.operation,
        actionId: input.actionId.toLowerCase(),
        previewHash: input.previewHash,
        serverChallenge: input.serverChallenge,
        nonce: randomBytes(32).toString('base64url'),
        timestamp: ts,
        biometricAt: ts,
        userVerified: true as const,
        userVerification: 'biometric' as const,
        deviceId: nativeDeviceId.toLowerCase(),
      }
      let signature = nativeDeviceKey.signer(reauthSigningPayload(unsigned))
      if (input.tamperSig) {
        signature = `${signature.slice(0, -2)}${signature.endsWith('AA') ? 'BB' : 'AA'}`
      }
      return Buffer.from(JSON.stringify({ ...unsigned, signature }), 'utf8').toString('base64url')
    }

    // Phase 1: Runtime v1 includes `preferences.update`, configured to lose COMMIT reply after real PG commit.
    const authorize = makeAuthorizeSystemActor(pool)
    const lostReplyEffect = (
      actor: SystemActor,
      execution: Parameters<typeof withPgActionReceipt>[1],
      work: Parameters<typeof withPgActionReceipt>[2],
    ): Promise<SystemActionResult> => withPgActionReceipt(actor, execution, work, loseCommittedReply(pool))

    const registryV1 = new SystemOperationRegistry([
      ...preferenceOperations({
        authorize,
        privacySupported: async () => true,
        effect: lostReplyEffect,
      }),
      ...systemReadOperations({ authorize }),
    ])

    let runtime1Drained = false
    const runtime1 = openSystemActionsRuntime({
      makeBrowserHandler: makeSystemActionsBrowserHandler,
      stateParent: stateDir,
      registry: registryV1,
      jwtSecret: JWT_SECRET,
      firstPartyOrigin: FIRST_PARTY_ORIGIN,
      runner: pool,
    })
    t.after(async () => {
      if (!runtime1Drained) await runtime1.closeAndDrain()
    })
    const webTurnEnv = await setupDockerTurnEnv(runtime1, webUser.userId)
    const nativeTurnEnv = await setupDockerTurnEnv(runtime1, nativeUser.userId)

    let browserServer1Closed = false
    const { server: browserServer1, baseUrl: browserUrl1 } = await listenHttp((req, res) =>
      runtime1.handleBrowser(req, res),
    )
    t.after(async () => {
      if (!browserServer1Closed) await closeServer(browserServer1)
    })

    // Web user confirms `default_effort: 'high'` -> commits to PG & loses COMMIT reply -> state 'unknown'.
    const webProp = await runtime1.service.prepare(
      { userId: webUser.userId, role: 'user', sessionId: webTurnEnv.sessionId, agentId: 'main' },
      'preferences.update',
      { default_effort: 'high' },
      `web-unk-${randomUUID()}`,
    )
    const webDetail = await runtime1.service.detail(webUser.userId, webProp.id)
    const webDeviceId = randomUUID()
    const webHeaders = {
      origin: FIRST_PARTY_ORIGIN,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: `oc_rt=${webUser.rawRefreshToken}`,
      authorization: `Bearer ${webUser.accessToken}`,
    }
    const webChallengeRes = await fetch(`${browserUrl1}/api/auth/system-actions/${webProp.id}/challenge`, {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({ deviceId: webDeviceId, previewHash: webDetail.previewHash }),
    })
    assert.equal(webChallengeRes.status, 200)
    const webChallengeJson = (await webChallengeRes.json()) as { nonce: string }
    const webConfirmRes = await fetch(`${browserUrl1}/api/auth/system-actions/${webProp.id}/confirm`, {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({
        deviceId: webDeviceId,
        previewHash: webDetail.previewHash,
        nonce: webChallengeJson.nonce,
      }),
    })
    assert.equal(webConfirmRes.status, 200)
    assert.equal(((await webConfirmRes.json()) as { state: string }).state, 'unknown')

    // Native user confirms `default_swarm_mode: true` -> commits to PG & loses COMMIT reply -> state 'unknown'.
    const nativeProp = await runtime1.service.prepare(
      { userId: nativeUser.userId, role: 'user', sessionId: nativeTurnEnv.sessionId, agentId: 'main' },
      'preferences.update',
      { default_swarm_mode: true },
      `native-unk-${randomUUID()}`,
    )
    const nativeCh1Res = await fetch(
      `${browserUrl1}/api/auth/system-actions/${nativeProp.id}/reauth-challenge`,
      {
        method: 'POST',
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: 'native',
          authorization: `Bearer ${nativeUser.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ deviceId: nativeDeviceId, operation: 'challenge' }),
      },
    )
    assert.equal(nativeCh1Res.status, 200)
    const nativeCh1 = (await nativeCh1Res.json()) as { serverChallenge: string; previewHash: string }
    const nativeChallengeStep = await fetch(
      `${browserUrl1}/api/auth/system-actions/${nativeProp.id}/challenge`,
      {
        method: 'POST',
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: 'native',
          [NATIVE_REAUTH_PROOF_HEADER]: makeNativeReauthHeader({
            operation: 'challenge',
            actionId: nativeProp.id,
            previewHash: nativeCh1.previewHash,
            serverChallenge: nativeCh1.serverChallenge,
          }),
          authorization: `Bearer ${nativeUser.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ deviceId: nativeDeviceId, previewHash: nativeCh1.previewHash }),
      },
    )
    assert.equal(nativeChallengeStep.status, 200)
    const nativeConfirmNonce = ((await nativeChallengeStep.json()) as { nonce: string }).nonce

    const nativeConfirmRes = await fetch(
      `${browserUrl1}/api/auth/system-actions/${nativeProp.id}/confirm`,
      {
        method: 'POST',
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: 'native',
          [NATIVE_REAUTH_PROOF_HEADER]: makeNativeReauthHeader({
            operation: 'confirm',
            actionId: nativeProp.id,
            previewHash: nativeCh1.previewHash,
            serverChallenge: nativeConfirmNonce,
          }),
          authorization: `Bearer ${nativeUser.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          deviceId: nativeDeviceId,
          previewHash: nativeCh1.previewHash,
          nonce: nativeConfirmNonce,
        }),
      },
    )
    assert.equal(nativeConfirmRes.status, 200)
    assert.equal(((await nativeConfirmRes.json()) as { state: string }).state, 'unknown')

    const webWrittenBefore = await getVersionedPreferences(webUser.userId)
    const nativeWrittenBefore = await getVersionedPreferences(nativeUser.userId)
    assert.equal(webWrittenBefore.prefs.default_effort, 'high')
    assert.equal(nativeWrittenBefore.prefs.default_swarm_mode, true)

    browserServer1Closed = true
    await closeServer(browserServer1)
    runtime1Drained = true
    await runtime1.closeAndDrain()

    // Phase 2: Post-commit authorization revocation (user & session epochs bumped + session scope revoked)
    // AND retire `preferences.update` in runtime2 (`registryV2` omits preferenceOperations).
    await bumpAuthzEpoch(pool, 'user', webUser.userId)
    await bumpAuthzEpoch(pool, 'session', webTurnEnv.sessionId)
    await recordRevokedActionScope(pool, {
      scopeKey: `session:${webTurnEnv.sessionId}`,
      reason: 'post_commit_test_revocation',
    })
    await bumpAuthzEpoch(pool, 'user', nativeUser.userId)
    await bumpAuthzEpoch(pool, 'session', nativeTurnEnv.sessionId)
    await recordRevokedActionScope(pool, {
      scopeKey: `session:${nativeTurnEnv.sessionId}`,
      reason: 'post_commit_test_revocation',
    })

    const registryV2 = new SystemOperationRegistry([...systemReadOperations({ authorize })])
    assert.equal(registryV2.isOperationRegistered('preferences.update'), false)

    const runtime2 = openSystemActionsRuntime({
      makeBrowserHandler: makeSystemActionsBrowserHandler,
      stateParent: stateDir,
      registry: registryV2,
      jwtSecret: JWT_SECRET,
      firstPartyOrigin: FIRST_PARTY_ORIGIN,
      runner: pool,
    })
    t.after(async () => {
      await runtime2.closeAndDrain()
    })
    const { server: browserServer2, baseUrl: browserUrl2 } = await listenHttp((req, res) =>
      runtime2.handleBrowser(req, res),
    )
    t.after(() => closeServer(browserServer2))

    // Verify stale turn bootstrap fails closed after post-commit authz epoch bump.
    const internal2 = makeInternalSystemActionsHandler({
      identityRepo: makePgContainerIdentityRepo(pool),
      runner: pool,
      service: runtime2.service,
      grants: runtime2.grants,
      track: runtime2.track,
      verify: verifyFromAuthorization,
    })
    const { server: masterServer2, baseUrl: masterUrl2 } = await listenHttp((req, res) =>
      internal2(req, res, { hostUuid: 'host-pr3', boundIp: '127.0.0.1' }),
    )
    t.after(() => closeServer(masterServer2))
    const staleRefresh = await postInternalMaster(masterUrl2, webTurnEnv.token, {
      kind: 'refresh',
      bootstrap: webTurnEnv.bootstrap,
    })
    assert.equal(staleRefresh.status, 403)
    assert.equal((staleRefresh.body.error as Record<string, unknown>).code, 'INVALID_CONTEXT')

    // Channel 1 (`detail` & `challenge`) refuses retired op with FORBIDDEN and leaks zero preview.
    const webDetailRes2 = await fetch(`${browserUrl2}/api/me/system-actions/${webProp.id}`, {
      headers: { authorization: `Bearer ${webUser.accessToken}` },
    })
    assert.equal(webDetailRes2.status, 403)
    assert.equal(((await webDetailRes2.json()) as { error: { code: string } }).error.code, 'FORBIDDEN')

    const nativeDetailRes2 = await fetch(`${browserUrl2}/api/me/system-actions/${nativeProp.id}`, {
      headers: { authorization: `Bearer ${nativeUser.accessToken}` },
    })
    assert.equal(nativeDetailRes2.status, 403)

    // Channel 3 Web rescue reconciles against real PG `system_action_receipts` -> keeps `succeeded`, redacts sensitive details.
    const webReconcileRes = await fetch(
      `${browserUrl2}/api/auth/system-actions/${webProp.id}/reconcile`,
      { method: 'POST', headers: webHeaders, body: JSON.stringify({}) },
    )
    assert.equal(webReconcileRes.status, 200)
    const webReconciled = (await webReconcileRes.json()) as {
      id: string
      state: string
      result?: { summary?: string; completion?: string; changes?: unknown; effectReference?: unknown }
    }
    assert.equal(webReconciled.id, webProp.id)
    assert.equal(webReconciled.state, 'succeeded')
    assert.equal(
      webReconciled.result?.summary,
      '历史操作已执行成功（操作已下架，敏感详情已隐藏）。',
    )
    assert.equal(webReconciled.result?.completion, 'done')
    assert.equal(webReconciled.result?.changes, undefined)
    assert.equal(webReconciled.result?.effectReference, undefined)

    // Native rescue fails closed when ReauthProof header is missing or forged.
    const missingProofRes = await fetch(
      `${browserUrl2}/api/auth/system-actions/${nativeProp.id}/reconcile`,
      {
        method: 'POST',
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: 'native',
          authorization: `Bearer ${nativeUser.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    )
    assert.equal(missingProofRes.status, 403)
    assert.equal(
      ((await missingProofRes.json()) as { error: { code: string } }).error.code,
      'REAUTH_PROOF_REQUIRED',
    )

    // Native rescue challenge succeeds for retired op without touching detail().previewHash!
    const nativeRescueChRes = await fetch(
      `${browserUrl2}/api/auth/system-actions/${nativeProp.id}/reauth-challenge`,
      {
        method: 'POST',
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: 'native',
          authorization: `Bearer ${nativeUser.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ deviceId: nativeDeviceId, operation: 'reconcile' }),
      },
    )
    assert.equal(nativeRescueChRes.status, 200)
    const nativeRescueCh = (await nativeRescueChRes.json()) as {
      serverChallenge: string
      previewHash: string
    }

    const forgedProofRes = await fetch(
      `${browserUrl2}/api/auth/system-actions/${nativeProp.id}/reconcile`,
      {
        method: 'POST',
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: 'native',
          [NATIVE_REAUTH_PROOF_HEADER]: makeNativeReauthHeader({
            operation: 'reconcile',
            actionId: nativeProp.id,
            previewHash: nativeRescueCh.previewHash,
            serverChallenge: nativeRescueCh.serverChallenge,
            tamperSig: true,
          }),
          authorization: `Bearer ${nativeUser.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    )
    assert.equal(forgedProofRes.status, 403)
    assert.equal(
      ((await forgedProofRes.json()) as { error: { code: string } }).error.code,
      'REAUTH_PROOF_REQUIRED',
    )

    // Native rescue with valid proof reconciles against PG `system_action_receipts` -> `succeeded` + redacted summary.
    const nativeReconcileRes = await fetch(
      `${browserUrl2}/api/auth/system-actions/${nativeProp.id}/reconcile`,
      {
        method: 'POST',
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: 'native',
          [NATIVE_REAUTH_PROOF_HEADER]: makeNativeReauthHeader({
            operation: 'reconcile',
            actionId: nativeProp.id,
            previewHash: nativeRescueCh.previewHash,
            serverChallenge: nativeRescueCh.serverChallenge,
          }),
          authorization: `Bearer ${nativeUser.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    )
    assert.equal(nativeReconcileRes.status, 200)
    const nativeReconciled = (await nativeReconcileRes.json()) as {
      id: string
      state: string
      result?: { summary?: string; completion?: string; changes?: unknown; effectReference?: unknown }
    }
    assert.equal(nativeReconciled.id, nativeProp.id)
    assert.equal(nativeReconciled.state, 'succeeded')
    assert.equal(
      nativeReconciled.result?.summary,
      '历史操作已执行成功（操作已下架，敏感详情已隐藏）。',
    )
    assert.equal(nativeReconciled.result?.completion, 'done')

    // Idempotent PG preference versions & receipt counts (zero re-execution).
    const webAfter = await getVersionedPreferences(webUser.userId)
    const nativeAfter = await getVersionedPreferences(nativeUser.userId)
    assert.equal(webAfter.version, webWrittenBefore.version)
    assert.equal(nativeAfter.version, nativeWrittenBefore.version)

    const { rows: finalReceipts } = await query<{ n: number }>(
      'SELECT count(*)::int AS n FROM system_action_receipts WHERE action_id = ANY($1::uuid[])',
      [[webProp.id, nativeProp.id]],
    )
    assert.equal(finalReceipts[0]!.n, 2)

    // Verify read-result channel retains redacted succeeded summary.
    const webResultRes = await fetch(`${browserUrl2}/api/me/system-actions/${webProp.id}/result`, {
      headers: { authorization: `Bearer ${webUser.accessToken}` },
    })
    assert.equal(webResultRes.status, 200)
    const webResultJson = (await webResultRes.json()) as {
      state: string
      result?: { summary?: string }
    }
    assert.equal(webResultJson.state, 'succeeded')
    assert.equal(
      webResultJson.result?.summary,
      '历史操作已执行成功（操作已下架，敏感详情已隐藏）。',
    )
  })
})
