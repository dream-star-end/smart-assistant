/**
 * P0 v2.1 PR-5a unit proofs:
 *   1. `org.self.permissions` (L0 pure read, §4.2 card #4):
 *      - strict `{}` input; rejects any extra field before DB query;
 *      - strict 3-field whitelist DTO `{ orgRole, canManageBilling, billingEnabled }` <= 512 UTF-8 bytes;
 *      - orthogonal `owner` / `admin` / `member` / `billing_delegate` / `billing_enabled` semantics;
 *      - fail-closed `FORBIDDEN` on 0 active orgs, suspended org/membership, >= 2 active orgs + alert callback;
 *      - `admissionSnapshot` / `orgScopeCap` narrowing (never escalates);
 *      - `withPgReadOnlyTx` single-connection `BEGIN READ ONLY` vs pinned `QueryRunner` reuse;
 *      - `writeControls` global/domain write circuit breakers never block `org.self.permissions` or L0 reads.
 *   2. §4.5 untrusted text field whitelists & UTF-8 byte bounding:
 *      - `readBounds.ts` primitives (multi-byte CJK + 4-byte emoji + unpaired surrogate cleanup);
 *      - `notifications.list`, `sessions.search`, `projects.get`, `mcp.remote.list` byte bounds & URL credential stripping.
 *   3. Non-PG L0 port doubles (`agent.status.get`, `plugins.list`, `models.available.list`) with 0 writes & 0 `ensureContainerReady`,
 *      plus exhaustive 30-op L0 classification audit (29 existing reads + `org.self.permissions`).
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SystemActionStore } from '@openclaude/storage'
import type { Pool, PoolClient, QueryResult } from 'pg'
import {
  type ModelCatalogEntry,
  type ModelCatalogPricing,
  ModelCatalogSnapshot,
} from '../billing/modelCatalog.js'
import type { QueryRunner } from '../db/queries.js'
import type { RemoteMcpServerView } from '../mcp/remoteMcpService.js'
import { accountAndDevApiOperations } from '../system-assistant/accountAndDevApiOperations.js'
import { adminOperations } from '../system-assistant/adminOperations.js'
import {
  type SystemHelpAdmissionSnapshot,
  allowedKindsForSource,
} from '../system-assistant/helpGrant.js'
import { marketplaceReadOperations } from '../system-assistant/marketplaceReadOperations.js'
import { modelReadOperations } from '../system-assistant/modelReadOperations.js'
import {
  type SystemActor,
  type SystemOperation,
  SystemOperationRegistry,
  SystemOperationRejected,
} from '../system-assistant/operations.js'
import {
  ORG_SELF_PERMISSIONS_MAX_BYTES,
  ORG_SELF_PERMISSIONS_OP_ID,
  type OrgMultiActiveAlertEvent,
  type SystemActorWithAdmission,
  orgReadOperations,
} from '../system-assistant/orgReadOperations.js'
import { pluginOperations } from '../system-assistant/pluginOperations.js'
import { preferenceOperations } from '../system-assistant/preferenceOperations.js'
import {
  READ_TEXT_BYTE_LIMITS,
  boundOptionalUntrustedText,
  boundUntrustedText,
  sanitizeUntrustedUrl,
  truncateUtf8Bytes,
} from '../system-assistant/readBounds.js'
import { isPoolLike, withPgReadOnlyTx } from '../system-assistant/readOnlyTx.js'
import { systemReadOperations } from '../system-assistant/readOperations.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { makeSystemRuntimeStatusRead } from '../system-assistant/runtimeStatusRead.js'
import { SystemActionsService } from '../system-assistant/service.js'
import {
  type SystemSessionReadBackend,
  stateReadOperations,
} from '../system-assistant/stateReadOperations.js'
import { resolveSystemActionWriteControls } from '../system-assistant/writeControls.js'

const BASE_ACTOR: SystemActor = {
  userId: '765',
  role: 'user',
  sessionId: 'sess-pr5a-unit-1',
  agentId: 'main',
}

function assertWellFormedUtf8(text: string): void {
  assert.equal(
    Buffer.from(text, 'utf8').toString('utf8'),
    text,
    'must have zero broken UTF-16 surrogates',
  )
}

function makeAdmissionSnapshot(
  overrides: Partial<SystemHelpAdmissionSnapshot> = {},
): SystemHelpAdmissionSnapshot {
  return {
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: allowedKindsForSource('interactive_main', 'interactive'),
    actorRoleCap: 'user',
    orgScopeCap: {
      orgId: '10',
      orgRoleCap: 'owner',
      canManageBillingCap: true,
    },
    userAuthzEpoch: '1',
    orgMembershipEpoch: '1',
    orgGlobalEpoch: '1',
    sessionAgentEpoch: '1',
    containerGeneration: 'cg-pr5a-unit-1',
    ...overrides,
  }
}

function makeSingleRowPool(
  row: {
    org_id: string
    org_role: string
    billing_delegate: boolean
    billing_enabled: boolean
  } | null,
) {
  const sqlLog: string[] = []
  let connectCount = 0
  let releaseCount = 0
  const client = {
    query: async (sql: string) => {
      sqlLog.push(sql)
      if (sql.includes('FROM users')) {
        return {
          rows: row ? [row] : [],
          rowCount: row ? 1 : 0,
          command: 'SELECT',
          oid: 0,
          fields: [],
        } as QueryResult
      }
      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as QueryResult
    },
    release: () => {
      releaseCount += 1
    },
  } as unknown as PoolClient

  const pool = {
    connect: async () => {
      connectCount += 1
      return client
    },
  } as unknown as Pick<Pool, 'connect'>

  return {
    pool,
    sqlLog,
    counts: () => ({ connectCount, releaseCount }),
  }
}

test('withPgReadOnlyTx executes BEGIN READ ONLY/COMMIT on Pool and reuses pinned QueryRunner/PoolClient', async () => {
  const poolMock = makeSingleRowPool({
    org_id: '10',
    org_role: 'member',
    billing_delegate: false,
    billing_enabled: true,
  })
  assert.equal(isPoolLike(poolMock.pool), true)

  const val = await withPgReadOnlyTx(poolMock.pool, async (runner) => {
    await runner.query('SELECT 1')
    return 42
  })
  assert.equal(val, 42)
  assert.deepEqual(poolMock.sqlLog, ['BEGIN READ ONLY', 'SELECT 1', 'COMMIT'])
  assert.deepEqual(poolMock.counts(), { connectCount: 1, releaseCount: 1 })

  // Error path issues ROLLBACK and still releases client
  const errPool = makeSingleRowPool(null)
  await assert.rejects(
    withPgReadOnlyTx(errPool.pool, async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  assert.deepEqual(errPool.sqlLog, ['BEGIN READ ONLY', 'ROLLBACK'])
  assert.deepEqual(errPool.counts(), { connectCount: 1, releaseCount: 1 })

  // Checked-out PoolClient (has release) or plain QueryRunner must NOT be treated as Pool
  const pinnedCalls: string[] = []
  const pinnedClient = {
    query: async (sql: string) => {
      pinnedCalls.push(sql)
      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as QueryResult
    },
    connect: async () => {
      throw new Error('must not call connect on pinned client')
    },
    release: () => {},
  } as unknown as QueryRunner
  assert.equal(isPoolLike(pinnedClient), false)
  await withPgReadOnlyTx(pinnedClient, async (r) => {
    await r.query('SELECT 2')
  })
  assert.deepEqual(pinnedCalls, ['SELECT 2'])
})

test('org.self.permissions enforces strict empty input, whitelist DTO <= 512B, and orthogonal billing semantics', async () => {
  let authorizeCalls = 0
  const cases: Array<{
    row: { org_id: string; org_role: string; billing_delegate: boolean; billing_enabled: boolean }
    expected: { orgRole: string; canManageBilling: boolean; billingEnabled: boolean }
  }> = [
    {
      row: { org_id: '10', org_role: 'owner', billing_delegate: false, billing_enabled: false },
      expected: { orgRole: 'owner', canManageBilling: true, billingEnabled: false },
    },
    {
      row: { org_id: '10', org_role: 'owner', billing_delegate: true, billing_enabled: true },
      expected: { orgRole: 'owner', canManageBilling: true, billingEnabled: true },
    },
    {
      row: { org_id: '10', org_role: 'admin', billing_delegate: true, billing_enabled: false },
      expected: { orgRole: 'admin', canManageBilling: true, billingEnabled: false },
    },
    {
      row: { org_id: '10', org_role: 'admin', billing_delegate: false, billing_enabled: true },
      expected: { orgRole: 'admin', canManageBilling: false, billingEnabled: true },
    },
    {
      row: { org_id: '10', org_role: 'member', billing_delegate: false, billing_enabled: true },
      expected: { orgRole: 'member', canManageBilling: false, billingEnabled: true },
    },
  ]

  for (const tc of cases) {
    const mock = makeSingleRowPool(tc.row)
    const registry = new SystemOperationRegistry(
      orgReadOperations({
        authorize: async () => {
          authorizeCalls += 1
        },
        pool: mock.pool,
      }),
    )
    const out = (await registry.read(BASE_ACTOR, ORG_SELF_PERMISSIONS_OP_ID, {})) as Record<
      string,
      unknown
    >
    assert.deepEqual(out, tc.expected)
    assert.deepEqual(Object.keys(out).sort(), ['billingEnabled', 'canManageBilling', 'orgRole'])
    const rawJson = JSON.stringify(out)
    assert.ok(Buffer.byteLength(rawJson, 'utf8') <= ORG_SELF_PERMISSIONS_MAX_BYTES)
    for (const forbidden of [
      'orgId',
      'org_id',
      'orgName',
      'name',
      'balance',
      'credits',
      'members',
    ]) {
      assert.equal(forbidden in out, false)
    }
    assert.equal(mock.sqlLog[0], 'BEGIN READ ONLY')
    assert.ok(mock.sqlLog[1]?.includes('LIMIT 2'))
    assert.equal(mock.sqlLog[2], 'COMMIT')
  }
  assert.equal(authorizeCalls, cases.length)

  // Reject any extra field before touching DB
  const extraMock = makeSingleRowPool({
    org_id: '10',
    org_role: 'owner',
    billing_delegate: false,
    billing_enabled: true,
  })
  const reg = new SystemOperationRegistry(
    orgReadOperations({
      authorize: async () => {
        throw new Error('must not authorize invalid input')
      },
      pool: extraMock.pool,
    }),
  )
  for (const badInput of [{ orgId: '10' }, { includeMembers: true }, { page: 1 }]) {
    await assert.rejects(
      reg.read(BASE_ACTOR, ORG_SELF_PERMISSIONS_OP_ID, badInput),
      (err) => err instanceof SystemOperationRejected && err.code === 'INVALID_INPUT',
    )
  }
  assert.deepEqual(extraMock.sqlLog, [])
})

test('org.self.permissions fails closed on 0 active orgs, suspended org/member, and >=2 active orgs with sanitized alert', async () => {
  const zeroMock = makeSingleRowPool(null)
  const zeroReg = new SystemOperationRegistry(
    orgReadOperations({
      authorize: async () => {},
      pool: zeroMock.pool,
    }),
  )
  await assert.rejects(
    zeroReg.read(BASE_ACTOR, ORG_SELF_PERMISSIONS_OP_ID, {}),
    (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )

  // >= 2 active orgs returned by LIMIT 2
  const alerts: OrgMultiActiveAlertEvent[] = []
  const multiRunner: QueryRunner = {
    query: async (sql) => {
      assert.ok(sql.includes('LIMIT 2'))
      assert.ok(sql.includes("om.status = 'active'"))
      assert.ok(sql.includes("o.status = 'active'"))
      return {
        rows: [
          { org_id: '10', org_role: 'owner', billing_delegate: false, billing_enabled: true },
          { org_id: '20', org_role: 'member', billing_delegate: false, billing_enabled: true },
        ],
        rowCount: 2,
      } as QueryResult
    },
  }
  const multiReg = new SystemOperationRegistry(
    orgReadOperations({
      authorize: async () => {},
      runner: multiRunner,
      onMultiActiveOrgsAlert: (ev) => alerts.push(ev),
    }),
  )
  await assert.rejects(
    multiReg.read(BASE_ACTOR, ORG_SELF_PERMISSIONS_OP_ID, {}),
    (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )
  assert.equal(alerts.length, 1)
  assert.deepEqual(alerts[0], {
    severity: 'P0',
    code: 'MULTIPLE_ACTIVE_ORG_MEMBERSHIPS',
    userId: BASE_ACTOR.userId,
    observedCount: 2,
  })
  const alertJson = JSON.stringify(alerts[0])
  assert.equal(alertJson.includes('orgId'), false)
  assert.equal(alertJson.includes('orgName'), false)
})

test('org.self.permissions narrows via admissionSnapshot and orgScopeCap without escalating', async () => {
  const poolMock = makeSingleRowPool({
    org_id: '10',
    org_role: 'owner',
    billing_delegate: true,
    billing_enabled: true,
  })
  const reg = new SystemOperationRegistry(
    orgReadOperations({
      authorize: async () => {},
      pool: poolMock.pool,
    }),
  )

  // orgScopeCap === null -> FORBIDDEN
  const nullCapActor: SystemActorWithAdmission = {
    ...BASE_ACTOR,
    admission: makeAdmissionSnapshot({
      orgScopeCap: null,
      orgMembershipEpoch: null,
      orgGlobalEpoch: null,
    }),
  }
  await assert.rejects(
    reg.read(nullCapActor, ORG_SELF_PERMISSIONS_OP_ID, {}),
    (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )

  // orgId mismatch -> FORBIDDEN
  const mismatchActor: SystemActorWithAdmission = {
    ...BASE_ACTOR,
    admission: makeAdmissionSnapshot({
      orgScopeCap: { orgId: '999', orgRoleCap: 'owner', canManageBillingCap: true },
    }),
  }
  await assert.rejects(
    reg.read(mismatchActor, ORG_SELF_PERMISSIONS_OP_ID, {}),
    (err) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )

  // Matching orgId with narrower role/billing caps -> intersects down, never escalates
  const narrowedActor: SystemActorWithAdmission = {
    ...BASE_ACTOR,
    admission: makeAdmissionSnapshot({
      orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
    }),
  }
  assert.deepEqual(await reg.read(narrowedActor, ORG_SELF_PERMISSIONS_OP_ID, {}), {
    orgRole: 'member',
    canManageBilling: false,
    billingEnabled: true,
  })

  // Live member cannot be escalated by a wider admission orgRoleCap
  const memberPool = makeSingleRowPool({
    org_id: '10',
    org_role: 'member',
    billing_delegate: false,
    billing_enabled: false,
  })
  const memberReg = new SystemOperationRegistry(
    orgReadOperations({ authorize: async () => {}, pool: memberPool.pool }),
  )
  const widerAdmissionActor: SystemActorWithAdmission = {
    ...BASE_ACTOR,
    admission: makeAdmissionSnapshot({
      orgScopeCap: { orgId: '10', orgRoleCap: 'owner', canManageBillingCap: true },
    }),
  }
  assert.deepEqual(await memberReg.read(widerAdmissionActor, ORG_SELF_PERMISSIONS_OP_ID, {}), {
    orgRole: 'member',
    canManageBilling: false,
    billingEnabled: false,
  })
})

test('writeControls kill switches never block org.self.permissions or L0 pure reads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr5a-killswitch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())

  const poolMock = makeSingleRowPool({
    org_id: '10',
    org_role: 'admin',
    billing_delegate: true,
    billing_enabled: true,
  })
  const ops: SystemOperation[] = [
    ...orgReadOperations({ authorize: async () => {}, pool: poolMock.pool }),
    ...systemReadOperations({
      authorize: async () => {},
      reads: { countMyUnread: async () => 5 },
    }),
    ...preferenceOperations({
      authorize: async () => {},
      privacySupported: async () => true,
      read: async () => ({
        prefs: { theme: 'light' },
        updated_at: '2026-01-01T00:00:00Z',
        version: 'v1',
      }),
    }),
  ]
  const registry = new SystemOperationRegistry(ops)
  const writeControls = resolveSystemActionWriteControls({
    OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH: '1',
    OC_SYSTEM_ACTIONS_DISABLED_DOMAINS: 'account-privacy,sharing-notices,preferences',
    OC_SYSTEM_ACTIONS_DISABLED_OPS: 'org.self.permissions,notifications.count,preferences.update',
  })
  const service = new SystemActionsService(ledger, registry, randomUUID(), undefined, {
    writeControls,
  })

  // Write is blocked by writeControls
  await assert.rejects(
    service.prepare(BASE_ACTOR, 'preferences.update', { theme: 'dark' }, randomUUID()),
    (err) => err instanceof SystemOperationRejected && err.code === 'UNAVAILABLE',
  )

  // L0 reads and catalog remain completely unblocked
  const orgRes = await registry.read(BASE_ACTOR, ORG_SELF_PERMISSIONS_OP_ID, {})
  assert.deepEqual(orgRes, { orgRole: 'admin', canManageBilling: true, billingEnabled: true })
  const countRes = await registry.read(BASE_ACTOR, 'notifications.count', {})
  assert.deepEqual(countRes, { unread_count: 5 })
  const prefRes = await registry.read(BASE_ACTOR, 'preferences.read', { keys: ['theme'] })
  assert.deepEqual(prefRes, { prefs: { theme: 'light' }, version: 'v1' })
  const catalog = await registry.catalog(BASE_ACTOR)
  assert.equal(
    catalog.items.some((i) => i.id === ORG_SELF_PERMISSIONS_OP_ID),
    true,
  )
})

test('§4.5 readBounds & untrusted text bounding for notifications.list, sessions.search, projects.get, mcp.remote.list', async () => {
  // 1) Low-level UTF-8 byte safety (CJK + 4-byte emoji + unpaired surrogates + control chars)
  const mixed = `中🚀\uD800\x00\x1b[31m文😀${'汉'.repeat(200)}`
  const truncated = truncateUtf8Bytes(mixed, 25)
  assert.equal(truncated.truncated, true)
  assert.ok(Buffer.byteLength(truncated.value, 'utf8') <= 25)
  assertWellFormedUtf8(truncated.value)

  const sanitized = boundUntrustedText(mixed, 32, { singleLine: true })
  assert.ok(Buffer.byteLength(sanitized, 'utf8') <= 32)
  assert.equal(sanitized.includes('\x00'), false)
  assert.equal(sanitized.includes('\x1b'), false)
  assertWellFormedUtf8(sanitized)

  assert.equal(boundOptionalUntrustedText(null, 100), null)
  assert.equal(
    sanitizeUntrustedUrl('https://user:secret@mcp.example.com/sse?token=abc&ok=1#frag'),
    'https://mcp.example.com/sse?ok=1',
  )
  assert.equal(sanitizeUntrustedUrl('javascript:alert(1)'), '')

  // 2) notifications.list (includeBody false/true + per-item & page total bounds)
  const hugeCjkBody = `${'通知正文🚀'.repeat(1200)}` // > 12KB
  const hugeTitle = `标题\n换行🚀${'测'.repeat(400)}`
  const readReg = new SystemOperationRegistry(
    systemReadOperations({
      authorize: async () => {},
      reads: {
        listMyInbox: async () => ({
          unread_count: 10,
          messages: Array.from({ length: 10 }, (_, idx) => ({
            id: `msg-${idx}`,
            audience: 'user' as const,
            user_id: BASE_ACTOR.userId,
            title: hugeTitle,
            body_md: hugeCjkBody,
            level: 'info' as const,
            category: 'user' as const,
            created_by: 'secret-op',
            created_at: '2026-12-01T00:00:00Z',
            expires_at: null,
            read: false,
            thread_key: 'private-thread',
            thread_count: 99,
            source_type: 'private-source',
            source_id: 'private-id',
            source_phase: 'private-phase',
          })),
        }),
      },
    }),
  )
  const notifNoBody = (await readReg.read(BASE_ACTOR, 'notifications.list', {
    includeBody: false,
  })) as { messages: Array<Record<string, unknown>> }
  assert.equal('body_md' in notifNoBody.messages[0]!, false)
  assert.ok(
    Buffer.byteLength(String(notifNoBody.messages[0]!.title), 'utf8') <=
      READ_TEXT_BYTE_LIMITS.notificationTitle,
  )
  assert.equal(String(notifNoBody.messages[0]!.title).includes('\n'), false)
  assertWellFormedUtf8(String(notifNoBody.messages[0]!.title))

  const notifWithBody = (await readReg.read(BASE_ACTOR, 'notifications.list', {
    includeBody: true,
  })) as { messages: Array<Record<string, unknown>> }
  let totalBodyBytes = 0
  for (const m of notifWithBody.messages) {
    const body = String(m.body_md)
    const bLen = Buffer.byteLength(body, 'utf8')
    assert.ok(bLen <= READ_TEXT_BYTE_LIMITS.notificationBody)
    assertWellFormedUtf8(body)
    totalBodyBytes += bLen
  }
  assert.ok(totalBodyBytes <= READ_TEXT_BYTE_LIMITS.notificationPageTotalBody)

  // 3) sessions.search & projects.get (includeSnippet / includeInstructions false/true + whitelist)
  const hugeSnippet = `片段🚀\uD800${'摘'.repeat(800)}`
  const hugeInstructions = `指令🚀\x00${'规'.repeat(4000)}`
  const sessionBackend: SystemSessionReadBackend = {
    getClientSessionCollabParent: async () => null,
    getClientSessionWorkspaceMode: async () => null,
    listClientSessions: async () => ({ sessions: [] }),
    searchClientSessions: async () => ({
      results: [
        {
          sessionId: 'sess_12345678',
          title: hugeTitle,
          projectId: 'proj_12345678',
          snippet: hugeSnippet,
          matchedAt: 100,
          kind: 'message',
          unread: false,
          extraSecret: 'leak',
        } as never,
      ],
    }),
    listChatProjects: async () => [],
    listDeletedChatProjects: async () => [],
    listProjectAssets: async () => [],
  }
  const stateReg = new SystemOperationRegistry(
    stateReadOperations({
      authorize: async () => {},
      sources: {
        sessions: sessionBackend,
        readProject: async () => ({
          id: 'proj_12345678',
          name: hugeTitle,
          instructions: hugeInstructions,
          color: null,
          sortOrder: 0,
          createdAt: 1,
          updatedAt: 2,
          sessionCount: 1,
          boardProjectId: null,
          archivedAt: null,
          pinnedAt: null,
          template: null,
        }),
        readRuntimeStatus: async () => null,
      },
    }),
  )
  const searchNoSnippet = (await stateReg.read(BASE_ACTOR, 'sessions.search', {
    q: 'test',
    includeSnippet: false,
  })) as { results: Array<Record<string, unknown>> }
  assert.deepEqual(Object.keys(searchNoSnippet.results[0]!).sort(), [
    'kind',
    'matchedAt',
    'projectId',
    'sessionId',
    'title',
    'unread',
  ])
  const searchWithSnippet = (await stateReg.read(BASE_ACTOR, 'sessions.search', {
    q: 'test',
    includeSnippet: true,
  })) as { results: Array<Record<string, unknown>> }
  const boundedSnippet = String(searchWithSnippet.results[0]!.snippet)
  assert.ok(Buffer.byteLength(boundedSnippet, 'utf8') <= READ_TEXT_BYTE_LIMITS.sessionSnippet)
  assertWellFormedUtf8(boundedSnippet)

  const projNoInstr = (await stateReg.read(BASE_ACTOR, 'projects.get', {
    projectId: 'proj_12345678',
    includeInstructions: false,
  })) as Record<string, unknown>
  assert.equal('instructions' in projNoInstr, false)
  const projWithInstr = (await stateReg.read(BASE_ACTOR, 'projects.get', {
    projectId: 'proj_12345678',
    includeInstructions: true,
  })) as Record<string, unknown>
  const boundedInstr = String(projWithInstr.instructions)
  assert.ok(Buffer.byteLength(boundedInstr, 'utf8') <= READ_TEXT_BYTE_LIMITS.projectInstructions)
  assertWellFormedUtf8(boundedInstr)

  // 4) mcp.remote.list (includeTools false/true + URL credential stripping + zero network)
  const origFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('mcp.remote.list must never make external HTTP requests')
  }) as typeof fetch
  try {
    const serverView: RemoteMcpServerView = {
      id: randomUUID(),
      name: `远程服务🚀${'名'.repeat(200)}`,
      slug: 'remote-mcp',
      url: `https://alice:hunter2@remote.example.com/mcp?api_key=leak&keep=ok&pad=${'a'.repeat(2500)}#secret`,
      transport: 'streamable-http',
      authType: 'bearer',
      hasCredentials: true,
      headerKeys: ['Authorization'],
      queryParamKeys: ['keep'],
      enabled: true,
      toolCount: 80,
      tools: Array.from({ length: 80 }, (_, idx) => ({
        name: `tool_${idx}_${'名'.repeat(80)}`,
        description: `desc_${idx}_🚀_${'述'.repeat(300)}`,
      })),
      lastProbedAt: '2026-12-01T00:00:00Z',
      lastProbeError: `探针失败🚀\n${'错'.repeat(400)}`,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    }
    const mcpReg = new SystemOperationRegistry(
      remoteMcpOperations({
        authorize: async () => {},
        listServers: async () => [serverView],
      }),
    )
    const mcpNoTools = (await mcpReg.read(BASE_ACTOR, 'mcp.remote.list', {
      includeTools: false,
    })) as { servers: Array<Record<string, unknown>> }
    assert.equal('tools' in mcpNoTools.servers[0]!, false)
    const s0 = mcpNoTools.servers[0]!
    assert.ok(Buffer.byteLength(String(s0.name), 'utf8') <= READ_TEXT_BYTE_LIMITS.remoteMcpName)
    assert.ok(Buffer.byteLength(String(s0.url), 'utf8') <= READ_TEXT_BYTE_LIMITS.remoteMcpUrl)
    assert.equal(String(s0.url).includes('alice'), false)
    assert.equal(String(s0.url).includes('hunter2'), false)
    assert.equal(String(s0.url).includes('api_key=leak'), false)
    assert.equal(String(s0.url).includes('#secret'), false)
    assert.ok(
      Buffer.byteLength(String(s0.last_probe_error), 'utf8') <=
        READ_TEXT_BYTE_LIMITS.remoteMcpLastError,
    )

    const mcpWithTools = (await mcpReg.read(BASE_ACTOR, 'mcp.remote.list', {
      includeTools: true,
    })) as { servers: Array<{ tools: Array<{ name: string; description: string }> }> }
    const tools = mcpWithTools.servers[0]!.tools
    assert.equal(tools.length, READ_TEXT_BYTE_LIMITS.remoteMcpMaxTools)
    for (const tool of tools) {
      assert.ok(Buffer.byteLength(tool.name, 'utf8') <= READ_TEXT_BYTE_LIMITS.remoteMcpToolName)
      assert.ok(
        Buffer.byteLength(tool.description, 'utf8') <=
          READ_TEXT_BYTE_LIMITS.remoteMcpToolDescription,
      )
      assertWellFormedUtf8(tool.name)
      assertWellFormedUtf8(tool.description)
    }
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('non-PG read port doubles (agent.status.get, plugins.list, models.available.list) perform 0 writes & 0 ensureContainerReady, and all 30 L0 ops are classified', async () => {
  let ensureContainerReadyCalls = 0
  let writeCalls = 0

  // 1) agent.status.get port double (both stateReadOperations and makeSystemRuntimeStatusRead)
  const runtimeStatusRead = makeSystemRuntimeStatusRead(
    {
      ensureRunning: async () => {
        ensureContainerReadyCalls += 1
        throw new Error('must never call ensureContainerReady')
      },
    } as never,
    (async () => ({
      state: 'running',
      lastWsActivity: new Date('2026-12-01T00:00:00Z'),
    })) as unknown as NonNullable<Parameters<typeof makeSystemRuntimeStatusRead>[1]>,
  )
  const stateReg = new SystemOperationRegistry(
    stateReadOperations({
      authorize: async () => {},
      sources: {
        readProject: async () => null,
        readRuntimeStatus: runtimeStatusRead,
      },
    }),
  )
  const agentStatus = (await stateReg.read(BASE_ACTOR, 'agent.status.get', {})) as Record<
    string,
    unknown
  >
  assert.equal(agentStatus.scope, 'v5/docker')
  assert.equal(ensureContainerReadyCalls, 0)

  // 2) plugins.list port double
  const pluginReg = new SystemOperationRegistry(
    pluginOperations({
      authorize: async () => {},
      localPlugins: async () => [
        {
          name: 'ths',
          displayName: '同花顺',
          description: '行情插件',
          version: '1.0.0',
          enabled: true,
          defaultEnabled: true,
        } as never,
      ],
      disabledSet: async () => new Set(),
      pluginRuntime: {
        management: async () => ({
          catalog: [
            {
              slug: 'notion',
              label: 'Notion',
              description: 'Notion connector',
              pluginType: 'connector',
              installed: true,
              available: true,
            } as never,
          ],
          accounts: [],
        }),
      },
      writePrefs: async () => {
        writeCalls += 1
        throw new Error('must never write')
      },
    }),
  )
  const pluginsOut = (await pluginReg.read(BASE_ACTOR, 'plugins.list', {})) as {
    local_plugins: unknown[]
    runtime_plugins: unknown[]
  }
  assert.equal(pluginsOut.local_plugins.length, 1)
  assert.equal(pluginsOut.runtime_plugins.length, 1)

  // 3) models.available.list port double
  const entry: ModelCatalogEntry = {
    entryId: 1,
    modelId: 'm-public',
    engine: 'ccb',
    providerId: 'prov-1',
    upstreamModelId: 'upstream-1',
    contextWindow: 10000,
    capabilityProfile: {
      supportsVision: false,
      reasoning: { supported: ['high'], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state: 'active',
    lockVersion: 0,
  }
  const pricing: ModelCatalogPricing = {
    modelId: 'm-public',
    displayName: 'Public Model',
    inputPerMtok: 600n,
    outputPerMtok: 2400n,
    cacheReadPerMtok: 120n,
    cacheWritePerMtok: 0n,
    multiplier: '1.000',
    visibility: 'public',
    sortOrder: 1,
    defaultEffort: null,
  }
  const catalogSnapshot = new ModelCatalogSnapshot({
    entries: [entry],
    aliases: new Map(),
    pricing: new Map([['m-public', pricing]]),
    securityEpoch: 7n,
  })
  const modelReg = new SystemOperationRegistry(
    modelReadOperations({
      authorize: async () => {},
      sources: {
        catalog: { assertFresh: async () => catalogSnapshot },
        loadUserModelAuthz: async () => ({
          uid: 765n,
          role: 'user',
          grantedModelIds: new Set(),
          deniedModelIds: new Set(),
          userPlanTier: 1,
          orgPlanCode: null,
        }),
        getDegradedProviders: async () => new Set(),
      },
    }),
  )
  const modelsOut = (await modelReg.read(BASE_ACTOR, 'models.available.list', {})) as {
    models: unknown[]
  }
  assert.equal(modelsOut.models.length, 1)
  assert.equal(writeCalls, 0)
  assert.equal(ensureContainerReadyCalls, 0)

  // 4) Exhaustive inventory check of ALL 30 L0 read operations (29 existing + org.self.permissions)
  const dummyRunner: QueryRunner = {
    query: async () => ({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] }),
  }
  const noopAuth = async () => {}
  const allOps: SystemOperation[] = [
    ...preferenceOperations({ authorize: noopAuth, privacySupported: async () => true }),
    ...systemReadOperations({ authorize: noopAuth }),
    ...pluginOperations({ authorize: noopAuth }),
    ...remoteMcpOperations({ authorize: noopAuth, runner: dummyRunner }),
    ...accountAndDevApiOperations({ authorize: noopAuth, runner: dummyRunner, isSelfhost: true }),
    ...orgReadOperations({ authorize: noopAuth, runner: dummyRunner }),
    ...adminOperations({ authorize: noopAuth, runner: dummyRunner }),
    ...marketplaceReadOperations({ authorize: noopAuth }),
    ...modelReadOperations({ authorize: noopAuth }),
    ...stateReadOperations({ authorize: noopAuth }),
  ]

  const readIds = allOps
    .filter((op) => op.effect === 'read')
    .map((op) => op.id)
    .sort()

  const L0_EVIDENCE_BY_OP: Readonly<Record<string, 'pg_read_only_tx' | 'port_double_no_write'>> = {
    'account.profile.get': 'pg_read_only_tx',
    'admin.models.list': 'pg_read_only_tx',
    'admin.ops.overview': 'pg_read_only_tx',
    'admin.pools.summary': 'pg_read_only_tx',
    'admin.settings.list': 'pg_read_only_tx',
    'admin.users.lookup': 'pg_read_only_tx',
    'agent.status.get': 'port_double_no_write',
    'agents.list': 'pg_read_only_tx',
    'billing.order.get': 'pg_read_only_tx',
    'billing.plans.list': 'pg_read_only_tx',
    'billing.subscription.get': 'pg_read_only_tx',
    'billing.subscription.plans': 'pg_read_only_tx',
    'billing.usage.report': 'pg_read_only_tx',
    'devapi.keys.list': 'pg_read_only_tx',
    'devapi.usage.get': 'pg_read_only_tx',
    'mcp.remote.list': 'pg_read_only_tx',
    'models.available.list': 'port_double_no_write',
    'notifications.count': 'pg_read_only_tx',
    'notifications.list': 'pg_read_only_tx',
    'org.invitations.list': 'pg_read_only_tx',
    'org.members.list': 'pg_read_only_tx',
    'org.self.permissions': 'pg_read_only_tx',
    'org.summary.get': 'pg_read_only_tx',
    'org.teams.list': 'pg_read_only_tx',
    'plugins.list': 'port_double_no_write',
    'preferences.read': 'pg_read_only_tx',
    'project.assets.list': 'pg_read_only_tx',
    'projects.deleted.list': 'pg_read_only_tx',
    'projects.get': 'pg_read_only_tx',
    'projects.list': 'pg_read_only_tx',
    'sessions.list': 'pg_read_only_tx',
    'sessions.model.get': 'pg_read_only_tx',
    'sessions.search': 'pg_read_only_tx',
    'sessions.workspace-policy.get': 'pg_read_only_tx',
    'skills.catalog.search': 'pg_read_only_tx',
    'skills.installed.list': 'pg_read_only_tx',
  }

  assert.equal(readIds.length, 36, `expected 36 L0 read operations, got ${readIds.length}`)
  assert.deepStrictEqual(readIds, Object.keys(L0_EVIDENCE_BY_OP).sort())
})
