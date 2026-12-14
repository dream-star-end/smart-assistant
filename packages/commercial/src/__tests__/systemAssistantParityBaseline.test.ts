/**
 * PR-0 基线回归测试：锁定 52 项存量 `oc-system` 行为快照、13 项存量静态 low 刻意变更预告清册、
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
import { systemReadOperations } from '../system-assistant/readOperations.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { sessionMetadataOperations } from '../system-assistant/sessionMetadataOperations.js'
import { sessionWriteOperations } from '../system-assistant/sessionWriteOperations.js'
import { stateReadOperations } from '../system-assistant/stateReadOperations.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))

interface OperationSnapshotEntry {
  readonly id: string
  readonly version: number
  readonly effect: 'read' | 'write'
  readonly roles: readonly SystemActor['role'][]
  readonly riskTier?: SystemActionRiskTier
  readonly executor: SystemActionExecutor
}

/**
 * 53 项 `oc-system` 完整声明快照表（按 id 字典序排列：52 存量 + PR-5a `org.self.permissions`）。
 * 来源：与 `system-assistant/assemble.ts` 完全相同的 15 组 `*Operations(...)` 工厂实测结果。
 */
const EXPECTED_53_OPERATION_SNAPSHOT: readonly OperationSnapshotEntry[] = [
  {
    id: 'account.profile.get',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'admin.alerts.ack',
    version: 1,
    effect: 'write',
    roles: ['admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'admin.models.list',
    version: 1,
    effect: 'read',
    roles: ['admin'],
    executor: 'master',
  },
  {
    id: 'admin.ops.overview',
    version: 1,
    effect: 'read',
    roles: ['admin'],
    executor: 'master',
  },
  {
    id: 'admin.pools.reset-cooldown',
    version: 1,
    effect: 'write',
    roles: ['admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'admin.pools.summary',
    version: 1,
    effect: 'read',
    roles: ['admin'],
    executor: 'master',
  },
  {
    id: 'admin.settings.list',
    version: 1,
    effect: 'read',
    roles: ['admin'],
    executor: 'master',
  },
  {
    id: 'admin.settings.update',
    version: 1,
    effect: 'write',
    roles: ['admin'],
    riskTier: 'high',
    executor: 'master',
  },
  {
    id: 'admin.users.adjust-credits',
    version: 1,
    effect: 'write',
    roles: ['admin'],
    riskTier: 'high',
    executor: 'master',
  },
  {
    id: 'admin.users.lookup',
    version: 1,
    effect: 'read',
    roles: ['admin'],
    executor: 'master',
  },
  {
    id: 'agent.status.get',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'agents.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'billing.order.get',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'billing.plans.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'billing.subscription.get',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'billing.subscription.plans',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'billing.usage.report',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'devapi.keys.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'devapi.keys.revoke',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'high',
    executor: 'master',
  },
  {
    id: 'feedback.submit',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'mcp.remote.create',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'mcp.remote.delete',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'high',
    executor: 'master',
  },
  {
    id: 'mcp.remote.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'mcp.remote.toggle',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'mcp.remote.update',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'models.available.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'notifications.count',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'notifications.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'notifications.mark-read',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'notifications.read-all',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'org.self.permissions',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'plugins.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'plugins.toggle',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'preferences.read',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'preferences.update',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'project.assets.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'projects.create',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'projects.delete',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'high',
    executor: 'master',
  },
  {
    id: 'projects.deleted.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'projects.get',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'projects.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'projects.restore',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'projects.update',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'sessions.archive.update',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'sessions.delete',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'high',
    executor: 'master',
  },
  {
    id: 'sessions.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'sessions.metadata.update',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'sessions.model.get',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'sessions.model.update',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'sessions.project.move',
    version: 1,
    effect: 'write',
    roles: ['user', 'admin'],
    riskTier: 'medium',
    executor: 'master',
  },
  {
    id: 'sessions.search',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'sessions.workspace-policy.get',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
  {
    id: 'skills.installed.list',
    version: 1,
    effect: 'read',
    roles: ['user', 'admin'],
    executor: 'master',
  },
]

const EXPECTED_ADMIN_ONLY_IDS: readonly string[] = [
  'admin.alerts.ack',
  'admin.models.list',
  'admin.ops.overview',
  'admin.pools.reset-cooldown',
  'admin.pools.summary',
  'admin.settings.list',
  'admin.settings.update',
  'admin.users.adjust-credits',
  'admin.users.lookup',
]

/**
 * 13 项存量静态 `low` 刻意变更预告清册（v2.1 C4 锚点）。
 * 注意：PR-5b 切换升档时同步更新本基线表（当前 PR-0 全部锁定为静态 `low`）。
 */
const PLANNED_LOW_TIER_DISPOSITION: Readonly<Record<string, string>> = {
  'preferences.update':
    'v2.1: 仅 theme 为 L1 候选，其余偏好字段统一升 L2（PR-5b 切换升档时同步更新本基线表）',
  'notifications.mark-read':
    'v2.1: 冻结单条对象，未证可撤销前先升 L2（PR-5b 切换升档时同步更新本基线表）',
  'notifications.read-all':
    'v2.1: 冻结待标已读集合，命中 >1 条必升 L2（PR-5b 切换升档时同步更新本基线表）',
  'plugins.toggle': 'v2.1: 影响运行时插件执行面，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'sessions.model.update':
    'v2.1: 影响计费与模型路由，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'admin.alerts.ack':
    'v2.1: 平台告警确认影响值班状态，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'feedback.submit':
    'v2.1: 产生持久化外部工单/反馈记录，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'sessions.metadata.update':
    'v2.1: 分字段、归属与影响复审，未证前先升 L2（PR-5b 切换升档时同步更新本基线表）',
  'sessions.archive.update':
    'v2.1: 会话归档状态变更，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'sessions.project.move':
    'v2.1: 跨项目移动会话改变归属上下文，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'projects.create': 'v2.1: 新建项目资源，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'projects.update': 'v2.1: 修改项目配置/元信息，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
  'projects.restore': 'v2.1: 从回收站恢复已删项目，整体升 L2（PR-5b 切换升档时同步更新本基线表）',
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

test('1. 53 项 oc-system 注册表精确快照（52 存量 + org.self.permissions，总数/读写/风险档/admin-only/全量表）', async () => {
  const operations = buildBaselineOperations()
  const registry = new SystemOperationRegistry(operations)

  const sortedOps = [...operations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const actualSnapshot: OperationSnapshotEntry[] = sortedOps.map((op) => ({
    id: op.id,
    version: op.version,
    effect: op.effect,
    roles: [...op.roles],
    ...(op.effect === 'write' ? { riskTier: op.riskTier ?? 'medium' } : {}),
    executor: op.executor,
  }))

  // 1) 总数 = 53（30 读 + 23 写）
  assert.equal(actualSnapshot.length, 53)
  assert.equal(actualSnapshot.filter((op) => op.effect === 'read').length, 30)
  assert.equal(actualSnapshot.filter((op) => op.effect === 'write').length, 23)

  // 2) 写操作静态 riskTier 分布 = 0 low + 17 medium + 6 high（PR-5b 已完成 13 项静态 low → L2 升档）
  const writeTierCounts: Record<SystemActionRiskTier, number> = { low: 0, medium: 0, high: 0 }
  for (const op of actualSnapshot) {
    if (op.effect === 'write') {
      writeTierCounts[op.riskTier ?? 'medium'] += 1
    }
  }
  assert.deepStrictEqual(writeTierCounts, { low: 0, medium: 17, high: 6 })

  // 3) admin-only 操作集合（精确 9 项）
  const actualAdminOnly = actualSnapshot
    .filter((op) => op.roles.length === 1 && op.roles[0] === 'admin')
    .map((op) => op.id)
  assert.deepStrictEqual(actualAdminOnly, EXPECTED_ADMIN_ONLY_IDS)

  // 4) 锁死全部 53 项完整声明快照表
  assert.deepStrictEqual(actualSnapshot, EXPECTED_53_OPERATION_SNAPSHOT)

  // 5) 通过真实 registry.catalog(...) 分页收集全量，核验 admin(53) 与 user(44) 可见性
  const adminCatalog = await collectFullCatalog(registry, ADMIN_ACTOR, 20)
  const userCatalog = await collectFullCatalog(registry, USER_ACTOR, 20)

  assert.equal(adminCatalog.length, 53)
  assert.equal(userCatalog.length, 53 - EXPECTED_ADMIN_ONLY_IDS.length)

  assert.deepStrictEqual(
    adminCatalog.map((d) => ({
      id: d.id,
      version: d.version,
      effect: d.effect,
      ...(d.effect === 'write' ? { riskTier: d.riskTier } : {}),
      executor: d.executor,
    })),
    EXPECTED_53_OPERATION_SNAPSHOT.map(({ roles: _roles, ...rest }) => rest),
  )

  const adminOnlySet = new Set(EXPECTED_ADMIN_ONLY_IDS)
  assert.deepStrictEqual(
    userCatalog.map((d) => d.id),
    EXPECTED_53_OPERATION_SNAPSHOT.filter((op) => !adminOnlySet.has(op.id)).map((op) => op.id),
  )
})

test('2. 13 项存量静态 low 刻意变更预告清册（v2.1 C4 锚点：PR-5b 已全部升档为 medium，零静态 low）与 3 个幽灵别名防错', async () => {
  const operations = buildBaselineOperations()
  const registry = new SystemOperationRegistry(operations)
  const byId = new Map(operations.map((op) => [op.id, op]))

  const plannedLowIds = Object.keys(PLANNED_LOW_TIER_DISPOSITION).sort()
  assert.equal(plannedLowIds.length, 13)

  // 逐项断言全部 13 个真实注册 ID 存在且 PR-5b 已全部升档为 riskTier === 'medium'
  for (const id of plannedLowIds) {
    const op = byId.get(id)
    assert.ok(op, `expected registered upgraded operation: ${id}`)
    assert.equal(op.effect, 'write', `${id} must be write`)
    assert.equal(op.riskTier ?? 'medium', 'medium', `${id} must be upgraded to riskTier='medium'`)
    assert.ok(
      PLANNED_LOW_TIER_DISPOSITION[id]?.includes('PR-5b 切换升档时同步更新本基线表'),
      `${id} must carry PR-5b update marker`,
    )
  }

  // 确保注册表中静态 low 写操作已彻底归零
  const actualStaticLowIds = operations
    .filter((op) => op.effect === 'write' && (op.riskTier ?? 'medium') === 'low')
    .map((op) => op.id)
    .sort()
  assert.deepStrictEqual(actualStaticLowIds, [])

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
