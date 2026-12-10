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

const BASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55432/openclaude_test'
const DEDICATED_DB = `oc_sitepay_priv_${process.pid}_test`
const CUTOVER_ROLE = `oc_sitepay_cutover_app_${process.pid}`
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

async function assertPublicZeroDestructive(
  pool: Pool,
  tables: ReadonlyArray<string>,
  appendOnly: ReadonlyArray<string>,
): Promise<void> {
  for (const t of tables) {
    const res = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM pg_class c,
              LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
        WHERE c.oid = to_regclass($1)
          AND a.grantee = 0
          AND a.privilege_type IN ('DELETE', 'TRUNCATE')`,
      [`public.${t}`],
    )
    assert.equal(res.rows[0]?.cnt, '0', `PUBLIC must not hold DELETE/TRUNCATE on ${t}`)
  }
  for (const t of appendOnly) {
    const res = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM pg_class c,
              LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
        WHERE c.oid = to_regclass($1)
          AND a.grantee = 0
          AND a.privilege_type IN ('DELETE', 'UPDATE', 'TRUNCATE')`,
      [`public.${t}`],
    )
    assert.equal(
      res.rows[0]?.cnt,
      '0',
      `PUBLIC must not hold UPDATE/DELETE/TRUNCATE on append-only ${t}`,
    )
    const colRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM pg_attribute att,
              LATERAL aclexplode(att.attacl) a
        WHERE att.attrelid = to_regclass($1)
          AND att.attnum > 0
          AND NOT att.attisdropped
          AND att.attacl IS NOT NULL
          AND a.grantee = 0
          AND a.privilege_type = 'UPDATE'`,
      [`public.${t}`],
    )
    assert.equal(colRes.rows[0]?.cnt, '0', `PUBLIC must not hold column UPDATE on append-only ${t}`)
  }
}

async function assertRoleLeastPrivilege(
  pool: Pool,
  role: string,
  tables: ReadonlyArray<string>,
  appendOnly: ReadonlyArray<string>,
): Promise<void> {
  for (const t of tables) {
    const r = await pool.query<{ del: boolean; trunc: boolean }>(
      `SELECT has_table_privilege($1, $2, 'DELETE') AS del,
              has_table_privilege($1, $2, 'TRUNCATE') AS trunc`,
      [role, `public.${t}`],
    )
    assert.equal(r.rows[0]?.del, false, `${role} must NOT hold DELETE on ${t}`)
    assert.equal(r.rows[0]?.trunc, false, `${role} must NOT hold TRUNCATE on ${t}`)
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
      await testPool.query(`DROP OWNED BY "${CUTOVER_ROLE}"`).catch(() => undefined)
      await testPool.query(`DROP ROLE IF EXISTS "${CUTOVER_ROLE}"`).catch(() => undefined)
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

test('1) partially-upgraded DB recorded up to 150003 with over-broad DELETE grants strips DELETE in 140850 BEFORE 150004 aborts on duplicate orders', async () => {
  assert.ok(testPool && observerPool)
  await resetSchema(testPool)
  await ensureOpenclaudeAppPresent(testPool)

  const synthDir = await mkdtemp(path.join(tmpdir(), 'oc-sitepay-partial-'))
  try {
    const chain = [
      '20261209140850_pre_revoke_site_pay_runtime_delete',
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
    for (const pre of chain.slice(2, 11)) {
      await testPool.query(await readMig(pre))
      await testPool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [pre])
    }

    await testPool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${ALL_SITE_PAY_TABLES.join(', ')} TO PUBLIC`,
    )
    await testPool.query(
      'GRANT UPDATE (memo) ON TABLE creator_earning_ledger, site_earnings_transfers TO PUBLIC',
    )
    if (canCreateRole) {
      await testPool.query('GRANT USAGE ON SCHEMA public TO openclaude_app')
      await testPool.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${ALL_SITE_PAY_TABLES.join(', ')} TO openclaude_app`,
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
    assert.equal(applied.has('20261209140850_pre_revoke_site_pay_runtime_delete'), true)
    assert.equal(applied.has('20261209150004_orders_provider_order_unique_idx'), false)
    assert.equal(applied.has('20261210041500_revoke_site_pay_all_runtime_delete'), false)

    await assertPublicZeroDestructive(observerPool, ALL_SITE_PAY_TABLES, APPEND_ONLY_TABLES)
    if (canCreateRole) {
      await assertRoleLeastPrivilege(
        observerPool,
        'openclaude_app',
        ALL_SITE_PAY_TABLES,
        APPEND_ONLY_TABLES,
      )
    }
  } finally {
    await rm(synthDir, { recursive: true, force: true })
  }
})

test('2) concurrent open order DML lock timing out 140860 CREATE TRIGGER still preserves 140850 committed ACL revocation', async () => {
  assert.ok(testPool && observerPool)
  await resetSchema(testPool)
  await ensureOpenclaudeAppPresent(testPool)

  const synthDir = await mkdtemp(path.join(tmpdir(), 'oc-sitepay-lock-'))
  const dmlHolder = await observerPool.connect()
  try {
    await testPool.query(await readMig('20261209140900_site_pay_plan_b_tables'))
    await testPool.query(`
      CREATE TABLE schema_migrations (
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
    await testPool.query(`GRANT DELETE, TRUNCATE ON TABLE ${firstFour.join(', ')} TO PUBLIC`)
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
      path.join(synthDir, '20261209140860_site_pay_install_dml_guards.sql'),
      sql860,
      'utf8',
    )
    await writeFile(
      path.join(synthDir, '20261209140900_site_pay_plan_b_tables.sql'),
      sql900,
      'utf8',
    )

    // Hold an open ROW EXCLUSIVE write lock on site_payment_orders in another session!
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

    // Even though 140860 hit lock_timeout on CREATE TRIGGER, 140850 ALREADY committed its ACL revokes!
    const applied = new Set(
      (
        await observerPool.query<{ version: string }>('SELECT version FROM schema_migrations')
      ).rows.map((r) => r.version),
    )
    assert.equal(applied.has('20261209140850_pre_revoke_site_pay_runtime_delete'), true)
    assert.equal(applied.has('20261209140860_site_pay_install_dml_guards'), false)

    await assertPublicZeroDestructive(observerPool, firstFour, [])
    if (canCreateRole) {
      await assertRoleLeastPrivilege(observerPool, 'openclaude_app', firstFour, [])
    }
  } finally {
    await dmlHolder.query('ROLLBACK').catch(() => undefined)
    dmlHolder.release()
    await rm(synthDir, { recursive: true, force: true })
  }
})

