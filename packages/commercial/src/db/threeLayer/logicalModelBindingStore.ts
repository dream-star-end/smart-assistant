/**
 * OCV5-890 / OCV5-928 — `PgLogicalModelBindingStore` (`model_logical_pool_bindings`).
 *
 * Layer: platform-pg (L2, subdomain db-core rank 0).
 * Zero `process.env`; zero dynamic SQL interpolation; all functions <= 85L, CC <= 15.
 */
import {
  resolveLogicalModelId,
  type InferencePoolKind,
  type LogicalModelCapability,
  type LogicalModelPoolBinding,
} from '@openclaude/protocol'
import {
  DRIVER_ID_RE,
  INFERENCE_POOL_SET,
  MODEL_ID_RE,
  assertCondition,
  parseJsonValue,
  withTransaction,
  type InspectedModelPoolBindings,
  type PgQueryable,
  type PgTransactionPool,
  type ResolvedModelPoolBindings,
} from './types.js'

export function logicalModelBindingAdvisoryLockKey(logicalModelId: string): string {
  return `model-binding:${logicalModelId}`
}

function isPgTransactionPool(pool: PgQueryable): pool is PgTransactionPool {
  return typeof Reflect.get(pool, 'connect') === 'function'
}

async function withModelBindingLock<T>(
  pool: PgQueryable,
  logicalModelId: string,
  fn: (queryable: PgQueryable) => Promise<T>,
): Promise<T> {
  if (!isPgTransactionPool(pool)) {
    return fn(pool)
  }
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      logicalModelBindingAdvisoryLockKey(logicalModelId),
    ])
    return fn(client)
  })
}

interface BindingRow extends Record<string, unknown> {
  logical_model_id: string
  pool_kind: string
  driver_id: string
  canonical_model_id: string
  priority: string | number
  capabilities_json: unknown
  enabled: boolean
  binding_enabled?: boolean
  admin_disabled?: boolean
  catalog_state?: string | null
}

export interface BindingDiagnosticEntry {
  readonly logicalModelId: string
  readonly poolKind: InferencePoolKind
  readonly driverId: string
  readonly canonicalModelId: string
  readonly bindingEnabled: boolean
  readonly adminDisabled: boolean
  readonly catalogState: string | null
  readonly effectiveEnabled: boolean
}

export interface InspectedModelPoolBindingsWithDiagnostics extends InspectedModelPoolBindings {
  readonly bindingDiagnostics: readonly BindingDiagnosticEntry[]
}

/**
 * Single-source-of-truth effective availability for a logical-model pool binding:
 * 1. Explicit admin disable (`admin_disabled === true`) ALWAYS blocks.
 * 2. On pre-migration rows lacking `admin_disabled` (`admin_disabled === undefined`),
 *    conservatively honor `enabled === false` so legacy manual disables stay disabled.
 * 3. When a matching `model_catalog` row exists (`catalog_state != null`), availability is
 *    governed solely by `catalog_state === 'active'`, ignoring stale `enabled` cache values.
 * 4. For unmanaged / non-catalog bindings (`catalog_state == null`), safely falls back to
 *    `Boolean(row.enabled)`.
 */
export function computeEffectiveBindingEnabled(row: {
  readonly enabled: boolean
  readonly admin_disabled?: boolean
  readonly catalog_state?: string | null
}): boolean {
  if (row.admin_disabled === true) {
    return false
  }
  if (row.admin_disabled === undefined && row.enabled === false) {
    return false
  }
  if (typeof row.catalog_state === 'string' && row.catalog_state.length > 0) {
    return row.catalog_state === 'active'
  }
  return Boolean(row.enabled)
}

const ADMIN_DISABLED_EXPR =
  "CASE WHEN (to_jsonb(model_logical_pool_bindings) ? 'admin_disabled') " +
  "THEN COALESCE((to_jsonb(model_logical_pool_bindings)->>'admin_disabled')::boolean, FALSE) " +
  'ELSE NOT model_logical_pool_bindings.enabled END'

const EFFECTIVE_ENABLED_EXPR = [
  'CASE',
  'WHEN',
  ADMIN_DISABLED_EXPR,
  'THEN FALSE',
  "WHEN mc.state IS NOT NULL THEN (mc.state = 'active')",
  'ELSE model_logical_pool_bindings.enabled',
  'END',
].join(' ')

