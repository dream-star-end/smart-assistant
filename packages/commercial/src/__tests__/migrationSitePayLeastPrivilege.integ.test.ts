import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client, Pool, type QueryResult } from 'pg'
import { closePool, resetPool, setPoolOverride } from '../db/index.js'
import { runMigrations, splitSqlStatements } from '../db/migrate.js'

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
      '20261209140860_site_pay_install_dml_guards',
      '20261209140865_pre_scope_site_pay_role_cutover',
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
      if (v === '20261209140850_pre_revoke_site_pay_runtime_delete') {
        sql = sql.replace(
          '-- order-dependency: 20261208160001_tape_payload_compression_and_tier',
          '-- order-dependency: none (synthetic isolated prefix test)',
        )
      } else if (v === '20261209140900_site_pay_plan_b_tables') {
        sql = sql.replace(
          '-- order-dependency: 20261208160001_tape_payload_compression_and_tier\n',
          '',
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
    assert.equal(applied.has('20261209140860_site_pay_install_dml_guards'), true)
    assert.equal(applied.has('20261209140865_pre_scope_site_pay_role_cutover'), true)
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
      /upgraded guard helpers \(20261209140855\/140860\) missing/,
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
    let sql860 = await readMig('20261209140860_site_pay_install_dml_guards')
    sql860 = sql860.replace("SET LOCAL lock_timeout = '5s';", "SET LOCAL lock_timeout = '150ms';")
    const sql865 = await readMig('20261209140865_pre_scope_site_pay_role_cutover')
    let sql900 = await readMig('20261209140900_site_pay_plan_b_tables')
    sql900 = sql900.replace(
      '-- order-dependency: 20261208160001_tape_payload_compression_and_tier\n',
      '',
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
      path.join(synthDir, '20261209140860_site_pay_install_dml_guards.sql'),
      sql860,
      'utf8',
    )
    await writeFile(
      path.join(synthDir, '20261209140865_pre_scope_site_pay_role_cutover.sql'),
      sql865,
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
    assert.equal(applied.has('20261209140860_site_pay_install_dml_guards'), false)
    assert.equal(applied.has('20261209140865_pre_scope_site_pay_role_cutover'), false)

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
  await pool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
  await pool.query(await readMig('20261209140865_pre_scope_site_pay_role_cutover'))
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
      await failClient.query('ROLLBACK').catch(() => undefined)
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
    '20261209140860_site_pay_install_dml_guards',
    '20261209140865_pre_scope_site_pay_role_cutover',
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
    await pool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
    await pool.query(await readMig('20261209140865_pre_scope_site_pay_role_cutover'))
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
      /upgraded guard helpers \(20261209140855\/140860\) missing/,
    )
    const afterRejected141000 = await obs.query<{ oid: string | null }>(
      "SELECT to_regclass('public.site_creator_accounts')::text AS oid",
    )
    assert.equal(
      afterRejected141000.rows[0]?.oid,
      null,
      '141000 must roll back when helper is stale',
    )

    await pool.query(await readMig('20261209140865_pre_scope_site_pay_role_cutover'))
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
    await pool.query(await readMig('20261210084500_scope_site_pay_role_cutover'))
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
        /unauthorized role pgops_sitepay_aux_.* holds .*INSERT\/UPDATE/,
      )
      await pool.query(`REVOKE "${CUTOVER_ROLE}" FROM "${AUX_DEFACL_ROLE}"`)

      await pool.query(`GRANT pg_write_all_data TO "${AUX_DEFACL_ROLE}"`)
      await assert.rejects(
        pool.query('SELECT fn_site_pay_tighten_runtime_privileges($1)', [CUTOVER_ROLE]),
        /role pgops_sitepay_aux_.* \(via pg_write_all_data\) holds (destructive privilege|.*INSERT\/UPDATE)/,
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
      await pool.query(`REVOKE pg_write_all_data FROM "${AUX_DEFACL_ROLE}"`).catch(() => undefined)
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

test('7) fn_site_pay_provision_or_cutover_app_role scopes strictly to target role & site-pay objects (preserving sibling column-level orders grants), enforces admission bounds, and 20261210084500 remediates post-063000 over-grants', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  await resetSchema(pool)
  await ensureOpenclaudeAppPresent(pool)

  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS credits BIGINT NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS admin_audit (
      id BIGSERIAL PRIMARY KEY,
      action TEXT NOT NULL DEFAULT 'switch',
      details TEXT NOT NULL DEFAULT 'secret-payload'
    );
    CREATE TABLE IF NOT EXISTS remote_agent_nodes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      label TEXT NOT NULL DEFAULT 'node-1'
    );
    CREATE OR REPLACE FUNCTION fn_model_authority_grant_admin_role(p_role TEXT) RETURNS VOID
      LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM fn_model_authority_grant_app_role(p_role);
      EXECUTE format('GRANT SELECT ON TABLE model_pricing, model_authority_deploy_state TO %I', p_role);
      EXECUTE format('GRANT INSERT ON TABLE admin_audit TO %I', p_role);
      EXECUTE format('GRANT SELECT (id) ON admin_audit TO %I', p_role);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE admin_audit_id_seq TO %I', p_role);
      EXECUTE format('GRANT EXECUTE ON FUNCTION fn_model_switch_version(TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB, INTEGER, BIGINT, INTEGER) TO %I', p_role);
    END $$;
    REVOKE ALL ON FUNCTION fn_model_authority_grant_admin_role(TEXT) FROM PUBLIC;
    CREATE OR REPLACE FUNCTION fn_model_authority_grant_deploy_role(p_role TEXT) RETURNS VOID
      LANGUAGE plpgsql AS $$
    BEGIN
      EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', p_role);
      EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', p_role);
      EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', p_role);
      EXECUTE format('GRANT UPDATE ON TABLE model_security_epoch TO %I', p_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE model_authority_deploy_state TO %I', p_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE model_pricing, model_visibility_grants TO %I', p_role);
    END $$;
    REVOKE ALL ON FUNCTION fn_model_authority_grant_deploy_role(TEXT) FROM PUBLIC;
    INSERT INTO schema_migrations (version) VALUES ('20261210063000_revoke_site_pay_public_all_privileges');
    INSERT INTO orders (provider, provider_order) VALUES ('hupijiao', 'ord-existing-1');
  `)

  for (const v of [
    '20261209140850_pre_revoke_site_pay_runtime_delete',
    '20261209140855_pre_revoke_site_pay_public_privileges',
    '20261209140860_site_pay_install_dml_guards',
    '20261209140865_pre_scope_site_pay_role_cutover',
    '20261209140900_site_pay_plan_b_tables',
    '20261209140950_site_pay_plan_b_refunds_alerts',
    '20261209141000_site_pay_plan_b',
    '20261210041500_revoke_site_pay_all_runtime_delete',
    '20261210063000_revoke_site_pay_public_all_privileges',
    '20261210084500_scope_site_pay_role_cutover',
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

  await pool.query(
    `GRANT USAGE ON SCHEMA public TO "${CUTOVER_ROLE}", "${DEPLOY_PROBE_ROLE}", "${ADMIN_PROBE_ROLE}", "${AUX_DEFACL_ROLE}", "${PUBLIC_READER_ROLE}"`,
  )
  await pool.query('SELECT fn_model_authority_grant_deploy_role($1)', [DEPLOY_PROBE_ROLE])
  await pool.query('SELECT fn_model_authority_grant_admin_role($1)', [ADMIN_PROBE_ROLE])

  // B8: Configure AUX_DEFACL_ROLE as an independent payment service holding legitimate column-level orders privileges,
  //     then run single-role cutover on CUTOVER_ROLE and verify AUX_DEFACL_ROLE's column-level orders privileges remain 100% intact!
  await pool.query(
    `GRANT SELECT (id, provider), UPDATE (provider_order) ON TABLE orders TO "${AUX_DEFACL_ROLE}"`,
  )

  await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, TRUE)', [CUTOVER_ROLE])
  await pool.query('SELECT fn_site_pay_tighten_runtime_privileges(NULL)')

  const colSvcClient = await pool.connect()
  try {
    await colSvcClient.query('BEGIN')
    await colSvcClient.query(`SET LOCAL ROLE "${AUX_DEFACL_ROLE}"`)
    const updatedOrd = await colSvcClient.query<{ id: string }>(
      "UPDATE orders SET provider_order = 'ord-col-svc-ok' WHERE provider = 'hupijiao' RETURNING id::text",
    )
    assert.equal(updatedOrd.rowCount, 1, 'sibling column-level orders privilege must remain usable')
    await colSvcClient.query('ROLLBACK')
  } finally {
    await colSvcClient.query('ROLLBACK').catch(() => undefined)
    colSvcClient.release()
  }
  await pool.query(
    `REVOKE ALL (id, provider, provider_order) ON TABLE orders FROM "${AUX_DEFACL_ROLE}"`,
  )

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

  // 2) Fine-grained single-capability negative admission tests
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

  await pool.query(`GRANT SELECT ON TABLE model_authority_deploy_state TO "${AUX_DEFACL_ROLE}"`)
  await assert.rejects(
    pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [AUX_DEFACL_ROLE]),
    { code: '22023' },
  )
  await pool.query(`REVOKE ALL ON TABLE model_authority_deploy_state FROM "${AUX_DEFACL_ROLE}"`)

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

  // 3) Simulate a database that ALREADY recorded 20261210063000 under 5ae46f2c419c wide cutover on
  //    openclaude_app, DEPLOY_PROBE_ROLE, ADMIN_PROBE_ROLE, plus upstream WITH GRANT OPTION sub-grants
  //    on orders (including column-level sub-grant to an explicitly trusted core-billing service role!) & credit_ledger!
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

  await pool.query('REVOKE ALL ON TABLE orders, credit_ledger FROM openclaude_app')
  await pool.query(
    `GRANT SELECT, INSERT, UPDATE ON TABLE orders TO "${AUX_DEFACL_ROLE}" WITH GRANT OPTION`,
  )
  await pool.query(
    `GRANT SELECT (id, provider), UPDATE (provider_order) ON TABLE orders TO "${AUX_DEFACL_ROLE}" WITH GRANT OPTION`,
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
    await subClient.query(
      `GRANT SELECT (id, provider), UPDATE (provider_order) ON TABLE orders TO "${PUBLIC_READER_ROLE}"`,
    )
    await subClient.query('COMMIT')
  } finally {
    await subClient.query('ROLLBACK').catch(() => undefined)
    subClient.release()
  }

  // Run migration with PUBLIC_READER_ROLE declared in openclaude.trusted_core_billing_roles to prove B7+B8
  // preserve & restore column-level orders grants as object owner across WITH GRANT OPTION CASCADE!
  const migClient = await pool.connect()
  try {
    await migClient.query('BEGIN')
    await migClient.query("SELECT set_config('openclaude.trusted_core_billing_roles', $1, true)", [
      PUBLIC_READER_ROLE,
    ])
    await migClient.query(await readMig('20261209140865_pre_scope_site_pay_role_cutover'))
    await migClient.query(await readMig('20261210084500_scope_site_pay_role_cutover'))
    await migClient.query('COMMIT')
  } finally {
    await migClient.query('ROLLBACK').catch(() => undefined)
    migClient.release()
  }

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
    col_svc_ord_upd: boolean
    col_svc_users_any: boolean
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
            has_table_privilege($3, 'public.site_creator_accounts', 'UPDATE') AS cutover_sp_upd,
            has_column_privilege($4, 'public.orders', 'provider_order', 'UPDATE') AS col_svc_ord_upd,
            has_table_privilege($4, 'public.users', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS col_svc_users_any`,
    [DEPLOY_PROBE_ROLE, ADMIN_PROBE_ROLE, CUTOVER_ROLE, PUBLIC_READER_ROLE],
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
    col_svc_ord_upd: true,
    col_svc_users_any: false,
  })

  // 4) B2: Fail-closed preflight check BEFORE modifying any ACL when an unconfirmed role holds unknown privileges (e.g. AUX_DEFACL_ROLE holding UPDATE on users)
  await pool.query(`GRANT UPDATE ON TABLE users TO "${AUX_DEFACL_ROLE}"`)
  await assert.rejects(
    pool.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
    /unconfirmed role\(s\) \[.*pgops_sitepay_aux_.*\] hold direct public\/model privileges/,
  )
  const untouchedAfterReject = await obs.query<{ still_has: boolean }>(
    `SELECT has_table_privilege($1, 'public.users', 'UPDATE') AS still_has`,
    [AUX_DEFACL_ROLE],
  )
  assert.equal(
    untouchedAfterReject.rows[0]?.still_has,
    true,
    'preflight rejection must not alter any ACL',
  )
  await pool.query(`REVOKE ALL ON TABLE users FROM "${AUX_DEFACL_ROLE}"`)

  // 5) Fail-closed checks when bound openclaude_app loses partial or full business write privilege on public.orders
  await pool.query('REVOKE UPDATE ON TABLE orders FROM openclaude_app')
  await assert.rejects(
    pool.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
    /20261210084500 terminal check fail-loud: openclaude_app is missing required SELECT\/INSERT\/UPDATE on public\.orders/,
  )
  await pool.query('REVOKE ALL ON TABLE orders FROM openclaude_app')
  await assert.rejects(
    pool.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
    /20261210084500 terminal check fail-loud: openclaude_app is missing required SELECT\/INSERT\/UPDATE on public\.orders/,
  )
  await pool.query('GRANT SELECT, INSERT, UPDATE ON TABLE orders TO openclaude_app')
  await pool.query(await readMig('20261210084500_scope_site_pay_role_cutover'))
})

