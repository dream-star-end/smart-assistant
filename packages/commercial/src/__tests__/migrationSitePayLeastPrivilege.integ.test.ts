import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client, Pool, type QueryResult } from 'pg'
import { closePool, resetPool, setPoolOverride } from '../db/index.js'
import { runMigrations } from '../db/migrate.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = path.resolve(HERE, '../db/migrations')
const ROLLBACKS_DIR = path.resolve(HERE, '../db/rollbacks')

const ALL_SITE_PAY_TABLES = [
  'site_payment_configs',
  'site_payment_applications',
  'site_pay_daily_usage',
  'site_payment_orders',
  'site_pay_refunds',
  'site_creator_accounts',
  'creator_earning_ledger',
  'site_earnings_transfers',
  'creator_payout_requests',
  'site_pay_patrol_alerts',
] as const

const MUTABLE_SITE_PAY_TABLES = [
  'site_payment_configs',
  'site_payment_applications',
  'site_pay_daily_usage',
  'site_payment_orders',
  'site_pay_refunds',
  'site_creator_accounts',
  'creator_payout_requests',
  'site_pay_patrol_alerts',
] as const

const APPEND_ONLY_TABLES = ['creator_earning_ledger', 'site_earnings_transfers'] as const
const ALL_SITE_PAY_SEQUENCES = [
  'site_payment_orders_id_seq',
  'creator_earning_ledger_id_seq',
] as const

const BASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55432/openclaude_test'
const DEDICATED_DB = `oc_sitepay_priv_${process.pid}_test`
const CUTOVER_ROLE = `oc_sitepay_cutover_app_${process.pid}`
const PUBLIC_READER_ROLE = `oc_sitepay_public_reader_${process.pid}`
const AUX_DEFACL_ROLE = `pgops_sitepay_aux_${process.pid}`
const DEPLOY_PROBE_ROLE = `oc_sitepay_deploy_probe_${process.pid}`
const ADMIN_PROBE_ROLE = `oc_sitepay_admin_probe_${process.pid}`
const ROLE_LOCK_KEY = 0x5349_5445_5041_59n

function withDb(rawUrl: string, dbName: string): string {
  const u = new URL(rawUrl)
  u.pathname = `/${dbName}`
  return u.toString()
}

let adminPool: Pool | null = null
let testPool: Pool | null = null
let observerPool: Pool | null = null
let lockClient: Client | null = null
let canCreateRole = false
let hadPreexistingOpenclaudeApp = false

async function readMig(name: string): Promise<string> {
  return readFile(path.join(MIGRATIONS_DIR, `${name}.sql`), 'utf8')
}

async function readRollback(name: string): Promise<string> {
  return readFile(path.join(ROLLBACKS_DIR, `${name}.sql`), 'utf8')
}

async function ensureOpenclaudeAppPresent(pool: Pool): Promise<void> {
  if (!canCreateRole) return
  const existing = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app'")
  if (existing.rowCount === 0) {
    await pool.query('CREATE ROLE openclaude_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN')
  }
  await pool.query('GRANT USAGE ON SCHEMA public TO openclaude_app')
  await pool.query(`
    DO $$
    BEGIN
      IF to_regclass('public.orders') IS NOT NULL THEN
        GRANT SELECT, INSERT, UPDATE ON TABLE public.orders TO openclaude_app;
      END IF;
      IF to_regclass('public.credit_ledger') IS NOT NULL THEN
        GRANT SELECT, INSERT ON TABLE public.credit_ledger TO openclaude_app;
      END IF;
    END $$;
  `)
}

async function dropOpenclaudeAppIfTestOwned(pool: Pool): Promise<void> {
  if (!canCreateRole || hadPreexistingOpenclaudeApp) return
  await pool.query('DROP OWNED BY openclaude_app').catch(() => undefined)
  await pool.query('DROP ROLE IF EXISTS openclaude_app').catch(() => undefined)
}

async function resetSchema(pool: Pool): Promise<void> {
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE')
  await pool.query('CREATE SCHEMA public')
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto')
  await pool.query(`
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE users (id BIGSERIAL PRIMARY KEY);
    CREATE TABLE user_sites (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id BIGINT NOT NULL REFERENCES users(id)
    );
    CREATE TABLE credit_ledger (
      id BIGSERIAL PRIMARY KEY,
      reason TEXT NOT NULL DEFAULT 'chat',
      CONSTRAINT credit_ledger_reason_check CHECK (reason IN (
        'topup', 'chat', 'agent_chat', 'agent_subscription', 'refund', 'admin_adjust', 'promotion',
        'minimax_media', 'image_generation', 'subscription', 'subscription_expire', 'pack', 'muse_media',
        'media_studio'
      ))
    );
    CREATE TABLE orders (
      id BIGSERIAL PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'hupijiao',
      provider_order TEXT,
      CONSTRAINT orders_provider_check CHECK (provider IN ('hupijiao'))
    );
    CREATE TABLE model_catalog (id BIGSERIAL PRIMARY KEY);
    CREATE TABLE model_aliases (id BIGSERIAL PRIMARY KEY);
    CREATE TABLE model_security_epoch (id BOOLEAN PRIMARY KEY DEFAULT TRUE);
    CREATE TABLE model_runtime_requirements (id BIGSERIAL PRIMARY KEY);
    CREATE TABLE model_authority_deploy_state (id BIGSERIAL PRIMARY KEY);
    CREATE TABLE model_pricing (model_id TEXT PRIMARY KEY);
    CREATE TABLE model_visibility_grants (id BIGSERIAL PRIMARY KEY);
    CREATE OR REPLACE FUNCTION fn_model_stage_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_switch_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT, INTEGER) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_activate(TEXT, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_disable(TEXT, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_activate_entry(BIGINT, INTEGER, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_disable_entry(BIGINT, INTEGER, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_retire_entry(BIGINT, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_drop_staged(TEXT, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_alias_set(TEXT, TEXT, BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_alias_remove(TEXT) RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE OR REPLACE FUNCTION fn_model_authority_grant_app_role(p_role TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p_role) THEN
        RAISE EXCEPTION 'fn_model_authority_grant_app_role: role % does not exist', p_role USING ERRCODE = 'undefined_object';
      END IF;
      EXECUTE format('REVOKE ALL ON TABLE model_catalog, model_aliases, model_security_epoch, model_runtime_requirements, model_authority_deploy_state FROM %I', p_role);
      EXECUTE format('GRANT SELECT ON TABLE model_catalog, model_aliases, model_security_epoch, model_runtime_requirements TO %I', p_role);
    END $$;
  `)
}

