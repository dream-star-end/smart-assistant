/**
 * admin 模型 catalog 运维 —— 应用入口(模型权威批次 · 方案 §7 步 5)。
 *
 * 步骤 5 = "开放 admin INSERT/状态机操作(staged 流程)"。在此之前 catalog 只能由迁移回填
 * (0143)与 model_pricing.enabled 兼容 trigger 间接改;本模块是**唯一**的显式写入口。
 *
 * ── 三层校验(缺一不可)──────────────────────────────────────────────────────
 *  1. DB(0143 trigger):状态机合法性(staged→active→disabled→{active|retired})、
 *     active 行 execution 字段不可变、retired 单向、alias 引用禁退休、epoch 自动 bump。
 *     —— 权威在 DB,任何绕过本模块的写(psql / 兼容 trigger)也逃不掉。
 *  2. catalogPolicy(激活期语义校验):DB 管不了的**跨表/跨代码事实**——
 *       · provider_id ∈ 服务端 provider 机制集(机制集是代码事实,0143 有意不建 DB 枚举);
 *       · matchesRoute 命中(catalog 不得与 protocol 路由规则互相矛盾:hint 缺失的兼容
 *         回落路径(影子期 / 非 catalog 入口)会按 matchesRoute 走 —— 两者不一致 =
 *         同一个模型在两条路径上打到不同上游,轻则 400,重则烧 OAuth 账号池的真钱);
 *       · capability ⊆ provider 机制上限(声明 vision 而上游纯文本 = 发一个必然 400 的模型);
 *       · 有价格行(active 却无价 = 计费面 fail-closed 拒服务,等于上线一个死模型)。
 *  3. 进程(提交后同步重建快照):快照激活成功才返回 200(方案 §1.2 "admin 安全写同事务
 *     bump epoch,提交后本进程 snapshot 同步激活成功才返回成功")。
 *
 * ── 有意的保守面(登记债)────────────────────────────────────────────────────
 * 「新增一个**新 model_id**」目前仍需要一次代码发版:matchesRoute(protocol
 * staticKeyProviders)与 codex 型号白名单(CODEX_ENGINE_MODEL_IDS)是 gateway inbound 准入
 * 与容器 codex adapter 的判定源,catalog 还没有接管它们(方案 §8 债③:CCB 本地 capability
 * 表退役)。**纯 DB 可改**的是:upstream_model_id / context_window / capability_profile /
 * 状态(上下线)/ 价格 / alias —— 即"换上游、调窗口、收窄能力、上下线"这些高频动作。
 * 若某天要做到"新模型零代码",触发条件是先把 inbound 准入与 codex 白名单也 descriptor 化,
 * 那时catalogPolicy 的路由校验 才能放开,而不是现在偷偷放行一个会被 gateway 拒帧、
 * 或在影子路径上打到 OAuth 池的行。
 */

import type { ModelCatalogState, ModelEngine } from '../billing/modelCatalog.js'
import {
  getModelCatalogCache,
  isModelAuthorityEnforced,
  peekModelCatalogCache,
} from '../billing/modelCatalogRuntime.js'
import { getModelCatalogAdminPool } from '../db/modelCatalogAdmin.js'
import { query, tx } from '../db/queries.js'
import { checkSnapshotCapabilities } from '../http/proxy/upstream.js'
import {
  type CatalogChange,
  type RawRow,
  planActivation,
  planDisable,
  planStage,
  planSwitch,
} from './catalogChanges.js'
import type { AdminOpsCtx } from './catalogPolicy.js'

export * from './catalogPolicy.js'

// ─── 视图类型 ────────────────────────────────────────────────────────────────

export interface CatalogEntryView {
  entry_id: string
  model_id: string
  engine: ModelEngine
  provider_id: string | null
  upstream_model_id: string | null
  context_window: number | null
  capability_profile: unknown
  capability_schema_version: number
  state: ModelCatalogState
  lock_version: number
  created_at: string
  updated_at: string
  updated_by: string | null
  /** 指向本行的 alias(状态机:alias 只可指向 staged/active)。 */
  aliases: string[]
  /** model_pricing 是否有对应行(active 前置:无价 = 计费面拒服务)。 */
  has_pricing: boolean
}

export interface CatalogOverview {
  entries: CatalogEntryView[]
  security_epoch: string
  /** 当前有效执行投影 hash(12hex 短标;来自本进程快照)。快照未就绪 → null。 */
  execution_revision: string | null
  /** 本进程判定模式:true=catalog 强制(flag 开),false=影子期。 */
  enforced: boolean
}