test('8) B1/B2/B3/B10/B11: upgrades cleanly from empty, 140860-recorded, 150003-recorded, and 063000-recorded states with baseline custom role retention, zero core/wallet over-grant, early cutover readiness guard, and top-level statement_timeout', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  if (!canCreateRole) return

  const buildSynthChainDir = async (): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-sitepay-b1-'))
    const chain = [
      '20261209140850_pre_revoke_site_pay_runtime_delete',
      '20261209140855_pre_revoke_site_pay_public_privileges',
      '20261209140860_site_pay_install_dml_guards',
      '20261209140865_pre_scope_site_pay_role_cutover',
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
      if (v === '20261209140850_pre_revoke_site_pay_runtime_delete') {
        sql = sql.replace(
          '-- order-dependency: 20261208160001_tape_payload_compression_and_tier',
          '-- order-dependency: none (synthetic B1 upgrade test)',
        )
      } else if (v === '20261209140900_site_pay_plan_b_tables') {
        sql = sql.replace(
          '-- order-dependency: 20261208160001_tape_payload_compression_and_tier\n',
          '',
        )
      }
      await writeFile(path.join(dir, `${v}.sql`), sql, 'utf8')
    }
    return dir
  }

  const assertScopedHelperInstalled = async () => {
    const r = await obs.query<{ scoped: boolean; wide: boolean }>(
      `SELECT (prosrc LIKE '%site_pay_cutover_v4_scoped_only%') AS scoped,
              (prosrc LIKE '%FROM pg_tables%') AS wide
         FROM pg_proc
        WHERE oid = to_regprocedure('public.fn_site_pay_provision_or_cutover_app_role(text,boolean)')`,
    )
    assert.deepEqual(r.rows[0], { scoped: true, wide: false })
  }

  const synthDir = await buildSynthChainDir()
  try {
    // State A: Empty baseline DB -> full chain upgrade under selfhost runner session statement_timeout = 300s (B1, B10)
    await resetSchema(pool)
    await pool.query(
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS credits BIGINT NOT NULL DEFAULT 500',
    )
    await ensureOpenclaudeAppPresent(pool)
    await pool.query("SET statement_timeout = '300s'")
    try {
      await runMigrations({
        dir: synthDir,
        allowUnmanagedForTest: true,
        testCatalogMode: 'synthetic',
      })
    } finally {
      await pool.query('RESET statement_timeout')
    }
    await assertScopedHelperInstalled()

    // State B: Old 140860 already recorded + custom pay role configured via BASELINE 140850 helper BEFORE 140900 tables exist,
    //          plus early cutover readiness guard right after 140865 before 140900 (B1, B2, B3, B11)
    await resetSchema(pool)
    await pool.query(
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS credits BIGINT NOT NULL DEFAULT 500',
    )
    await ensureOpenclaudeAppPresent(pool)
    for (const r of [CUTOVER_ROLE, PUBLIC_READER_ROLE]) {
      await pool.query(`DROP OWNED BY "${r}"`).catch(() => undefined)
      await pool.query(`DROP ROLE IF EXISTS "${r}"`)
      await pool.query(`CREATE ROLE "${r}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)
    }
    await pool.query(`GRANT USAGE ON SCHEMA public TO "${CUTOVER_ROLE}", "${PUBLIC_READER_ROLE}"`)

    for (const pre of [
      '20261209140850_pre_revoke_site_pay_runtime_delete',
      '20261209140855_pre_revoke_site_pay_public_privileges',
      '20261209140860_site_pay_install_dml_guards',
    ]) {
      await pool.query(await readMig(pre))
      await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [pre])
    }
    // Configure CUTOVER_ROLE with baseline 140850 wide helper (no function COMMENT!), and give PUBLIC core table writes (B2, B3)
    await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [CUTOVER_ROLE])
    await pool.query('GRANT SELECT, INSERT, UPDATE ON TABLE users, orders, credit_ledger TO PUBLIC')

    // Apply 140865 alone first to test B11 readiness rejection when 140900 tables do not exist yet!
    await pool.query(await readMig('20261209140865_pre_scope_site_pay_role_cutover'))
    await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [
      '20261209140865_pre_scope_site_pay_role_cutover',
    ])
    await assert.rejects(
      pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, TRUE)', [
        PUBLIC_READER_ROLE,
      ]),
      { code: '22023' },
    )
    const loginUnchanged = await obs.query<{ can_login: boolean }>(
      'SELECT rolcanlogin AS can_login FROM pg_roles WHERE rolname = $1',
      [PUBLIC_READER_ROLE],
    )
    assert.equal(
      loginUnchanged.rows[0]?.can_login,
      false,
      'B11: early cutover must not toggle LOGIN',
    )

    // Complete upgrade from 140865..084500 (running untouched 041500 & 063000 along the way!)
    await runMigrations({
      dir: synthDir,
      allowUnmanagedForTest: true,
      testCatalogMode: 'synthetic',
    })
    await assertScopedHelperInstalled()

    // Verify CUTOVER_ROLE CAN still create site_payment_orders, use site_payment_orders_id_seq, and append creator_earning_ledger,
    // while NEITHER CUTOVER_ROLE NOR PUBLIC_READER_ROLE retains write privileges on users.credits, orders, or credit_ledger! (B2, B3)
    await pool.query('INSERT INTO users (id, credits) VALUES (501, 9000)')
    await pool.query(
      "INSERT INTO user_sites (id, user_id) VALUES ('55555555-5555-5555-5555-555555555555', 501)",
    )
    const payClient = await pool.connect()
    try {
      await payClient.query('BEGIN')
      await payClient.query(`SET LOCAL ROLE "${CUTOVER_ROLE}"`)
      await payClient.query(
        `INSERT INTO site_payment_orders (order_no, site_id, slug, owner_user_id, title, amount_cents, provider, expires_at)
         VALUES ('ORD-B2-140860', '55555555-5555-5555-5555-555555555555', 'b2', 501, 'B2 Order', 300, 'wechat_v3', NOW() + INTERVAL '1 hour')`,
      )
      await payClient.query(
        `INSERT INTO creator_earning_ledger (user_id, kind, delta_frozen_cents, balance_frozen_after, balance_available_after)
         VALUES (501, 'order_paid_freeze', 300, 300, 0)`,
      )
      await payClient.query('SAVEPOINT sp_b3_users')
      await assert.rejects(payClient.query('UPDATE users SET credits = 999999 WHERE id = 501'), {
        code: '42501',
      })
      await payClient.query('ROLLBACK TO SAVEPOINT sp_b3_users')
      await payClient.query('SAVEPOINT sp_b3_orders')
      await assert.rejects(
        payClient.query(
          "INSERT INTO orders (provider, provider_order) VALUES ('hupijiao', 'forged')",
        ),
        { code: '42501' },
      )
      await payClient.query('ROLLBACK TO SAVEPOINT sp_b3_orders')
      await payClient.query('SAVEPOINT sp_b3_ledger')
      await assert.rejects(payClient.query("INSERT INTO credit_ledger (reason) VALUES ('topup')"), {
        code: '42501',
      })
      await payClient.query('ROLLBACK TO SAVEPOINT sp_b3_ledger')
      await payClient.query('ROLLBACK')
    } finally {
      await payClient.query('ROLLBACK').catch(() => undefined)
      payClient.release()
    }

    const pubCorePrivs = await obs.query<{ u_w: boolean; o_w: boolean; cl_w: boolean }>(
      `SELECT has_table_privilege($1, 'public.users', 'INSERT,UPDATE,DELETE') AS u_w,
              has_table_privilege($1, 'public.orders', 'INSERT,UPDATE,DELETE') AS o_w,
              has_table_privilege($1, 'public.credit_ledger', 'INSERT,UPDATE,DELETE') AS cl_w`,
      [PUBLIC_READER_ROLE],
    )
    assert.deepEqual(pubCorePrivs.rows[0], { u_w: false, o_w: false, cl_w: false })

    // State C: Old 150003 recorded (with 140850..140860 STILL PENDING!) — verify pending 140850 does NOT overwrite 140865 when 150004 aborts, nor after 084500 completes! (B1)
    await resetSchema(pool)
    await ensureOpenclaudeAppPresent(pool)
    await pool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
    await pool.query(await readMig('20261209140855_pre_revoke_site_pay_public_privileges'))
    await pool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
    for (const v150 of [
      '20261209140900_site_pay_plan_b_tables',
      '20261209140950_site_pay_plan_b_refunds_alerts',
      '20261209141000_site_pay_plan_b',
      '20261209141001_site_pay_credit_ledger_add_check',
      '20261209141002_site_pay_credit_ledger_validate',
      '20261209141003_site_pay_credit_ledger_swap',
      '20261209150001_orders_provider_add_check',
      '20261209150002_orders_provider_validate',
      '20261209150003_orders_provider_swap',
    ]) {
      await pool.query(await readMig(v150))
      await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [v150])
    }
    await pool.query(
      "INSERT INTO orders (provider, provider_order) VALUES ('hupijiao', 'dup-b1'), ('hupijiao', 'dup-b1')",
    )
    await assert.rejects(
      runMigrations({ dir: synthDir, allowUnmanagedForTest: true, testCatalogMode: 'synthetic' }),
      /20261209150004 fail-loud/,
    )
    // Even after pending 140850 ran and 150004 aborted, 140865 ran AFTER 140850..140860 so scoped helper IS installed!
    await assertScopedHelperInstalled()
    await pool.query(
      "DELETE FROM orders WHERE id = (SELECT MAX(id) FROM orders WHERE provider_order = 'dup-b1')",
    )
    await runMigrations({
      dir: synthDir,
      allowUnmanagedForTest: true,
      testCatalogMode: 'synthetic',
    })
    await assertScopedHelperInstalled()

    // State D: Old 063000 already recorded + custom pay role configured with old 063000 wide helper -> upgrade runs 140865 & 084500 only! (B1, B2, B3)
    await resetSchema(pool)
    await pool.query(
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS credits BIGINT NOT NULL DEFAULT 100',
    )
    await ensureOpenclaudeAppPresent(pool)
    await pool.query(`DROP OWNED BY "${CUTOVER_ROLE}"`).catch(() => undefined)
    await pool.query(`DROP ROLE IF EXISTS "${CUTOVER_ROLE}"`)
    await pool.query(`CREATE ROLE "${CUTOVER_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)
    await pool.query(`GRANT USAGE ON SCHEMA public TO "${CUTOVER_ROLE}"`)
    for (const vOld of [
      '20261209140850_pre_revoke_site_pay_runtime_delete',
      '20261209140855_pre_revoke_site_pay_public_privileges',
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
    ]) {
      const sqlOld = await readMig(vOld)
      if (vOld === '20261209150004_orders_provider_order_unique_idx') {
        for (const stmt of splitSqlStatements(sqlOld)) {
          await pool.query(stmt)
        }
      } else {
        await pool.query(sqlOld)
      }
      await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [vOld])
    }
    await pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [CUTOVER_ROLE])
    const res063 = await runMigrations({
      dir: synthDir,
      allowUnmanagedForTest: true,
      testCatalogMode: 'synthetic',
    })
    assert.deepEqual(res063.applied, [
      '20261209140865_pre_scope_site_pay_role_cutover',
      '20261210084500_scope_site_pay_role_cutover',
    ])
    await assertScopedHelperInstalled()
    const post063Role = await obs.query<{
      sp_ins: boolean
      seq_use: boolean
      users_upd: boolean
      ord_upd: boolean
    }>(
      `SELECT has_table_privilege($1, 'public.site_payment_orders', 'INSERT') AS sp_ins,
              has_sequence_privilege($1, 'public.site_payment_orders_id_seq', 'USAGE') AS seq_use,
              has_table_privilege($1, 'public.users', 'UPDATE') AS users_upd,
              has_table_privilege($1, 'public.orders', 'UPDATE') AS ord_upd`,
      [CUTOVER_ROLE],
    )
    assert.deepEqual(post063Role.rows[0], {
      sp_ins: true,
      seq_use: true,
      users_upd: false,
      ord_upd: false,
    })

    // Dormant PUBLIC SELECT on users when PUBLIC lacks USAGE on schema public: cutover rejects missing preexisting schema USAGE!
    await pool.query('REVOKE ALL ON SCHEMA public FROM PUBLIC')
    await pool.query('GRANT SELECT ON TABLE users TO PUBLIC')
    await pool.query(`DROP OWNED BY "${PUBLIC_READER_ROLE}"`).catch(() => undefined)
    await pool.query(`DROP ROLE IF EXISTS "${PUBLIC_READER_ROLE}"`)
    await pool.query(
      `CREATE ROLE "${PUBLIC_READER_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`,
    )
    await assert.rejects(
      pool.query('SELECT fn_site_pay_provision_or_cutover_app_role($1, FALSE)', [
        PUBLIC_READER_ROLE,
      ]),
      { code: '22023' },
    )
    await pool.query('REVOKE ALL ON TABLE users FROM PUBLIC')
  } finally {
    await rm(synthDir, { recursive: true, force: true })
  }
})