async function assertPublicZeroPrivileges(
  pool: Pool,
  tables: ReadonlyArray<string>,
  sequences: ReadonlyArray<string> = [],
): Promise<void> {
  for (const t of tables) {
    const res = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM pg_class c,
              LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
        WHERE c.oid = to_regclass($1)
          AND a.grantee = 0`,
      [`public.${t}`],
    )
    assert.equal(res.rows[0]?.cnt, '0', `PUBLIC must hold ZERO table privileges on ${t}`)

    const colRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM pg_attribute att,
              LATERAL aclexplode(att.attacl) a
        WHERE att.attrelid = to_regclass($1)
          AND att.attnum > 0
          AND NOT att.attisdropped
          AND att.attacl IS NOT NULL
          AND a.grantee = 0`,
      [`public.${t}`],
    )
    assert.equal(colRes.rows[0]?.cnt, '0', `PUBLIC must hold ZERO column privileges on ${t}`)
  }

  for (const s of sequences) {
    const seqRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM pg_class c,
              LATERAL aclexplode(COALESCE(c.relacl, acldefault('s', c.relowner))) a
        WHERE c.oid = to_regclass($1)
          AND a.grantee = 0`,
      [`public.${s}`],
    )
    assert.equal(seqRes.rows[0]?.cnt, '0', `PUBLIC must hold ZERO sequence privileges on ${s}`)
  }
}

async function assertRoleLeastPrivilege(
  pool: Pool,
  role: string,
  tables: ReadonlyArray<string>,
  appendOnly: ReadonlyArray<string>,
): Promise<void> {
  for (const t of tables) {
    const r = await pool.query<{
      del: boolean
      trunc: boolean
      ref: boolean
      trig: boolean
    }>(
      `SELECT has_table_privilege($1, $2, 'DELETE') AS del,
              has_table_privilege($1, $2, 'TRUNCATE') AS trunc,
              has_table_privilege($1, $2, 'REFERENCES') AS ref,
              has_table_privilege($1, $2, 'TRIGGER') AS trig`,
      [role, `public.${t}`],
    )
    assert.equal(r.rows[0]?.del, false, `${role} must NOT hold DELETE on ${t}`)
    assert.equal(r.rows[0]?.trunc, false, `${role} must NOT hold TRUNCATE on ${t}`)
    assert.equal(r.rows[0]?.ref, false, `${role} must NOT hold REFERENCES on ${t}`)
    assert.equal(r.rows[0]?.trig, false, `${role} must NOT hold TRIGGER on ${t}`)
  }
  for (const t of appendOnly) {
    const r = await pool.query<{ upd: boolean; col_upd: boolean }>(
      `SELECT has_table_privilege($1, $2, 'UPDATE') AS upd,
              has_any_column_privilege($1, $2, 'UPDATE') AS col_upd`,
      [role, `public.${t}`],
    )
    assert.equal(r.rows[0]?.upd, false, `${role} must NOT hold UPDATE on append-only ${t}`)
    assert.equal(
      r.rows[0]?.col_upd,
      false,
      `${role} must NOT hold column UPDATE on append-only ${t}`,
    )
  }
}

before(async () => {
  assert.ok(
    new URL(BASE_URL).pathname.endsWith('_test'),
    'isolated *_test TEST_DATABASE_URL required',
  )
  adminPool = new Pool({ connectionString: withDb(BASE_URL, 'postgres'), max: 2 })
  lockClient = new Client({ connectionString: withDb(BASE_URL, 'postgres') })
  await lockClient.connect()
  await lockClient.query('SELECT pg_advisory_lock($1)', [ROLE_LOCK_KEY])

  await adminPool.query(`DROP DATABASE IF EXISTS "${DEDICATED_DB}"`)
  await adminPool.query(`CREATE DATABASE "${DEDICATED_DB}"`)
  testPool = new Pool({ connectionString: withDb(BASE_URL, DEDICATED_DB), max: 4 })
  observerPool = new Pool({ connectionString: withDb(BASE_URL, DEDICATED_DB), max: 2 })
  testPool.on('error', () => undefined)
  observerPool.on('error', () => undefined)
  setPoolOverride(testPool)

  const roleCheck = await testPool.query<{ ok: boolean }>(
    'SELECT (rolsuper OR rolcreaterole) AS ok FROM pg_roles WHERE rolname = current_user',
  )
  canCreateRole = Boolean(roleCheck.rows[0]?.ok)
  if (canCreateRole) {
    const existing = await testPool.query("SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app'")
    hadPreexistingOpenclaudeApp = (existing.rowCount ?? 0) > 0
  }
})

after(async () => {
  try {
    if (testPool && canCreateRole) {
      for (const r of [
        CUTOVER_ROLE,
        PUBLIC_READER_ROLE,
        AUX_DEFACL_ROLE,
        DEPLOY_PROBE_ROLE,
        ADMIN_PROBE_ROLE,
      ]) {
        await testPool.query(`DROP OWNED BY "${r}"`).catch(() => undefined)
        await testPool.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined)
      }
      await dropOpenclaudeAppIfTestOwned(testPool)
    }
  } finally {
    if (observerPool) {
      await observerPool.end().catch(() => undefined)
      observerPool = null
    }
    await closePool().catch(() => undefined)
    await resetPool().catch(() => undefined)
    if (testPool) {
      await testPool.end().catch(() => undefined)
      testPool = null
    }
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS "${DEDICATED_DB}"`).catch(() => undefined)
      await adminPool.end().catch(() => undefined)
      adminPool = null
    }
    if (lockClient) {
      await lockClient
        .query('SELECT pg_advisory_unlock($1)', [ROLE_LOCK_KEY])
        .catch(() => undefined)
      await lockClient.end().catch(() => undefined)
      lockClient = null
    }
  }
})

