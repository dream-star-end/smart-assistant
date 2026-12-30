/**
 * PR-0 基线回归测试：锁定 52 项存量 `oc-system` 行为快照、13 项历史低风险操作分档、
 * 高危禁区与单笔余额写门禁、`operations.ts:59-64` A9 历史分支观测，以及 Org/AdminAlerts 关键动态分派基线。
 *
 * 零 mock 核心注册表、零外部网络/PG 依赖；后续 PR-1~PR-5 若出现未声明漂移立即红灯。
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { SystemActionExecutor, SystemActionRiskTier } from '@openclaude/protocol'
import { SystemActionStore } from '@openclaude/storage'
import type { QueryRunner } from '../db/queries.js'
import { invoicesRoutes } from '../http/org/invoicesRoutes.js'
import { ORG_ROUTES } from '../http/org/routes.js'
import { accountAndDevApiOperations } from '../system-assistant/accountAndDevApiOperations.js'
import { adminOperations } from '../system-assistant/adminOperations.js'
import { feedbackOperations } from '../system-assistant/feedbackOperations.js'
import { marketplaceReadOperations } from '../system-assistant/marketplaceReadOperations.js'
import { modelReadOperations } from '../system-assistant/modelReadOperations.js'
import { notificationOperations } from '../system-assistant/notificationOperations.js'
import {
  type SystemActor,
  type SystemOperation,
  type SystemOperationDescriptor,
  SystemOperationRegistry,
  SystemOperationRejected,
} from '../system-assistant/operations.js'
import { orgReadOperations } from '../system-assistant/orgReadOperations.js'
import { pluginOperations } from '../system-assistant/pluginOperations.js'
import { preferenceOperations } from '../system-assistant/preferenceOperations.js'
import { projectWriteOperations } from '../system-assistant/projectWriteOperations.js'
import { isProtectedWriteOperation, wrapLegacyWriteOperations } from '../system-assistant/legacyWriteAdapter.js'
import { systemReadOperations } from '../system-assistant/readOperations.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { sessionMetadataOperations } from '../system-assistant/sessionMetadataOperations.js'
import { sessionWriteOperations } from '../system-assistant/sessionWriteOperations.js'
import { stateReadOperations } from '../system-assistant/stateReadOperations.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))


// Baseline tiers; preferences.update escalates mixed and non-UI patches dynamically.
const SELF_SERVICE_TIERS: Readonly<Record<string, SystemActionRiskTier>> = {
  'notifications.mark-read': 'low',
  'notifications.read-all': 'low',
  'preferences.update': 'low',
  'projects.create': 'low',
  'projects.restore': 'low',
  'projects.update': 'low',
  'sessions.archive.update': 'low',
  'sessions.project.move': 'low',
  'plugins.toggle': 'medium',
  'sessions.model.update': 'medium',
  'admin.alerts.ack': 'medium',
  'feedback.submit': 'medium',
  'sessions.metadata.update': 'medium',
}

/** v2 旧草案中写错的 3 个幽灵别名，防止未来策略键写错。 */
const V2_DRAFT_PHANTOM_ALIASES = [
  'notification.read-all',
  'plugin.toggle',
  'session.model',
] as const

const ADMIN_ACTOR: SystemActor = {
  userId: '101',
  role: 'admin',
  sessionId: 'sess-baseline-admin',
  agentId: 'agent-baseline',
}

const USER_ACTOR: SystemActor = {
  userId: '202',
  role: 'user',
  sessionId: 'sess-baseline-user',
  agentId: 'agent-baseline',
}

