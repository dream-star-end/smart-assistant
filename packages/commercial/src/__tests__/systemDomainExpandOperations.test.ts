import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { SystemActionStore, type ChatProject, type ProjectAsset } from '@openclaude/storage'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import type { QueryRunner } from '../db/queries.js'
import {
  SystemOperationRegistry,
  SystemOperationRejected,
  type SystemActor,
  type SystemOperation,
} from '../system-assistant/operations.js'
import { wrapLegacyWriteOperations } from '../system-assistant/legacyWriteAdapter.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { accountAndDevApiOperations } from '../system-assistant/accountAndDevApiOperations.js'
import { adminOperations } from '../system-assistant/adminOperations.js'
import { feedbackOperations } from '../system-assistant/feedbackOperations.js'
import { marketplaceReadOperations } from '../system-assistant/marketplaceReadOperations.js'
import { notificationOperations } from '../system-assistant/notificationOperations.js'
import {
  orgReadOperations,
  type OrgMultiActiveAlertEvent,
  type SystemActorWithAdmission,
} from '../system-assistant/orgReadOperations.js'
import { pluginOperations } from '../system-assistant/pluginOperations.js'
import { projectWriteOperations } from '../system-assistant/projectWriteOperations.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { sessionMetadataOperations } from '../system-assistant/sessionMetadataOperations.js'
import { sessionWriteOperations } from '../system-assistant/sessionWriteOperations.js'
import {
  stateReadOperations,
  type SystemSessionReadBackend,
} from '../system-assistant/stateReadOperations.js'

const VALID_REFRESH_CATEGORIES = new Set([
  'preferences',
  'notifications',
  'session_metadata',
  'session_list',
  'projects',
  'project_assets',
  'plugins',
  'devapi',
  'org',
  'skills',
  'admin',
])

const actor: SystemActor = {
  userId: '765',
  role: 'user',
  sessionId: 'sess-expand-0001',
  agentId: 'main',
}
const adminActor: SystemActor = {
  userId: '765',
  role: 'admin',
  sessionId: 'sess-expand-0001',
  agentId: 'main',
}
const principal: BrowserConfirmationPrincipal = {
  id: '765',
  role: 'user',
  accessJti: 'jti-expand-1',
  accessExpiresAt: 9_999_999_999,
  refreshFamilyId: randomUUID(),
  refreshSessionId: '92',
}

function makeService(t: import('node:test').TestContext, ops: SystemOperation[]) {
  const ledger = new SystemActionStore({
    dbPath: join(mkdtempSync(join(tmpdir(), 'oc-sys-expand-')), 'ledger.sqlite'),
    key: randomBytes(32),
  })
  t.after(() => ledger.close())
  const registry = new SystemOperationRegistry(wrapLegacyWriteOperations(ops))
  const service = new SystemActionsService(ledger, registry, randomUUID())
  return { ledger, registry, service }
}

async function prepareAndConfirm(
  service: SystemActionsService,
  a: SystemActor,
  p: BrowserConfirmationPrincipal,
  operationId: string,
  args: unknown,
) {
  const prepared = await service.prepare(a, operationId, args, randomUUID())
  const detail = await service.detail(a.userId, prepared.id)
  const deviceId = randomUUID()
  const { nonce } = await service.challenge(p, prepared.id, deviceId, detail.previewHash)
  const proof = { deviceId, previewHash: detail.previewHash, nonce }
  const confirmed = await service.confirm(p, prepared.id, proof)
  assert.ok('state' in confirmed)
  return { prepared, detail, confirmed, proof }
}

function makeReadOnlyPool(
  handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number },
) {
  const sqlLog: string[] = []
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      sqlLog.push(sql)
      if (sql === 'BEGIN READ ONLY' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 }
      }
      const res = handler(sql, params)
      return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length }
    },
    release: () => {},
  } as unknown as PoolClient
  const pool: Pick<Pool, 'connect'> = {
    connect: async () => client,
  }
  return { pool, sqlLog }
}

