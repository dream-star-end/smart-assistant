/**
 * Real PostgreSQL integration tests for P0 v2.1 PR-5a (§4.2 card #4, §4.5, §7.2 Gate #5):
 *   1. `org.self.permissions` real PG proof:
 *      - 0 active orgs -> FORBIDDEN;
 *      - 1 active org across owner/admin/member & billing_delegate/billing_enabled orthogonal states;
 *      - suspended org / suspended membership -> FORBIDDEN;
 *      - >= 2 active orgs (`LIMIT 2` on real PG) -> FORBIDDEN + sanitized P0 alert;
 *      - `withPgReadOnlyTx` pool-mode executes exactly 1 `pool.connect()` and 0 direct `pool.query()`.
 *   2. Exhaustive 27 PG-backed L0 read operations executed inside a single PG `BEGIN READ ONLY`
 *      connection with a `setPoolOverride` counting probe Pool:
 *      - All 27 PG reads succeed with real seeded rows;
 *      - PG kernel rejects any write on the `READ ONLY` connection;
 *      - `extraPoolCalls === 0` (zero `pool.connect()` or `pool.query()` escape outside the single tx).
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { makePgApiKeyRepo } from '../auth/apiKeyRepo.js'
import { closePool, createPool, getPool, setPoolOverride } from '../db/index.js'
import { createPgSessionsBackend, readPgChatProject } from '../db/pgSessionsBackend.js'
import type { QueryRunner } from '../db/queries.js'
import { createInboxMessage } from '../inbox/inbox.js'
import { createOrg } from '../org/orgs.js'
import { createPendingOrder, listPlans } from '../payment/orders.js'
import { accountAndDevApiOperations } from '../system-assistant/accountAndDevApiOperations.js'
import { adminOperations } from '../system-assistant/adminOperations.js'
import { makeAuthorizeSystemActor } from '../system-assistant/assemble.js'
import { marketplaceReadOperations } from '../system-assistant/marketplaceReadOperations.js'
import {
  type SystemActor,
  SystemOperationRegistry,
  SystemOperationRejected,
} from '../system-assistant/operations.js'
import {
  ORG_SELF_PERMISSIONS_MAX_BYTES,
  ORG_SELF_PERMISSIONS_OP_ID,
  type OrgMultiActiveAlertEvent,
  orgReadOperations,
} from '../system-assistant/orgReadOperations.js'
import { preferenceOperations } from '../system-assistant/preferenceOperations.js'
import { systemReadOperations } from '../system-assistant/readOperations.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { stateReadOperations } from '../system-assistant/stateReadOperations.js'
import { patchPreferences } from '../user/preferences.js'
import { useDedicatedTestDatabase } from './helpers/db.js'

const db = useDedicatedTestDatabase('oc_p0_pr5a_reads_l0_test', {
  requireByDefault: true,
})

interface SeededFixture {
  userId: string
  adminId: string
  orgId: string
  orderNo: string
  sessionId: string
  projectId: string
}

async function seedMinimalFixture(pool: Pool): Promise<SeededFixture> {
  const userRes = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, status, email_verified, credits, display_name)
     VALUES ($1, 'stub-hash', 'user', 'active', true, 12500, 'PR5a User')
     RETURNING id::text AS id`,
    [`pr5a-user-${randomUUID()}@example.test`],
  )
  const adminRes = await pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role, status, email_verified, credits, display_name)
     VALUES ($1, 'stub-hash', 'admin', 'active', true, 50000, 'PR5a Admin')
     RETURNING id::text AS id`,
    [`pr5a-admin-${randomUUID()}@example.test`],
  )
  const userId = userRes.rows[0]!.id
  const adminId = adminRes.rows[0]!.id

  // 1) Org + active membership for user (owner, billing_delegate=false, billing_enabled=true)
  const client = await pool.connect()
  let orgId: string
  try {
    await client.query('BEGIN')
    const org = await createOrg(
      { name: 'PR5a Test Org', ownerUserId: userId, createdBy: adminId },
      client,
    )
    orgId = org.id
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }

  // 2) Subscription + Preferences + Inbox + Order + API key + Remote MCP
  await pool.query(
    `INSERT INTO user_subscriptions (user_id, plan_code, status, period_start, period_end, period_credits)
     VALUES ($1::bigint, 'free', 'active', NOW() - INTERVAL '1 day', NOW() + INTERVAL '29 days', 300)`,
    [userId],
  )
  await patchPreferences(userId, { theme: 'dark', notify_email: true }, undefined, undefined, pool)
  await createInboxMessage(adminId, {
    audience: 'user',
    user_id: userId,
    title: 'PR5a 通知标题',
    body_md: `正文内容🚀${'甲'.repeat(500)}`,
    level: 'info',
  })

  const plans = await listPlans({ userId }, pool)
  const firstPlan = plans[0]
  assert.ok(firstPlan, 'expected at least one topup plan from migrations')
  const { order } = await createPendingOrder({ userId, planCode: firstPlan.code })

  await makePgApiKeyRepo(pool).create(BigInt(userId), 'pr5a-key')

  await pool.query(
    `INSERT INTO user_remote_mcp_servers (id, user_id, name, slug, url, transport, auth_type, enabled, tools_snapshot_json, last_probe_error)
     VALUES ($1, $2::bigint, 'PR5a MCP', 'pr5a-mcp', 'https://mcp.example.test/sse', 'streamable-http', 'none', FALSE, $3::jsonb, 'synthetic error')`,
    [randomUUID(), Number(userId), JSON.stringify([{ name: 'ping', description: 'Ping tool' }])],
  )

  // 3) Sessions, projects, deleted project, and project assets via createPgSessionsBackend
  const sessionsBackend = createPgSessionsBackend(pool, { expectedGeneration: 1 })
  const owner = `c:${userId}`
  const projectRes = await sessionsBackend.createChatProject(owner, {
    name: 'PR5a Project',
    instructions: 'Follow read-only rules.',
  })
  assert.equal(projectRes.ok, true)
  const projectId = projectRes.project.id

  const delProjRes = await sessionsBackend.createChatProject(owner, {
    name: 'PR5a Deleted Project',
  })
  assert.equal(delProjRes.ok, true)
  await sessionsBackend.deleteChatProject(owner, delProjRes.project.id)

  const sessionId = `sess_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  const nowMs = Date.now()
  await sessionsBackend.upsertClientSession({
    id: sessionId,
    userId: owner,
    agentId: 'main',
    title: 'PR5a Session Title',
    pinned: false,
    createdAt: nowMs,
    lastAt: nowMs,
    updatedAt: nowMs,
    messageCount: 1,
    modelId: 'claude-sonnet-4-6',
    projectId,
    workspaceMode: 'isolated_v1',
    messages: [{ id: 'msg-1', role: 'user', content: 'PR5a searchable content' }],
  } as never)

  const assetRes = await sessionsBackend.createProjectAsset(owner, {
    projectId,
    source: 'upload',
    sessionId,
    name: 'notes.md',
    url: `/api/media/${'a'.repeat(64)}.md`,
    mime: 'text/markdown',
    size: 42,
  })
  assert.equal(assetRes.ok, true)

  // 4) Admin alert rule state + system setting override
  await pool.query(
    `INSERT INTO admin_alert_rule_state (rule_id, firing, dedupe_key, last_transition_at)
     VALUES ('pr5a.test.rule', TRUE, 'd1', NOW())
     ON CONFLICT (rule_id) DO UPDATE SET firing = TRUE`,
  )
  await pool.query(
    `INSERT INTO system_settings (key, value, updated_by)
     VALUES ('allow_registration', 'true'::jsonb, $1::bigint)
     ON CONFLICT (key) DO NOTHING`,
    [adminId],
  )

  return {
    userId,
    adminId,
    orgId,
    orderNo: order.order_no,
    sessionId,
    projectId,
  }
}

describe('P0 v2.1 PR-5a real PG L0 read-only & zero extra pool.connect() proofs', () => {
  let fixture: SeededFixture | null = null

  before(async () => {
    if (!db.available) return
    fixture = await seedMinimalFixture(getPool())
  })

  after(async () => {
    // Pool cleanup and DROP DATABASE are handled by useDedicatedTestDatabase
  })

  test('1. org.self.permissions real PG proof: 0/1/2 active orgs, suspended states, orthogonal fields & single connect()', async (t) => {
    if (db.skipIfUnavailable(t)) return
    assert.ok(fixture)
    const pool = getPool()

    let poolConnectCalls = 0
    let directPoolQueryCalls = 0
    const countingPool = {
      connect: async () => {
        poolConnectCalls += 1
        return pool.connect()
      },
      query: async (..._args: unknown[]) => {
        directPoolQueryCalls += 1
        throw new Error('withPgReadOnlyTx must use client from connect(), never pool.query()')
      },
    } as unknown as Pick<Pool, 'connect'>

    const alerts: OrgMultiActiveAlertEvent[] = []
    const authorize = makeAuthorizeSystemActor(pool)
    const reg = new SystemOperationRegistry(
      orgReadOperations({
        authorize,
        pool: countingPool,
        onMultiActiveOrgsAlert: (ev) => alerts.push(ev),
      }),
    )
    const userActor: SystemActor = {
      userId: fixture.userId,
      role: 'user',
      sessionId: fixture.sessionId,
      agentId: 'main',
    }

    // 1a) Active owner + billing_delegate=false + billing_enabled=true
    const ownerRes = (await reg.read(userActor, ORG_SELF_PERMISSIONS_OP_ID, {})) as Record<
      string,
      unknown
    >
    assert.deepEqual(ownerRes, {
      orgRole: 'owner',
      canManageBilling: true,
      billingEnabled: true,
    })
    assert.ok(Buffer.byteLength(JSON.stringify(ownerRes), 'utf8') <= ORG_SELF_PERMISSIONS_MAX_BYTES)
    assert.equal(poolConnectCalls, 1)
    assert.equal(directPoolQueryCalls, 0)

    // 1b) Owner with billing_enabled=false remains canManageBilling=true
    await pool.query(
      'UPDATE org_memberships SET billing_enabled = FALSE WHERE org_id = $1::bigint AND user_id = $2::bigint',
      [fixture.orgId, fixture.userId],
    )
    assert.deepEqual(await reg.read(userActor, ORG_SELF_PERMISSIONS_OP_ID, {}), {
      orgRole: 'owner',
      canManageBilling: true,
      billingEnabled: false,
    })

    // 1c) Admin with billing_delegate=true vs false (orthogonal)
    await pool.query(
      `UPDATE org_memberships SET org_role = 'admin', billing_delegate = TRUE, billing_enabled = FALSE
        WHERE org_id = $1::bigint AND user_id = $2::bigint`,
      [fixture.orgId, fixture.userId],
    )
    assert.deepEqual(await reg.read(userActor, ORG_SELF_PERMISSIONS_OP_ID, {}), {
      orgRole: 'admin',
      canManageBilling: true,
      billingEnabled: false,
    })
    await pool.query(
      `UPDATE org_memberships SET billing_delegate = FALSE, billing_enabled = TRUE
        WHERE org_id = $1::bigint AND user_id = $2::bigint`,
      [fixture.orgId, fixture.userId],
    )
    assert.deepEqual(await reg.read(userActor, ORG_SELF_PERMISSIONS_OP_ID, {}), {
      orgRole: 'admin',
      canManageBilling: false,
      billingEnabled: true,
    })

    // 1d) Suspended org -> FORBIDDEN
    await pool.query(`UPDATE orgs SET status = 'suspended' WHERE id = $1::bigint`, [fixture.orgId])
    await assert.rejects(
      reg.read(userActor, ORG_SELF_PERMISSIONS_OP_ID, {}),
      (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
    )
    await pool.query(`UPDATE orgs SET status = 'active' WHERE id = $1::bigint`, [fixture.orgId])

    // 1e) Suspended membership -> FORBIDDEN
    await pool.query(
      `UPDATE org_memberships SET status = 'suspended' WHERE org_id = $1::bigint AND user_id = $2::bigint`,
      [fixture.orgId, fixture.userId],
    )
    await assert.rejects(
      reg.read(userActor, ORG_SELF_PERMISSIONS_OP_ID, {}),
      (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
    )
    await pool.query(
      `UPDATE org_memberships SET status = 'active', org_role = 'owner', billing_enabled = TRUE
        WHERE org_id = $1::bigint AND user_id = $2::bigint`,
      [fixture.orgId, fixture.userId],
    )

    // 1f) 0 active orgs (admin user has no org) -> FORBIDDEN
    const adminNoOrgActor: SystemActor = {
      userId: fixture.adminId,
      role: 'admin',
      sessionId: fixture.sessionId,
      agentId: 'main',
    }
    await assert.rejects(
      reg.read(adminNoOrgActor, ORG_SELF_PERMISSIONS_OP_ID, {}),
      (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
    )

    // 1g) >= 2 active orgs on real PG (temporarily drop unique index on dedicated test DB)
    const secondOrgRes = await pool.query<{ id: string }>(
      `INSERT INTO orgs (name, status, created_by) VALUES ('PR5a Second Org', 'active', $1::bigint) RETURNING id::text AS id`,
      [fixture.adminId],
    )
    const secondOrgId = secondOrgRes.rows[0]!.id
    await pool.query('DROP INDEX IF EXISTS uq_user_active_org')
    await pool.query(
      `INSERT INTO org_memberships (org_id, user_id, org_role, status, billing_enabled)
       VALUES ($1::bigint, $2::bigint, 'member', 'active', TRUE)`,
      [secondOrgId, fixture.userId],
    )
    await assert.rejects(
      reg.read(userActor, ORG_SELF_PERMISSIONS_OP_ID, {}),
      (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
    )
    assert.equal(alerts.length, 1)
    assert.deepEqual(alerts[0], {
      severity: 'P0',
      code: 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS',
      userId: fixture.userId,
      observedCount: 2,
    })

    // Cleanup second org & restore unique index for subsequent test
    await pool.query(
      'DELETE FROM org_memberships WHERE org_id = $1::bigint AND user_id = $2::bigint',
      [secondOrgId, fixture.userId],
    )
    await pool.query('DELETE FROM orgs WHERE id = $1::bigint', [secondOrgId])
    await pool.query(
      `CREATE UNIQUE INDEX uq_user_active_org ON org_memberships(user_id) WHERE status = 'active'`,
    )
    assert.equal(directPoolQueryCalls, 0)
  })

  test('2. All 27 PG-backed L0 reads execute inside a single BEGIN READ ONLY connection with 0 extra pool calls', async (t) => {
    if (db.skipIfUnavailable(t)) return
    assert.ok(fixture)
    await closePool()
    const probeBasePool = createPool({ connectionString: db.url, max: 3 })

    let extraPoolConnectCalls = 0
    let extraPoolQueryCalls = 0
    const probePool = new Proxy(probeBasePool, {
      get(target, prop, receiver) {
        if (prop === 'connect') {
          return (..._args: unknown[]) => {
            extraPoolConnectCalls += 1
            throw new Error('PG L0 read escaped single BEGIN READ ONLY client via pool.connect()')
          }
        }
        if (prop === 'query') {
          return (..._args: unknown[]) => {
            extraPoolQueryCalls += 1
            throw new Error('PG L0 read escaped single BEGIN READ ONLY client via pool.query()')
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    const txClient: PoolClient = await probeBasePool.connect()
    try {
      await txClient.query('BEGIN READ ONLY')
      // Confirm PG kernel enforces READ ONLY on this connection
      await assert.rejects(
        txClient.query('UPDATE users SET credits = credits + 1 WHERE id = $1::bigint', [
          fixture.userId,
        ]),
        /read-only transaction/i,
      )
      // Since the failed statement aborted the tx block, roll back and open a clean BEGIN READ ONLY
      await txClient.query('ROLLBACK')
      await txClient.query('BEGIN READ ONLY')

      // Activate probe pool AFTER acquiring txClient so any internal getPool() call fails immediately
      setPoolOverride(probePool)

      let clientQueue: Promise<unknown> = Promise.resolve()
      const serializedQuery = <R extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
        sql: string,
        params?: readonly unknown[],
      ) => {
        const next = clientQueue.then(() => txClient.query<R>(sql, params as unknown[]))
        clientQueue = next.catch(() => {})
        return next
      }

      const pinnedRunner: QueryRunner = {
        query: (sql, params) => serializedQuery(sql, params),
      }
      const sessionsPoolAdapter = {
        query: (sql: string, params?: unknown[]) => serializedQuery(sql, params),
      } as unknown as Pool

      const sessionsBackend = createPgSessionsBackend(sessionsPoolAdapter, {
        expectedGeneration: 1,
      })
      const authorize = makeAuthorizeSystemActor(pinnedRunner)
      const registry = new SystemOperationRegistry([
        ...orgReadOperations({ authorize, runner: pinnedRunner }),
        ...systemReadOperations({ authorize, runner: pinnedRunner }),
        ...stateReadOperations({
          authorize,
          sources: {
            sessions: sessionsBackend,
            readProject: (owner, id) => readPgChatProject(sessionsPoolAdapter, owner, id),
            readRuntimeStatus: async () => null,
          },
        }),
        ...adminOperations({ authorize, runner: pinnedRunner }),
        ...accountAndDevApiOperations({ authorize, runner: pinnedRunner, isSelfhost: true }),
        ...marketplaceReadOperations({ authorize, runner: pinnedRunner }),
        ...preferenceOperations({
          authorize,
          runner: pinnedRunner,
          privacySupported: async () => true,
        }),
        ...remoteMcpOperations({ authorize, runner: pinnedRunner }),
      ])

      const userActor: SystemActor = {
        userId: fixture.userId,
        role: 'user',
        sessionId: fixture.sessionId,
        agentId: 'main',
      }
      const adminActor: SystemActor = {
        userId: fixture.adminId,
        role: 'admin',
        sessionId: fixture.sessionId,
        agentId: 'main',
      }

      const executedOps: string[] = []
      const run = async (actor: SystemActor, id: string, args: unknown) => {
        const res = await registry.read(actor, id, args)
        executedOps.push(id)
        return res
      }

      // Execute all 27 PG-backed L0 reads
      const orgPerm = await run(userActor, ORG_SELF_PERMISSIONS_OP_ID, {})
      assert.deepEqual(orgPerm, { orgRole: 'owner', canManageBilling: true, billingEnabled: true })

      const notifList = (await run(userActor, 'notifications.list', {
        includeBody: true,
      })) as { messages: Array<{ title: string; body_md?: string }> }
      assert.ok(notifList.messages.length >= 1)
      assert.ok(notifList.messages[0]!.body_md)

      const notifCount = (await run(userActor, 'notifications.count', {})) as {
        unread_count: number
      }
      assert.ok(notifCount.unread_count >= 1)

      await run(userActor, 'billing.usage.report', { window: '7d', includeLedger: true })
      const plansList = (await run(userActor, 'billing.plans.list', {})) as { plans: unknown[] }
      assert.ok(plansList.plans.length >= 1)
      await run(userActor, 'billing.subscription.plans', { scope: 'user' })
      await run(userActor, 'billing.subscription.plans', { scope: 'org' })
      const sub = (await run(userActor, 'billing.subscription.get', {})) as { initialized: boolean }
      assert.equal(sub.initialized, true)
      const orderRes = (await run(userActor, 'billing.order.get', {
        orderNo: fixture.orderNo,
      })) as { order_no: string }
      assert.equal(orderRes.order_no, fixture.orderNo)

      await run(userActor, 'sessions.model.get', { sessionId: fixture.sessionId })
      await run(userActor, 'sessions.list', {})
      await run(userActor, 'sessions.search', { q: 'PR5a', includeSnippet: true })
      await run(userActor, 'projects.list', {})
      const proj = (await run(userActor, 'projects.get', {
        projectId: fixture.projectId,
        includeInstructions: true,
      })) as { id: string; instructions: string }
      assert.equal(proj.id, fixture.projectId)
      const deletedProjs = (await run(userActor, 'projects.deleted.list', {})) as {
        projects: unknown[]
      }
      assert.ok(deletedProjs.projects.length >= 1)
      await run(userActor, 'sessions.workspace-policy.get', { sessionId: fixture.sessionId })
      const assets = (await run(userActor, 'project.assets.list', {
        projectId: fixture.projectId,
      })) as { assets: unknown[] }
      assert.equal(assets.assets.length, 1)

      const overview = (await run(adminActor, 'admin.ops.overview', {})) as {
        unavailable: string[]
      }
      assert.deepEqual(overview.unavailable, [])
      const lookup = (await run(adminActor, 'admin.users.lookup', { query: 'pr5a-user-' })) as {
        count: number
      }
      assert.equal(lookup.count, 1)
      await run(adminActor, 'admin.pools.summary', {})
      await run(adminActor, 'admin.models.list', {})
      const settings = (await run(adminActor, 'admin.settings.list', {})) as { count: number }
      assert.ok(settings.count >= 1)

      const profile = (await run(userActor, 'account.profile.get', {})) as {
        id: string
        org: { id: string } | null
      }
      assert.equal(profile.id, fixture.userId)
      assert.equal(profile.org?.id, fixture.orgId)
      const keys = (await run(userActor, 'devapi.keys.list', {})) as { keys: unknown[] }
      assert.equal(keys.keys.length, 1)

      await run(userActor, 'agents.list', {})
      await run(userActor, 'skills.installed.list', {})

      const prefs = (await run(userActor, 'preferences.read', { keys: ['theme'] })) as {
        prefs: { theme: string }
      }
      assert.equal(prefs.prefs.theme, 'dark')

      const mcpList = (await run(userActor, 'mcp.remote.list', { includeTools: true })) as {
        servers: Array<{ slug: string; tools: unknown[] }>
      }
      assert.equal(mcpList.servers.length, 1)
      assert.equal(mcpList.servers[0]!.slug, 'pr5a-mcp')
      assert.equal(mcpList.servers[0]!.tools.length, 1)

      // Deduplicate billing.subscription.plans (called for user & org)
      const uniqueOps = [...new Set(executedOps)].sort()
      assert.equal(
        uniqueOps.length,
        27,
        `expected 27 distinct PG-backed reads, got ${uniqueOps.length}`,
      )
      assert.equal(extraPoolConnectCalls, 0, 'zero extra pool.connect() allowed')
      assert.equal(extraPoolQueryCalls, 0, 'zero extra pool.query() allowed')

      await txClient.query('COMMIT')
    } finally {
      await txClient.query('ROLLBACK').catch(() => {})
      txClient.release()
      await closePool()
      setPoolOverride(createPool({ connectionString: db.url, max: 2 }))
    }
  })
})
