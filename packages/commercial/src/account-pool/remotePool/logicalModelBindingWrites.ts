import type { PgQueryable } from '../../db/threeLayerStateStore.js'

export function bindingTupleKey(logicalModelId: string, poolKind: string, driverId: string): string {
  return `${logicalModelId}\u0000${poolKind}\u0000${driverId}`
}

export interface BindingWrite {
  logical_model_id: string
  pool_kind: string
  driver_id: string
  canonical_model_id: string
  capabilities: string
  active: boolean
  // Only new bindings and explicit resets may upsert. All other writes must CAS the target.
  priority?: number
}

const UPSERT_PRESERVE_ADMIN_OVERRIDES_SQL = `
INSERT INTO model_logical_pool_bindings (
  logical_model_id, pool_kind, driver_id, canonical_model_id,
  priority, capabilities_json, enabled, admin_disabled
) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, FALSE)
ON CONFLICT (logical_model_id, pool_kind, driver_id) DO UPDATE SET
  capabilities_json = CASE
    WHEN model_logical_pool_bindings.canonical_model_id = EXCLUDED.canonical_model_id
    THEN EXCLUDED.capabilities_json
    ELSE model_logical_pool_bindings.capabilities_json
  END,
  enabled = CASE
    WHEN model_logical_pool_bindings.canonical_model_id = EXCLUDED.canonical_model_id
    THEN CASE
      WHEN EXCLUDED.enabled = FALSE THEN FALSE
      ELSE NOT model_logical_pool_bindings.admin_disabled
    END
    ELSE model_logical_pool_bindings.enabled
  END,
  updated_at = NOW()
RETURNING enabled`

const UPDATE_EXISTING_PRESERVE_TARGET_SQL = `
UPDATE model_logical_pool_bindings
   SET capabilities_json = $4::jsonb,
       enabled = CASE WHEN $5 = FALSE THEN FALSE ELSE NOT admin_disabled END,
       updated_at = NOW()
 WHERE logical_model_id = $1
   AND pool_kind = $2
   AND driver_id = $3
   AND canonical_model_id = $6
RETURNING enabled`

const UPSERT_OVERWRITE_ADMIN_OVERRIDES_SQL = `
INSERT INTO model_logical_pool_bindings (
  logical_model_id, pool_kind, driver_id, canonical_model_id,
  priority, capabilities_json, enabled, admin_disabled
) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, FALSE)
ON CONFLICT (logical_model_id, pool_kind, driver_id) DO UPDATE SET
  canonical_model_id = EXCLUDED.canonical_model_id,
  priority = EXCLUDED.priority,
  capabilities_json = EXCLUDED.capabilities_json,
  enabled = EXCLUDED.enabled,
  admin_disabled = FALSE,
  updated_at = NOW()
RETURNING enabled`

const BATCH_CAS_SQL = `
UPDATE model_logical_pool_bindings b
   SET capabilities_json = w.capabilities::jsonb,
       enabled = w.active AND NOT b.admin_disabled,
       updated_at = NOW()
  FROM jsonb_to_recordset($1::jsonb) AS w(
    logical_model_id text, pool_kind text, driver_id text, canonical_model_id text,
    capabilities text, active boolean
  )
 WHERE b.logical_model_id = w.logical_model_id AND b.pool_kind = w.pool_kind
   AND b.driver_id = w.driver_id AND b.canonical_model_id = w.canonical_model_id
RETURNING b.logical_model_id, b.pool_kind, b.driver_id, b.enabled`

const BATCH_UPSERT_SQL = `
INSERT INTO model_logical_pool_bindings AS b (
  logical_model_id, pool_kind, driver_id, canonical_model_id,
  priority, capabilities_json, enabled, admin_disabled
)
SELECT logical_model_id, pool_kind, driver_id, canonical_model_id,
       priority, capabilities::jsonb, active, FALSE
  FROM jsonb_to_recordset($1::jsonb) AS w(
    logical_model_id text, pool_kind text, driver_id text, canonical_model_id text,
    priority integer, capabilities text, active boolean
  )
ON CONFLICT (logical_model_id, pool_kind, driver_id) DO UPDATE SET
  canonical_model_id = CASE WHEN $2 THEN EXCLUDED.canonical_model_id ELSE b.canonical_model_id END,
  priority = CASE WHEN $2 THEN EXCLUDED.priority ELSE b.priority END,
  admin_disabled = CASE WHEN $2 THEN FALSE ELSE b.admin_disabled END,
  capabilities_json = CASE WHEN $2 OR b.canonical_model_id = EXCLUDED.canonical_model_id
    THEN EXCLUDED.capabilities_json ELSE b.capabilities_json END,
  enabled = CASE WHEN $2 THEN EXCLUDED.enabled
    WHEN b.canonical_model_id = EXCLUDED.canonical_model_id THEN EXCLUDED.enabled AND NOT b.admin_disabled
    ELSE b.enabled END,
  updated_at = NOW()
RETURNING logical_model_id, pool_kind, driver_id, enabled`

type WrittenBinding = {
  logical_model_id: string
  pool_kind: string
  driver_id: string
  enabled: boolean
}

export async function applyBindingWrites(
  pool: PgQueryable,
  writes: readonly BindingWrite[],
  overwrite: boolean,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>()
  // Keep the scalar statements for tiny deltas (no recordset serialization or regrouping).
  if (writes.length <= 4) {
    for (const w of writes) {
      const ids = [w.logical_model_id, w.pool_kind, w.driver_id]
      const cas = w.priority === undefined
      const sql = cas ? UPDATE_EXISTING_PRESERVE_TARGET_SQL
        : overwrite ? UPSERT_OVERWRITE_ADMIN_OVERRIDES_SQL : UPSERT_PRESERVE_ADMIN_OVERRIDES_SQL
      const params = cas
        ? [...ids, w.capabilities, w.active, w.canonical_model_id]
        : [...ids, w.canonical_model_id, w.priority, w.capabilities, w.active]
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- At most four ordered CAS/upsert results; full catalog rebuilds take the set path below.
      const { rows } = await pool.query<{ enabled: boolean }>(sql, params)
      if (typeof rows[0]?.enabled === 'boolean') {
        result.set(bindingTupleKey(w.logical_model_id, w.pool_kind, w.driver_id), rows[0].enabled)
      }
    }
    return result
  }

  // Derived tuples are unique and custom keys are disjoint. RETURNING order is not guaranteed.
  const cas = writes.filter((w) => w.priority === undefined)
  const upserts = writes.filter((w) => w.priority !== undefined)
  function collect(rows: readonly WrittenBinding[]): void {
    for (const row of rows) {
      result.set(bindingTupleKey(row.logical_model_id, row.pool_kind, row.driver_id), row.enabled)
    }
  }
  if (upserts.length) {
    collect((await pool.query<WrittenBinding>(BATCH_UPSERT_SQL, [JSON.stringify(upserts), overwrite])).rows)
  }
  if (cas.length) {
    collect((await pool.query<WrittenBinding>(BATCH_CAS_SQL, [JSON.stringify(cas)])).rows)
  }
  return result
}
