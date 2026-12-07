/**
 * P1-1 regression tests:
 *  1. Migration 20261207095945 conservatively backfills existing enabled=FALSE rows
 *     to admin_disabled=TRUE when adding admin_disabled, guarded for idempotency & lock_timeout.
 *  2. LogicalModelBindingStore read-side preserves legacy disabled semantics when
 *     admin_disabled is absent while preserving OCV5-1006 SSOT when admin_disabled is present.
 *
 * Run: npx tsx --test packages/commercial/src/db/threeLayer/__tests__/logicalModelBindingStoreP1.test.ts
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  PgLogicalModelBindingStore,
  computeEffectiveBindingEnabled,
} from '../logicalModelBindingStore.js'
import type { PgQueryResult } from '../types.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const MIGRATION_PATH = join(
  HERE,
  '../../migrations/20261207095945_model_logical_pool_bindings_admin_disabled.sql',
)

describe('P1-1: model_logical_pool_bindings admin_disabled migration & read semantics', () => {
  it('migration conservatively backfills enabled=FALSE -> admin_disabled=TRUE with lock_timeout and idempotency guard', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8')
    assert.match(sql, /^--\s*lock-timeout:\s*5s/m)
    assert.match(sql, /SET LOCAL lock_timeout = '5s';/)
    assert.match(sql, /information_schema\.columns/)
    assert.match(sql, /column_name\s*=\s*'admin_disabled'/)
    assert.match(sql, /ADD COLUMN\s+admin_disabled\s+BOOLEAN\s+NOT NULL\s+DEFAULT\s+FALSE/i)
    assert.match(
      sql,
      /UPDATE\s+model_logical_pool_bindings\s+SET\s+admin_disabled\s*=\s*TRUE\s+WHERE\s+enabled\s*=\s*FALSE\s+AND\s+admin_disabled\s*=\s*FALSE/i,
    )
  })

  it('computeEffectiveBindingEnabled conservatively honors legacy enabled=FALSE when admin_disabled is absent, and honors SSOT when present', () => {
    // 1. Legacy pre-migration row (no admin_disabled column): enabled=false MUST remain disabled even if catalog is active
    assert.equal(
      computeEffectiveBindingEnabled({
        enabled: false,
        catalog_state: 'active',
      }),
      false,
    )
    // 2. Legacy pre-migration row with enabled=true follows catalog state
    assert.equal(
      computeEffectiveBindingEnabled({
        enabled: true,
        catalog_state: 'active',
      }),
      true,
    )
    assert.equal(
      computeEffectiveBindingEnabled({
        enabled: true,
        catalog_state: 'disabled',
      }),
      false,
    )
    // 3. Post-migration row with explicit admin_disabled=true stays blocked even when catalog=active
    assert.equal(
      computeEffectiveBindingEnabled({
        enabled: true,
        admin_disabled: true,
        catalog_state: 'active',
      }),
      false,
    )
    // 4. Post-migration row with admin_disabled=false and stale enabled=false recovers when catalog=active
    assert.equal(
      computeEffectiveBindingEnabled({
        enabled: false,
        admin_disabled: false,
        catalog_state: 'active',
      }),
      true,
    )
  })

  it('SQL read expression falls back to NOT enabled when admin_disabled column is absent', async () => {
    const executedSqls: string[] = []
    const store = new PgLogicalModelBindingStore({
      async query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<PgQueryResult<R>> {
        executedSqls.push(sql)
        return { rows: [], rowCount: 0 }
      },
    })
    await store.inspectLogicalModelBindings('antigravity-gemini-4-neon')
    assert.equal(executedSqls.length, 1)
    assert.match(
      executedSqls[0]!,
      /CASE WHEN \(to_jsonb\(model_logical_pool_bindings\) \? 'admin_disabled'\) THEN COALESCE\(\(to_jsonb\(model_logical_pool_bindings\)->>'admin_disabled'\)::boolean, FALSE\) ELSE NOT model_logical_pool_bindings\.enabled END/,
    )
  })
})