test('1) partially-upgraded DB recorded up to 150003 (and even with legacy 140850 already recorded) strips ALL PUBLIC table/column/sequence grants in 140855 BEFORE 150004 aborts on duplicate orders', async () => {
  assert.ok(testPool && observerPool)
  await resetSchema(testPool)
  await ensureOpenclaudeAppPresent(testPool)

  const synthDir = await mkdtemp(path.join(tmpdir(), 'oc-sitepay-partial-'))
  try {
    const chain = [
      '20261209140850_pre_revoke_site_pay_runtime_delete',
      '20261209140855_pre_revoke_site_pay_public_privileges',
      '20261209140858_pre_scope_site_pay_role_cutover',
      '20261209140860_site_pay_install_dml_guards',
      '20261209140900_site_pay_plan_b_tables',
      '20261209140950_site_pay_plan_b_refunds_alerts',
      '20261209141000_site_pay_plan_b',
      '20261209141001_site_pay_credit_ledger_add_check',
      '20261209141002_site_pay_credit_ledger_validate',
      '20261209141003_site_pay_credit_ledger_swap',
      '20261209150001_orders_provider_add_check',
      '20261209150002_orders_provider_validate',
      '20261209150003_orders_provider_swap',
      '20261209150004_orders_provider_order_unique_idx',
      '20261209151000_revoke_site_earnings_runtime_write',
      '20261210034000_revoke_site_pay_balance_runtime_delete',
      '20261210041500_revoke_site_pay_all_runtime_delete',
      '20261210063000_revoke_site_pay_public_all_privileges',
      '20261210084500_scope_site_pay_role_cutover',
    ]
    for (const v of chain) {
      let sql = await readMig(v)
      if (
        v === '20261209140850_pre_revoke_site_pay_runtime_delete' ||
        v === '20261209140900_site_pay_plan_b_tables'
      ) {
        sql = sql.replace(
          '-- order-dependency: 20261208160001_tape_payload_compression_and_tier',
          '-- order-dependency: none (synthetic isolated prefix test)',
        )
      }
      await writeFile(path.join(synthDir, `${v}.sql`), sql, 'utf8')
    }

    await testPool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `)
    // Simulate a partially-upgraded DB that ALREADY recorded 140850, 140855, and 140900..150003!
    await testPool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
    await testPool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
    await testPool.query('INSERT INTO schema_migrations (version) VALUES ($1), ($2)', [
      '20261209140850_pre_revoke_site_pay_runtime_delete',
      '20261209140855_pre_revoke_site_pay_public_privileges',
    ])
    for (const pre of chain.slice(4, 13)) {
      await testPool.query(await readMig(pre))
      await testPool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [pre])
    }

    await testPool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${ALL_SITE_PAY_TABLES.join(', ')} TO PUBLIC`,
    )
    await testPool.query(
      'GRANT UPDATE (available_cents, frozen_cents) ON TABLE site_creator_accounts TO PUBLIC',
    )
    await testPool.query(
      'GRANT UPDATE (memo) ON TABLE creator_earning_ledger, site_earnings_transfers TO PUBLIC',
    )
    await testPool.query(
      'GRANT ALL ON SEQUENCE site_payment_orders_id_seq, creator_earning_ledger_id_seq TO PUBLIC',
    )
    if (canCreateRole) {
      await testPool.query('GRANT USAGE ON SCHEMA public TO openclaude_app')
      await testPool.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${ALL_SITE_PAY_TABLES.join(', ')}, schema_migrations, orders TO openclaude_app`,
      )
      await testPool.query(
        'GRANT UPDATE (memo) ON TABLE creator_earning_ledger, site_earnings_transfers TO openclaude_app',
      )
    }

    await testPool.query(
      "INSERT INTO orders (provider, provider_order) VALUES ('hupijiao', 'dup-order-1'), ('hupijiao', 'dup-order-1')",
    )

    await assert.rejects(
      runMigrations({ dir: synthDir, allowUnmanagedForTest: true, testCatalogMode: 'synthetic' }),
      /20261209150004 fail-loud: duplicate non-null \(provider, provider_order\)/,
    )

    const applied = new Set(
      (
        await observerPool.query<{ version: string }>('SELECT version FROM schema_migrations')
      ).rows.map((r) => r.version),
    )
    assert.equal(applied.has('20261209140855_pre_revoke_site_pay_public_privileges'), true)
    assert.equal(applied.has('20261209140858_pre_scope_site_pay_role_cutover'), true)
    assert.equal(applied.has('20261209150004_orders_provider_order_unique_idx'), false)
    assert.equal(applied.has('20261210063000_revoke_site_pay_public_all_privileges'), false)
    assert.equal(applied.has('20261210084500_scope_site_pay_role_cutover'), false)

    await assertPublicZeroPrivileges(observerPool, ALL_SITE_PAY_TABLES, ALL_SITE_PAY_SEQUENCES)
    if (canCreateRole) {
      await assertRoleLeastPrivilege(
        observerPool,
        'openclaude_app',
        ALL_SITE_PAY_TABLES,
        APPEND_ONLY_TABLES,
      )
      const smOrders = await observerPool.query<{ sm_write: boolean; ord_del: boolean }>(
        `SELECT has_table_privilege('openclaude_app', 'public.schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE') AS sm_write,
                has_table_privilege('openclaude_app', 'public.orders', 'DELETE,TRUNCATE') AS ord_del`,
      )
      assert.deepEqual(smOrders.rows[0], { sm_write: false, ord_del: false })
    }
  } finally {
    await rm(synthDir, { recursive: true, force: true })
  }
})

test('2) concurrent open order DML lock timing out 140860 CREATE TRIGGER still preserves 140850/140855 committed ACL revocation', async () => {
  assert.ok(testPool && observerPool)
  await resetSchema(testPool)
  await ensureOpenclaudeAppPresent(testPool)

  const synthDir = await mkdtemp(path.join(tmpdir(), 'oc-sitepay-lock-'))
  const dmlHolder = await observerPool.connect()
  try {
    // Verify 140900 fails closed when prerequisite guard helpers (140850..140860) are absent!
    await assert.rejects(
      testPool.query(await readMig('20261209140900_site_pay_plan_b_tables')),
      /upgraded guard helpers \(20261209140855\/140858\/140860\) missing/,
    )
    await resetSchema(testPool)

    await testPool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
    await testPool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
    await testPool.query(await readMig('20261209140900_site_pay_plan_b_tables'))
    await testPool.query(
      'DROP TRIGGER IF EXISTS trg_site_pay_no_delete_row ON site_pay_daily_usage; DROP TRIGGER IF EXISTS trg_site_pay_no_delete_row ON site_payment_orders;',
    )
    await testPool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO schema_migrations (version) VALUES ('20261209140900_site_pay_plan_b_tables');
      INSERT INTO users (id) VALUES (101);
      INSERT INTO user_sites (id, user_id) VALUES ('33333333-3333-3333-3333-333333333333', 101);
    `)
    const firstFour = [
      'site_payment_configs',
      'site_payment_applications',
      'site_pay_daily_usage',
      'site_payment_orders',
    ]
    await testPool.query(`GRANT ALL ON TABLE ${firstFour.join(', ')} TO PUBLIC`)
    if (canCreateRole) {
      await testPool.query('GRANT USAGE ON SCHEMA public TO openclaude_app')
      await testPool.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${firstFour.join(', ')} TO openclaude_app`,
      )
    }

    let sql850 = await readMig('20261209140850_pre_revoke_site_pay_runtime_delete')
    sql850 = sql850.replace(
      '-- order-dependency: 20261208160001_tape_payload_compression_and_tier',
      '-- order-dependency: none (synthetic isolated lock test)',
    )
    const sql855 = await readMig('20261209140855_pre_revoke_site_pay_public_privileges')
    const sql858 = await readMig('20261209140858_pre_scope_site_pay_role_cutover')
    let sql860 = await readMig('20261209140860_site_pay_install_dml_guards')
    sql860 = sql860.replace("SET LOCAL lock_timeout = '5s';", "SET LOCAL lock_timeout = '150ms';")
    let sql900 = await readMig('20261209140900_site_pay_plan_b_tables')
    sql900 = sql900.replace(
      '-- order-dependency: 20261208160001_tape_payload_compression_and_tier',
      '-- order-dependency: none (synthetic isolated lock test)',
    )

    await writeFile(
      path.join(synthDir, '20261209140850_pre_revoke_site_pay_runtime_delete.sql'),
      sql850,
      'utf8',
    )
    await writeFile(
      path.join(synthDir, '20261209140855_pre_revoke_site_pay_public_privileges.sql'),
      sql855,
      'utf8',
    )
    await writeFile(
      path.join(synthDir, '20261209140858_pre_scope_site_pay_role_cutover.sql'),
      sql858,
      'utf8',
    )
    await writeFile(
      path.join(synthDir, '20261209140860_site_pay_install_dml_guards.sql'),
      sql860,
      'utf8',
    )
    await writeFile(
      path.join(synthDir, '20261209140900_site_pay_plan_b_tables.sql'),
      sql900,
      'utf8',
    )

    await dmlHolder.query('BEGIN')
    await dmlHolder.query(
      `INSERT INTO site_payment_orders (order_no, site_id, slug, owner_user_id, title, amount_cents, provider, expires_at)
       VALUES ('ORD-LOCK-1', '33333333-3333-3333-3333-333333333333', 'demo', 101, 'Lock Test', 100, 'wechat_v3', NOW() + INTERVAL '1 hour')`,
    )

    await assert.rejects(
      runMigrations({ dir: synthDir, allowUnmanagedForTest: true, testCatalogMode: 'synthetic' }),
      /lock timeout/,
    )

    await dmlHolder.query('ROLLBACK')

    const applied = new Set(
      (
        await observerPool.query<{ version: string }>('SELECT version FROM schema_migrations')
      ).rows.map((r) => r.version),
    )
    assert.equal(applied.has('20261209140850_pre_revoke_site_pay_runtime_delete'), true)
    assert.equal(applied.has('20261209140855_pre_revoke_site_pay_public_privileges'), true)
    assert.equal(applied.has('20261209140858_pre_scope_site_pay_role_cutover'), true)
    assert.equal(applied.has('20261209140860_site_pay_install_dml_guards'), false)

    await assertPublicZeroPrivileges(observerPool, firstFour, ['site_payment_orders_id_seq'])
    if (canCreateRole) {
      await assertRoleLeastPrivilege(observerPool, 'openclaude_app', firstFour, [])
    }
  } finally {
    await dmlHolder.query('ROLLBACK').catch(() => undefined)
    dmlHolder.release()
    await rm(synthDir, { recursive: true, force: true })
  }
})

test('3) legacy 140900 prefix with PUBLIC ALL grants tightens all 6 tables when resuming through 140950 and aborting before 141000', async () => {
  assert.ok(testPool && observerPool)
  await resetSchema(testPool)
  await ensureOpenclaudeAppPresent(testPool)

  const firstFour = [
    'site_payment_configs',
    'site_payment_applications',
    'site_pay_daily_usage',
    'site_payment_orders',
  ]
  const firstSix = [...firstFour, 'site_pay_refunds', 'site_pay_patrol_alerts']

  await testPool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
  await testPool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
  await testPool.query(await readMig('20261209140900_site_pay_plan_b_tables'))
  await testPool.query(`GRANT ALL ON TABLE ${firstFour.join(', ')} TO PUBLIC`)
  if (canCreateRole) {
    await testPool.query('GRANT USAGE ON SCHEMA public TO openclaude_app')
    await testPool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${firstFour.join(', ')} TO openclaude_app`,
    )
  }

  await testPool.query(await readMig('20261209140950_site_pay_plan_b_refunds_alerts'))

  await assertPublicZeroPrivileges(observerPool, firstSix, ['site_payment_orders_id_seq'])
  if (canCreateRole) {
    await assertRoleLeastPrivilege(observerPool, 'openclaude_app', firstSix, [])
  }
})