test('9) B4/B5/B6/B7/B9: admin/deploy fixed priority, 0144 SECURITY DEFINER EXECUTE audit, per-column admin_audit & SET ROLE bounds, PG16 postgres-on-non-superuser-owner GRANT grantor compliance, and selfhost foreign openclaude_app isolation', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  if (!canCreateRole) return

  const OWNER_SIM_ROLE = `oc_sim_selfhost_owner_${process.pid}`
  try {
    // 1) B9 + B7: Simulate selfhost DB owned by non-superuser OWNER_SIM_ROLE while cluster-global openclaude_app
    //    exists ONLY for another database (zero core grants in this DB), and postgres/superuser invokes 0154 admin helper!
    await resetSchema(pool)
    await dropOpenclaudeAppIfTestOwned(pool)
    await pool.query('CREATE ROLE openclaude_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN')
    for (const r of [
      OWNER_SIM_ROLE,
      ADMIN_PROBE_ROLE,
      DEPLOY_PROBE_ROLE,
      PUBLIC_READER_ROLE,
      AUX_DEFACL_ROLE,
    ]) {
      await pool.query(`DROP OWNED BY "${r}"`).catch(() => undefined)
      await pool.query(`DROP ROLE IF EXISTS "${r}"`)
      await pool.query(`CREATE ROLE "${r}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)
    }
    await pool.query(
      `GRANT USAGE ON SCHEMA public TO "${OWNER_SIM_ROLE}", "${ADMIN_PROBE_ROLE}", "${DEPLOY_PROBE_ROLE}", "${PUBLIC_READER_ROLE}", "${AUX_DEFACL_ROLE}"`,
    )
    await pool.query(`
      CREATE TABLE admin_audit (
        id BIGSERIAL PRIMARY KEY,
        action TEXT NOT NULL DEFAULT 'switch',
        payload TEXT NOT NULL DEFAULT 'confidential'
      );
      CREATE OR REPLACE FUNCTION fn_model_authority_grant_admin_role(p_role TEXT) RETURNS VOID
        LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM fn_model_authority_grant_app_role(p_role);
        EXECUTE format('GRANT SELECT ON TABLE model_pricing, model_authority_deploy_state TO %I', p_role);
        EXECUTE format('GRANT INSERT ON TABLE admin_audit TO %I', p_role);
        EXECUTE format('GRANT SELECT (id) ON admin_audit TO %I', p_role);
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE admin_audit_id_seq TO %I', p_role);
      END $$;
      REVOKE ALL ON FUNCTION fn_model_authority_grant_admin_role(TEXT) FROM PUBLIC;
      CREATE OR REPLACE FUNCTION fn_model_authority_grant_deploy_role(p_role TEXT) RETURNS VOID
        LANGUAGE plpgsql AS $$
      BEGIN
        EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', p_role);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE model_authority_deploy_state TO %I', p_role);
      END $$;
      REVOKE ALL ON FUNCTION fn_model_authority_grant_deploy_role(TEXT) FROM PUBLIC;
    `)

    // Transfer ownership of public schema, tables, sequences, and 0144 functions to non-superuser OWNER_SIM_ROLE!
    await pool.query(`
      DO $$
      DECLARE
        r RECORD;
      BEGIN
        EXECUTE format('ALTER SCHEMA public OWNER TO %I', '${OWNER_SIM_ROLE}');
        FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
          EXECUTE format('ALTER TABLE public.%I OWNER TO %I', r.tablename, '${OWNER_SIM_ROLE}');
        END LOOP;
        FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' LOOP
          EXECUTE format('ALTER SEQUENCE public.%I OWNER TO %I', r.sequencename, '${OWNER_SIM_ROLE}');
        END LOOP;
        FOR r IN
          SELECT p.oid::regprocedure::text AS sig
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname LIKE 'fn_model_%'
        LOOP
          EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.sig, '${OWNER_SIM_ROLE}');
        END LOOP;
      END $$;
    `)

    const shClient = await pool.connect()
    try {
      await shClient.query("SET openclaude.migration_profile = 'v5-selfhost'")
      for (const v of [
        '20261209140850_pre_revoke_site_pay_runtime_delete',
        '20261209140855_pre_revoke_site_pay_public_privileges',
        '20261209140860_site_pay_install_dml_guards',
        '20261209140865_pre_scope_site_pay_role_cutover',
        '20261209140900_site_pay_plan_b_tables',
        '20261209140950_site_pay_plan_b_refunds_alerts',
        '20261209141000_site_pay_plan_b',
      ]) {
        await shClient.query(await readMig(v))
      }

      // B9 check right after 140900..141000: foreign openclaude_app MUST hold ZERO site-pay grants!
      const midForeignApp = await obs.query<{ any_sp: boolean }>(
        `SELECT (
           has_table_privilege('openclaude_app', 'public.site_payment_orders', 'SELECT,INSERT,UPDATE,DELETE')
           OR has_table_privilege('openclaude_app', 'public.site_creator_accounts', 'SELECT,INSERT,UPDATE,DELETE')
           OR has_sequence_privilege('openclaude_app', 'public.site_payment_orders_id_seq', 'USAGE,SELECT,UPDATE')
         ) AS any_sp`,
      )
      assert.equal(
        midForeignApp.rows[0]?.any_sp,
        false,
        'B9: 140900..141000 must not leave grants on foreign openclaude_app',
      )

      for (const v of [
        '20261210041500_revoke_site_pay_all_runtime_delete',
        '20261210063000_revoke_site_pay_public_all_privileges',
        '20261210084500_scope_site_pay_role_cutover',
      ]) {
        await shClient.query(await readMig(v))
      }

      // B7: Invoke 0154 fn_model_authority_grant_admin_role as superuser (simulating deploy-v5-selfhost.sh psql_as_postgres)
      //     while admin_audit and 0144 functions belong to non-superuser OWNER_SIM_ROLE, PLUS test upstream WITH GRANT OPTION cascade recovery!
      await shClient.query('DROP OWNED BY openclaude_model_admin').catch(() => undefined)
      await shClient.query('DROP ROLE IF EXISTS openclaude_model_admin')
      await shClient.query(
        'CREATE ROLE openclaude_model_admin NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN',
      )
      await shClient.query('GRANT USAGE ON SCHEMA public TO openclaude_model_admin')
      await shClient.query('SELECT fn_model_authority_grant_admin_role($1)', [
        'openclaude_model_admin',
      ])
      await shClient.query('SELECT fn_model_authority_grant_admin_role($1)', [ADMIN_PROBE_ROLE])
      await shClient.query('SELECT fn_model_authority_grant_deploy_role($1)', [DEPLOY_PROBE_ROLE])

      // Simulate upstream WITH GRANT OPTION sub-grant on admin_audit owned by OWNER_SIM_ROLE, then re-run 084500 as superuser!
      await shClient.query('BEGIN')
      await shClient.query(`SET LOCAL ROLE "${OWNER_SIM_ROLE}"`)
      await shClient.query('REVOKE ALL ON TABLE admin_audit FROM openclaude_model_admin')
      await shClient.query('REVOKE ALL (id) ON TABLE admin_audit FROM openclaude_model_admin')
      await shClient.query(
        `GRANT INSERT ON TABLE admin_audit TO "${AUX_DEFACL_ROLE}" WITH GRANT OPTION`,
      )
      await shClient.query(
        `GRANT SELECT (id) ON TABLE admin_audit TO "${AUX_DEFACL_ROLE}" WITH GRANT OPTION`,
      )
      await shClient.query(`SET LOCAL ROLE "${AUX_DEFACL_ROLE}"`)
      await shClient.query('GRANT INSERT ON TABLE admin_audit TO openclaude_model_admin')
      await shClient.query('GRANT SELECT (id) ON TABLE admin_audit TO openclaude_model_admin')
      await shClient.query('RESET ROLE')
      await shClient.query('COMMIT')

      await shClient.query(await readMig('20261210084500_scope_site_pay_role_cutover'))

      const grantorCheck = await obs.query<{ bad_grantor_cnt: string }>(
        `SELECT COUNT(*)::text AS bad_grantor_cnt
           FROM (
             SELECT 1
               FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
              WHERE c.oid = 'public.admin_audit'::regclass AND a.grantee <> c.relowner AND (a.grantor <> c.relowner OR a.is_grantable)
             UNION ALL
             SELECT 1
               FROM pg_attribute att
               JOIN pg_class c ON c.oid = att.attrelid
               CROSS JOIN LATERAL aclexplode(att.attacl) a
              WHERE att.attrelid = 'public.admin_audit'::regclass AND att.attacl IS NOT NULL
                AND a.grantee <> c.relowner AND (a.grantor <> c.relowner OR a.is_grantable)
           ) s`,
      )
      assert.equal(
        grantorCheck.rows[0]?.bad_grantor_cnt,
        '0',
        'B7: actual grantor must equal table owner',
      )

      // B4: Preset erroneous deploy_state.UPDATE + users.SELECT on fixed openclaude_model_admin & ADMIN_PROBE_ROLE,
      //     verify conflicting admin/deploy GUC rejects before changing ACLs, then normal 084500 cleans both back to strict admin manifest!
      await shClient.query(
        `GRANT UPDATE ON TABLE model_authority_deploy_state TO openclaude_model_admin, "${ADMIN_PROBE_ROLE}"`,
      )
      await shClient.query(
        `GRANT SELECT ON TABLE users TO openclaude_model_admin, "${ADMIN_PROBE_ROLE}"`,
      )

      await shClient.query('BEGIN')
      await shClient.query(
        "SELECT set_config('openclaude.model_deploy_roles', 'openclaude_model_admin', true)",
      )
      await assert.rejects(
        shClient.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
        /fixed model_admin role openclaude_model_admin cannot be classified as model_deploy/,
      )
      await shClient.query('ROLLBACK')

      await shClient.query('BEGIN')
      await shClient.query("SELECT set_config('openclaude.model_deploy_roles', $1, true)", [
        ADMIN_PROBE_ROLE,
      ])
      await assert.rejects(
        shClient.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
        /conflicting model_admin and model_deploy bindings/,
      )
      await shClient.query('ROLLBACK')

      await shClient.query(await readMig('20261210084500_scope_site_pay_role_cutover'))
      const b4Cleaned = await obs.query<{
        dep_upd: boolean
        users_sel: boolean
        dep_sel: boolean
        fixed_dep_upd: boolean
        fixed_users_sel: boolean
      }>(
        `SELECT has_table_privilege($1, 'public.model_authority_deploy_state', 'INSERT,UPDATE,DELETE') AS dep_upd,
                has_table_privilege($1, 'public.users', 'SELECT') AS users_sel,
                has_table_privilege($1, 'public.model_authority_deploy_state', 'SELECT') AS dep_sel,
                has_table_privilege('openclaude_model_admin', 'public.model_authority_deploy_state', 'INSERT,UPDATE,DELETE') AS fixed_dep_upd,
                has_table_privilege('openclaude_model_admin', 'public.users', 'SELECT') AS fixed_users_sel`,
        [ADMIN_PROBE_ROLE],
      )
      assert.deepEqual(b4Cleaned.rows[0], {
        dep_upd: false,
        users_sel: false,
        dep_sel: true,
        fixed_dep_upd: false,
        fixed_users_sel: false,
      })

      // B5: Ordinary role holding ONLY EXECUTE on 0144 SECURITY DEFINER fn_model_activate(text, bigint) (zero table ACLs!)
      //     MUST fail closed in both preflight and terminal check, while ADMIN_PROBE_ROLE & DEPLOY_PROBE_ROLE retain EXECUTE!
      await shClient.query(
        `GRANT EXECUTE ON FUNCTION fn_model_activate(TEXT, BIGINT) TO "${PUBLIC_READER_ROLE}"`,
      )
      await assert.rejects(
        shClient.query('SELECT fn_site_pay_assert_terminal_privileges(TRUE)'),
        /unauthorized role .* holds EXECUTE on 0144 model mutation function (?:public\.)?fn_model_activate/,
      )
      await assert.rejects(
        shClient.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
        /(unconfirmed role|unapproved role).*fn_model_activate|hold direct public\/model privileges/,
      )
      await shClient.query(
        `REVOKE ALL ON FUNCTION fn_model_activate(TEXT, BIGINT) FROM "${PUBLIC_READER_ROLE}"`,
      )
      const adminDeployExec = await obs.query<{ adm_exec: boolean; dep_exec: boolean }>(
        `SELECT has_function_privilege($1, 'public.fn_model_activate(text,bigint)', 'EXECUTE') AS adm_exec,
                has_function_privilege($2, 'public.fn_model_activate(text,bigint)', 'EXECUTE') AS dep_exec`,
        [ADMIN_PROBE_ROLE, DEPLOY_PROBE_ROLE],
      )
      assert.deepEqual(adminDeployExec.rows[0], { adm_exec: true, dep_exec: true })

      // B6: Verify admin can ONLY read admin_audit.id (INSERT ... RETURNING id works; SELECT payload fails 42501),
      //     and terminal check catches BOTH PUBLIC single-column SELECT(payload) AND NOINHERIT SET ROLE privilege escalation!
      await shClient.query('BEGIN')
      await shClient.query(`SET LOCAL ROLE "${ADMIN_PROBE_ROLE}"`)
      const retId = await shClient.query<{ id: string }>(
        "INSERT INTO admin_audit (action, payload) VALUES ('catalog_switch', 'secret-1') RETURNING id::text",
      )
      assert.equal(retId.rowCount, 1)
      await shClient.query('SAVEPOINT sp_b6_col')
      await assert.rejects(shClient.query('SELECT payload FROM admin_audit'), { code: '42501' })
      await shClient.query('ROLLBACK TO SAVEPOINT sp_b6_col')
      await shClient.query('ROLLBACK')

      await shClient.query('GRANT SELECT (payload) ON TABLE admin_audit TO PUBLIC')
      await assert.rejects(
        shClient.query('SELECT fn_site_pay_assert_terminal_privileges(TRUE)'),
        /PUBLIC, grant-option, or non-owner grantor ACL remains on public\.admin_audit|non-id column admin_audit\.payload/,
      )
      await shClient.query('REVOKE ALL (payload) ON TABLE admin_audit FROM PUBLIC')

      await shClient.query(`ALTER ROLE "${ADMIN_PROBE_ROLE}" NOINHERIT`)
      await shClient.query(`GRANT "${DEPLOY_PROBE_ROLE}" TO "${ADMIN_PROBE_ROLE}"`)
      await assert.rejects(
        shClient.query('SELECT fn_site_pay_assert_terminal_privileges(TRUE)'),
        /admin role .* \(via .*\) holds/,
      )
      await assert.rejects(
        shClient.query(await readMig('20261210084500_scope_site_pay_role_cutover')),
        /can assume classified role .* via MEMBER\/SET ROLE/,
      )
      await shClient.query(`REVOKE "${DEPLOY_PROBE_ROLE}" FROM "${ADMIN_PROBE_ROLE}"`)
      await shClient.query(`ALTER ROLE "${ADMIN_PROBE_ROLE}" INHERIT`)

      // B9 final check: foreign openclaude_app still holds ZERO site-pay grants after full selfhost upgrade!
      const endForeignApp = await obs.query<{ any_sp: boolean }>(
        `SELECT (
           has_table_privilege('openclaude_app', 'public.site_payment_orders', 'SELECT,INSERT,UPDATE,DELETE')
           OR has_table_privilege('openclaude_app', 'public.site_creator_accounts', 'SELECT,INSERT,UPDATE,DELETE')
           OR has_sequence_privilege('openclaude_app', 'public.site_payment_orders_id_seq', 'USAGE,SELECT,UPDATE')
         ) AS any_sp`,
      )
      assert.equal(endForeignApp.rows[0]?.any_sp, false)
    } finally {
      await shClient.query('RESET openclaude.migration_profile').catch(() => undefined)
      shClient.release()
    }
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE').catch(() => undefined)
    await pool.query('CREATE SCHEMA public').catch(() => undefined)
    await pool.query('DROP OWNED BY openclaude_model_admin').catch(() => undefined)
    await pool.query('DROP ROLE IF EXISTS openclaude_model_admin').catch(() => undefined)
    await pool.query(`DROP OWNED BY "${OWNER_SIM_ROLE}"`).catch(() => undefined)
    await pool.query(`DROP ROLE IF EXISTS "${OWNER_SIM_ROLE}"`).catch(() => undefined)
  }
})
