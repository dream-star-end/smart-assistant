import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { SystemActionStore } from '../../../storage/src/systemActions.js'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { hashSecret } from '../auth/containerIdentity.js'
import { signAccess } from '../auth/jwt.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import type { QueryRunner } from '../db/queries.js'
import { makeMarketplaceAgentHandler } from '../http/internalMarketplaceAgent.js'
import { makeMarketplaceSyncHandler } from '../http/internalMarketplaceSync.js'
import { HttpError } from '../http/util.js'
import { handleMarketplaceInstall, handleMarketplaceMyAgents } from '../marketplace/marketplaceRoutes.js'
import { isActiveAdminUser, listMarketBrowseCatalog, platformPresetAgentSlugs } from '../marketplace/platformPresets.js'
import { PLATFORM_ADMIN_AGENT_SLUGS } from '../marketplace/seedPlatformAgents.js'
import { ADMIN_ADJUST_MAX_CENTS, adminOperations } from '../system-assistant/adminOperations.js'
import { makeAuthorizeSystemActor } from '../system-assistant/assemble.js'
import { marketplaceReadOperations } from '../system-assistant/marketplaceReadOperations.js'
import { SystemOperationRegistry, SystemOperationRejected, type SystemActor, type SystemOperation } from '../system-assistant/operations.js'
import { withPgActionReceipt } from '../system-assistant/pgReceipts.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { loadAgentModelResolverForUser } from '../ws/agentModelAuthority.js'

const ALL_ADMIN_READ_OPS = [
  ['admin.ops.overview', {}],
  ['admin.users.lookup', { query: 'alice' }],
  ['admin.pools.summary', {}],
  ['admin.models.list', {}],
  ['admin.settings.list', {}],
] as const

const ALL_ADMIN_WRITE_OPS = [
  ['admin.alerts.ack', { ruleId: 'pool.low_capacity' }],
  ['admin.pools.reset-cooldown', { accountId: '12' }],
  ['admin.users.adjust-credits', { userId: '202', deltaCents: 500, memo: '测试补偿' }],
  ['admin.settings.update', { key: 'allow_registration', value: true }],
] as const

interface FakeDbState {
  users: Map<string, {
    id: string
    email: string
    display_name: string | null
    role: 'user' | 'admin'
    status: 'active' | 'banned' | 'deleting' | 'deleted'
    deleted_at: string | null
    email_verified: boolean
    credits: bigint
    password_hash: string
  }>
  alerts: Map<string, { rule_id: string; firing: boolean; acked: boolean; since: string }>
  accounts: Map<string, {
    id: string
    provider: string
    label: string
    plan: string | null
    status: 'active' | 'cooldown' | 'disabled' | 'banned'
    health_score: number
    cooldown_until: string | null
    next_probe_at: string | null
    oauth_access_enc: string
    egress_proxy: string
  }>
  models: Array<{
    model_id: string
    display_name: string
    enabled: boolean
    visibility: 'public' | 'admin' | 'hidden'
    input_per_mtok: string
    output_per_mtok: string
    multiplier: string
  }>
  settings: Map<string, { value: unknown; description: string | null; updated_at: Date; updated_by: string | null }>
  receipts: Map<string, {
    action_id: string
    user_id: string
    session_id: string
    agent_id: string
    operation_id: string
    operation_version: number
    request_hash: string
    input_hash: string
    result_json: unknown
  }>
  ledger: Array<{ id: string; user_id: string; delta: string; balance_after: string; reason: string; ref_type: string | null; ref_id: string | null; memo: string }>
  audits: Array<{ id: string; admin_id: string; action: string; target: string | null; before: unknown; after: unknown }>
}