test('all write operations in owned domain modules declare valid uiRefresh metadata', () => {
  const dummyRunner: QueryRunner = {
    query: async () => ({ rows: [], rowCount: 0 }) as never,
  }
  const noopAuth = async () => {}
  const fakeFlowHub = {
    poolView: () => ({ managed: true, worker: 'ok', allUsers: false, members: [] }),
  } as never
  const fakeReverify = {
    getPolicy: async () => ({ authorizedProfiles: {}, allowedCanonicalModels: {}, maxCreditsPerRun: 0, maxPaidTurnsPerRun: 0 }),
    getJobStatus: async () => null,
    startReverify: async () => ({ jobId: '1' }),
  } as never

  const allOps: SystemOperation[] = [
    ...notificationOperations({ authorize: noopAuth }),
    ...pluginOperations({ authorize: noopAuth }),
    ...sessionMetadataOperations({ authorize: noopAuth, pgSessionsReady: true }),
    ...sessionWriteOperations({ authorize: noopAuth, pgSessionsReady: true, runner: dummyRunner }),
    ...projectWriteOperations({ authorize: noopAuth, pgSessionsReady: true, runner: dummyRunner }),
    ...feedbackOperations({ authorize: noopAuth }),
    ...remoteMcpOperations({ authorize: noopAuth, runner: dummyRunner }),
    ...accountAndDevApiOperations({ authorize: noopAuth, runner: dummyRunner, isSelfhost: true }),
    ...adminOperations({
      authorize: noopAuth,
      runner: dummyRunner,
      flow: () => fakeFlowHub,
      remoteDriverV4: () => fakeReverify,
    }),
  ]

  const writes = allOps.filter(op => op.effect === 'write')
  assert.ok(writes.length >= 25, `expected >=25 write ops, got ${writes.length}`)
  for (const op of writes) {
    const uiRefresh = (op as SystemOperation & { uiRefresh?: readonly string[] }).uiRefresh
    assert.ok(Array.isArray(uiRefresh), `${op.id} must declare uiRefresh array`)
    for (const cat of uiRefresh!) {
      assert.ok(VALID_REFRESH_CATEGORIES.has(cat), `${op.id} has invalid uiRefresh category: ${cat}`)
    }
  }
})