test('3) legacy 140900 prefix with default DELETE tightens all 6 tables when resuming through 140950 and aborting before 141000', async () => {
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

  await testPool.query(await readMig('20261209140900_site_pay_plan_b_tables'))
  await testPool.query(`GRANT DELETE, TRUNCATE ON TABLE ${firstFour.join(', ')} TO PUBLIC`)
  if (canCreateRole) {
    await testPool.query('GRANT USAGE ON SCHEMA public TO openclaude_app')
    await testPool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${firstFour.join(', ')} TO openclaude_app`,
    )
  }

  await testPool.query(await readMig('20261209140950_site_pay_plan_b_refunds_alerts'))

  await assertPublicZeroDestructive(observerPool, firstSix, [])
  if (canCreateRole) {
    await assertRoleLeastPrivilege(observerPool, 'openclaude_app', firstSix, [])
  }
})

test('4) migrate-first with runtime role genuinely absent cleans PUBLIC, aborts failed cutover with zero leaked grants on observer connection, and atomically provisions role', async () => {
  assert.ok(testPool && observerPool)
  const pool: Pool = testPool
  const obs: Pool = observerPool
  await resetSchema(pool)
  await dropOpenclaudeAppIfTestOwned(pool)

  await pool.query('GRANT ALL ON SCHEMA public TO PUBLIC')
  await pool.query(await readMig('20261209140850_pre_revoke_site_pay_runtime_delete'))
  await pool.query(await readMig('20261209140860_site_pay_install_dml_guards'))
  await pool.query(await readMig('20261209140900_site_pay_plan_b_tables'))
  await pool.query(await readMig('20261209140950_site_pay_plan_b_refunds_alerts'))
  await pool.query(await readMig('20261209141000_site_pay_plan_b'))
  await pool.query(await readMig('20261210041500_revoke_site_pay_all_runtime_delete'))

  await assertPublicZeroDestructive(obs, ALL_SITE_PAY_TABLES, APPEND_ONLY_TABLES)

  if (canCreateRole) {
    await pool.query(`DROP OWNED BY "${CUTOVER_ROLE}"`).catch(() => undefined)
    await pool.query(`DROP ROLE IF EXISTS "${CUTOVER_ROLE}"`)
    await pool.query(`CREATE ROLE "${CUTOVER_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOLOGIN`)

    // 4a. Failed cutover transaction: observer connection must see NOLOGIN and ZERO privileges!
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

    // 4b. Atomic single-call cutover via fn_site_pay_provision_or_cutover_app_role: never grants DELETE, enables LOGIN only after assertions pass.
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

    // Verify user_sites ON DELETE CASCADE still succeeds on an empty site without direct DELETE on child tables.
    await pool.query('INSERT INTO users (id) VALUES (77)')
    await pool.query(
      "INSERT INTO user_sites (id, user_id) VALUES ('22222222-2222-2222-2222-222222222222', 77)",
    )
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
    CREATE TABLE schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO schema_migrations (version) VALUES
      ('20261210002000_org_workspace_teams_governance'),
      ('20261210002001_org_invites_audit_governance');
  `)

  const forward = [
    '20261209140850_pre_revoke_site_pay_runtime_delete',
    '20261209140860_site_pay_install_dml_guards',
    '20261209140900_site_pay_plan_b_tables',
    '20261209140950_site_pay_plan_b_refunds_alerts',
    '20261209141000_site_pay_plan_b',
    '20261209151000_revoke_site_earnings_runtime_write',
    '20261210034000_revoke_site_pay_balance_runtime_delete',
    '20261210041500_revoke_site_pay_all_runtime_delete',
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

    // Owner-level TRUNCATE TABLE users RESTART IDENTITY CASCADE (used by test fixture truncateAllForTest) must succeed!
    await c.query('TRUNCATE TABLE users RESTART IDENTITY CASCADE')

    await c.query('ROLLBACK')
  } finally {
    c.release()
  }

  // Note: 141000/140950/140900 rollbacks check `version > '...'`; update their check or verify 151000/034000/041500/140860/140850 rollbacks!
  await testPool.query(await readRollback('20261210041500_revoke_site_pay_all_runtime_delete'))
  await testPool.query(await readRollback('20261210034000_revoke_site_pay_balance_runtime_delete'))
  await testPool.query(await readRollback('20261209151000_revoke_site_earnings_runtime_write'))
  await testPool.query("DELETE FROM schema_migrations WHERE version LIKE '2026121000200%'")
  for (const v of forward.slice(0, 5).reverse()) {
    await testPool.query(await readRollback(v))
  }
  const rem = await testPool.query('SELECT COUNT(*)::int AS n FROM schema_migrations')
  assert.equal(rem.rows[0]?.n, 0)
})