const SELECT_BINDING_WITH_CATALOG_PREFIX = [
  'SELECT model_logical_pool_bindings.logical_model_id,',
  'model_logical_pool_bindings.pool_kind,',
  'model_logical_pool_bindings.driver_id,',
  'model_logical_pool_bindings.canonical_model_id,',
  'model_logical_pool_bindings.priority,',
  'model_logical_pool_bindings.capabilities_json,',
  EFFECTIVE_ENABLED_EXPR,
  'AS enabled,',
  'model_logical_pool_bindings.enabled AS binding_enabled,',
  ADMIN_DISABLED_EXPR,
  'AS admin_disabled,',
  'mc.state AS catalog_state',
  'FROM model_logical_pool_bindings',
  'LEFT JOIN LATERAL (',
  'SELECT c.state FROM model_catalog c',
  'WHERE c.model_id = model_logical_pool_bindings.canonical_model_id',
  "ORDER BY (c.state = 'active') DESC, (c.state = 'staged') DESC, (c.state = 'disabled') DESC, c.entry_id DESC",
  'LIMIT 1',
  ') mc ON TRUE',
].join(' ')

const SELECT_ENABLED_REMOTE_SQL = [
  SELECT_BINDING_WITH_CATALOG_PREFIX,
  "WHERE logical_model_id = $1 AND pool_kind = 'remote_pool' AND (",
  EFFECTIVE_ENABLED_EXPR,
  ') = TRUE ORDER BY priority ASC, driver_id ASC',
].join(' ')

const SELECT_ENABLED_ALL_POOLS_SQL = [
  SELECT_BINDING_WITH_CATALOG_PREFIX,
  'WHERE logical_model_id = $1 AND (',
  EFFECTIVE_ENABLED_EXPR,
  ') = TRUE ORDER BY priority ASC, driver_id ASC',
].join(' ')

const INSPECT_REMOTE_FOR_SHARE_SQL = [
  SELECT_BINDING_WITH_CATALOG_PREFIX,
  "WHERE logical_model_id = $1 AND pool_kind = 'remote_pool'",
  'ORDER BY priority ASC, driver_id ASC FOR SHARE OF model_logical_pool_bindings',
].join(' ')

const INSPECT_REMOTE_SQL = [
  SELECT_BINDING_WITH_CATALOG_PREFIX,
  "WHERE logical_model_id = $1 AND pool_kind = 'remote_pool'",
  'ORDER BY priority ASC, driver_id ASC',
].join(' ')

const INSPECT_ALL_FOR_SHARE_SQL = [
  SELECT_BINDING_WITH_CATALOG_PREFIX,
  'WHERE logical_model_id = $1',
  'ORDER BY priority ASC, driver_id ASC FOR SHARE OF model_logical_pool_bindings',
].join(' ')

const INSPECT_ALL_SQL = [
  SELECT_BINDING_WITH_CATALOG_PREFIX,
  'WHERE logical_model_id = $1 ORDER BY priority ASC, driver_id ASC',
].join(' ')

const LIST_ALL_ENABLED_SQL = [
  SELECT_BINDING_WITH_CATALOG_PREFIX,
  'WHERE (',
  EFFECTIVE_ENABLED_EXPR,
  ') = TRUE ORDER BY logical_model_id ASC, priority ASC, driver_id ASC',
].join(' ')

function isMissingAdminDisabledColumnError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const pgErr = err as { code?: unknown; message?: unknown }
  return (
    pgErr.code === '42703' &&
    typeof pgErr.message === 'string' &&
    pgErr.message.includes('admin_disabled')
  )
}

const UPSERT_POOL_BINDING_SQL = `INSERT INTO model_logical_pool_bindings (
   logical_model_id, pool_kind, driver_id, canonical_model_id,
   priority, capabilities_json, enabled, admin_disabled
 ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, NOT $7::boolean)
 ON CONFLICT (logical_model_id, pool_kind, driver_id) DO UPDATE SET
   canonical_model_id = EXCLUDED.canonical_model_id,
   priority = EXCLUDED.priority,
   capabilities_json = EXCLUDED.capabilities_json,
   enabled = EXCLUDED.enabled,
   admin_disabled = EXCLUDED.admin_disabled,
   updated_at = NOW()
 RETURNING logical_model_id, pool_kind, driver_id, canonical_model_id,
           priority, capabilities_json, enabled, admin_disabled`

