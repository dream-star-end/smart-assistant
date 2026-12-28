/**
 * Build one guarded change for the application's catalog transaction. Shape checks
 * run before opening a connection; cutover, state/pricing, mutation and audit
 * must all use that transaction's client. Never open a nested pool here.
 */
import type { PoolClient } from 'pg'
import { isModelAuthorityEnforced } from '../configRegistry/v3SupervisorEnv.js'
import { writeAdminAudit } from './audit.js'
import {
  type AdminOpsCtx,
  CatalogConflictError,
  CatalogCutoverRequiredError,
  CatalogNotFoundError,
  CatalogValidationError,
  normalizeVersionInput,
  validateVersionSemantics,
} from './catalogPolicy.js'

export type CatalogChange<T> = (client: PoolClient) => Promise<T>

export interface RawRow {
  entry_id: string
  model_id: string
  engine: string
  provider_id: string | null
  upstream_model_id: string | null
  context_window: number | null
  capability_profile: unknown
  capability_schema_version: number
  state: string
  lock_version: number
  created_at: Date
  updated_at: Date
  updated_by: string | null
  aliases: string[] | null
  has_pricing: boolean
}

async function loadHasPricing(client: PoolClient, modelId: string): Promise<boolean> {
  const r = await client.query<{ ok: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM model_pricing WHERE model_id = $1) AS ok',
    [modelId],
  )
  return r.rows[0]?.ok === true
}

/** 写 gate 必须与写操作处于同一事务；GET 列表不受影响。 */
async function assertCatalogWritesEnabled(client: PoolClient): Promise<void> {
  if (!isModelAuthorityEnforced()) throw new CatalogCutoverRequiredError()
  const marker = await client.query(
    `SELECT 1 FROM model_authority_deploy_state WHERE key = 'cutover'`,
  )
  if (marker.rowCount !== 1) throw new CatalogCutoverRequiredError()
}

async function loadEntry(client: PoolClient, entryId: string): Promise<RawRow> {
  const r = await client.query<RawRow>(
    `SELECT entry_id::text AS entry_id, model_id, engine, provider_id, upstream_model_id,
            context_window, capability_profile, capability_schema_version, state, lock_version,
            created_at, updated_at, updated_by::text AS updated_by,
            NULL::text[] AS aliases, FALSE AS has_pricing
       FROM model_catalog WHERE entry_id = $1::bigint`,
    [entryId],
  )
  const row = r.rows[0]
  if (!row) throw new CatalogNotFoundError(entryId)
  return row
}

/** 建 staged 行(engine 变更请用 switchVersion —— 同 model_id 的 live 行唯一)。 */
export function planStage(input: unknown, ctx: AdminOpsCtx): CatalogChange<{ entry_id: string }> {
  const v = normalizeVersionInput(input)
  // staged 期不强制价格行(可后补),其余三条现在就拦 —— 让配错在落库时就响亮。
  const violations = validateVersionSemantics(v)
  if (violations.length > 0) throw new CatalogValidationError(violations)

  return async (client) => {
    await assertCatalogWritesEnabled(client)
    const existing = await client.query(
      `SELECT 1 FROM model_catalog WHERE model_id=$1 AND state IN ('staged','active','disabled') LIMIT 1`,
      [v.model_id],
    )
    if (existing.rowCount !== 0) {
      throw new CatalogConflictError(`model '${v.model_id}' already has a live version`)
    }
    const r = await client.query<{ entry_id: string }>(
      'SELECT fn_model_stage_version($1,$2,$3,$4,$5,$6::jsonb,$7,$8::bigint)::text AS entry_id',
      [
        v.model_id,
        v.engine,
        v.provider_id,
        v.upstream_model_id,
        v.context_window,
        JSON.stringify(v.capability_profile),
        v.capability_schema_version,
        String(ctx.adminId),
      ],
    )
    const id = r.rows[0]!.entry_id
    await writeAdminAudit(client, {
      adminId: ctx.adminId,
      action: 'model_catalog.stage',
      target: `model_catalog:${id}`,
      before: null,
      after: {
        model_id: v.model_id,
        engine: v.engine,
        provider_id: v.provider_id,
        upstream_model_id: v.upstream_model_id,
        context_window: v.context_window,
        capability_profile: v.capability_profile,
        capability_schema_version: v.capability_schema_version,
        state: 'staged',
      },
      ip: ctx.ip ?? null,
      userAgent: ctx.userAgent ?? null,
    })
    return { entry_id: id }
  }
}