test('4) migrate-first with runtime role genuinely absent cleans PUBLIC completely, aborts failed cutover with zero leaked grants, and atomically provisions role', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  await resetSchema(pool)
  await dropOpenclaudeAppIfTestOwned(pool)

  await pool.query('GRANT ALL ON SCHEMA public TO PUBLIC')
  await pool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
  await pool.query(await readMig('20261209140855_pre_revoke_site_pay_public_privileges'))
  await pool.query(await readMig('20261209140858_pre_scope_site_pay_role_cutover'))
  await pool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
  await pool.query(await readMig('20261209140900_site_pay_plan_b_tables'))
  await pool.query(await readMig('20261209140950_site_pay_plan_b_refunds_alerts'))
  await pool.query(await readMig('20261209141000_site_pay_plan_b'))
  await pool.query(await readMig('20261210041500_revoke_site_pay_all_runtime_delete'))
  await pool.query(await readMig('20261210063000_revoke_site_pay_public_all_privileges'))
  await pool.query(await readMig('20261210084500_scope_site_pay_role_cutover'))

  await assertPublicZeroPrivileges(obs, ALL_SITE_PAY_TABLES, ALL_SITE_PAY_SEQUENCES)

  if (canCreateRole) {
    await pool.query(`DROP OWNED BY "${CUTOVER_ROLE}"`).catch(() => undefined)
    await pool.query(`DROP ROLE IF EXISTS "${CUTOVER_ROLE}"`)
    await pool.query(`CREATE ROLE "${CUTOVER_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)

    const failClient = await pool.connect()
    try {
      await failClient.query('BEGIN')
      await failClient.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, TRUE)', [
        CUTOVER_ROLE,
      ])
      await failClient.query('ROLLBACK')
    } finally {
      failClient.release()
    }

    const postFailRole = await obs.query<{ rolcanlogin: boolean; any_sel: boolean }>(
      `SELECT r.rolcanlogin,
              has_table_privilege($1, 'public.site_payment_orders', 'SELECT') AS any_sel
         FROM pg_roles r
        WHERE r.rolname = $1`,
      [CUTOVER_ROLE],
    )
    assert.equal(postFailRole.rows[0]?.rolcanlogin, false, 'failed cutover must leave role NOLOGIN')
    assert.equal(postFailRole.rows[0]?.any_sel, false, 'failed cutover must leak zero table grants')
    await assertRoleLeastPrivilege(obs, CUTOVER_ROLE, ALL_SITE_PAY_TABLES, APPEND_ONLY_TABLES)

    await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, TRUE)', [CUTOVER_ROLE])

    const postOkRole = await obs.query<{ rolcanlogin: boolean }>(
      'SELECT rolcanlogin FROM pg_roles WHERE rolname = $1',
      [CUTOVER_ROLE],
    )
    assert.equal(postOkRole.rows[0]?.rolcanlogin, true)
    await assertRoleLeastPrivilege(obs, CUTOVER_ROLE, ALL_SITE_PAY_TABLES, APPEND_ONLY_TABLES)

    for (const t of MUTABLE_SITE_PAY_TABLES) {
      const privRes: QueryResult<{ ok: boolean }> = await obs.query<{ ok: boolean }>(
        `SELECT (has_table_privilege($1, $2, 'SELECT')
             AND has_table_privilege($1, $2, 'INSERT')
             AND has_table_privilege($1, $2, 'UPDATE')) AS ok`,
        [CUTOVER_ROLE, `public.${t}`],
      )
      assert.equal(
        privRes.rows[0]?.ok,
        true,
        `${CUTOVER_ROLE} must retain SELECT/INSERT/UPDATE on ${t}`,
      )
    }

    for (const nonSitePayTbl of [
      'orders',
      'credit_ledger',
      'users',
      'user_sites',
      'model_catalog',
      'model_authority_deploy_state',
    ]) {
      const extPriv = await obs.query<{ any_priv: boolean }>(
        `SELECT has_table_privilege($1, $2, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS any_priv`,
        [CUTOVER_ROLE, `public.${nonSitePayTbl}`],
      )
      assert.equal(
        extPriv.rows[0]?.any_priv,
        false,
        `${CUTOVER_ROLE} must receive ZERO grants on non-site-pay table ${nonSitePayTbl}`,
      )
    }

    await pool.query('INSERT INTO users (id) VALUES (77)')
    await pool.query(
      "INSERT INTO user_sites (id, user_id) VALUES ('22222222-2222-2222-2222-222222222222', 77)",
    )
    // Simulate 0342_commercial_user_sites module grant on user_sites to verify FK ON DELETE CASCADE
    // cleans site_payment_configs while direct DELETE FROM site_payment_configs remains blocked (42501).
    await pool.query(`GRANT SELECT, DELETE ON TABLE user_sites TO "${CUTOVER_ROLE}"`)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE "${CUTOVER_ROLE}"`)
      await client.query(
        "INSERT INTO site_payment_configs (site_id, slug, owner_user_id) VALUES ('22222222-2222-2222-2222-222222222222', 'cascade-ok', 77)",
      )
      await client.query('SAVEPOINT sp_direct_del')
      await assert.rejects(
        client.query("DELETE FROM site_payment_configs WHERE slug = 'cascade-ok'"),
        { code: '42501' },
      )
      await client.query('ROLLBACK TO SAVEPOINT sp_direct_del')
      await client.query("DELETE FROM user_sites WHERE id = '22222222-2222-2222-2222-222222222222'")
      await client.query('COMMIT')
    } finally {
      client.release()
    }
    const left = await observerPool.query('SELECT COUNT(*)::int AS n FROM site_payment_configs')
    assert.equal(left.rows[0]?.n, 0)
  }
})