export async function listCatalog(): Promise<CatalogOverview> {
  const rows = await query<RawRow>(
    `SELECT c.entry_id::text AS entry_id, c.model_id, c.engine, c.provider_id,
            c.upstream_model_id, c.context_window, c.capability_profile,
            c.capability_schema_version, c.state, c.lock_version,
            c.created_at, c.updated_at, c.updated_by::text AS updated_by,
            COALESCE(
              (SELECT array_agg(a.alias ORDER BY a.alias) FROM model_aliases a WHERE a.entry_id = c.entry_id),
              ARRAY[]::text[]
            ) AS aliases,
            EXISTS (SELECT 1 FROM model_pricing p WHERE p.model_id = c.model_id) AS has_pricing
       FROM model_catalog c
      ORDER BY c.model_id ASC, c.entry_id DESC`,
  )
  const epoch = await query<{ epoch: string }>(
    'SELECT epoch::text AS epoch FROM model_security_epoch WHERE id',
  )
  // 快照是**进程内**观测(不代表 DB 权威),只作诊断展示:未就绪 → null,不因此拒服务
  // (peek 不抛;列表页在 catalog unknown 时也应当能打开,否则运维连"为什么 unknown"都看不到)。
  const snap = peekModelCatalogCache()?.peek() ?? null
  return {
    entries: rows.rows.map((r) => ({
      entry_id: r.entry_id,
      model_id: r.model_id,
      engine: r.engine as ModelEngine,
      provider_id: r.provider_id,
      upstream_model_id: r.upstream_model_id,
      context_window: r.context_window,
      capability_profile: r.capability_profile,
      capability_schema_version: r.capability_schema_version,
      state: r.state as ModelCatalogState,
      lock_version: r.lock_version,
      created_at: r.created_at.toISOString(),
      updated_at: r.updated_at.toISOString(),
      updated_by: r.updated_by,
      aliases: r.aliases ?? [],
      has_pricing: r.has_pricing,
    })),
    security_epoch: epoch.rows[0]?.epoch ?? '0',
    execution_revision: snap ? snap.executionRevision.slice(0, 12) : null,
    enforced: isModelAuthorityEnforced(),
  }
}

// ─── 写(全部经状态机 + 同事务审计 + 提交后同步激活快照)──────────────────────

/**
 * 提交后同步激活本进程快照(方案 §1.2)。重建失败 → 抛:
 * 写已提交(DB 是权威,epoch 已 bump,其它进程会经 NOTIFY 收敛),但**本进程**处于 unknown
 * (fail-closed 拒新请求),不能对 admin 谎报"已生效"。
 */
async function activateSnapshotOrThrow(): Promise<void> {
  const cache = await getModelCatalogCache()
  const snap = await cache.rebuildAfterWrite()
  const violations = checkSnapshotCapabilities(snap)
  if (violations.length > 0) {
    // 单行校验已挡住绝大多数;能到这里说明**存量行**有问题(如 provider spec 改窄了上限)。
    // 不回滚(写已提交、且可能正是修复动作),但必须响亮。
    console.error('[admin/modelCatalog] snapshot capability violations:', violations)
  }
}

/** Even staged rows must be visible to a later activation. Never rebuild
 * inside the transaction, skip it after a successful commit, or turn failure
 * to publish the committed snapshot into a successful admin response. */
async function commitCatalogChange<T>(change: CatalogChange<T>): Promise<T> {
  const result = await tx(change, getModelCatalogAdminPool())
  await activateSnapshotOrThrow()
  return result
}

export async function createStaged(
  input: unknown,
  ctx: AdminOpsCtx,
): Promise<{ entry_id: string }> {
  return commitCatalogChange(planStage(input, ctx))
}

export async function activateEntry(
  entryId: string,
  expectedLockVersion: number,
  ctx: AdminOpsCtx,
): Promise<void> {
  return commitCatalogChange(planActivation(entryId, expectedLockVersion, ctx))
}

export async function disableEntry(
  entryId: string,
  expectedLockVersion: number,
  ctx: AdminOpsCtx,
): Promise<void> {
  return commitCatalogChange(planDisable(entryId, expectedLockVersion, ctx))
}

export async function switchVersion(
  input: unknown,
  expectedLockVersion: number,
  ctx: AdminOpsCtx,
): Promise<{ entry_id: string }> {
  return commitCatalogChange(planSwitch(input, expectedLockVersion, ctx))
}