const UPSERT_POOL_BINDING_LEGACY_SQL = `INSERT INTO model_logical_pool_bindings (
   logical_model_id, pool_kind, driver_id, canonical_model_id,
   priority, capabilities_json, enabled
 ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
 ON CONFLICT (logical_model_id, pool_kind, driver_id) DO UPDATE SET
   canonical_model_id = EXCLUDED.canonical_model_id,
   priority = EXCLUDED.priority,
   capabilities_json = EXCLUDED.capabilities_json,
   enabled = EXCLUDED.enabled,
   updated_at = NOW()
 RETURNING logical_model_id, pool_kind, driver_id, canonical_model_id,
           priority, capabilities_json, enabled`

const SET_POOL_BINDING_ENABLED_SQL = `UPDATE model_logical_pool_bindings
    SET enabled = $4,
        admin_disabled = NOT $4::boolean,
        updated_at = NOW()
  WHERE logical_model_id = $1
    AND pool_kind = $2
    AND driver_id = $3
  RETURNING binding_id`

const SET_POOL_BINDING_ENABLED_LEGACY_SQL = `UPDATE model_logical_pool_bindings
    SET enabled = $4,
        updated_at = NOW()
  WHERE logical_model_id = $1
    AND pool_kind = $2
    AND driver_id = $3
  RETURNING binding_id`

function mapBindingRow(row: BindingRow): LogicalModelPoolBinding {
  const parsedCaps = parseJsonValue(row.capabilities_json)
  const capabilities = (
    parsedCaps && typeof parsedCaps === 'object' && !Array.isArray(parsedCaps)
      ? Object.freeze({ ...(parsedCaps as LogicalModelCapability) })
      : Object.freeze({
          logicalModel: String(row.logical_model_id),
          supportsVision: false,
          supportedEfforts: Object.freeze([]),
          defaultEffort: null,
          supportedServiceTiers: Object.freeze([]),
          supportsReadOnly: false,
          supportsConsultTurn: false,
          supportsHermeticNoTools: false,
          supportsSwarm: false,
        })
  ) as LogicalModelCapability

  return Object.freeze({
    logicalModelId: String(row.logical_model_id),
    poolKind: row.pool_kind as InferencePoolKind,
    driverId: String(row.driver_id),
    canonicalModelId: String(row.canonical_model_id),
    priority: Number(row.priority),
    capabilities,
    enabled: computeEffectiveBindingEnabled(row),
  })
}

function mapBindingDiagnostic(row: BindingRow): BindingDiagnosticEntry {
  const bindingEnabled =
    typeof row.binding_enabled === 'boolean' ? row.binding_enabled : Boolean(row.enabled)
  const adminDisabled = row.admin_disabled === true
  const catalogState =
    typeof row.catalog_state === 'string' && row.catalog_state.length > 0
      ? row.catalog_state
      : null
  return Object.freeze({
    logicalModelId: String(row.logical_model_id),
    poolKind: row.pool_kind as InferencePoolKind,
    driverId: String(row.driver_id),
    canonicalModelId: String(row.canonical_model_id),
    bindingEnabled,
    adminDisabled,
    catalogState,
    effectiveEnabled: computeEffectiveBindingEnabled(row),
  })
}

export class PgLogicalModelBindingStore {
  private readonly pool: PgQueryable

  constructor(pool: PgQueryable) {
    this.pool = pool
  }

  async resolveBindingsForModel(rawModelId: string): Promise<ResolvedModelPoolBindings> {
    const resolved = resolveLogicalModelId(rawModelId)
    const sql = resolved.isLegacyRemoteAlias
      ? SELECT_ENABLED_REMOTE_SQL
      : SELECT_ENABLED_ALL_POOLS_SQL
    const res = await this.pool.query<BindingRow>(sql, [resolved.logicalModel])
    const bindings = res.rows.map(mapBindingRow).filter((b) => b.enabled)
    return Object.freeze({
      resolved,
      bindings: Object.freeze(bindings),
    })
  }

  /**
   * N01: Authoritative binding inspection distinguishing unconfigured, all-disabled, and read error.
   * Joins `model_catalog` so effective availability is governed by `NOT admin_disabled AND catalog.state = 'active'`
   * (with safe fallback to `b.enabled` when unmanaged / absent from catalog).
   */
  async inspectLogicalModelBindings(
    rawModelId: string,
    opts?: { readonly forShare?: boolean },
  ): Promise<InspectedModelPoolBindingsWithDiagnostics> {
    const resolved = resolveLogicalModelId(rawModelId)
    const forShare = opts?.forShare === true
    const sql = resolved.isLegacyRemoteAlias
      ? forShare
        ? INSPECT_REMOTE_FOR_SHARE_SQL
        : INSPECT_REMOTE_SQL
      : forShare
        ? INSPECT_ALL_FOR_SHARE_SQL
        : INSPECT_ALL_SQL
    const res = await this.pool.query<BindingRow>(sql, [resolved.logicalModel])
    const allConfiguredBindings = Object.freeze(res.rows.map(mapBindingRow))
    const bindingDiagnostics = Object.freeze(res.rows.map(mapBindingDiagnostic))
    const enabledBindings = Object.freeze(allConfiguredBindings.filter((b) => b.enabled))
    const totalCount = allConfiguredBindings.length
    return Object.freeze({
      status: totalCount === 0 ? ('unconfigured' as const) : ('configured' as const),
      resolved,
      bindings: enabledBindings,
      enabledBindings,
      allConfiguredBindings,
      bindingDiagnostics,
      totalCount,
      hasConfiguredBindings: totalCount > 0,
    })
  }