test('org read operations enforce BEGIN READ ONLY, role/directory permissions, orgScopeCap narrowing, and zero secret/email leakage', async () => {
  const alerts: OrgMultiActiveAlertEvent[] = []
  let membershipRows: Array<{
    org_id: string
    org_role: string
    billing_delegate: boolean
    billing_enabled: boolean
  }> = [{ org_id: '10', org_role: 'admin', billing_delegate: false, billing_enabled: true }]
  let allowMemberDirectory = false

  const { pool, sqlLog } = makeReadOnlyPool((sql, params) => {
    if (sql.includes('FROM users u') && sql.includes('JOIN org_memberships om')) {
      return { rows: membershipRows }
    }
    if (sql.includes('SELECT allow_member_directory FROM orgs')) {
      return { rows: [{ allow_member_directory: allowMemberDirectory }] }
    }
    if (sql.includes('FROM org_memberships m') && sql.includes('JOIN users u')) {
      return {
        rows: [
          {
            user_id: '1',
            display_name: 'Owner Alice',
            email: 'alice.secret@corp.example',
            org_role: 'owner',
            status: 'active',
            joined_at: new Date('2026-01-01T00:00:00Z'),
          },
          {
            user_id: '2',
            display_name: 'Member Bob',
            email: 'bob.private@corp.example',
            org_role: 'member',
            status: 'suspended',
            joined_at: new Date('2026-01-02T00:00:00Z'),
          },
        ],
      }
    }
    if (sql.includes('FROM org_invitations i')) {
      assert.equal(sql.includes('token_hash'), false, 'must never select token_hash')
      return {
        rows: [
          {
            id: '501',
            email: 'invitee@corp.example',
            org_role: 'member',
            team_id: '7',
            team_name: 'Research',
            invited_by: '1',
            expires_at: new Date('2099-01-01T00:00:00Z'),
            accepted_at: null,
            revoked_at: null,
            created_at: new Date('2026-12-01T00:00:00Z'),
          },
          {
            id: '502',
            email: 'expired@corp.example',
            org_role: 'member',
            team_id: null,
            team_name: null,
            invited_by: '1',
            expires_at: new Date('2020-01-01T00:00:00Z'),
            accepted_at: null,
            revoked_at: null,
            created_at: new Date('2020-01-01T00:00:00Z'),
          },
        ],
      }
    }
    throw new Error(`Unexpected SQL: ${sql} ${JSON.stringify(params)}`)
  })

  const teamCalls: Array<{ orgId: string; onlyViewerTeams: boolean }> = []
  const registry = new SystemOperationRegistry(
    orgReadOperations({
      authorize: async () => {},
      pool,
      onMultiActiveOrgsAlert: ev => alerts.push(ev),
      now: () => Date.parse('2026-12-30T00:00:00Z'),
      readOrgSummary: async orgId => ({
        id: orgId,
        name: 'Acme Lab',
        status: 'active',
        credits: '9999999', // must NOT be leaked in org.summary.get
        max_members: 25,
        created_by: '1',
        created_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-12-01T00:00:00Z'),
        slug: 'acme-lab',
        description: 'Research org',
        avatar_color: 'ocean',
        default_member_monthly_budget: null,
        default_billing_enabled: true,
        allowed_email_domains: ['corp.example'],
        allow_member_directory: allowMemberDirectory,
        low_balance_threshold: '100',
        member_count: 8,
        team_count: 2,
        my_membership: {
          org_role: 'admin',
          billing_enabled: true,
          billing_delegate: false,
          monthly_org_budget: null,
          month_org_spent: '0',
          joined_at: '2026-01-01T00:00:00Z',
          teams: [{ id: '7', name: 'Research', slug: 'research', color: 'ocean', team_role: 'lead' }],
        },
      }),
      readOrgTeams: async (orgId, opts) => {
        teamCalls.push({ orgId, onlyViewerTeams: opts.onlyViewerTeams })
        return [
          {
            id: '7',
            name: 'Research',
            slug: 'research',
            description: 'Core R&D',
            color: 'ocean',
            monthly_budget: '50000',
            month_org_spent: '12345',
            member_count: 4,
            leads: [{ user_id: '1', display_name: 'Alice', email: 'alice.secret@corp.example' }],
            members: [],
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
        ]
      },
    }),
  )

  // 1) org.summary.get
  const summary = (await registry.read(actor, 'org.summary.get', {})) as Record<string, unknown>
  assert.equal(summary.myRole, 'admin')
  assert.equal((summary.org as Record<string, unknown>).seatsRemaining, 17)
  assert.equal('credits' in (summary.org as Record<string, unknown>), false)
  assert.ok(sqlLog.includes('BEGIN READ ONLY'))

  // 2) org.members.list (admin sees masked emails only, limit <= 100 enforced)
  const members = (await registry.read(actor, 'org.members.list', {
    status: 'all',
    limit: 50,
  })) as { members: Array<Record<string, unknown>> }
  assert.equal(members.members.length, 2)
  assert.equal(members.members[0]?.emailMasked, 'a***@corp.example')
  assert.equal(JSON.stringify(members).includes('alice.secret@corp.example'), false)
  await assert.rejects(
    registry.read(actor, 'org.members.list', { limit: 101 }),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )

  // 3) org.teams.list (admin sees all teams, masked lead email, no financial spend)
  const teams = (await registry.read(actor, 'org.teams.list', {})) as {
    teams: Array<Record<string, unknown>>
  }
  assert.equal(teams.teams.length, 1)
  assert.equal('month_org_spent' in teams.teams[0]!, false)
  assert.equal(
    ((teams.teams[0]?.leads as Array<Record<string, unknown>>)[0]!).emailMasked,
    'a***@corp.example',
  )
  assert.equal(teamCalls.at(-1)?.onlyViewerTeams, false)

  // 4) org.invitations.list (admin sees pending only by default, zero token fields)
  const pendingInv = (await registry.read(actor, 'org.invitations.list', {})) as {
    invitations: Array<Record<string, unknown>>
  }
  assert.equal(pendingInv.invitations.length, 1)
  assert.equal(pendingInv.invitations[0]?.id, '501')
  assert.equal(pendingInv.invitations[0]?.emailMasked, 'i***@corp.example')
  assert.equal('token' in pendingInv.invitations[0]!, false)
  assert.equal('rawToken' in pendingInv.invitations[0]!, false)
  assert.equal('tokenHash' in pendingInv.invitations[0]!, false)

  // 5) orgScopeCap narrowing blocks admin-only org.invitations.list
  const cappedActor: SystemActorWithAdmission = {
    ...actor,
    orgScopeCap: { orgId: '10', orgRoleCap: 'member', canManageBillingCap: false },
  }
  await assert.rejects(
    registry.read(cappedActor, 'org.invitations.list', {}),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )

  // 6) Plain member permissions: denied directory when disabled, onlyViewerTeams=true on teams, denied invitations
  membershipRows = [{ org_id: '10', org_role: 'member', billing_delegate: false, billing_enabled: true }]
  allowMemberDirectory = false
  await assert.rejects(
    registry.read(actor, 'org.members.list', {}),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    registry.read(actor, 'org.invitations.list', {}),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await registry.read(actor, 'org.teams.list', {})
  assert.equal(teamCalls.at(-1)?.onlyViewerTeams, true)

  // When directory enabled, member can list active members but still cannot query suspended
  allowMemberDirectory = true
  const dirMembers = (await registry.read(actor, 'org.members.list', {})) as {
    members: unknown[]
  }
  assert.ok(dirMembers.members.length > 0)
  await assert.rejects(
    registry.read(actor, 'org.members.list', { status: 'suspended' }),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )

  // 7) Multi-active-org fail-closed + P0 alert
  membershipRows = [
    { org_id: '10', org_role: 'owner', billing_delegate: true, billing_enabled: true },
    { org_id: '11', org_role: 'member', billing_delegate: false, billing_enabled: true },
  ]
  await assert.rejects(
    registry.read(actor, 'org.summary.get', {}),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  assert.equal(alerts.length, 1)
})

test('devapi.usage.get and devapi.keys.update enforce ACL, CAS, validation, and zero secret exposure', async t => {
  let keyVersion = '11'
  const updateCalls: Array<{ uid: bigint; keyId: bigint; patch: unknown }> = []
  const fakeRunner: QueryRunner = {
    async query(sql) {
      if (sql.includes('FOR UPDATE')) {
        return { rows: [{ version: keyVersion }], rowCount: 1 } as never
      }
      return { rows: [], rowCount: 1 } as never
    },
  }

  // Commercial gate: non-admin user forbidden
  const commercialReg = new SystemOperationRegistry(
    accountAndDevApiOperations({
      authorize: async () => {},
      isSelfhost: false,
      env: {},
      readApiKeyUsage: async () => {
        throw new Error('must not run for unauthorized user')
      },
    }),
  )
  await assert.rejects(
    commercialReg.read(actor, 'devapi.usage.get', {}),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    commercialReg.prepare(actor, 'devapi.keys.update', { keyId: '101', patch: { label: 'New' } }),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )

  // Selfhost: normal user allowed
  const { registry, service } = makeService(
    t,
    accountAndDevApiOperations({
      authorize: async () => {},
      isSelfhost: true,
      env: {},
      readApiKeyUsage: async (_uid, window, keyId) => ({
        window,
        key_id: keyId,
        summary: {
          requests: '12',
          input_tokens: '1000',
          output_tokens: '500',
          cache_read_tokens: '0',
          cache_write_tokens: '0',
          credits: '45',
        },
        trend: [{ bucket: '2026-12-30', requests: '12', credits: '45' }],
        by_key: [
          {
            api_key_id: '101',
            label: 'CLI Key',
            key_prefix: 'abc12345',
            revoked: false,
            disabled: false,
            requests: '12',
            credits: '45',
            input_tokens: '1000',
            output_tokens: '500',
            last_used_at: '2026-12-30T00:00:00Z',
          },
        ],
        by_model: [
          {
            model: 'gpt-6.3-astra',
            requests: '12',
            credits: '45',
            input_tokens: '1000',
            output_tokens: '500',
            cache_read_tokens: '0',
            cache_write_tokens: '0',
          },
        ],
        recent: [],
      }),
      readApiKeyForUpdate: async (_uid, id) =>
        id === '101'
          ? {
              id: '101',
              label: 'CLI Key',
              keyPrefix: 'abc12345',
              createdAt: '2026-01-01T00:00:00Z',
              lastUsedAt: null,
              disabledAt: null,
              creditLimit: '5000',
              expiresAt: null,
              allowedModels: null,
              rpmLimit: 60,
              version: keyVersion,
            }
          : null,
      updateApiKeyInTx: async (_runner, uid, keyId, patch) => {
        updateCalls.push({ uid, keyId, patch })
        return {
          id: keyId,
          label: patch.label ?? 'CLI Key',
          keyPrefix: 'abc12345',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          lastUsedAt: null,
          disabledAt: patch.disabled ? new Date() : null,
          creditLimit: patch.creditLimit ?? null,
          spentCredits: 0n,
          expiresAt: patch.expiresAt ?? null,
          allowedModels: patch.allowedModels ?? null,
          rpmLimit: patch.rpmLimit ?? null,
        }
      },
      effect: async (_a, _e, work) => work(fakeRunner),
    }),
  )

  const usage = (await registry.read(actor, 'devapi.usage.get', {
    window: '30d',
    keyId: '101',
  })) as { window: string; summary: { requests: string }; by_key: Array<Record<string, unknown>> }
  assert.equal(usage.window, '30d')
  assert.equal(usage.summary.requests, '12')
  assert.equal('keyHash' in usage.by_key[0]!, false)

  // Validation rejects empty patch, bad rpm_limit, and applyDirect
  await assert.rejects(
    service.prepare(actor, 'devapi.keys.update', { keyId: '101', patch: {} }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    service.prepare(
      actor,
      'devapi.keys.update',
      { keyId: '101', patch: { rpm_limit: 99_999 } },
      randomUUID(),
    ),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    service.prepare(actor, 'devapi.keys.update', { keyId: '999', patch: { label: 'Other' } }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'NOT_FOUND',
  )
  await assert.rejects(
    service.applyDirect(
      actor,
      'devapi.keys.update',
      { keyId: '101', patch: { disabled: true } },
      randomUUID(),
    ),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )

  // Valid prepare -> confirm succeeds
  const flow = await prepareAndConfirm(service, actor, principal, 'devapi.keys.update', {
    keyId: '101',
    patch: {
      label: 'Prod Bot',
      disabled: true,
      credit_limit: '10000',
      allowed_models: ['gpt-6.3-astra', 'gpt-6.3-astra'],
      rpm_limit: 120,
    },
  })
  assert.equal(flow.detail.preview?.riskTier, 'medium')
  assert.equal(flow.detail.preview?.destructive, false)
  assert.equal(flow.confirmed.state, 'succeeded')
  assert.equal(flow.confirmed.result?.effectReference, 'devapi-key:101')
  assert.equal(updateCalls.length, 1)
  assert.deepEqual(updateCalls[0]?.patch, {
    label: 'Prod Bot',
    disabled: true,
    creditLimit: 10000n,
    allowedModels: ['gpt-6.3-astra'],
    rpmLimit: 120,
  })

  // CAS version drift rejects with CONFLICT
  const preparedStale = await service.prepare(
    actor,
    'devapi.keys.update',
    { keyId: '101', patch: { disabled: false } },
    randomUUID(),
  )
  const staleDetail = await service.detail(actor.userId, preparedStale.id)
  keyVersion = '12'
  const dev = randomUUID()
  const { nonce } = await service.challenge(principal, preparedStale.id, dev, staleDetail.previewHash)
  const staleConfirm = await service.confirm(principal, preparedStale.id, {
    deviceId: dev,
    previewHash: staleDetail.previewHash,
    nonce,
  })
  assert.ok('state' in staleConfirm)
  assert.equal(staleConfirm.state, 'failed')
  assert.equal(staleConfirm.result?.code, 'CONFLICT')
  assert.equal(updateCalls.length, 1)
})

test('projects.update supports sortOrder & lifelong boardProjectId, and project.assets update/delete/search work safely', async t => {
  const boardUuid = '11111111-2222-3333-4444-555555555555'
  const sqlLog: Array<{ sql: string; params?: readonly unknown[] }> = []
  let assetVersion = '4'
  let assetSource: 'upload' | 'output' = 'upload'
  let assetPath: string | null = null
  let targetAssetCount = 2

  const fakeRunner: QueryRunner = {
    async query(sql, params) {
      sqlLog.push({ sql, params })
      if (sql.includes('FROM project_assets WHERE id = $1') && sql.includes('FOR UPDATE')) {
        return {
          rows: [
            {
              project_id: 'proj-12345678',
              source: assetSource,
              container_path: assetPath,
              version: assetVersion,
            },
          ],
          rowCount: 1,
        } as never
      }
      if (sql.includes('SELECT COUNT(*)::text AS n FROM project_assets')) {
        return { rows: [{ n: String(targetAssetCount) }], rowCount: 1 } as never
      }
      if (sql.includes('SELECT 1 FROM chat_projects')) {
        return { rows: [{ '?column?': 1 }], rowCount: 1 } as never
      }
      return { rows: [], rowCount: 1 } as never
    },
  }

  const { service } = makeService(
    t,
    projectWriteOperations({
      pgSessionsReady: true,
      authorize: async () => {},
      readLiveProject: async (_own, id) => {
        if (id === 'proj-bound-0001') {
          return {
            id,
            name: 'Bound Proj',
            color: null,
            instructions: null,
            pinned: false,
            archived: false,
            sortOrder: 3,
            boardProjectId: boardUuid,
            isResearchDefault: false,
            sessionCount: 1,
            version: '5',
          }
        }
        if (id === 'proj-12345678' || id === 'proj-target-02') {
          return {
            id,
            name: id === 'proj-target-02' ? 'Target Proj' : 'Main Proj',
            color: null,
            instructions: null,
            pinned: false,
            archived: false,
            sortOrder: 1,
            boardProjectId: null,
            isResearchDefault: false,
            sessionCount: 1,
            version: '5',
          }
        }
        return null
      },
      readLiveAsset: async (_own, id) =>
        id === 'asset-12345678'
          ? {
              id,
              projectId: 'proj-12345678',
              source: assetSource,
              name: 'spec.pdf',
              containerPath: assetPath,
              pinned: false,
              version: assetVersion,
            }
          : null,
      effect: async (_a, _e, work) => work(fakeRunner),
    }),
  )

  // 1) projects.update: sortOrder + boardProjectId bind
  const projBind = await service.applyDirect(
    actor,
    'projects.update',
    { projectId: 'proj-12345678', patch: { sortOrder: 10, boardProjectId: boardUuid.toUpperCase() } },
    randomUUID(),
  )
  assert.equal(projBind.state, 'succeeded')
  assert.ok(sqlLog.some(q => q.sql.includes('sort_order =') && q.sql.includes('board_project_id IS NULL OR board_project_id =')))

  // Cannot rebind already-bound project to another board UUID
  await assert.rejects(
    service.prepare(
      actor,
      'projects.update',
      {
        projectId: 'proj-bound-0001',
        patch: { boardProjectId: '99999999-2222-3333-4444-555555555555' },
      },
      randomUUID(),
    ),
    e => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
  )

  // 2) project.assets.update: medium risk, rejects applyDirect, validates target project & cap
  await assert.rejects(
    service.applyDirect(
      actor,
      'project.assets.update',
      { assetId: 'asset-12345678', patch: { name: 'renamed.pdf' } },
      randomUUID(),
    ),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  await assert.rejects(
    service.prepare(
      actor,
      'project.assets.update',
      { assetId: 'asset-12345678', patch: { projectId: 'proj-missing1' } },
      randomUUID(),
    ),
    e => e instanceof SystemOperationRejected && e.code === 'NOT_FOUND',
  )
  const assetUpdated = await prepareAndConfirm(service, actor, principal, 'project.assets.update', {
    assetId: 'asset-12345678',
    patch: { name: 'final-spec.pdf', pinned: true, projectId: 'proj-target-02' },
  })
  assert.equal(assetUpdated.detail.preview?.riskTier, 'medium')
  assert.equal(assetUpdated.confirmed.state, 'succeeded')
  assert.equal(assetUpdated.confirmed.result?.effectReference, 'project-asset:asset-12345678')
  assert.ok(sqlLog.some(q => q.sql.includes('pg_advisory_xact_lock')))

  // 3) project.assets.delete: high risk destructive, output folds all versions by container_path
  await assert.rejects(
    service.applyDirect(actor, 'project.assets.delete', { assetId: 'asset-12345678' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assetSource = 'output'
  assetPath = '/home/agent/.openclaude/generated/report.pdf'
  const assetDeleted = await prepareAndConfirm(service, actor, principal, 'project.assets.delete', {
    assetId: 'asset-12345678',
  })
  assert.equal(assetDeleted.detail.preview?.riskTier, 'high')
  assert.equal(assetDeleted.detail.preview?.destructive, true)
  assert.equal(JSON.stringify(assetDeleted.detail.preview).includes('/home/agent/.openclaude'), false)
  assert.equal(assetDeleted.confirmed.state, 'succeeded')
  assert.ok(sqlLog.some(q => q.sql.includes("source = 'output'") && q.sql.includes('container_path = $3')))

  // 4) project.assets.list with q reuses native searchChatProjectAssets / searchProjectAssets
  const searchCalls: unknown[][] = []
  const sampleProject: ChatProject = {
    id: 'proj-12345678',
    name: 'Proj',
    instructions: null,
    color: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 2,
    sessionCount: 1,
    boardProjectId: null,
    archivedAt: null,
    pinnedAt: null,
    template: null,
  }
  const sampleAsset: ProjectAsset = {
    id: 'asset-12345678',
    projectId: 'proj-12345678',
    source: 'upload',
    sessionId: null,
    name: 'Quarterly Report.pdf',
    url: '/api/media/secret',
    containerPath: '/secret/path',
    mime: 'application/pdf',
    sizeBytes: 1024,
    digest: null,
    excerpt: 'private excerpt',
    pinned: false,
    createdAt: 1,
    updatedAt: 2,
  }
  const sessions: SystemSessionReadBackend = {
    getClientSessionCollabParent: async () => null,
    getClientSessionWorkspaceMode: async () => null,
    listClientSessions: async () => ({ sessions: [], nextCursor: undefined }),
    searchClientSessions: async () => ({ results: [] }),
    listChatProjects: async () => [sampleProject],
    listDeletedChatProjects: async () => [],
    listProjectAssets: async (_uid, opts) => {
      searchCalls.push(['list', opts])
      return [sampleAsset]
    },
    searchChatProjectAssets: async (_uid, projId, opts) => {
      searchCalls.push(['searchChat', projId, opts])
      return [sampleAsset]
    },
    searchProjectAssets: async (_uid, opts) => {
      searchCalls.push(['searchAll', opts])
      return [sampleAsset]
    },
  }
  const stateReg = new SystemOperationRegistry(
    stateReadOperations({
      authorize: async () => {},
      sources: {
        sessions,
        readProject: async () => sampleProject,
        readRuntimeStatus: async () => null,
      },
    }),
  )
  const scopedSearch = (await stateReg.read(actor, 'project.assets.list', {
    projectId: 'proj-12345678',
    q: 'Quarterly',
    limit: 20,
  })) as { assets: Array<Record<string, unknown>> }
  assert.equal(scopedSearch.assets.length, 1)
  assert.equal('url' in scopedSearch.assets[0]!, false)
  assert.deepEqual(searchCalls[0], ['searchChat', 'proj-12345678', { q: 'Quarterly', limit: 20 }])

  await stateReg.read(actor, 'project.assets.list', { q: 'Quarterly', source: 'upload' })
  assert.deepEqual(searchCalls[1], ['searchAll', { q: 'Quarterly', source: 'upload', limit: 100 }])
})

test('skills.catalog.search queries public catalog only (callerOrgId=null), filters, and enforces limit<=50', async () => {
  const catalogCalls: Array<{ kind: string; callerOrgId: unknown }> = []
  const reg = new SystemOperationRegistry(
    marketplaceReadOperations({
      authorize: async () => {},
      sources: {
        marketplaceAgentsEnabled: () => true,
        marketplaceConnectorsEnabled: () => true,
        listMarketBrowseCatalog: async (kind, callerOrgId) => {
          catalogCalls.push({ kind, callerOrgId })
          return [
            {
              versionId: 'v-pdf-1',
              slug: 'pdf-tools',
              kind,
              name: 'PDF Toolkit',
              description: 'Extract tables from PDFs',
              tags: ['pdf', 'office'],
              installCount: 42,
              benchmark: null,
              category: 'office',
              useCases: [],
              featuredRank: 1,
              usage30d: 100,
              users30d: 20,
              rating: null,
              pluginType: null,
              artifactHash: 'secret-hash',
              embeddingHash: 'embed-hash',
              official: true,
            },
            {
              versionId: 'v-sql-1',
              slug: 'sql-helper',
              kind,
              name: 'SQL Helper',
              description: 'Query databases',
              tags: ['db'],
              installCount: 10,
              benchmark: null,
              category: 'dev',
              useCases: [],
              featuredRank: null,
              usage30d: 5,
              users30d: 2,
              rating: null,
              pluginType: null,
              artifactHash: 'h2',
              embeddingHash: 'e2',
              official: false,
            },
          ]
        },
      },
    }),
  )

  const res = (await reg.read(actor, 'skills.catalog.search', {
    query: 'pdf',
    kind: 'skill',
    limit: 10,
  })) as { total: number; items: Array<Record<string, unknown>> }
  assert.equal(catalogCalls[0]?.callerOrgId, null)
  assert.equal(res.total, 1)
  assert.equal(res.items[0]?.slug, 'pdf-tools')
  assert.equal('artifactHash' in res.items[0]!, false)
  assert.equal('embeddingHash' in res.items[0]!, false)

  await assert.rejects(
    reg.read(actor, 'skills.catalog.search', { limit: 51 }),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
})

test('remoteMcpOperations supports enabledOnly, clearCredentials destructive update, and blocks plaintext creds & internal URLs', async t => {
  const serverId = randomUUID()
  const sqlCalls: Array<{ sql: string; params?: readonly unknown[] }> = []
  const fakeRunner: QueryRunner = {
    async query(sql, params) {
      sqlCalls.push({ sql, params })
      return { rows: [], rowCount: 1 } as never
    },
  }
  const { registry, service } = makeService(
    t,
    remoteMcpOperations({
      authorize: async () => {},
      listServers: async () => [
        {
          id: serverId,
          name: 'Enabled MCP',
          slug: 'enabled-mcp',
          url: 'https://mcp.example.com/rpc',
          transport: 'streamable-http',
          authType: 'bearer',
          hasCredentials: true,
          headerKeys: ['Authorization'],
          queryParamKeys: [],
          enabled: true,
          tools: [],
          toolCount: 0,
          lastProbedAt: null,
          lastProbeError: null,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
        {
          id: randomUUID(),
          name: 'Disabled MCP',
          slug: 'disabled-mcp',
          url: 'https://mcp2.example.com/rpc',
          transport: 'sse',
          authType: 'none',
          hasCredentials: false,
          headerKeys: [],
          queryParamKeys: [],
          enabled: false,
          tools: [],
          toolCount: 0,
          lastProbedAt: null,
          lastProbeError: null,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      readServer: async () => ({
        id: serverId,
        name: 'Enabled MCP',
        slug: 'enabled-mcp',
        url: 'https://mcp.example.com/rpc',
        transport: 'streamable-http',
        enabled: true,
        version: '3',
      }),
      effect: async (_a, _e, work) => work(fakeRunner),
    }),
  )

  const enabledOnly = (await registry.read(actor, 'mcp.remote.list', { enabledOnly: true })) as {
    servers: Array<{ slug: string }>
  }
  assert.deepEqual(
    enabledOnly.servers.map(s => s.slug),
    ['enabled-mcp'],
  )

  // Rejects plaintext credentials & internal host URLs on update
  await assert.rejects(
    service.prepare(
      actor,
      'mcp.remote.update',
      { serverId, patch: { bearerToken: 'sk-secret' } },
      randomUUID(),
    ),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    service.prepare(
      actor,
      'mcp.remote.update',
      { serverId, patch: { url: 'https://secret.internal/mcp' } },
      randomUUID(),
    ),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )

  // Explicit clearCredentials elevates to high / destructive
  const cleared = await prepareAndConfirm(service, actor, principal, 'mcp.remote.update', {
    serverId,
    patch: { clearCredentials: true },
  })
  assert.equal(cleared.detail.preview?.destructive, true)
  assert.equal(cleared.detail.preview?.riskTier, 'high')
  assert.equal(cleared.confirmed.state, 'succeeded')
  assert.equal(sqlCalls.some(c => c.params?.[7] === true && c.params?.[6] === true), true)
})