function buildBaselineOperations(opts?: {
  runner?: QueryRunner
  isSelfhost?: boolean
  env?: NodeJS.ProcessEnv
}): SystemOperation[] {
  const authorize = async () => {}
  const runner: QueryRunner =
    opts?.runner ??
    ({
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as QueryRunner)

  // 与 `packages/commercial/src/system-assistant/assemble.ts` 完全相同的 15 组工厂
  return [
    ...preferenceOperations({ authorize, privacySupported: async () => true }),
    ...systemReadOperations({ authorize }),
    ...notificationOperations({ authorize }),
    ...sessionMetadataOperations({ authorize, pgSessionsReady: true }),
    ...sessionWriteOperations({ authorize, pgSessionsReady: true, runner }),
    ...projectWriteOperations({ authorize, pgSessionsReady: true, runner }),
    ...feedbackOperations({ authorize }),
    ...pluginOperations({ authorize }),
    ...remoteMcpOperations({ authorize, runner }),
    ...accountAndDevApiOperations({
      authorize,
      runner,
      isSelfhost: opts?.isSelfhost ?? true,
      env: opts?.env ?? { OC_DEVELOPER_API_PUBLIC: '1' },
    }),
    ...orgReadOperations({ authorize, runner }),
    ...adminOperations({ authorize, runner }),
    ...marketplaceReadOperations({ authorize }),
    ...modelReadOperations({ authorize }),
    ...stateReadOperations({ authorize }),
  ]
}

async function collectFullCatalog(
  registry: SystemOperationRegistry,
  actor: SystemActor,
  pageSize = 20,
): Promise<SystemOperationDescriptor[]> {
  const all: SystemOperationDescriptor[] = []
  let after = ''
  for (let page = 0; page < 10; page++) {
    const res = await registry.catalog(actor, after, pageSize)
    all.push(...res.items)
    if (!res.next) break
    after = res.next
  }
  return all
}

test('1. oc-system 注册表动态结构化不变量与角色可见性（无硬编码总数，新增操作自动覆盖）', async () => {
  const operations = buildBaselineOperations()
  const wrappedOperations = wrapLegacyWriteOperations(operations, { flavor: 'dogfood' })
  const registry = new SystemOperationRegistry(wrappedOperations)

  // 1) 规模下界与基础元数据完整性（不写死精确总数，避免新增操作触发无意义改数字）
  assert.ok(wrappedOperations.length >= 53, `expected >= 53 operations, got ${wrappedOperations.length}`)
  const seenIds = new Set<string>()
  const validTiers = new Set<SystemActionRiskTier>(['low', 'medium', 'high'])
  for (const op of wrappedOperations) {
    assert.ok(!seenIds.has(op.id), `duplicate operation id: ${op.id}`)
    seenIds.add(op.id)
    assert.match(op.id, /^[a-z][a-z0-9.-]{1,99}$/, `invalid operation id format: ${op.id}`)
    assert.ok(op.version >= 1, `invalid version for ${op.id}`)
    assert.ok(op.roles.length > 0, `empty roles for ${op.id}`)
    assert.ok(op.schema, `missing Zod schema for ${op.id}`)
    if (op.id.startsWith('admin.')) {
      assert.deepStrictEqual([...op.roles], ['admin'], `admin.* operation ${op.id} must be admin-only`)
    }
    if (op.effect === 'write') {
      assert.ok(
        isProtectedWriteOperation(op),
        `write operation ${op.id} must be protected by WriteCapabilitySpec or legacyWriteAdapter`,
      )
      assert.ok(
        typeof op.policyId === 'string' && op.policyId.trim().length > 0,
        `write operation ${op.id} must declare non-empty policyId`,
      )
      assert.ok(
        op.riskTier && validTiers.has(op.riskTier),
        `write operation ${op.id} must declare valid riskTier, got ${String(op.riskTier)}`,
      )
    }
  }

  // 2) 核心操作存在性抽检
  for (const requiredId of [
    'account.profile.get',
    'org.self.permissions',
    'preferences.read',
    'preferences.update',
    'notifications.read-all',
    'mcp.remote.create',
    'admin.users.adjust-credits',
  ]) {
    assert.ok(seenIds.has(requiredId), `expected core operation to be registered: ${requiredId}`)
  }

  // 3) 通过真实 registry.catalog(...) 分页收集全量，核验 admin 与 user 角色隔离
  const adminCatalog = await collectFullCatalog(registry, ADMIN_ACTOR, 20)
  const userCatalog = await collectFullCatalog(registry, USER_ACTOR, 20)

  const expectedAdminOnlyIds = wrappedOperations
    .filter((op) => op.roles.length === 1 && op.roles[0] === 'admin')
    .map((op) => op.id)
    .sort()
  const adminOnlySet = new Set(expectedAdminOnlyIds)

  assert.equal(adminCatalog.length, wrappedOperations.length)
  assert.equal(userCatalog.length, wrappedOperations.length - expectedAdminOnlyIds.length)
  for (const item of userCatalog) {
    assert.equal(
      adminOnlySet.has(item.id),
      false,
      `admin-only operation leaked to user catalog: ${item.id}`,
    )
  }
})

test('2. 锁定核心写操作风险分档与 3 个幽灵别名缺席', async () => {
  const operations = buildBaselineOperations()
  const registry = new SystemOperationRegistry(operations)
  const byId = new Map(operations.map(op => [op.id, op]))
  for (const [id, tier] of Object.entries(SELF_SERVICE_TIERS)) {
    const op = byId.get(id)
    assert.ok(op, `expected registered operation: ${id}`)
    assert.equal(op.effect, 'write')
    assert.equal(op.riskTier, tier, id)
  }

  // 断言 v2 旧草案中写错的 3 个幽灵别名在注册表与 catalog 中均不存在
  const adminCatalog = await collectFullCatalog(registry, ADMIN_ACTOR, 50)
  const catalogIds = new Set(adminCatalog.map((d) => d.id))
  for (const phantom of V2_DRAFT_PHANTOM_ALIASES) {
    assert.equal(byId.has(phantom), false, `phantom alias must not exist in registry: ${phantom}`)
    assert.equal(
      catalogIds.has(phantom),
      false,
      `phantom alias must not appear in catalog: ${phantom}`,
    )
  }
})

test('3. 高危禁区与现有单笔余额写基线验证（admin.users.adjust-credits + 零越权/零副作用）', async (t) => {
  const executedSql: string[] = []
  const stubRunner = {
    query: async (sql: string, params?: unknown[]) => {
      executedSql.push(sql)
      if (sql.includes("role='admin'") && params?.[0] === ADMIN_ACTOR.userId) {
        return { rows: [{ ok: 1 }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as QueryRunner

  const operations = buildBaselineOperations({ runner: stubRunner })
  const registry = new SystemOperationRegistry(operations)

  // 1) 声明检查：admin.users.adjust-credits 为 admin-only / write / high
  const adjustOp = operations.find((op) => op.id === 'admin.users.adjust-credits')
  assert.ok(adjustOp, 'admin.users.adjust-credits must exist')
  assert.deepStrictEqual([...adjustOp.roles], ['admin'])
  assert.equal(adjustOp.effect, 'write')
  assert.equal(adjustOp.riskTier, 'high')

  // 2) 临时目录 SystemActionStore + 真实 SystemActionsService 验证 applyDirect / FORBIDDEN
  const dir = mkdtempSync(join(tmpdir(), 'oc-parity-baseline-'))
  const ledger = new SystemActionStore({
    dbPath: join(dir, 'ledger.sqlite'),
    key: randomBytes(32),
  })
  t.after(() => {
    ledger.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const service = new SystemActionsService(ledger, registry, randomUUID())
  const adjustArgs = { userId: '202', deltaCents: 500, memo: 'PR-0 基线校验补偿' }

  // 2a) admin 调 applyDirect 必须被 CONFIRMATION_REQUIRED 拒绝且零业务写副作用
  executedSql.length = 0
  await assert.rejects(
    () => service.applyDirect(ADMIN_ACTOR, 'admin.users.adjust-credits', adjustArgs, randomUUID()),
    (err: unknown) =>
      err instanceof SystemOperationRejected && err.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(
    executedSql.some((sql) => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql)),
    false,
    'applyDirect rejection must produce zero DB write side effects',
  )

  // 2b) 普通用户调 applyDirect 与 prepare 均必须被 FORBIDDEN 拒绝，且不触达 DB
  executedSql.length = 0
  await assert.rejects(
    () => service.applyDirect(USER_ACTOR, 'admin.users.adjust-credits', adjustArgs, randomUUID()),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )
  await assert.rejects(
    () => service.prepare(USER_ACTOR, 'admin.users.adjust-credits', adjustArgs, randomUUID()),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )
  assert.equal(
    executedSql.length,
    0,
    'non-admin FORBIDDEN rejection must happen before any DB query',
  )

  // 3) 禁区操作在当前注册表中均不存在：外发测试、容器业务写、支付提现聚合写、治理代审批
  const allIds = operations.map((op) => op.id)
  const writeIds = operations.filter((op) => op.effect === 'write').map((op) => op.id)

  assert.equal(allIds.includes('alerts.channel.test'), false)
  assert.equal(
    writeIds.some((id) => /(channel\.test|alerts\.test)/i.test(id)),
    false,
    'no outbound alert test write operation',
  )
  assert.equal(
    writeIds.some((id) => /container/i.test(id)),
    false,
    'no container business write operation',
  )
  assert.equal(
    writeIds.some((id) => /(payout|withdraw|refund|topup|transfer|invoice|billing)/i.test(id)),
    false,
    'no payment/withdrawal/billing aggregate write operation',
  )
  assert.equal(
    writeIds.some((id) => /(approve|governance|policy\.override)/i.test(id)),
    false,
    'no governance or proxy-approval write operation',
  )
})

test('4. operations.ts:59-64 两条历史分支精确基线观测（A9，PR-3 修复后须同步翻转）', async () => {
  const registry = new SystemOperationRegistry(buildBaselineOperations())

  // PR-3 翻转点（已完成）：修复 `operations.ts` 为 fail-closed 后，未注册 ID 在 Channel 1 必须返回 `false`。
  assert.equal(registry.isRoleAllowedForOperation('admin', 'admin.nonexistent.op'), false)
  assert.equal(registry.isRoleAllowedForOperation('user', 'removed.legacy.op'), false)
  // 对照：非 admin 访问未注册 admin.* 保持拒绝
  assert.equal(registry.isRoleAllowedForOperation('user', 'admin.nonexistent.op'), false)
  // Channel 2/3 救援鉴权：已下架非 admin.* 仅允许救援通道，非 admin 访问已下架 admin.* 仍拒绝
  assert.equal(registry.isRoleAllowedForRescue('user', 'removed.legacy.op'), true)
  assert.equal(registry.isRoleAllowedForRescue('user', 'admin.nonexistent.op'), false)
  assert.equal(registry.isRoleAllowedForRescue('admin', 'admin.nonexistent.op'), true)

  // 同时机械证实 A9 判断：真实执行入口 read() 与 prepare() 均经由 find() 拦截，
  // 未注册 ID 绝不会穿透到任意读写执行（实际缺口仅在 service.ts 历史读回路径）。
  await assert.rejects(
    () => registry.read(ADMIN_ACTOR, 'admin.nonexistent.op', {}),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )
  await assert.rejects(
    () => registry.prepare(ADMIN_ACTOR, 'admin.nonexistent.op', {}),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )
  await assert.rejects(
    () => registry.read(USER_ACTOR, 'removed.legacy.op', {}),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )
  await assert.rejects(
    () => registry.prepare(USER_ACTOR, 'removed.legacy.op', {}),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'FORBIDDEN',
  )
})

test('5. 关键动态路由分派基线命中验证（Org 40 路由 + AdminAlerts 二次分派）', () => {
  // 5a) ORG_ROUTES 总数 = 40，且所有 pattern 均以 /api/org 开头
  assert.equal(ORG_ROUTES.length, 40)
  for (const route of ORG_ROUTES) {
    assert.ok(
      route.pattern === '/api/org' || route.pattern.startsWith('/api/org/'),
      `org route pattern must start with /api/org: ${route.method} ${route.pattern}`,
    )
  }

  // 5b) A2 无组织前置例外：POST /api/org/invitations/accept 与 GET /api/org/invitations/preview 的 minRole === null
  const acceptRoute = ORG_ROUTES.find(
    (r) => r.method === 'POST' && r.pattern === '/api/org/invitations/accept',
  )
  const previewRoute = ORG_ROUTES.find(
    (r) => r.method === 'GET' && r.pattern === '/api/org/invitations/preview',
  )
  assert.ok(acceptRoute, 'POST /api/org/invitations/accept must be registered')
  assert.equal(acceptRoute.minRole, null)
  assert.ok(previewRoute, 'GET /api/org/invitations/preview must be registered')
  assert.equal(previewRoute.minRole, null)

  // 锁定当前全部 minRole === null 的无组织前置路由集合，防意外新增无 org gate 路由
  const nullRoleRoutes = ORG_ROUTES.filter((r) => r.minRole === null)
    .map((r) => `${r.method} ${r.pattern}`)
    .sort()
  assert.deepStrictEqual(nullRoleRoutes, [
    'GET /api/org/invitations/preview',
    'GET /api/org/plans',
    'POST /api/org/invitations/accept',
    'POST /api/org/provision',
  ])

  // 5c) invoicesRoutes 读面（admin）与写面（billing）分离
  const invoiceReads = invoicesRoutes.filter((r) => r.method === 'GET')
  const invoiceWrites = invoicesRoutes.filter((r) => r.method !== 'GET')
  assert.equal(invoiceReads.length, 2)
  assert.equal(invoiceWrites.length, 2)
  assert.deepStrictEqual(
    invoiceReads.map((r) => `${r.method} ${r.pattern} (${String(r.minRole)})`).sort(),
    ['GET /api/org/invoice-profile (admin)', 'GET /api/org/invoices (admin)'],
  )
  assert.deepStrictEqual(
    invoiceWrites.map((r) => `${r.method} ${r.pattern} (${String(r.minRole)})`).sort(),
    ['POST /api/org/invoices (billing)', 'PUT /api/org/invoice-profile (billing)'],
  )

  // 5d) AdminAlerts 共享 /api/admin/alerts/channels/ 前缀下存在 /test 与 /rebind 独立二次分派分支
  const adminAlertsPath = resolve(THIS_DIR, '../http/adminAlerts.ts')
  const adminAlertsSrc = readFileSync(adminAlertsPath, 'utf8')

  const dispatcherStart = adminAlertsSrc.indexOf(
    'export async function handleAdminAlertsTestChannel(',
  )
  assert.ok(dispatcherStart >= 0, 'handleAdminAlertsTestChannel must exist in adminAlerts.ts')
  const rebindHandlerStart = adminAlertsSrc.indexOf(
    'async function _handleRebindChannel(',
    dispatcherStart,
  )
  assert.ok(
    rebindHandlerStart > dispatcherStart,
    '_handleRebindChannel must exist in adminAlerts.ts',
  )

  const dispatcherBody = adminAlertsSrc.slice(dispatcherStart, rebindHandlerStart)
  assert.match(
    dispatcherBody,
    /url\.pathname\.endsWith\(['"]\/rebind['"]\)/,
    'dispatcher must branch on /rebind suffix',
  )
  assert.match(
    dispatcherBody,
    /return\s+_handleRebindChannel\(/,
    'dispatcher must delegate /rebind to _handleRebindChannel',
  )
  assert.match(
    dispatcherBody,
    /extractChannelId\(url,\s*['"]\/api\/admin\/alerts\/channels\/['"],\s*['"]\/test['"]\)/,
    'dispatcher must retain /test suffix extraction under /api/admin/alerts/channels/',
  )

  const rebindBody = adminAlertsSrc.slice(rebindHandlerStart, rebindHandlerStart + 1200)
  assert.match(
    rebindBody,
    /extractChannelId\(url,\s*['"]\/api\/admin\/alerts\/channels\/['"],\s*['"]\/rebind['"]\)/,
    '_handleRebindChannel must extract channel id with /rebind suffix',
  )
})