  async resolveBindingsStateForModel(
    rawModelId: string,
  ): Promise<InspectedModelPoolBindingsWithDiagnostics> {
    return this.inspectLogicalModelBindings(rawModelId)
  }

  async upsertPoolBinding(binding: LogicalModelPoolBinding): Promise<LogicalModelPoolBinding> {
    assertCondition(
      typeof binding.logicalModelId === 'string' && MODEL_ID_RE.test(binding.logicalModelId),
      'MODEL_BINDING_LOGICAL_ID_INVALID',
    )
    assertCondition(INFERENCE_POOL_SET.has(binding.poolKind), 'MODEL_BINDING_POOL_KIND_INVALID')
    assertCondition(
      typeof binding.driverId === 'string' && DRIVER_ID_RE.test(binding.driverId),
      'MODEL_BINDING_DRIVER_ID_INVALID',
    )
    assertCondition(
      typeof binding.canonicalModelId === 'string' && MODEL_ID_RE.test(binding.canonicalModelId),
      'MODEL_BINDING_CANONICAL_ID_INVALID',
    )
    assertCondition(
      typeof binding.priority === 'number' && Number.isSafeInteger(binding.priority),
      'MODEL_BINDING_PRIORITY_INVALID',
    )

    const params = [
      binding.logicalModelId,
      binding.poolKind,
      binding.driverId,
      binding.canonicalModelId,
      binding.priority,
      JSON.stringify(binding.capabilities),
      binding.enabled,
    ]
    try {
      return await withModelBindingLock(this.pool, binding.logicalModelId, async (queryable) => {
        const res = await queryable.query<BindingRow>(UPSERT_POOL_BINDING_SQL, params)
        return mapBindingRow(res.rows[0]!)
      })
    } catch (err) {
      if (!isMissingAdminDisabledColumnError(err)) throw err
      return await withModelBindingLock(this.pool, binding.logicalModelId, async (queryable) => {
        const res = await queryable.query<BindingRow>(UPSERT_POOL_BINDING_LEGACY_SQL, params)
        return mapBindingRow(res.rows[0]!)
      })
    }
  }

  async setPoolBindingEnabled(
    logicalModelId: string,
    poolKind: InferencePoolKind,
    driverId: string,
    enabled: boolean,
  ): Promise<boolean> {
    assertCondition(MODEL_ID_RE.test(logicalModelId), 'MODEL_BINDING_LOGICAL_ID_INVALID')
    assertCondition(INFERENCE_POOL_SET.has(poolKind), 'MODEL_BINDING_POOL_KIND_INVALID')
    assertCondition(DRIVER_ID_RE.test(driverId), 'MODEL_BINDING_DRIVER_ID_INVALID')

    const params = [logicalModelId, poolKind, driverId, enabled]
    try {
      return await withModelBindingLock(this.pool, logicalModelId, async (queryable) => {
        const res = await queryable.query<{ binding_id: string | number }>(
          SET_POOL_BINDING_ENABLED_SQL,
          params,
        )
        return res.rows.length > 0
      })
    } catch (err) {
      if (!isMissingAdminDisabledColumnError(err)) throw err
      return await withModelBindingLock(this.pool, logicalModelId, async (queryable) => {
        const res = await queryable.query<{ binding_id: string | number }>(
          SET_POOL_BINDING_ENABLED_LEGACY_SQL,
          params,
        )
        return res.rows.length > 0
      })
    }
  }

  async listAllEnabledBindings(): Promise<readonly LogicalModelPoolBinding[]> {
    const res = await this.pool.query<BindingRow>(LIST_ALL_ENABLED_SQL)
    return Object.freeze(res.rows.map(mapBindingRow).filter((b) => b.enabled))
  }
}