function makeFakeDb() {
  const state: FakeDbState = {
    users: new Map([
      ['101', {
        id: '101', email: 'admin@congjian.ai', display_name: '平台超管', role: 'admin', status: 'active',
        deleted_at: null, email_verified: true, credits: 100_000n, password_hash: '$2b$12$SUPERSECRETADMINHASH',
      }],
      ['202', {
        id: '202', email: 'alice@example.com', display_name: 'Alice', role: 'user', status: 'active',
        deleted_at: null, email_verified: true, credits: 3_500n, password_hash: '$2b$12$ALICESECRETHASH',
      }],
    ]),
    alerts: new Map([
      ['pool.low_capacity', { rule_id: 'pool.low_capacity', firing: true, acked: false, since: '2026-12-09T16:00:00.000Z' }],
      ['pool.resolved_rule', { rule_id: 'pool.resolved_rule', firing: false, acked: false, since: '2026-12-09T12:00:00.000Z' }],
    ]),
    accounts: new Map([
      ['11', {
        id: '11', provider: 'claude', label: '主力池-A1', plan: 'max_20x', status: 'active', health_score: 98,
        cooldown_until: null, next_probe_at: null, oauth_access_enc: 'ENC_TOKEN_A1_DO_NOT_LEAK', egress_proxy: 'http://proxyuser:proxypass123@10.0.0.1:8080',
      }],
      ['12', {
        id: '12', provider: 'codex', label: 'Codex-B2', plan: 'pro', status: 'cooldown', health_score: 20,
        cooldown_until: '2026-12-09T18:30:00.000Z', next_probe_at: '2026-12-09T18:10:00.000Z', oauth_access_enc: 'ENC_TOKEN_B2_DO_NOT_LEAK', egress_proxy: 'http://proxyuser:proxypass456@10.0.0.2:8080',
      }],
    ]),
    models: [
      {
        model_id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', enabled: true, visibility: 'public',
        input_per_mtok: '300', output_per_mtok: '1500', multiplier: '1.000',
      },
      {
        model_id: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', enabled: true, visibility: 'admin',
        input_per_mtok: '500', output_per_mtok: '2500', multiplier: '1.000',
      },
    ],
    settings: new Map([
      ['idle_sweep_min', { value: 45, description: '容器空闲回收分钟', updated_at: new Date('2026-12-08T10:00:00Z'), updated_by: '101' }],
    ]),
    receipts: new Map(),
    ledger: [],
    audits: [],
  }

  const execQuery = async (rawSql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> => {
    const sql = rawSql.replace(/\s+/g, ' ').trim()

    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL |SAVEPOINT |RELEASE SAVEPOINT |ROLLBACK TO SAVEPOINT |SELECT pg_advisory_xact_lock|SELECT pg_notify)/i.test(sql)) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM system_action_receipts WHERE action_id=')) {
      const r = state.receipts.get(String(params[0]))
      return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }
    }
    if (sql.startsWith('INSERT INTO system_action_receipts')) {
      const [action_id, user_id, session_id, agent_id, operation_id, operation_version, request_hash, input_hash, _role, resultJson] = params
      state.receipts.set(String(action_id), {
        action_id: String(action_id), user_id: String(user_id), session_id: String(session_id), agent_id: String(agent_id),
        operation_id: String(operation_id), operation_version: Number(operation_version),
        request_hash: String(request_hash), input_hash: String(input_hash),
        result_json: JSON.parse(String(resultJson)),
      })
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO admin_audit')) {
      const id = String(state.audits.length + 1)
      state.audits.push({
        id, admin_id: String(params[0]), action: String(params[1]),
        target: params[2] === null ? null : String(params[2]),
        before: params[3] ? JSON.parse(String(params[3])) : null,
        after: params[4] ? JSON.parse(String(params[4])) : null,
      })
      return { rows: [{ id }], rowCount: 1 }
    }

    // Real-time users auth checks
    if (sql.includes('SELECT id::text AS id, role, status, deleted_at FROM users WHERE id = ANY($1::bigint[])')) {
      const ids = Array.isArray(params[0]) ? params[0].map(String) : []
      const rows = ids
        .map(id => state.users.get(id))
        .filter((u): u is NonNullable<typeof u> => Boolean(u))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0))
        .map(u => ({ id: u.id, role: u.role, status: u.status, deleted_at: u.deleted_at }))
      return { rows, rowCount: rows.length }
    }
    if (sql.includes("FROM users WHERE id = $1::bigint AND role = 'admin'") || sql.includes("FROM users WHERE id=$1::bigint AND role='admin'")) {
      const u = state.users.get(String(params[0]))
      const ok = u && u.role === 'admin' && u.status === 'active' && u.deleted_at === null
      return { rows: ok ? [{ ok: 1 }] : [], rowCount: ok ? 1 : 0 }
    }
    if (sql.includes("SELECT role FROM users WHERE id=$1::bigint AND status='active' AND deleted_at IS NULL")) {
      const u = state.users.get(String(params[0]))
      const ok = u && u.status === 'active' && u.deleted_at === null
      return { rows: ok ? [{ role: u.role }] : [], rowCount: ok ? 1 : 0 }
    }
    if (sql.includes("SELECT 1 FROM users WHERE id=$1::bigint AND status='active' AND deleted_at IS NULL")) {
      const u = state.users.get(String(params[0]))
      const ok = u && u.status === 'active' && u.deleted_at === null
      return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 }
    }

    // Overview queries
    if (sql.includes('COUNT(DISTINCT user_id)::text AS c FROM usage_records')) return { rows: [{ c: '42' }], rowCount: 1 }
    if (sql.includes('COUNT(*)::text AS c FROM users WHERE deleted_at IS NULL AND created_at >')) return { rows: [{ c: '7' }], rowCount: 1 }
    if (sql.includes('COUNT(DISTINCT user_id)::text AS c FROM orders')) return { rows: [{ c: '5' }], rowCount: 1 }
    if (sql.includes('SUM(amount_cents)')) return { rows: [{ cents: '128800', orders: '9' }], rowCount: 1 }
    if (sql.includes("COUNT(*) FILTER (WHERE status = 'success')::text AS ok FROM usage_records")) return { rows: [{ total: '1000', ok: '992' }], rowCount: 1 }
    if (sql.includes('FROM admin_alert_rule_state WHERE firing = true')) {
      const rows = [...state.alerts.values()].filter(a => a.firing)
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM claude_accounts GROUP BY status')) {
      const grouped = new Map<string, number>()
      for (const acc of state.accounts.values()) grouped.set(acc.status, (grouped.get(acc.status) ?? 0) + 1)
      const rows = [...grouped.entries()].map(([status, c]) => ({ status, c: String(c) }))
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM agent_containers WHERE runtime_kind')) return { rows: [{ c: '16' }], rowCount: 1 }
    if (sql.includes("FROM marketplace_skill_versions WHERE status = 'pending'")) return { rows: [{ c: '3' }], rowCount: 1 }

    // Users lookup & credits adjust
    if (sql.includes('FROM users u WHERE u.deleted_at IS NULL')) {
      const needle = String(params[0] ?? '').replace(/^%|%$/g, '').toLowerCase()
      const exactId = params.length >= 3 ? String(params[1]) : null
      const limit = Number(params[params.length - 1] ?? 5)
      const matched = [...state.users.values()]
        .filter(u => u.deleted_at === null && (
          (exactId !== null && u.id === exactId) ||
          u.email.toLowerCase().includes(needle) ||
          (u.display_name ?? '').toLowerCase().includes(needle)
        ))
        .slice(0, limit)
        .map(u => ({
          ...u,
          credits: u.credits.toString(),
          last_active_at: '2026-12-09T15:00:00.000Z',
          totp_secret: 'SHOULD_NEVER_BE_RETURNED',
        }))
      return { rows: matched, rowCount: matched.length }
    }
    if (sql.includes('SELECT id::text AS id, email, display_name, status, credits::text AS credits FROM users WHERE id = $1::bigint')) {
      const u = state.users.get(String(params[0]))
      if (!u || u.deleted_at !== null) return { rows: [], rowCount: 0 }
      return { rows: [{ id: u.id, email: u.email, display_name: u.display_name, status: u.status, credits: u.credits.toString() }], rowCount: 1 }
    }
    if (sql.includes('SELECT status, credits::text AS credits FROM users WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE')) {
      const u = state.users.get(String(params[0]))
      if (!u || u.deleted_at !== null) return { rows: [], rowCount: 0 }
      return { rows: [{ status: u.status, credits: u.credits.toString() }], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE users SET credits = $1 WHERE id = $2::bigint')) {
      const u = state.users.get(String(params[1]))
      assert.ok(u)
      u.credits = BigInt(String(params[0]))
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO credit_ledger')) {
      const id = String(state.ledger.length + 1)
      state.ledger.push({
        id, user_id: String(params[0]), delta: String(params[1]), balance_after: String(params[2]),
        reason: 'admin_adjust', ref_type: 'oc_system_action', ref_id: String(params[3]), memo: String(params[4]),
      })
      return { rows: [{ id }], rowCount: 1 }
    }

    // Account pools summary & reset cooldown
    if (sql.includes('FROM claude_accounts') && sql.includes('LIMIT 100')) {
      const onlyDegraded = sql.includes("status <> 'active'")
      const rows = [...state.accounts.values()].filter(a => !onlyDegraded || a.status !== 'active' || a.cooldown_until !== null)
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('FROM claude_accounts WHERE id = $1::bigint')) {
      const a = state.accounts.get(String(params[0]))
      return { rows: a ? [a] : [], rowCount: a ? 1 : 0 }
    }
    if (sql.startsWith('UPDATE claude_accounts SET status = \'active\'')) {
      const a = state.accounts.get(String(params[0]))
      assert.ok(a)
      a.status = 'active'
      a.health_score = 50
      a.cooldown_until = null
      a.next_probe_at = null
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE claude_accounts SET cooldown_until = NULL')) {
      const a = state.accounts.get(String(params[0]))
      assert.ok(a)
      a.cooldown_until = null
      return { rows: [], rowCount: 1 }
    }

    // Alert rules ack
    if (sql.includes('FROM admin_alert_rule_state WHERE rule_id = $1')) {
      const rule = state.alerts.get(String(params[0]))
      return { rows: rule ? [rule] : [], rowCount: rule ? 1 : 0 }
    }
    if (sql.startsWith('UPDATE admin_alert_rule_state SET acked = TRUE')) {
      const rule = state.alerts.get(String(params[0]))
      assert.ok(rule)
      rule.acked = true
      return { rows: [], rowCount: 1 }
    }

    // Models list
    if (sql.includes('FROM model_pricing')) {
      let rows = [...state.models]
      if (sql.includes('ILIKE')) {
        const needle = String(params[0] ?? '').replace(/^%|%$/g, '').toLowerCase()
        rows = rows.filter(m => m.model_id.toLowerCase().includes(needle) || m.display_name.toLowerCase().includes(needle))
      }
      if (sql.includes('enabled = TRUE')) rows = rows.filter(m => m.enabled)
      return { rows, rowCount: rows.length }
    }

    // System settings
    if (sql.includes('FROM system_settings WHERE key = $1')) {
      const s = state.settings.get(String(params[0]))
      if (!s) return { rows: [], rowCount: 0 }
      return { rows: [{ key: String(params[0]), value: s.value, description: s.description, updated_at: s.updated_at, updated_by: s.updated_by }], rowCount: 1 }
    }
    if (sql.includes('FROM system_settings') && !sql.includes('WHERE') && !sql.includes('INSERT')) {
      const rows = [...state.settings.entries()].map(([key, s]) => ({
        key, value: s.value, description: s.description, updated_at: s.updated_at, updated_by: s.updated_by,
      }))
      return { rows, rowCount: rows.length }
    }
    if (sql.startsWith('INSERT INTO system_settings_history')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO system_settings (')) {
      const key = String(params[0])
      const value = JSON.parse(String(params[1]))
      const description = params[2] === null || params[2] === undefined ? null : String(params[2])
      const updated_by = String(params[3])
      const updated_at = new Date('2026-12-09T17:00:00Z')
      state.settings.set(key, { value, description, updated_at, updated_by })
      return { rows: [{ value, description, updated_at, updated_by }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO config_sync_epoch')) {
      return { rows: [{ epoch: '2' }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO system_settings_history')) {
      return { rows: [], rowCount: 1 }
    }

    throw new Error(`Unhandled SQL in fake DB: ${sql}`)
  }

  const runner: QueryRunner = { query: execQuery as QueryRunner['query'] }
  const pool: Pick<Pool, 'connect'> = {
    async connect() {
      return {
        query: execQuery,
        release() {},
      } as unknown as PoolClient
    },
  }
  return { state, runner, pool }
}

const adminActor: SystemActor = { userId: '101', role: 'admin', sessionId: 'sess-admin-1', agentId: 'platform-admin-ops' }
const userActor: SystemActor = { userId: '202', role: 'user', sessionId: 'sess-user-1', agentId: 'main' }
const adminPrincipal: BrowserConfirmationPrincipal = {
  id: '101', role: 'admin', accessJti: 'jti-admin-1', accessExpiresAt: 9_999_999_999,
  refreshFamilyId: randomUUID(), refreshSessionId: '501',
}

function makeAdminService(t: import('node:test').TestContext) {
  const db = makeFakeDb()
  const authorize = makeAuthorizeSystemActor(db.runner)
  const ops: SystemOperation[] = adminOperations({
    authorize,
    runner: db.runner,
    effect: (actor, execution, work) => withPgActionReceipt(actor, execution, work, db.pool),
    afterSettingChange: () => {},
    now: () => new Date('2026-12-09T17:00:00.000Z'),
  })
  const ledger = new SystemActionStore({
    dbPath: join(mkdtempSync(join(tmpdir(), 'oc-admin-ops-')), 'ledger.sqlite'),
    key: randomBytes(32),
  })
  t.after(() => ledger.close())
  const registry = new SystemOperationRegistry(ops)
  const service = new SystemActionsService(ledger, registry, randomUUID())
  return { ...db, registry, service }
}

async function prepareAndConfirm(
  service: SystemActionsService,
  actor: SystemActor,
  principal: BrowserConfirmationPrincipal,
  operationId: string,
  args: unknown,
) {
  const prepared = await service.prepare(actor, operationId, args, randomUUID())
  const detail = await service.detail(actor.userId, prepared.id, actor.role)
  const deviceId = randomUUID()
  const { nonce } = await service.challenge(principal, prepared.id, deviceId, detail.previewHash)
  const confirmed = await service.confirm(principal, prepared.id, { deviceId, previewHash: detail.previewHash, nonce })
  assert.ok('state' in confirmed)
  return { prepared, detail, confirmed, deviceId, nonce }
}

test('ordinary role:user and demoted/inactive admins are FORBIDDEN across catalog and every admin.* read/write operation', async t => {
  const { state, registry, service } = makeAdminService(t)

  const userCatalog = await registry.catalog(userActor, '', 50)
  assert.deepEqual(userCatalog.items, [])
  const adminCatalog = await registry.catalog(adminActor, '', 50)
  assert.equal(adminCatalog.items.length, 9)

  for (const [opId, args] of ALL_ADMIN_READ_OPS) {
    await assert.rejects(
      registry.read(userActor, opId, args),
      e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
      `user read ${opId} must reject FORBIDDEN`,
    )
  }
  for (const [opId, args] of ALL_ADMIN_WRITE_OPS) {
    await assert.rejects(
      service.prepare(userActor, opId, args, randomUUID()),
      e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
      `user prepare ${opId} must reject FORBIDDEN`,
    )
    await assert.rejects(
      service.applyDirect(userActor, opId, args, randomUUID()),
      e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
      `user applyDirect ${opId} must reject FORBIDDEN`,
    )
  }

  // Real-time PostgreSQL check: if an actor token claims role:'admin' after DB demotion or ban, server rejects FORBIDDEN
  state.users.get('101')!.role = 'user'
  await assert.rejects(
    registry.read(adminActor, 'admin.ops.overview', {}),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    service.applyDirect(adminActor, 'admin.alerts.ack', { ruleId: 'pool.low_capacity' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  assert.equal(state.audits.length, 0)
  assert.equal(state.ledger.length, 0)
})

test('admin read operations return plain-Chinese summaries, dual cents/yuan fields, and zero sensitive credentials', async t => {
  const { state, runner } = makeAdminService(t)
  const authorize = makeAuthorizeSystemActor(runner)
  const registry = new SystemOperationRegistry(adminOperations({
    authorize,
    runner,
    listSettings: async () => [
      { key: 'allow_registration', value: false, description: null, updated_at: '1970-01-01T00:00:00.000Z', updated_by: null, is_default: true },
      { key: 'idle_sweep_min', value: 45, description: '容器空闲回收分钟', updated_at: '2026-12-08T10:00:00.000Z', updated_by: '101', is_default: false },
      { key: 'internal_api_secret_token', value: 'TOP_SECRET_DO_NOT_EXPOSE', description: 'secret', updated_at: '2026-12-08T10:00:00.000Z', updated_by: '101', is_default: false },
    ],
    now: () => new Date('2026-12-09T17:00:00.000Z'),
  }))

  const overview = await registry.read(adminActor, 'admin.ops.overview', {}) as Record<string, any>
  assert.match(overview.headline, /需要关注/)
  assert.deepEqual(overview.users, { active_24h: 42, new_24h: 7, paying_24h: 5 })
  assert.deepEqual(overview.revenue_7d, { paid_cents: '128800', paid_yuan: '1288.00', paid_orders: 9 })
  assert.deepEqual(overview.requests_24h, { total: 1000, success: 992, success_rate_pct: 99.2 })
  assert.equal(overview.alerts.firing_count, 1)
  assert.deepEqual(overview.account_pool, { total: 2, available: 1, cooldown: 1, disabled: 0, banned: 0 })
  assert.deepEqual(overview.containers, { active: 16 })
  assert.deepEqual(overview.marketplace, { pending_review: 3 })

  const usersRes = await registry.read(adminActor, 'admin.users.lookup', { query: 'alice', limit: 5 }) as Record<string, any>
  assert.equal(usersRes.count, 1)
  assert.deepEqual(usersRes.users[0], {
    id: '202',
    email: 'alice@example.com',
    display_name: 'Alice',
    role: 'user',
    status: 'active',
    status_label: '正常',
    email_verified: true,
    credits_cents: '3500',
    credits_yuan: '35.00',
    last_active_at: '2026-12-09T15:00:00.000Z',
  })
  assert.doesNotMatch(JSON.stringify(usersRes), /password_hash|SECRETHASH|totp_secret/i)

  const poolsRes = await registry.read(adminActor, 'admin.pools.summary', { onlyDegraded: true }) as Record<string, any>
  assert.deepEqual(poolsRes.stats, { total: 2, available: 1, cooldown: 1, disabled: 0, banned: 0 })
  assert.equal(poolsRes.accounts.length, 1)
  assert.equal(poolsRes.accounts[0].id, '12')
  assert.equal(poolsRes.accounts[0].status_label, '冷却中')
  assert.doesNotMatch(JSON.stringify(poolsRes), /ENC_TOKEN|proxypass|oauth|egress_proxy/i)

  const modelsRes = await registry.read(adminActor, 'admin.models.list', { onlyEnabled: true }) as Record<string, any>
  assert.equal(modelsRes.count, 2)
  const adminModel = modelsRes.models.find((m: any) => m.model_id === 'gpt-6.2-astra')
  assert.equal(adminModel.admin_only, true)
  assert.deepEqual(adminModel.input_price, { cents_per_mtok: '500', yuan_per_mtok: '5.00' })
  assert.deepEqual(adminModel.output_price, { cents_per_mtok: '2500', yuan_per_mtok: '25.00' })

  const settingsAll = await registry.read(adminActor, 'admin.settings.list', {}) as Record<string, any>
  assert.deepEqual(settingsAll.settings.map((s: any) => s.key), ['allow_registration', 'idle_sweep_min'])
  assert.doesNotMatch(JSON.stringify(settingsAll), /TOP_SECRET_DO_NOT_EXPOSE|internal_api_secret_token/)
  const settingsOverridden = await registry.read(adminActor, 'admin.settings.list', { onlyOverridden: true }) as Record<string, any>
  assert.deepEqual(settingsOverridden.settings.map((s: any) => s.key), ['idle_sweep_min'])
  assert.equal(settingsOverridden.settings[0].value, 45)
  assert.equal(state.audits.length, 0)
})

test('admin.alerts.ack rejects applyDirect at L2, succeeds via prepare -> confirm with PG receipt idempotency and admin_audit logging', async t => {
  const { state, service } = makeAdminService(t)

  await assert.rejects(
    service.applyDirect(adminActor, 'admin.alerts.ack', { ruleId: 'pool.low_capacity' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(state.alerts.get('pool.low_capacity')?.acked, false)
  assert.equal(state.audits.length, 0)
  assert.equal(state.receipts.size, 0)

  const reqKey = randomUUID()
  const prepared = await service.prepare(adminActor, 'admin.alerts.ack', { ruleId: 'pool.low_capacity' }, reqKey)
  const detail = await service.detail(adminActor.userId, prepared.id, adminActor.role)
  assert.equal(detail.preview?.riskTier, 'medium')
  const deviceId = randomUUID()
  const { nonce } = await service.challenge(adminPrincipal, prepared.id, deviceId, detail.previewHash)
  const acked = await service.confirm(adminPrincipal, prepared.id, { deviceId, previewHash: detail.previewHash, nonce })
  assert.equal('state' in acked && acked.state, 'succeeded')
  assert.equal(state.alerts.get('pool.low_capacity')?.acked, true)
  assert.equal(state.audits.length, 1)
  assert.equal(state.audits[0]?.action, 'alert_rule.ack')
  assert.equal(state.audits[0]?.target, 'rule:pool.low_capacity')
  assert.equal(state.receipts.size, 1)

  // Replaying prepare/confirm with same idempotencyKey/proof returns identical result without second audit row
  const replayPrep = await service.prepare(adminActor, 'admin.alerts.ack', { ruleId: 'pool.low_capacity' }, reqKey)
  assert.equal(replayPrep.id, prepared.id)
  const replayConfirm = await service.confirm(adminPrincipal, prepared.id, { deviceId, previewHash: detail.previewHash, nonce })
  assert.equal('state' in replayConfirm && replayConfirm.state, 'succeeded')
  assert.equal(state.audits.length, 1)

  // Non-firing alert rejects CONFLICT; unknown rule rejects NOT_FOUND
  await assert.rejects(
    service.prepare(adminActor, 'admin.alerts.ack', { ruleId: 'pool.resolved_rule' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
  )
  await assert.rejects(
    service.prepare(adminActor, 'admin.alerts.ack', { ruleId: 'rule.does_not_exist' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'NOT_FOUND',
  )
})

test('medium/high-risk admin writes reject applyDirect with CONFIRMATION_REQUIRED and complete prepare -> confirm idempotently', async t => {
  const { state, service } = makeAdminService(t)

  for (const [opId, args] of ALL_ADMIN_WRITE_OPS) {
    await assert.rejects(
      service.applyDirect(adminActor, opId, args, randomUUID()),
      e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
      `${opId} applyDirect must fail closed with CONFIRMATION_REQUIRED`,
    )
  }
  assert.equal(state.audits.length, 0)
  assert.equal(state.ledger.length, 0)

  // 1) Medium-risk: admin.pools.reset-cooldown
  const poolFlow = await prepareAndConfirm(service, adminActor, adminPrincipal, 'admin.pools.reset-cooldown', { accountId: '12' })
  assert.equal(poolFlow.detail.preview?.riskTier, 'medium')
  assert.ok(poolFlow.detail.preview?.before.some(f => f.label === '账号标签' && f.value === 'Codex-B2'))
  assert.ok(poolFlow.detail.preview?.after.some(f => f.value.includes('恢复调度')))
  assert.equal(poolFlow.confirmed.state, 'succeeded')
  assert.equal(state.accounts.get('12')?.status, 'active')
  assert.equal(state.accounts.get('12')?.health_score, 50)
  assert.equal(state.accounts.get('12')?.cooldown_until, null)
  assert.equal(state.audits.at(-1)?.action, 'account.reset_cooldown')

  // Duplicate confirm replays receipt without writing another audit entry
  const auditCountAfterPool = state.audits.length
  const poolReplay = await service.confirm(adminPrincipal, poolFlow.prepared.id, {
    deviceId: poolFlow.deviceId, previewHash: poolFlow.detail.previewHash, nonce: poolFlow.nonce,
  })
  assert.ok('state' in poolReplay && poolReplay.state === 'succeeded')
  assert.equal(state.audits.length, auditCountAfterPool)

  // 2) High-risk: admin.users.adjust-credits validation + overdraft block + exact-once execution
  await assert.rejects(
    service.prepare(adminActor, 'admin.users.adjust-credits', { userId: '202', deltaCents: 0, memo: '零变动' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    service.prepare(adminActor, 'admin.users.adjust-credits', { userId: '202', deltaCents: ADMIN_ADJUST_MAX_CENTS + 1, memo: '超单次上限' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    service.prepare(adminActor, 'admin.users.adjust-credits', { userId: '202', deltaCents: -5_000, memo: '余额不足扣减' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )

  const creditFlow = await prepareAndConfirm(service, adminActor, adminPrincipal, 'admin.users.adjust-credits', {
    userId: '202', deltaCents: 2_500, memo: '客服补偿：任务超时返还',
  })
  assert.equal(creditFlow.detail.preview?.riskTier, 'high')
  assert.deepEqual(creditFlow.detail.preview?.before, [
    { label: '目标用户', value: 'alice@example.com（#202）' },
    { label: '当前余额', value: '¥35.00' },
  ])
  assert.deepEqual(creditFlow.detail.preview?.after, [
    { label: '本次变动', value: '+¥25.00' },
    { label: '预计新余额', value: '¥60.00' },
    { label: '备注', value: '客服补偿：任务超时返还' },
  ])
  assert.equal(creditFlow.confirmed.state, 'succeeded')
  assert.equal(state.users.get('202')?.credits, 6_000n)
  assert.equal(state.ledger.length, 1)
  assert.equal(state.ledger[0]?.delta, '2500')
  assert.equal(state.ledger[0]?.balance_after, '6000')
  assert.equal(state.audits.at(-1)?.action, 'user.credits.adjust')

  // Duplicate confirm must never double-add credits
  await service.confirm(adminPrincipal, creditFlow.prepared.id, {
    deviceId: creditFlow.deviceId, previewHash: creditFlow.detail.previewHash, nonce: creditFlow.nonce,
  })
  assert.equal(state.users.get('202')?.credits, 6_000n)
  assert.equal(state.ledger.length, 1)

  // 3) High-risk: admin.settings.update validation + prepare -> confirm + audit
  await assert.rejects(
    service.prepare(adminActor, 'admin.settings.update', { key: 'unknown_secret_key', value: 'abc' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
  const settingFlow = await prepareAndConfirm(service, adminActor, adminPrincipal, 'admin.settings.update', {
    key: 'allow_registration', value: true,
  })
  assert.equal(settingFlow.detail.preview?.riskTier, 'high')
  assert.deepEqual(settingFlow.detail.preview?.before, [{ label: 'allow_registration', value: '关闭 (false)' }])
  assert.deepEqual(settingFlow.detail.preview?.after, [{ label: 'allow_registration', value: '开启 (true)' }])
  assert.equal(settingFlow.confirmed.state, 'succeeded')
  assert.equal(state.settings.get('allow_registration')?.value, true)
  assert.equal(state.audits.at(-1)?.action, 'system_settings.set')
  assert.equal(state.audits.at(-1)?.target, 'setting:allow_registration')
})

test('platform-admin-ops is strictly isolated from ordinary users across presets, browse catalog, marketplace install, sync, WS authority, and oc-system reads', async t => {
  assert.ok(PLATFORM_ADMIN_AGENT_SLUGS.includes('platform-admin-ops'))

  const prevChannel = process.env.OC_RUNTIME_CHANNEL
  process.env.OC_RUNTIME_CHANNEL = 'v5'
  t.after(async () => {
    if (prevChannel === undefined) Reflect.deleteProperty(process.env, 'OC_RUNTIME_CHANNEL')
    else process.env.OC_RUNTIME_CHANNEL = prevChannel
    await resetPool()
  })

  await resetPool()
  const mockPool = {
    async end() {},
    async query(rawSql: string, params: unknown[] = []) {
      const sql = rawSql.replace(/\s+/g, ' ').trim()
      if (sql.includes("FROM system_settings WHERE key = 'research_config'") || sql.includes('research_config')) {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes("FROM users WHERE id = $1::bigint AND role = 'admin'")) {
        const isAdm = String(params[0]) === '101'
        return { rows: isAdm ? [{ ok: 1 }] : [], rowCount: isAdm ? 1 : 0 }
      }
      if (sql.includes('FROM org_memberships')) {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM marketplace_skill_versions v') && sql.includes('v.id = $1')) {
        // getInstallableVersionTarget for versionId '9001' -> platform-admin-ops
        return {
          rows: [{
            slug: 'platform-admin-ops', kind: 'agent', version: '1.0.0',
            security_review_state: 'passed', functional_verify_state: 'passed', exec_revoked_at: null,
          }],
          rowCount: 1,
        }
      }
      if (sql.includes('FROM users WHERE id = $1')) {
        const uid = String(params[0])
        return { rows: [{ id: uid, status: 'active', deleted_at: null }], rowCount: 1 }
      }
      if (sql.startsWith('WITH requested AS (')) {
        const items = JSON.parse(String(params[1])) as Array<{
          target_key: string; slug: string; target_version_id: string | null; preset: boolean
        }>
        const rows = items.map(it => ({
          target_key: it.target_key,
          slug: it.slug,
          target_version_id: it.target_version_id,
          preset: it.preset,
          version_id: it.target_version_id || '8000',
          installed: true,
        }))
        return { rows, rowCount: rows.length }
      }
      if (sql.startsWith('WITH targets AS (')) {
        const items = JSON.parse(String(params[2])) as Array<{
          target_key: string; target_slug: string; preset: boolean; installed: boolean
        }>
        const rows = items.map(it => ({
          target_key: it.target_key,
          target_slug: it.target_slug,
          target_preset: it.preset,
          target_installed: it.installed,
          slug: null,
          kind: null,
          required: null,
        }))
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('FROM marketplace_skill_listings l') && sql.includes('ANY($1::text[])')) {
        // listPlatformPresetAgents(presetSlugs)
        const slugs = (Array.isArray(params[0]) ? params[0] : []) as string[]
        const rows = slugs.map((slug, idx) => ({
          slug,
          version: '1.0.0',
          version_id: String(8000 + idx),
          raw_artifact: JSON.stringify({ name: slug, displayName: slug, description: slug, model: 'auto' }),
          artifact_hash: 'a'.repeat(64),
        }))
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('FROM marketplace_skill_listings') && sql.includes('featured_rank')) {
        // listApprovedForSearch('agent') returns general preset + admin preset + public community agent
        return {
          rows: [
            {
              id: '1', slug: 'general-assistant', kind: 'agent', plugin_type: null, name: '通用专家',
              description: '通用', tags: [], artifact_hash: 'h1', embedding_hash: 'e1', benchmark: null,
              install_count: '0', category: 'daily-tools', use_cases: [], featured_rank: null,
              usage30d: '0', users30d: '0', rating_up: '0', rating_down: '0', review_source: 'platform',
            },
            {
              id: '2', slug: 'platform-admin-ops', kind: 'agent', plugin_type: null, name: '平台运维专家',
              description: '运维', tags: [], artifact_hash: 'h2', embedding_hash: 'e2', benchmark: null,
              install_count: '0', category: 'daily-tools', use_cases: [], featured_rank: null,
              usage30d: '0', users30d: '0', rating_up: '0', rating_down: '0', review_source: 'platform',
            },
            {
              id: '3', slug: 'community-helper', kind: 'agent', plugin_type: null, name: '社区助手',
              description: '社区', tags: [], artifact_hash: 'h3', embedding_hash: 'e3', benchmark: null,
              install_count: '5', category: 'daily-tools', use_cases: [], featured_rank: null,
              usage30d: '2', users30d: '2', rating_up: '1', rating_down: '0', review_source: 'human',
            },
          ],
          rowCount: 3,
        }
      }
      if (sql.includes('FROM marketplace_installs')) {
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('FROM marketplace_skill_versions') && sql.includes('capabilities')) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Pool
  setPoolOverride(mockPool)

  // 1) platformPresetAgentSlugs default vs includeAdmin + isActiveAdminUser
  assert.equal(await isActiveAdminUser(101), true)
  assert.equal(await isActiveAdminUser(202), false)
  const defaultPresets = await platformPresetAgentSlugs()
  const explicitUserPresets = await platformPresetAgentSlugs({ includeAdmin: false })
  const adminPresets = await platformPresetAgentSlugs({ includeAdmin: true })
  assert.equal(defaultPresets.includes('platform-admin-ops'), false)
  assert.equal(explicitUserPresets.includes('platform-admin-ops'), false)
  assert.equal(adminPresets.includes('platform-admin-ops'), true)

  // 2) Public marketplace browse catalog never exposes platform-admin-ops
  const browseRows = await listMarketBrowseCatalog('agent')
  assert.deepEqual(browseRows.map(r => r.slug), ['community-helper'])

  // 3) marketplaceReadOperations (oc-system agents.list & skills.installed.list)
  const marketRegistry = new SystemOperationRegistry(marketplaceReadOperations({
    authorize: async () => {},
    sources: {
      platformPresetAgentSlugs,
      listPlatformPresetAgents: async slugs => slugs.map((slug, i) => ({
        slug, version: '1.0.0', versionId: String(100 + i),
        rawManifest: JSON.stringify({ name: slug, displayName: slug, model: 'auto' }),
        artifactHash: 'b'.repeat(64),
      })),
      // Simulate stale install row for platform-admin-ops on a non-admin user: must still be stripped!
      listActiveInstalledAgents: async () => [{
        slug: 'platform-admin-ops', version: '1.0.0', versionId: '9001',
        rawManifest: JSON.stringify({ name: '平台运维专家', model: 'auto' }),
        artifactHash: 'c'.repeat(64),
      }],
      getAgentCapabilityReadinessMany: async (_uid, items) => items.map(() => ({
        installed: true, ready: true, requirements: [], needsAuthorization: [],
      })),
      listInstalled: async () => [
        {
          slug: 'platform-admin-ops', name: '平台运维专家', kind: 'agent', pluginType: null,
          version: '1.0.0', versionId: '9001', latestVersion: '1.0.0', latestVersionId: '9001',
          listingState: 'active', installedAt: '2026-12-09T00:00:00Z', agentIds: ['main'],
        } as never,
      ],
    },
  }))
  const userAgents = await marketRegistry.read(userActor, 'agents.list', {}) as { agents: Array<{ slug: string }> }
  const adminAgents = await marketRegistry.read(adminActor, 'agents.list', {}) as { agents: Array<{ slug: string }> }
  assert.equal(userAgents.agents.some(a => a.slug === 'platform-admin-ops'), false)
  assert.equal(adminAgents.agents.some(a => a.slug === 'platform-admin-ops'), true)
  const userInstalled = await marketRegistry.read(userActor, 'skills.installed.list', {}) as { installed: Array<{ slug: string }> }
  assert.deepEqual(userInstalled.installed, [])

  // 4) POST /api/marketplace/install rejects non-admin attempt to install platform-admin-ops with 403 FORBIDDEN,
  //    and GET /api/marketplace/my-agents exposes platform-admin-ops only to verified active admins
  const jwtSecret = 'unit-test-marketplace-admin-gate-secret'
  const userToken = (await signAccess({ sub: '202', role: 'user' }, jwtSecret)).token
  const adminToken = (await signAccess({ sub: '101', role: 'admin' }, jwtSecret)).token
  const installReq = Object.assign(Readable.from([Buffer.from(JSON.stringify({ versionId: '9001' }))]), {
    method: 'POST', url: '/api/marketplace/install',
    headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json' },
  }) as unknown as IncomingMessage
  await assert.rejects(
    () => handleMarketplaceInstall(installReq, {} as ServerResponse, { jwtSecret }),
    (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === 'FORBIDDEN',
  )

  const callMyAgents = async (token: string) => {
    let payload = ''
    const req = { method: 'GET', url: '/api/marketplace/my-agents', headers: { authorization: `Bearer ${token}` } } as unknown as IncomingMessage
    const res = {
      setHeader() {}, writeHead() {},
      end(chunk?: string | Buffer) { payload = chunk ? String(chunk) : '' },
    } as unknown as ServerResponse
    await handleMarketplaceMyAgents(req, res, { jwtSecret })
    return JSON.parse(payload) as { agents: Array<{ slug: string }> }
  }
  const userMyAgents = await callMyAgents(userToken)
  const adminMyAgents = await callMyAgents(adminToken)
  assert.equal(userMyAgents.agents.some(a => a.slug === 'platform-admin-ops'), false)
  assert.equal(adminMyAgents.agents.some(a => a.slug === 'platform-admin-ops'), true)

  // 5) Container internalMarketplaceSync & WS agentModelAuthority gate platform-admin-ops by live admin status
  const makeAgent = (slug: string) => ({
    slug, version: '1.0.0', versionId: '9001',
    rawManifest: JSON.stringify({ name: slug, model: 'auto' }), artifactHash: 'd'.repeat(64),
  })
  const secretHex = 'a1'.repeat(32)
  const syncFor = async (uid: number, isAdmin: boolean) => {
    let body = ''
    const handler = makeMarketplaceSyncHandler({
      identityRepo: {
        findActiveByHostAndBoundIp: async () => ({
          id: 1, user_id: uid, host_uuid: 'host-1', bound_ip: '172.30.0.10',
          secret_hash: hashSecret(secretHex),
        }),
      },
      loadIsAdmin: async () => isAdmin,
      loadPresetSlugs: platformPresetAgentSlugs,
      loadRuntimeSnapshot: async (_userId, presetSlugs) => ({
        skills: [],
        agentSets: {
          presets: presetSlugs.map(makeAgent),
          installed: [makeAgent('platform-admin-ops')],
          denied: new Set(),
        },
      }),
    })
    const req = {
      method: 'GET',
      url: '/internal/v3/marketplace/sync',
      headers: { authorization: `Bearer oc-v3.1.${secretHex}` },
    } as unknown as IncomingMessage
    const res = {
      setHeader() {}, writeHead() {},
      end(chunk?: string | Buffer) { body = chunk ? String(chunk) : '' },
    } as unknown as ServerResponse
    await handler(req, res, { hostUuid: 'host-1', boundIp: '172.30.0.10' })
    return JSON.parse(body) as { agents: Array<{ slug: string }> }
  }
  const nonAdminSync = await syncFor(202, false)
  const adminSync = await syncFor(101, true)
  assert.equal(nonAdminSync.agents.some(a => a.slug === 'platform-admin-ops'), false)
  assert.equal(adminSync.agents.some(a => a.slug === 'platform-admin-ops'), true)

  const userResolver = await loadAgentModelResolverForUser(202n, {
    env: { OC_SEED_AUTHORITY_BY_REV: '0' },
    loadIsAdmin: async () => false,
    loadPresetSlugs: platformPresetAgentSlugs,
  })
  const adminResolver = await loadAgentModelResolverForUser(101n, {
    env: { OC_SEED_AUTHORITY_BY_REV: '0' },
    loadIsAdmin: async () => true,
    loadPresetSlugs: platformPresetAgentSlugs,
  })
  assert.equal(userResolver('platform-admin-ops'), null)
  assert.equal(userResolver.isRuntimeDenied?.('platform-admin-ops'), true)
  assert.equal(userResolver.isIdentityRegistered?.('platform-admin-ops'), true)
  await assert.rejects(userResolver.authorizeExecution!('platform-admin-ops'))
  assert.notEqual(adminResolver('platform-admin-ops'), null)
  assert.equal(adminResolver.isRuntimeDenied?.('platform-admin-ops'), false)
  assert.equal(adminResolver.isIdentityRegistered?.('platform-admin-ops'), true)

  // P1-1: Container marketplace (/internal/v3/marketplace/agent/*) isolates platform-admin-ops across detail/install/installed/uninstall
  let containerUid = 202
  const containerMarket = makeMarketplaceAgentHandler({
    identityRepo: {
      findActiveByHostAndBoundIp: async () => ({
        id: 1,
        user_id: containerUid,
        host_uuid: 'host-1',
        bound_ip: '172.30.0.10',
        secret_hash: hashSecret(secretHex),
      }),
    },
    loadIsAdmin: async (uid) => uid === 101,
  })
  const callContainerMarket = async (uid: number, method: string, path: string, payload?: unknown) => {
    containerUid = uid
    let status = 200
    let out = ''
    const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), 'utf8')]
    const req = Object.assign(Readable.from(chunks), {
      method,
      url: path,
      headers: {
        authorization: `Bearer oc-v3.1.${secretHex}`,
        'content-type': 'application/json',
      },
    }) as unknown as IncomingMessage
    const res = {
      get statusCode() { return status },
      set statusCode(code: number) { status = code },
      setHeader() {},
      writeHead(code: number) { status = code },
      end(chunk?: string | Buffer) { out = chunk ? String(chunk) : '' },
    } as unknown as ServerResponse
    await containerMarket(req, res, { hostUuid: 'host-1', boundIp: '172.30.0.10' })
    return { status, body: out ? JSON.parse(out) : null }
  }
  const nonAdminDetail = await callContainerMarket(202, 'GET', '/internal/v3/marketplace/agent/detail?slug=platform-admin-ops')
  assert.equal(nonAdminDetail.status, 404)
  const nonAdminInstall = await callContainerMarket(202, 'POST', '/internal/v3/marketplace/agent/install', { slug: 'platform-admin-ops' })
  assert.equal(nonAdminInstall.status, 404)
  const nonAdminUninstall = await callContainerMarket(202, 'POST', '/internal/v3/marketplace/agent/uninstall', { slug: 'platform-admin-ops' })
  assert.equal(nonAdminUninstall.status, 400)
  assert.equal(nonAdminUninstall.body?.error?.code, 'PRESET_AGENT')

  // P1-2: Live WS connection immediately rejects platform-admin-ops turns as soon as DB admin role is revoked
  let liveAdmin = true
  const liveResolver = await loadAgentModelResolverForUser(101n, {
    env: { OC_SEED_AUTHORITY_BY_REV: '0' },
    loadIsAdmin: async () => liveAdmin,
    loadPresetSlugs: platformPresetAgentSlugs,
  })
  const beforeDemote = await liveResolver.authorizeExecution!('platform-admin-ops')
  assert.ok(beforeDemote.model)
  liveAdmin = false
  await assert.rejects(liveResolver.authorizeExecution!('platform-admin-ops'))
  assert.equal(liveResolver('platform-admin-ops'), null)
  assert.equal(liveResolver.isRuntimeDenied?.('platform-admin-ops'), true)
})

test('audit regressions: demoted admin card privacy, deleting target guard, first-time setting CAS, and extended cooldown CAS', async t => {
  const { state, service } = makeAdminService(t)

  // P1-3: Demoted admin cannot read detail/result/reconcile/challenge/deny/confirm of historical admin.* cards containing user financial data
  const adjustPrepared = await service.prepare(adminActor, 'admin.users.adjust-credits', {
    userId: '202', deltaCents: 1_000, memo: '调账敏感卡片',
  }, randomUUID())
  assert.ok((await service.detail('101', adjustPrepared.id, 'admin')).preview)
  const demotedPrincipal: BrowserConfirmationPrincipal = {
    ...adminPrincipal,
    role: 'user',
  }
  await assert.rejects(
    async () => service.detail('101', adjustPrepared.id),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    async () => service.detail('101', adjustPrepared.id, 'user'),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    async () => service.result('101', adjustPrepared.id, 'user'),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    service.reconcile('101', adjustPrepared.id, 'user'),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    async () => service.deny(demotedPrincipal, adjustPrepared.id),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  const cardDetail = await service.detail('101', adjustPrepared.id, 'admin')
  const devId = randomUUID()
  await assert.rejects(
    async () => service.challenge(demotedPrincipal, adjustPrepared.id, devId, cardDetail.previewHash),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )

  // P1-4: Target user transitioning to deleting/deleted (even with deleted_at still null) after prepare is rejected at execute
  const { nonce: adjustNonce } = await service.challenge(adminPrincipal, adjustPrepared.id, devId, cardDetail.previewHash)
  state.users.get('202')!.status = 'deleting'
  const adjustAfterDeleting = await service.confirm(adminPrincipal, adjustPrepared.id, {
    deviceId: devId, previewHash: cardDetail.previewHash, nonce: adjustNonce,
  })
  assert.ok('state' in adjustAfterDeleting && adjustAfterDeleting.state === 'failed')
  assert.equal(adjustAfterDeleting.result?.code, 'CONFLICT')
  assert.equal(state.users.get('202')?.credits, 3_500n)
  assert.equal(state.ledger.length, 0)
  state.users.get('202')!.status = 'active'

  // P1-5: Two admins preparing a setting with no existing override row — second confirm fails CONFLICT instead of silently overwriting
  const s1 = await service.prepare(adminActor, 'admin.settings.update', { key: 'rate_limit_chat_per_min', value: 40 }, randomUUID())
  const s2 = await service.prepare(adminActor, 'admin.settings.update', { key: 'rate_limit_chat_per_min', value: 50 }, randomUUID())
  const s1Detail = await service.detail('101', s1.id, 'admin')
  const s2Detail = await service.detail('101', s2.id, 'admin')
  const s1Dev = randomUUID()
  const s2Dev = randomUUID()
  const { nonce: s1Nonce } = await service.challenge(adminPrincipal, s1.id, s1Dev, s1Detail.previewHash)
  const { nonce: s2Nonce } = await service.challenge(adminPrincipal, s2.id, s2Dev, s2Detail.previewHash)
  const s1Res = await service.confirm(adminPrincipal, s1.id, { deviceId: s1Dev, previewHash: s1Detail.previewHash, nonce: s1Nonce })
  assert.ok('state' in s1Res && s1Res.state === 'succeeded')
  assert.equal(state.settings.get('rate_limit_chat_per_min')?.value, 40)
  const s2Res = await service.confirm(adminPrincipal, s2.id, { deviceId: s2Dev, previewHash: s2Detail.previewHash, nonce: s2Nonce })
  assert.ok('state' in s2Res && s2Res.state === 'failed')
  assert.equal(s2Res.result?.code, 'CONFLICT')
  assert.equal(state.settings.get('rate_limit_chat_per_min')?.value, 40)

  // P1-6: Health probe extending cooldown_until / next_probe_at after prepare invalidates the old reset-cooldown card
  const coolPrep = await service.prepare(adminActor, 'admin.pools.reset-cooldown', { accountId: '12' }, randomUUID())
  const coolDetail = await service.detail('101', coolPrep.id, 'admin')
  const coolDev = randomUUID()
  const { nonce: coolNonce } = await service.challenge(adminPrincipal, coolPrep.id, coolDev, coolDetail.previewHash)
  // Simulate probe failure extending cooldown while status remains 'cooldown'
  state.accounts.get('12')!.cooldown_until = '2026-12-09T19:00:00.000Z'
  state.accounts.get('12')!.next_probe_at = '2026-12-09T18:40:00.000Z'
  const coolRes = await service.confirm(adminPrincipal, coolPrep.id, {
    deviceId: coolDev, previewHash: coolDetail.previewHash, nonce: coolNonce,
  })
  assert.ok('state' in coolRes && coolRes.state === 'failed')
  assert.equal(coolRes.result?.code, 'CONFLICT')
  assert.equal(state.accounts.get('12')?.status, 'cooldown')
  assert.equal(state.accounts.get('12')?.cooldown_until, '2026-12-09T19:00:00.000Z')
})