test('5) owner-role DML trigger guards forbid DELETE/TRUNCATE on financial tables & UPDATE on transfers, and sequential site-pay rollback succeeds even with orthogonal 20261210002000_org_* rows', async () => {
  assert.ok(testPool)
  await resetSchema(testPool)
  await testPool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO schema_migrations (version) VALUES
      ('20261210002000_org_workspace_teams_governance'),
      ('20261210002001_org_invites_audit_governance');
  `)

  const forward = [
    '20261209140850_pre_revoke_site_pay_runtime_delete',
    '20261209140855_pre_revoke_site_pay_public_privileges',
    '20261209140858_pre_scope_site_pay_role_cutover',
    '20261209140860_site_pay_install_dml_guards',
    '20261209140900_site_pay_plan_b_tables',
    '20261209140950_site_pay_plan_b_refunds_alerts',
    '20261209141000_site_pay_plan_b',
    '20261209151000_revoke_site_earnings_runtime_write',
    '20261210034000_revoke_site_pay_balance_runtime_delete',
    '20261210041500_revoke_site_pay_all_runtime_delete',
    '20261210063000_revoke_site_pay_public_all_privileges',
    '20261210084500_scope_site_pay_role_cutover',
  ]
  for (const v of forward) {
    await testPool.query(await readMig(v))
    await testPool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [v])
  }

  const c = await testPool.connect()
  try {
    await c.query('BEGIN')
    await c.query('INSERT INTO users (id) VALUES (88)')
    await c.query("INSERT INTO credit_ledger (id, reason) VALUES (501, 'chat')")
    await c.query('INSERT INTO site_creator_accounts (user_id, available_cents) VALUES (88, 5000)')
    await c.query(
      "INSERT INTO site_earnings_transfers (user_id, idempotency_key, amount_cents, credits_added, credit_ledger_id, wallet_balance_after) VALUES (88, 'idem-88', 1000, 1000, 501, 1000)",
    )

    await c.query('SAVEPOINT sp1')
    await assert.rejects(c.query('DELETE FROM site_creator_accounts WHERE user_id = 88'), {
      code: '42501',
    })
    await c.query('ROLLBACK TO SAVEPOINT sp1')

    if (canCreateRole) {
      await c.query(`GRANT USAGE ON SCHEMA public TO "${CUTOVER_ROLE}"`)
      await c.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [CUTOVER_ROLE])
      await c.query('SAVEPOINT sp2')
      await c.query(`SET LOCAL ROLE "${CUTOVER_ROLE}"`)
      await assert.rejects(c.query('TRUNCATE TABLE site_creator_accounts'), { code: '42501' })
      await c.query('ROLLBACK TO SAVEPOINT sp2')
    }

    await c.query('SAVEPOINT sp3')
    await assert.rejects(
      c.query("UPDATE site_earnings_transfers SET memo = 'tamper' WHERE user_id = 88"),
      { code: '42501' },
    )
    await c.query('ROLLBACK TO SAVEPOINT sp3')

    await c.query('TRUNCATE TABLE users RESTART IDENTITY CASCADE')

    await c.query('ROLLBACK')
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    c.release()
  }

  await testPool.query(await readRollback('20261210084500_scope_site_pay_role_cutover'))
  await testPool.query(await readRollback('20261210063000_revoke_site_pay_public_all_privileges'))
  await testPool.query(await readRollback('20261210041500_revoke_site_pay_all_runtime_delete'))
  await testPool.query(await readRollback('20261210034000_revoke_site_pay_balance_runtime_delete'))
  await testPool.query(await readRollback('20261209151000_revoke_site_earnings_runtime_write'))
  await testPool.query("DELETE FROM schema_migrations WHERE version LIKE '2026121000200%'")
  for (const v of forward.slice(0, 7).reverse()) {
    await testPool.query(await readRollback(v))
  }
  const rem = await testPool.query('SELECT COUNT(*)::int AS n FROM schema_migrations')
  assert.equal(rem.rows[0]?.n, 0)
})

test('6) hostile ALTER DEFAULT PRIVILEGES TO PUBLIC / auxiliary roles and post-041500 PUBLIC UPDATE grants cannot allow ordinary schema users to zero out site_creator_accounts balances', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  await resetSchema(pool)

  try {
    if (canCreateRole) {
      for (const r of [PUBLIC_READER_ROLE, AUX_DEFACL_ROLE, CUTOVER_ROLE]) {
        await pool.query(`DROP OWNED BY "${r}"`).catch(() => undefined)
        await pool.query(`DROP ROLE IF EXISTS "${r}"`)
        await pool.query(`CREATE ROLE "${r}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)
      }
      await pool.query(
        `GRANT USAGE ON SCHEMA public TO "${PUBLIC_READER_ROLE}", "${AUX_DEFACL_ROLE}", "${CUTOVER_ROLE}"`,
      )
      await pool.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO "${AUX_DEFACL_ROLE}"`,
      )
      await pool.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO "${AUX_DEFACL_ROLE}"`,
      )
    }

    // Configure hostile owner default privileges granting ALL (including UPDATE) to PUBLIC BEFORE creating tables!
    await pool.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC')
    await pool.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO PUBLIC')

    await pool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
    await pool.query(await readMig('20261209140855_pre_revoke_site_pay_public_privileges'))
    await pool.query(await readMig('20261209140858_pre_scope_site_pay_role_cutover'))
    await pool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
    await pool.query(await readMig('20261209140900_site_pay_plan_b_tables'))
    await assertPublicZeroPrivileges(
      obs,
      [
        'site_payment_configs',
        'site_payment_applications',
        'site_pay_daily_usage',
        'site_payment_orders',
      ],
      ['site_payment_orders_id_seq'],
    )

    await pool.query(await readMig('20261209140950_site_pay_plan_b_refunds_alerts'))

    // Simulate a partially-upgraded DB where an OLD same-signature fn_site_pay_tighten_runtime_privileges exists without 140855:
    // manual single-file execution of 141000 MUST fail-closed and roll back site_creator_accounts creation!
    await pool.query(`
      CREATE OR REPLACE FUNCTION fn_site_pay_tighten_runtime_privileges(p_role TEXT DEFAULT NULL) RETURNS VOID
        LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;
    `)
    await assert.rejects(
      pool.query(await readMig('20261209141000_site_pay_plan_b')),
      /upgraded guard helpers \(20261209140855\/140858\/140860\) missing/,
    )
    const afterRejected141000 = await obs.query<{ oid: string | null }>(
      "SELECT to_regclass('public.site_creator_accounts')::text AS oid",
    )
    assert.equal(
      afterRejected141000.rows[0]?.oid,
      null,
      '141000 must roll back when helper is stale',
    )

    await pool.query(await readMig('20261209140858_pre_scope_site_pay_role_cutover'))
    await pool.query(await readMig('20261209141000_site_pay_plan_b'))
    await assertPublicZeroPrivileges(obs, ALL_SITE_PAY_TABLES, ALL_SITE_PAY_SEQUENCES)

    await pool.query('INSERT INTO users (id) VALUES (91)')
    await pool.query(
      "INSERT INTO user_sites (id, user_id) VALUES ('44444444-4444-4444-4444-444444444444', 91)",
    )
    await pool.query(
      'INSERT INTO site_creator_accounts (user_id, available_cents, frozen_cents) VALUES (91, 8800, 1200)',
    )

    // Simulate a DB already recorded up through 041500 where PUBLIC still held table + column UPDATE on site_creator_accounts,
    // AND where CUTOVER_ROLE held WITH GRANT OPTION and sub-granted UPDATE to PUBLIC_READER_ROLE, plus non-owner function EXECUTE!
    await pool.query('GRANT UPDATE ON TABLE site_creator_accounts TO PUBLIC')
    await pool.query(
      'GRANT UPDATE (available_cents, frozen_cents) ON TABLE site_creator_accounts TO PUBLIC',
    )
    if (canCreateRole) {
      await ensureOpenclaudeAppPresent(pool)
      await pool.query('GRANT USAGE ON SCHEMA public TO openclaude_app')
      await pool.query(
        'GRANT SELECT, INSERT, UPDATE ON TABLE site_creator_accounts TO openclaude_app WITH GRANT OPTION',
      )
      await pool.query(
        `GRANT EXECUTE ON FUNCTION fn_site_pay_tighten_runtime_privileges(TEXT) TO "${AUX_DEFACL_ROLE}"`,
      )
      const subGrantor = await pool.connect()
      try {
        await subGrantor.query('BEGIN')
        await subGrantor.query('SET LOCAL ROLE openclaude_app')
        await subGrantor.query(
          `GRANT UPDATE ON TABLE site_creator_accounts TO "${PUBLIC_READER_ROLE}"`,
        )
        await subGrantor.query('COMMIT')
      } finally {
        subGrantor.release()
      }
    }

    // Also degrade trg_site_pay_no_update_row on creator_earning_ledger to a partial-column conditional trigger
    // to verify 063000 detects tgqual/tgattr mismatch and restores the exact unconditional full-row trigger!
    await pool.query('DROP TRIGGER trg_site_pay_no_update_row ON creator_earning_ledger')
    await pool.query(`
      CREATE TRIGGER trg_site_pay_no_update_row
        BEFORE UPDATE OF memo ON creator_earning_ledger
        FOR EACH ROW WHEN (NEW.memo IS DISTINCT FROM OLD.memo)
        EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()
    `)

    // Running forward terminal migration 20261210063000 must strip PUBLIC grants, cascade-revoke openclaude_app WITH GRANT OPTION + sub-grants while keeping openclaude_app DML, restore exact unconditional triggers, and strip non-owner helper EXECUTE!
    await pool.query(await readMig('20261210063000_revoke_site_pay_public_all_privileges'))
    await assertPublicZeroPrivileges(obs, ALL_SITE_PAY_TABLES, ALL_SITE_PAY_SEQUENCES)

    const restoredTrg = await obs.query<{
      tgtype: number
      qual_null: boolean
      attr_empty: boolean
    }>(
      `SELECT tgtype::int AS tgtype, tgqual IS NULL AS qual_null, tgattr = ''::int2vector AS attr_empty
         FROM pg_trigger
        WHERE tgrelid = 'public.creator_earning_ledger'::regclass
          AND tgname = 'trg_site_pay_no_update_row'
          AND NOT tgisinternal`,
    )
    assert.deepEqual(restoredTrg.rows[0], { tgtype: 19, qual_null: true, attr_empty: true })

    if (canCreateRole) {
      const appRetained = await obs.query<{ upd: boolean; grantable_cnt: string }>(
        `SELECT has_table_privilege('openclaude_app', 'public.site_creator_accounts', 'UPDATE') AS upd,
                (SELECT COUNT(*)::text
                   FROM pg_class c,
                        LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                  WHERE c.oid = 'public.site_creator_accounts'::regclass
                    AND a.grantee <> c.relowner
                    AND a.is_grantable) AS grantable_cnt`,
      )
      assert.equal(
        appRetained.rows[0]?.upd,
        true,
        'openclaude_app must retain non-grantable UPDATE',
      )
      assert.equal(appRetained.rows[0]?.grantable_cnt, '0', 'zero non-owner is_grantable entries')

      // Also verify NOINHERIT + SET ROLE membership escalation (even for a 'pgops_*' role!) into runtime writer OR pg_write_all_data is detected fail-loud!
      await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [
        CUTOVER_ROLE,
      ])
      await pool.query(`ALTER ROLE "${AUX_DEFACL_ROLE}" NOINHERIT`)
      await pool.query(`GRANT "${CUTOVER_ROLE}" TO "${AUX_DEFACL_ROLE}"`)
      await assert.rejects(
        pool.query('SELECT fn_site_pay_tighten_runtime_privileges($1)', [CUTOVER_ROLE]),
        /unauthorized role pgops_sitepay_aux_.* holds effective INSERT\/UPDATE/,
      )
      await pool.query(`REVOKE "${CUTOVER_ROLE}" FROM "${AUX_DEFACL_ROLE}"`)

      await pool.query(`GRANT pg_write_all_data TO "${AUX_DEFACL_ROLE}"`)
      await assert.rejects(
        pool.query('SELECT fn_site_pay_tighten_runtime_privileges($1)', [CUTOVER_ROLE]),
        /unauthorized role pgops_sitepay_aux_.* \(via pg_write_all_data\) holds effective INSERT\/UPDATE/,
      )
      await pool.query(`REVOKE pg_write_all_data FROM "${AUX_DEFACL_ROLE}"`)
      await pool.query(`ALTER ROLE "${AUX_DEFACL_ROLE}" INHERIT`)
    }

    if (canCreateRole) {
      const c = await pool.connect()
      try {
        for (const unprivRole of [PUBLIC_READER_ROLE, AUX_DEFACL_ROLE]) {
          await c.query('BEGIN')
          await c.query(`SET LOCAL ROLE "${unprivRole}"`)

          await c.query('SAVEPOINT sp_upd_bal')
          await assert.rejects(
            c.query('UPDATE site_creator_accounts SET available_cents = 0 WHERE user_id = 91'),
            { code: '42501' },
          )
          await c.query('ROLLBACK TO SAVEPOINT sp_upd_bal')

          await c.query('SAVEPOINT sp_upd_frz')
          await assert.rejects(
            c.query('UPDATE site_creator_accounts SET frozen_cents = 0 WHERE user_id = 91'),
            { code: '42501' },
          )
          await c.query('ROLLBACK TO SAVEPOINT sp_upd_frz')

          await c.query('SAVEPOINT sp_sel_bal')
          await assert.rejects(c.query('SELECT available_cents FROM site_creator_accounts'), {
            code: '42501',
          })
          await c.query('ROLLBACK TO SAVEPOINT sp_sel_bal')

          await c.query('SAVEPOINT sp_setval')
          await assert.rejects(c.query("SELECT setval('site_payment_orders_id_seq', 1)"), {
            code: '42501',
          })
          await c.query('ROLLBACK TO SAVEPOINT sp_setval')

          await c.query('ROLLBACK')
        }

        // Verify positive creator balance is 100% intact!
        const bal = await obs.query<{ available_cents: string; frozen_cents: string }>(
          'SELECT available_cents::text, frozen_cents::text FROM site_creator_accounts WHERE user_id = 91',
        )
        assert.equal(bal.rows[0]?.available_cents, '8800')
        assert.equal(bal.rows[0]?.frozen_cents, '1200')

        // Verify cutover app role CAN insert into BIGSERIAL tables (nextval via USAGE) & update mutable balances, but CANNOT call setval()!
        await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [
          CUTOVER_ROLE,
        ])
        await c.query('BEGIN')
        await c.query(`SET LOCAL ROLE "${CUTOVER_ROLE}"`)
        await c.query(
          `INSERT INTO site_payment_orders (order_no, site_id, slug, owner_user_id, title, amount_cents, provider, expires_at)
           VALUES ('ORD-SEQ-OK', '44444444-4444-4444-4444-444444444444', 'demo', 91, 'Seq Test', 500, 'wechat_v3', NOW() + INTERVAL '1 hour')`,
        )
        await c.query(
          `INSERT INTO creator_earning_ledger (user_id, kind, delta_frozen_cents, balance_frozen_after, balance_available_after)
           VALUES (91, 'order_paid_freeze', 500, 1700, 8800)`,
        )
        await c.query(
          'UPDATE site_creator_accounts SET frozen_cents = 1700, updated_at = NOW() WHERE user_id = 91',
        )
        await c.query('SAVEPOINT sp_app_setval')
        await assert.rejects(c.query("SELECT setval('site_payment_orders_id_seq', 1)"), {
          code: '42501',
        })
        await c.query('ROLLBACK TO SAVEPOINT sp_app_setval')
        await c.query('ROLLBACK')
      } finally {
        c.release()
      }
    }
  } finally {
    await pool
      .query('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC')
      .catch(() => undefined)
    await pool
      .query('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC')
      .catch(() => undefined)
    if (canCreateRole) {
      await pool
        .query(
          `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM "${AUX_DEFACL_ROLE}"`,
        )
        .catch(() => undefined)
      await pool
        .query(
          `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM "${AUX_DEFACL_ROLE}"`,
        )
        .catch(() => undefined)
    }
  }
})