/** staged|disabled → active。四条语义校验 + lock_version 乐观并发。 */
export function planActivation(
  entryId: string,
  expectedLockVersion: number,
  ctx: AdminOpsCtx,
): CatalogChange<void> {
  return async (client) => {
    await assertCatalogWritesEnabled(client)
    const row = await loadEntry(client, entryId)
    if (row.state !== 'staged' && row.state !== 'disabled') {
      throw new CatalogConflictError(
        `entry ${entryId} state='${row.state}' —— 只有 staged / disabled 可以 activate`,
      )
    }
    if (row.lock_version !== expectedLockVersion) {
      throw new CatalogConflictError(
        `lock_version 不符(期望 ${expectedLockVersion},当前 ${row.lock_version})—— 有人先改了`,
      )
    }
    const v = normalizeVersionInput({
      model_id: row.model_id,
      engine: row.engine,
      provider_id: row.provider_id,
      upstream_model_id: row.upstream_model_id,
      context_window: row.context_window,
      capability_profile: row.capability_profile,
      capability_schema_version: row.capability_schema_version,
    })
    const hasPricing = await loadHasPricing(client, row.model_id)
    const violations = validateVersionSemantics(v, hasPricing)
    if (violations.length > 0) throw new CatalogValidationError(violations)

    await client.query('SELECT fn_model_activate_entry($1::bigint,$2,$3::bigint)', [
      entryId,
      expectedLockVersion,
      String(ctx.adminId),
    ])
    await writeAdminAudit(client, {
      adminId: ctx.adminId,
      action: 'model_catalog.activate',
      target: `model_catalog:${entryId}`,
      before: { state: row.state, lock_version: row.lock_version },
      after: { state: 'active', model_id: row.model_id },
      ip: ctx.ip ?? null,
      userAgent: ctx.userAgent ?? null,
    })
  }
}

/** active → disabled(下线:epoch bump → 全链失效,在飞请求下一次 fence 即被拒)。 */
export function planDisable(
  entryId: string,
  expectedLockVersion: number,
  ctx: AdminOpsCtx,
): CatalogChange<void> {
  return async (client) => {
    await assertCatalogWritesEnabled(client)
    const row = await loadEntry(client, entryId)
    if (row.state !== 'active') {
      throw new CatalogConflictError(
        `entry ${entryId} state='${row.state}' —— 只有 active 可以 disable`,
      )
    }
    if (row.lock_version !== expectedLockVersion) {
      throw new CatalogConflictError(
        `lock_version 不符(期望 ${expectedLockVersion},当前 ${row.lock_version})`,
      )
    }
    await client.query('SELECT fn_model_disable_entry($1::bigint,$2,$3::bigint)', [
      entryId,
      expectedLockVersion,
      String(ctx.adminId),
    ])
    await writeAdminAudit(client, {
      adminId: ctx.adminId,
      action: 'model_catalog.disable',
      target: `model_catalog:${entryId}`,
      before: { state: 'active', lock_version: row.lock_version },
      after: { state: 'disabled', model_id: row.model_id },
      ip: ctx.ip ?? null,
      userAgent: ctx.userAgent ?? null,
    })
  }
}

/**
 * 版本切换(engine / execution 字段变更)—— 单事务存储过程 fn_model_switch_version:
 * 旧 active→disabled → 建新 staged → alias 重指 → 旧→retired → 新→active(仅当旧是 active)。
 *
 * **校验必须在调用存储过程之前**:旧行是 active 时,新行会在同一事务里直接 active —— 没有
 * 中间人再拦一道。故这里跑的是**完整激活校验**(含价格行),而不是 staged 的宽松版。
 */
export function planSwitch(
  input: unknown,
  expectedLockVersion: number,
  ctx: AdminOpsCtx,
): CatalogChange<{ entry_id: string }> {
  const v = normalizeVersionInput(input)
  return async (client) => {
    await assertCatalogWritesEnabled(client)
    // 锁住当前 live 行(staged/active/disabled),乐观并发按它的 lock_version 判。
    const cur = await client.query<{ entry_id: string; state: string; lock_version: number }>(
      `SELECT entry_id::text AS entry_id, state, lock_version
         FROM model_catalog
        WHERE model_id = $1 AND state IN ('staged','active','disabled')
        ORDER BY (state = 'active') DESC, (state = 'staged') DESC, entry_id DESC
        LIMIT 1`,
      [v.model_id],
    )
    const live = cur.rows[0]
    if (!live) {
      throw new CatalogConflictError(
        `model '${v.model_id}' 没有 live 行(staged/active/disabled)—— 新模型请用 POST /model-catalog 建 staged`,
      )
    }
    if (live.lock_version !== expectedLockVersion) {
      throw new CatalogConflictError(
        `lock_version 不符(期望 ${expectedLockVersion},当前 ${live.lock_version})`,
      )
    }
    const hasPricing = await loadHasPricing(client, v.model_id)
    // 完整激活校验:存储过程可能把新行直接推到 active。
    const violations = validateVersionSemantics(v, hasPricing)
    if (violations.length > 0) throw new CatalogValidationError(violations)

    const r = await client.query<{ entry_id: string }>(
      'SELECT fn_model_switch_version($1, $2, $3, $4, $5, $6::jsonb, $7, $8::bigint, $9)::text AS entry_id',
      [
        v.model_id,
        v.engine,
        v.provider_id,
        v.upstream_model_id,
        v.context_window,
        JSON.stringify(v.capability_profile),
        v.capability_schema_version,
        String(ctx.adminId),
        expectedLockVersion,
      ],
    )
    const newId = r.rows[0]!.entry_id
    await writeAdminAudit(client, {
      adminId: ctx.adminId,
      action: 'model_catalog.switch',
      target: `model_catalog:${newId}`,
      before: { entry_id: live.entry_id, state: live.state, lock_version: live.lock_version },
      after: {
        entry_id: newId,
        model_id: v.model_id,
        engine: v.engine,
        provider_id: v.provider_id,
        upstream_model_id: v.upstream_model_id,
        context_window: v.context_window,
        capability_profile: v.capability_profile,
        capability_schema_version: v.capability_schema_version,
      },
      ip: ctx.ip ?? null,
      userAgent: ctx.userAgent ?? null,
    })
    return { entry_id: newId }
  }
}