test('7) fn_site_pay_provision_or_cutover_app_role scopes strictly to site-pay objects (zero schema_migrations/orders write or delete), rejects model-deploy/admin & owner roles, and 20261210084500 remediates post-063000 over-grants', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  await resetSchema(pool)
  await ensureOpenclaudeAppPresent(pool)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_audit (
      id BIGSERIAL PRIMARY KEY,
      action TEXT NOT NULL DEFAULT 'switch'
    );
    CREATE TABLE IF NOT EXISTS remote_agent_nodes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      label TEXT NOT NULL DEFAULT 'node-1'
    );
    CREATE OR REPLACE FUNCTION fn_model_authority_grant_admin_role(p_role TEXT) RETURNS VOID
      LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM fn_model_authority_grant_app_role(p_role);
      EXECUTE format('GRANT SELECT ON TABLE model_authority_deploy_state TO %I', p_role);
      EXECUTE format('GRANT INSERT ON TABLE admin_audit TO %I', p_role);
      EXECUTE format('GRANT SELECT (id) ON admin_audit TO %I', p_role);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE admin_audit_id_seq TO %I', p_role);
      EXECUTE format('GRANT EXECUTE ON FUNCTION fn_model_switch_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT, INTEGER) TO %I', p_role);
    END $$;
    REVOKE ALL ON FUNCTION fn_model_authority_grant_admin_role(TEXT) FROM PUBLIC;
    INSERT INTO schema_migrations (version) VALUES ('20261210063000_revoke_site_pay_public_all_privileges');
    INSERT INTO orders (provider, provider_order) VALUES ('hupijiao', 'ord-existing-1');
  `)

  for (const v of [
    '20261209140850_pre_revoke_site_pay_runtime_delete',
    '20261209140855_pre_revoke_site_pay_public_privileges',
    '20261209140858_pre_scope_site_pay_role_cutover',
    '20261209140860_site_pay_install_dml_guards',
    '20261209140900_site_pay_plan_b_tables',
    '20261209140950_site_pay_plan_b_refunds_alerts',
    '20261209141000_site_pay_plan_b',
    '20261210041500_revoke_site_pay_all_runtime_delete',
    '20261210063000_revoke_site_pay_public_all_privileges',
  ]) {
    await pool.query(await readMig(v))
  }

  if (!canCreateRole) return

  for (const r of [
    CUTOVER_ROLE,
    DEPLOY_PROBE_ROLE,
    ADMIN_PROBE_ROLE,
    AUX_DEFACL_ROLE,
    PUBLIC_READER_ROLE,
  ]) {
    await pool.query(`DROP OWNED BY "${r}"`).catch(() => undefined)
    await pool.query(`DROP ROLE IF EXISTS "${r}"`)
    await pool.query(`CREATE ROLE "${r}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)
  }

  // Configure DEPLOY_PROBE_ROLE as a model-authority deploy role and ADMIN_PROBE_ROLE as a model-authority admin role
  await pool.query(
    `GRANT USAGE ON SCHEMA public TO "${CUTOVER_ROLE}", "${DEPLOY_PROBE_ROLE}", "${ADMIN_PROBE_ROLE}", "${AUX_DEFACL_ROLE}", "${PUBLIC_READER_ROLE}"`,
  )
  await pool.query(
    `GRANT SELECT ON TABLE users, user_sites, orders, schema_migrations, credit_ledger TO "${DEPLOY_PROBE_ROLE}"`,
  )
  await pool.query(
    `GRANT SELECT, INSERT, UPDATE ON TABLE model_authority_deploy_state TO "${DEPLOY_PROBE_ROLE}"`,
  )
  await pool.query('SELECT fn_model_authority_grant_admin_role($1)', [ADMIN_PROBE_ROLE])

  // 1) Normal cutover on CUTOVER_ROLE MUST NOT grant ANY privileges on schema_migrations, orders, or credit_ledger,
  //    AND MUST persist CUTOVER_ROLE so subsequent fn_site_pay_tighten_runtime_privileges(NULL) retains its site-pay DML!
  await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, TRUE)', [CUTOVER_ROLE])
  await pool.query('SELECT fn_site_pay_tighten_runtime_privileges(NULL)')

  // Also verify calling 0144 fn_model_authority_grant_app_role directly on an unprovisioned role (PUBLIC_READER_ROLE)
  // does NOT implicitly register it in site_pay_writers!
  await pool.query('SELECT fn_model_authority_grant_app_role($1)', [PUBLIC_READER_ROLE])
  await pool.query(
    `REVOKE ALL ON TABLE model_catalog, model_aliases, model_security_epoch, model_runtime_requirements FROM "${PUBLIC_READER_ROLE}"`,
  )

  const cutoverExt = await obs.query<{
    sm_any: boolean
    ord_any: boolean
    cl_any: boolean
    sp_ok: boolean
    seq_ok: boolean
  }>(
    `SELECT has_table_privilege($1, 'public.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS sm_any,
            has_table_privilege($1, 'public.orders', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS ord_any,
            has_table_privilege($1, 'public.credit_ledger', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS cl_any,
            (has_table_privilege($1, 'public.site_payment_orders', 'SELECT')
             AND has_table_privilege($1, 'public.site_payment_orders', 'INSERT')
             AND has_table_privilege($1, 'public.site_payment_orders', 'UPDATE')) AS sp_ok,
            (has_sequence_privilege($1, 'public.site_payment_orders_id_seq', 'USAGE')
             AND has_sequence_privilege($1, 'public.site_payment_orders_id_seq', 'SELECT')) AS seq_ok`,
    [CUTOVER_ROLE],
  )
  assert.deepEqual(cutoverExt.rows[0], {
    sm_any: false,
    ord_any: false,
    cl_any: false,
    sp_ok: true,
    seq_ok: true,
  })

  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    await c.query(`SET LOCAL ROLE "${CUTOVER_ROLE}"`)

    await c.query('SAVEPOINT sp_sm_ins')
    await assert.rejects(c.query("INSERT INTO schema_migrations (version) VALUES ('fake_mig')"), {
      code: '42501',
    })
    await c.query('ROLLBACK TO SAVEPOINT sp_sm_ins')

    await c.query('SAVEPOINT sp_sm_del')
    await assert.rejects(c.query('DELETE FROM schema_migrations'), { code: '42501' })
    await c.query('ROLLBACK TO SAVEPOINT sp_sm_del')

    await c.query('SAVEPOINT sp_ord_upd')
    await assert.rejects(c.query("UPDATE orders SET provider_order = 'tamper'"), { code: '42501' })
    await c.query('ROLLBACK TO SAVEPOINT sp_ord_upd')

    await c.query('SAVEPOINT sp_ord_del')
    await assert.rejects(c.query('DELETE FROM orders'), { code: '42501' })
    await c.query('ROLLBACK TO SAVEPOINT sp_ord_del')

    await c.query('ROLLBACK')
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    c.release()
  }

  // 2) Fine-grained single-capability negative admission tests: each non-privileged role holding ONLY ONE disqualifying
  //    capability MUST reject at admission (22023) with its existing ACLs 100% untouched!
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [DEPLOY_PROBE_ROLE]),
    { code: '22023' },
  )
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [ADMIN_PROBE_ROLE]),
    { code: '22023' },
  )
  await pool.query(`GRANT "${DEPLOY_PROBE_ROLE}" TO "${AUX_DEFACL_ROLE}"`)
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [AUX_DEFACL_ROLE]),
    { code: '22023' },
  )
  await pool.query(`REVOKE "${DEPLOY_PROBE_ROLE}" FROM "${AUX_DEFACL_ROLE}"`)

  // 2a) ONLY column-level UPDATE on model_catalog
  await pool.query(`GRANT UPDATE (id) ON TABLE model_catalog TO "${AUX_DEFACL_ROLE}"`)
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [AUX_DEFACL_ROLE]),
    { code: '22023' },
  )
  const colStillIntact = await obs.query<{ ok: boolean }>(
    `SELECT has_column_privilege($1, 'public.model_catalog', 'id', 'UPDATE') AS ok`,
    [AUX_DEFACL_ROLE],
  )
  assert.equal(
    colStillIntact.rows[0]?.ok,
    true,
    'rejected cutover must not alter existing column ACL',
  )
  await pool.query(`REVOKE ALL (id) ON TABLE model_catalog FROM "${AUX_DEFACL_ROLE}"`)

  // 2b) ONLY SELECT on model_authority_deploy_state
  await pool.query(`GRANT SELECT ON TABLE model_authority_deploy_state TO "${AUX_DEFACL_ROLE}"`)
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [AUX_DEFACL_ROLE]),
    { code: '22023' },
  )
  await pool.query(`REVOKE ALL ON TABLE model_authority_deploy_state FROM "${AUX_DEFACL_ROLE}"`)

  // 2c) ONLY EXECUTE on fn_model_authority_grant_admin_role(text) — must reject at admission WITHOUT silently revoking EXECUTE!
  await pool.query(
    `GRANT EXECUTE ON FUNCTION fn_model_authority_grant_admin_role(TEXT) TO "${AUX_DEFACL_ROLE}"`,
  )
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [AUX_DEFACL_ROLE]),
    { code: '22023' },
  )
  const execStillIntact = await obs.query<{ ok: boolean }>(
    `SELECT has_function_privilege($1, 'public.fn_model_authority_grant_admin_role(text)', 'EXECUTE') AS ok`,
    [AUX_DEFACL_ROLE],
  )
  assert.equal(
    execStillIntact.rows[0]?.ok,
    true,
    'admission check must reject BEFORE revoking function EXECUTE',
  )
  await pool.query(
    `REVOKE ALL ON FUNCTION fn_model_authority_grant_admin_role(TEXT) FROM "${AUX_DEFACL_ROLE}"`,
  )

  // 2d) ONLY pg_proc.proowner of a function in public (owning zero tables/sequences)
  await pool.query(
    'CREATE OR REPLACE FUNCTION fn_aux_owned_probe() RETURNS INT LANGUAGE sql AS $$ SELECT 1 $$',
  )
  await pool.query(`ALTER FUNCTION fn_aux_owned_probe() OWNER TO "${AUX_DEFACL_ROLE}"`)
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [AUX_DEFACL_ROLE]),
    { code: '22023' },
  )
  await pool.query('DROP FUNCTION fn_aux_owned_probe()')

  const curOwner = (await pool.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [curOwner]),
    { code: '22023' },
  )

  // 2e) 0154 nested fn_model_authority_grant_admin_role call MUST NOT spare an unrelated rogue role holding orders.UPDATE,
  //     while keeping ADMIN_PROBE_ROLE admin_audit INSERT/SELECT(id) and CUTOVER_ROLE site-pay grants intact!
  await pool.query(`GRANT UPDATE ON TABLE orders TO "${AUX_DEFACL_ROLE}"`)
  await pool.query('SELECT fn_model_authority_grant_admin_role($1)', [ADMIN_PROBE_ROLE])
  const after0154Refresh = await obs.query<{
    rogue_ord_upd: boolean
    adm_audit_ins: boolean
    adm_audit_id_sel: boolean
    cutover_sp_upd: boolean
  }>(
    `SELECT has_table_privilege($1, 'public.orders', 'UPDATE') AS rogue_ord_upd,
            has_table_privilege($2, 'public.admin_audit', 'INSERT') AS adm_audit_ins,
            has_column_privilege($2, 'public.admin_audit', 'id', 'SELECT') AS adm_audit_id_sel,
            has_table_privilege($3, 'public.site_creator_accounts', 'UPDATE') AS cutover_sp_upd`,
    [AUX_DEFACL_ROLE, ADMIN_PROBE_ROLE, CUTOVER_ROLE],
  )
  assert.deepEqual(after0154Refresh.rows[0], {
    rogue_ord_upd: false,
    adm_audit_ins: true,
    adm_audit_id_sel: true,
    cutover_sp_upd: true,
  })

  // 3) Simulate a database that ALREADY recorded 20261210063000 under 5ae46f2c419c using the EXACT 5ae46f2c419c exclusion list
  //    (excluding ONLY the 5 named model_* tables — NOT model_pricing, model_visibility_grants, or remote_agent_nodes — AND calling
  //    fn_model_authority_grant_app_role!), executed on openclaude_app, DEPLOY_PROBE_ROLE, and ADMIN_PROBE_ROLE, plus an upstream
  //    WITH GRANT OPTION sub-grant chain for openclaude_app on orders & credit_ledger!
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_legacy_5ae46f2c419c_cutover_sim(p_role TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
    DECLARE
      r RECORD;
    BEGIN
      FOR r IN
        SELECT tablename FROM pg_tables
         WHERE schemaname = 'public'
           AND tablename NOT IN (
             'site_payment_configs', 'site_payment_applications', 'site_pay_daily_usage',
             'site_payment_orders', 'site_pay_refunds', 'site_creator_accounts',
             'creator_earning_ledger', 'site_earnings_transfers', 'creator_payout_requests',
             'site_pay_patrol_alerts',
             'model_catalog', 'model_aliases', 'model_security_epoch',
             'model_runtime_requirements', 'model_authority_deploy_state'
           )
      LOOP
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', r.tablename, p_role);
      END LOOP;
      EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', p_role);
    END $$;
  `)
  await pool.query("SELECT fn_legacy_5ae46f2c419c_cutover_sim('openclaude_app')")
  await pool.query("SELECT fn_model_authority_grant_app_role('openclaude_app')")
  await pool.query('SELECT fn_legacy_5ae46f2c419c_cutover_sim($1)', [DEPLOY_PROBE_ROLE])
  await pool.query('SELECT fn_legacy_5ae46f2c419c_cutover_sim($1)', [ADMIN_PROBE_ROLE])
  await pool.query('DROP FUNCTION fn_legacy_5ae46f2c419c_cutover_sim(TEXT)')

  // Replace openclaude_app direct owner grants on orders & credit_ledger with an upstream WITH GRANT OPTION sub-grant chain
  await pool.query('REVOKE ALL ON TABLE orders, credit_ledger FROM openclaude_app')
  await pool.query(
    `GRANT SELECT, INSERT, UPDATE ON TABLE orders TO "${AUX_DEFACL_ROLE}" WITH GRANT OPTION`,
  )
  await pool.query(
    `GRANT SELECT, INSERT ON TABLE credit_ledger TO "${AUX_DEFACL_ROLE}" WITH GRANT OPTION`,
  )
  const subClient = await pool.connect()
  try {
    await subClient.query('BEGIN')
    await subClient.query(`SET LOCAL ROLE "${AUX_DEFACL_ROLE}"`)
    await subClient.query('GRANT SELECT, INSERT, UPDATE ON TABLE orders TO openclaude_app')
    await subClient.query('GRANT SELECT, INSERT ON TABLE credit_ledger TO openclaude_app')
    await subClient.query('COMMIT')
  } finally {
    await subClient.query('ROLLBACK').catch(() => undefined)
    subClient.release()
  }

  // First run early migration 20261209140858 alone to prove it NEVER strips openclaude_app orders/credit_ledger DML even when
  // openclaude_app holds model_pricing & model_visibility_grants writes from 5ae46f2c419c, then run terminal 20261210084500!
  await pool.query(await readMig('20261209140858_pre_scope_site_pay_role_cutover'))
  await pool.query(await readMig('20261210084500_scope_site_pay_role_cutover'))

  const remediated = await obs.query<{
    app_sm_write: boolean
    app_ord_ins_upd: boolean
    app_ord_del: boolean
    app_cl_ins: boolean
    app_cl_upd_del: boolean
    app_pricing_upd: boolean
    dep_sm_write: boolean
    dep_ord_sel: boolean
    dep_ord_write: boolean
    dep_users_sel: boolean
    dep_users_write: boolean
    adm_users_any: boolean
    adm_users_seq_any: boolean
    adm_remote_any: boolean
    adm_audit_ins: boolean
    adm_audit_id_sel: boolean
    cutover_sp_upd: boolean
  }>(
    `SELECT has_table_privilege('openclaude_app', 'public.schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS app_sm_write,
            (has_table_privilege('openclaude_app', 'public.orders', 'SELECT')
             AND has_table_privilege('openclaude_app', 'public.orders', 'INSERT')
             AND has_table_privilege('openclaude_app', 'public.orders', 'UPDATE')) AS app_ord_ins_upd,
            has_table_privilege('openclaude_app', 'public.orders', 'DELETE,TRUNCATE,REFERENCES,TRIGGER') AS app_ord_del,
            (has_table_privilege('openclaude_app', 'public.credit_ledger', 'SELECT')
             AND has_table_privilege('openclaude_app', 'public.credit_ledger', 'INSERT')) AS app_cl_ins,
            has_table_privilege('openclaude_app', 'public.credit_ledger', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS app_cl_upd_del,
            has_table_privilege('openclaude_app', 'public.model_pricing', 'UPDATE') AS app_pricing_upd,
            has_table_privilege($1, 'public.schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS dep_sm_write,
            has_table_privilege($1, 'public.orders', 'SELECT') AS dep_ord_sel,
            has_table_privilege($1, 'public.orders', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS dep_ord_write,
            has_table_privilege($1, 'public.users', 'SELECT') AS dep_users_sel,
            has_table_privilege($1, 'public.users', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS dep_users_write,
            has_table_privilege($2, 'public.users', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS adm_users_any,
            has_sequence_privilege($2, 'public.users_id_seq', 'USAGE,SELECT,UPDATE') AS adm_users_seq_any,
            has_table_privilege($2, 'public.remote_agent_nodes', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS adm_remote_any,
            has_table_privilege($2, 'public.admin_audit', 'INSERT') AS adm_audit_ins,
            has_column_privilege($2, 'public.admin_audit', 'id', 'SELECT') AS adm_audit_id_sel,
            has_table_privilege($3, 'public.site_creator_accounts', 'UPDATE') AS cutover_sp_upd`,
    [DEPLOY_PROBE_ROLE, ADMIN_PROBE_ROLE, CUTOVER_ROLE],
  )
  assert.deepEqual(remediated.rows[0], {
    app_sm_write: false,
    app_ord_ins_upd: true,
    app_ord_del: false,
    app_cl_ins: true,
    app_cl_upd_del: false,
    app_pricing_upd: true,
    dep_sm_write: false,
    dep_ord_sel: true,
    dep_ord_write: false,
    dep_users_sel: true,
    dep_users_write: false,
    adm_users_any: false,
    adm_users_seq_any: false,
    adm_remote_any: false,
    adm_audit_ins: true,
    adm_audit_id_sel: true,
    cutover_sp_upd: true,
  })

  // 4) Fail-closed terminal check on unknown-provenance non-owner grants in public (e.g. PUBLIC_READER_ROLE holding UPDATE on users)
  await pool.query(`GRANT UPDATE ON TABLE users TO "${PUBLIC_READER_ROLE}"`)
  await assert.rejects(
    pool.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
    /unclassified role .* holds unknown-provenance privilege on public\.users/,
  )
  await pool.query(`REVOKE ALL ON TABLE users FROM "${PUBLIC_READER_ROLE}"`)

  // 5) Fail-closed checks when openclaude_app loses partial or full business write privilege on public.orders
  await pool.query('REVOKE UPDATE ON TABLE orders FROM openclaude_app')
  await assert.rejects(
    pool.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
    /site_pay_tighten fail-loud: openclaude_app lost or lacks full SELECT\/INSERT\/UPDATE on public\.orders/,
  )
  await pool.query('REVOKE ALL ON TABLE orders FROM openclaude_app')
  await assert.rejects(
    pool.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
    /20261210084500 terminal check fail-loud: openclaude_app is missing required SELECT\/INSERT\/UPDATE on public\.orders/,
  )
  await pool.query('GRANT SELECT, INSERT, UPDATE ON TABLE orders TO openclaude_app')
  await pool.query(await readMig('20261210084500_scope_site_pay_role_cutover'))
})

test('8) old 140860 recorded DB upgrades via 140858 SHA-256 refresh, spoofed helper prosrc fails single-statement DO atomically before CREATE TABLE, preexisting schema USAGE precondition blocks dormant PUBLIC/role ACL activation, and 150004 depends directly on 140858', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  await resetSchema(pool)

  // Verify 150004 declares direct order-dependency on 20261209140858_pre_scope_site_pay_role_cutover
  const sql150004 = await readMig('20261209150004_orders_provider_order_unique_idx')
  assert.match(
    sql150004,
    /^--\s*order-dependency:\s*20261209140858_pre_scope_site_pay_role_cutover\b/m,
  )

  await pool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
  await pool.query(await readMig('20261209140855_pre_revoke_site_pay_public_privileges'))

  // 1) Simulate a DB that ALREADY recorded old 140860 (with an older whitespace/prosrc hash of fn_site_pay_install_dml_guards):
  //    before 140858 runs, 140900 rejects; running 140858 (without re-running skipped 140860!) refreshes fn_site_pay_install_dml_guards
  //    metadata so pending 140900..141000 succeed!
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_site_pay_install_dml_guards() RETURNS VOID LANGUAGE plpgsql AS $$
    BEGIN
      -- older 140860 formatting hash simulation
      NULL;
    END $$;
  `)
  const sql140900 = await readMig('20261209140900_site_pay_plan_b_tables')
  await assert.rejects(
    pool.query(sql140900),
    /upgraded guard helpers \(20261209140855\/140858\/140860\) missing/,
  )
  const afterStale140860 = await obs.query<{ oid: string | null }>(
    "SELECT to_regclass('public.site_payment_configs')::text AS oid",
  )
  assert.equal(afterStale140860.rows[0]?.oid, null, 'stale 140860 hash must create ZERO tables')

  // 2) Spoofed cutover helper containing substring `non_site_pay_acl_delta` MUST also fail SHA-256 preflight atomically!
  await pool.query(await readMig('20261209140858_pre_scope_site_pay_role_cutover'))
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_site_pay_provision_or_cutover_app_role(
      p_role TEXT DEFAULT 'openclaude_app',
      p_enable_login BOOLEAN DEFAULT TRUE
    ) RETURNS VOID LANGUAGE plpgsql AS $$
    BEGIN
      -- spoofed non_site_pay_acl_delta marker
      NULL;
    END $$;
  `)
  await assert.rejects(
    pool.query(sql140900),
    /upgraded guard helpers \(20261209140855\/140858\/140860\) missing/,
  )
  const afterSpoof = await obs.query<{ oid: string | null }>(
    "SELECT to_regclass('public.site_payment_configs')::text AS oid",
  )
  assert.equal(afterSpoof.rows[0]?.oid, null, 'spoofed helper must create ZERO tables')

  // Running 140858 alone (simulating 140860 already skipped in schema_migrations!) refreshes ALL helper definitions to trusted SHA-256!
  await pool.query(await readMig('20261209140858_pre_scope_site_pay_role_cutover'))
  await pool.query(sql140900)
  await pool.query(await readMig('20261209140950_site_pay_plan_b_refunds_alerts'))
  await pool.query(await readMig('20261209141000_site_pay_plan_b'))

  if (!canCreateRole) return

  for (const r of [CUTOVER_ROLE, PUBLIC_READER_ROLE]) {
    await pool.query(`DROP OWNED BY "${r}"`).catch(() => undefined)
    await pool.query(`DROP ROLE IF EXISTS "${r}"`)
    await pool.query(`CREATE ROLE "${r}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)
  }

  // 3) Hardened schema without PUBLIC USAGE where PUBLIC holds a dormant SELECT on public.users:
  //    cutover MUST require preexisting USAGE on schema public (22023) and NEVER grant USAGE ON SCHEMA public
  //    (so dormant PUBLIC SELECT on users is never activated)!
  await pool.query('REVOKE ALL ON SCHEMA public FROM PUBLIC')
  await pool.query('GRANT SELECT ON TABLE users TO PUBLIC')
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [PUBLIC_READER_ROLE]),
    { code: '22023' },
  )
  const dormantUsage = await obs.query<{ has_usage: boolean }>(
    `SELECT has_schema_privilege($1, 'public', 'USAGE') AS has_usage`,
    [PUBLIC_READER_ROLE],
  )
  assert.equal(dormantUsage.rows[0]?.has_usage, false)
  await pool.query('REVOKE ALL ON TABLE users FROM PUBLIC')

  // Once caller explicitly grants USAGE ON SCHEMA public to CUTOVER_ROLE, cutover succeeds with ZERO nspacl delta!
  await pool.query(`GRANT USAGE ON SCHEMA public TO "${CUTOVER_ROLE}"`)
  await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [CUTOVER_ROLE])
  const cleanCutoverOk = await obs.query<{
    has_usage: boolean
    users_sel: boolean
    sp_sel: boolean
  }>(
    `SELECT has_schema_privilege($1, 'public', 'USAGE') AS has_usage,
            has_table_privilege($1, 'public.users', 'SELECT') AS users_sel,
            has_table_privilege($1, 'public.site_payment_orders', 'SELECT') AS sp_sel`,
    [CUTOVER_ROLE],
  )
  assert.deepEqual(cleanCutoverOk.rows[0], { has_usage: true, users_sel: false, sp_sel: true })
})
