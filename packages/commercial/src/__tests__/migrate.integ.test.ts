import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, closePool, setPoolOverride } from "../db/index.js";
import { query, tx } from "../db/queries.js";
import {
  runMigrations,
  applyCommercialManualMigration,
  applySingleMigration,
  loadDefaultLegacyFreezeVersions,
  MigrationDirectiveError,
  MigrationIntegrityError,
} from "../db/migrate.js";
import { buildFlavorManifest, FlavorIdentityError } from "../flavor/assertFlavor.js";
import { PricingCache } from "../billing/pricing.js";
import { resetTestSchemaForTest } from "./helpers/db.js";

/**
 * T-02 迁移系统集成测试。
 *
 * 与 db.integ 共用测试库(openclaude_test),但每个 test 前先 DROP 掉商业化相关的表,
 * 保证干净起点。库名硬要求以 `_test` 结尾 —— 防止手滑跑到生产库。
 *
 * 需要本地起 PG/Redis fixture — 见 packages/commercial/README.md。
 * CI 或 REQUIRE_TEST_DB=1 时,pg 未就绪 → 直接 fail(不 skip)。
 */

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgres://test:test@127.0.0.1:55432/openclaude_test";

const REQUIRE_TEST_DB =
  process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";
const ORIGINAL_PGOPTIONS = process.env.PGOPTIONS;

let pgAvailable = false;

/** 所有商业化表 + schema_migrations。用 DROP ... CASCADE,顺序无所谓,
 *  但仍列全,方便未来新增迁移时保持清理同步。 */
async function cleanCommercialSchema(): Promise<void> {
  // DROP 时用 CASCADE 避免被 ON DELETE RESTRICT / INDEX 挡住。
  // 注意:不 drop 其他不相关的表(比如 db.integ 的 _db_integ_demo),
  // 但它在另一个测试进程,不会在本 pool 看到残留。
  await resetTestSchemaForTest();
}

async function probe(): Promise<boolean> {
  const p = createPool({
    connectionString: TEST_DB_URL,
    max: 2,
    connectionTimeoutMillis: 1500,
  });
  try {
    await p.query("SELECT 1");
    await p.end();
    return true;
  } catch {
    try { await p.end(); } catch { /* ignore */ }
    return false;
  }
}

async function recreateTestPool(pgOptions: string | undefined): Promise<void> {
  await closePool();
  if (pgOptions === undefined) {
    delete process.env.PGOPTIONS;
  } else {
    process.env.PGOPTIONS = pgOptions;
  }
  const pool = createPool({ connectionString: TEST_DB_URL, max: 5 });
  setPoolOverride(pool);
}

before(async () => {
  pgAvailable = await probe();
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) {
      throw new Error(
        "Postgres test fixture required (CI=true or REQUIRE_TEST_DB=1). " +
          "See packages/commercial/README.md for bootstrap.",
      );
    }
    return;
  }
  await recreateTestPool(ORIGINAL_PGOPTIONS);
});

after(async () => {
  if (pgAvailable) {
    try { await cleanCommercialSchema(); } catch { /* ignore */ }
    await closePool();
  }
  if (ORIGINAL_PGOPTIONS === undefined) delete process.env.PGOPTIONS;
  else process.env.PGOPTIONS = ORIGINAL_PGOPTIONS;
});

beforeEach(async () => {
  if (!pgAvailable) return;
  await cleanCommercialSchema();
});

function skipIfNoPg(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable) {
    t.skip("pg not running");
    return true;
  }
  return false;
}

function testedManualRollbackSql(migrationSql: string, version: "0194" | "0195"): string {
  const start = `-- BEGIN TESTED MANUAL ROLLBACK ${version}`;
  const end = `-- END TESTED MANUAL ROLLBACK ${version}`;
  assert.ok(migrationSql.includes(start) && migrationSql.includes(end));
  const body = migrationSql.slice(
    migrationSql.indexOf(start) + start.length,
    migrationSql.indexOf(end),
  );
  return body
    .split("\n")
    .map((line) => line.replace(/^-- ?/, ""))
    .join("\n");
}

async function runBuiltInMigrationsBefore0194(): Promise<void> {
  const source = fileURLToPath(new URL("../db/migrations/", import.meta.url));
  const dir = await mkdtemp(path.join(tmpdir(), "mig-before-0194-"));
  try {
    for (const file of await readdir(source)) {
      if (file.endsWith(".sql") && file < "0194_deepseek_1m_context.sql") {
        await copyFile(path.join(source, file), path.join(dir, file));
      }
    }
    await runMigrations({ dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runBuiltInMigrationsThrough(file: string): Promise<Awaited<ReturnType<typeof runMigrations>>> {
  const source = fileURLToPath(new URL("../db/migrations/", import.meta.url));
  const dir = await mkdtemp(path.join(tmpdir(), "mig-through-"));
  try {
    for (const candidate of await readdir(source)) {
      if (candidate.endsWith(".sql") && candidate <= file) {
        await copyFile(path.join(source, candidate), path.join(dir, candidate));
      }
    }
    return await runMigrations({ dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("migrate.runMigrations", () => {
  test("empty DB → apply all built-in migrations → tables + schema_migrations rows exist", async (t) => {
    if (skipIfNoPg(t)) return;
    const r = await runMigrations();
    // 目前 built-in 迁移:0001 / 0002(按 07-TASKS T-02 范围)
    assert.ok(r.applied.length >= 2, `expected >=2 applied, got ${r.applied.length}`);
    assert.equal(r.skipped.length, 0);

    // 关键表存在(T-02 范围:users/email_verifications/refresh_tokens/model_pricing/credit_ledger/usage_records)
    const tableRows = await query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
    );
    const tables = new Set(tableRows.rows.map((r) => r.table_name));
    for (const expected of [
      "users",
      "email_verifications",
      "refresh_tokens",
      "model_pricing",
      "credit_ledger",
      "usage_records",
      "media_generation_inputs",
      "media_generation_job_inputs",
      "media_generation_jobs",
      "video_project_shots",
      "video_projects",
      "prompt_queue_heads",
      "prompt_queue_items",
      "prompt_queue_item_attachments",
      "prompt_queue_mutations",
      "provider_quota_blocks",
      "schema_migrations",
    ]) {
      assert.ok(tables.has(expected), `table ${expected} missing`);
    }

    // schema_migrations 记录数量 == 实际 applied
    const cnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM schema_migrations",
    );
    assert.equal(cnt.rows[0].cnt, String(r.applied.length));

    const cursorModels = await query<{
      model_id: string;
      upstream_model_id: string | null;
      state: string;
      enabled: boolean;
      visibility: string;
    }>(
      // 0258 用 fn_model_switch_version 把 opus/fable 家族切到 1M:旧 entry 变 retired、
      // 新 entry active。这里锁的是「当前生效谱系」,retired 历史行由下方 0194/0195/
      // 0215 断言与 migration0258.integ.test.ts 单独覆盖。
      `SELECT c.model_id, c.upstream_model_id, c.state, p.enabled, p.visibility
         FROM model_catalog c
         JOIN model_pricing p ON p.model_id = c.model_id
        WHERE c.engine = 'cursor'
          -- 0258 re-versions Opus/Fable rows through fn_model_switch_version,
          -- leaving retired lineage entries; the snapshot tracks the live row.
          AND c.state <> 'retired'
        ORDER BY c.model_id COLLATE "C"`,
    );
    const cursorOpusFable1m = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM model_catalog
        WHERE engine = 'cursor' AND state = 'active' AND context_window = 1000000
          AND model_id ~ '^cursor-(opus-5|opus-4\\.8|fable-5|fable-5\\.1)-'`,
    );
    // 0258 switched every opus/fable row to 1M (30 at the time). 0271 retires the five
    // cursor-fable-5-* rows (disabled + hidden, never `retired`), so the live lineage is
    // 25; the 0258 invariant itself is re-asserted below as "no active non-1M row".
    assert.equal(cursorOpusFable1m.rows[0].cnt, "25", "0258+0271: 25 active cursor opus/fable rows, all 1M");
    const cursorOpusFableNon1m = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM model_catalog
        WHERE engine = 'cursor' AND state = 'active' AND context_window <> 1000000
          AND model_id ~ '^cursor-(opus-5|opus-4\\.8|fable-5|fable-5\\.1)-'`,
    );
    assert.equal(cursorOpusFableNon1m.rows[0].cnt, "0", "0258: every active cursor opus/fable row must be 1M");
    assert.deepEqual(cursorModels.rows, [
      { model_id: "box-claude-haiku-4-5", upstream_model_id: "claude-haiku-4-5", state: "staged", enabled: false, visibility: "public" },
      { model_id: "box-claude-opus-5-5", upstream_model_id: "claude-opus-5-5", state: "staged", enabled: false, visibility: "public" },
      { model_id: "box-claude-sonnet-5", upstream_model_id: "claude-sonnet-5", state: "staged", enabled: false, visibility: "public" },
      // 0318 (OCV5-575): born staged / disabled / hidden for commercial uid 1 and uid 4; activated after release
      { model_id: "box-gpt-6-astra-pro", upstream_model_id: "gpt-6-astra-pro", state: "staged", enabled: false, visibility: "hidden" },
      { model_id: "cursor-auto", upstream_model_id: null, state: "active", enabled: true, visibility: "hidden" },
      { model_id: "cursor-composer-2.5", upstream_model_id: "composer-2.5", state: "disabled", enabled: false, visibility: "hidden" },
      { model_id: "cursor-composer-2.5-fast", upstream_model_id: "composer-2.5-fast", state: "disabled", enabled: false, visibility: "hidden" },
      { model_id: "cursor-fable-5-high", upstream_model_id: "claude-fable-5-thinking-high", state: "disabled", enabled: false, visibility: "hidden" },
      { model_id: "cursor-fable-5-low", upstream_model_id: "claude-fable-5-thinking-low", state: "disabled", enabled: false, visibility: "hidden" },
      { model_id: "cursor-fable-5-max", upstream_model_id: "claude-fable-5-thinking-max", state: "disabled", enabled: false, visibility: "hidden" },
      { model_id: "cursor-fable-5-medium", upstream_model_id: "claude-fable-5-thinking-medium", state: "disabled", enabled: false, visibility: "hidden" },
      { model_id: "cursor-fable-5-xhigh", upstream_model_id: "claude-fable-5-thinking-xhigh", state: "disabled", enabled: false, visibility: "hidden" },
      { model_id: "cursor-fable-5.1-high", upstream_model_id: "claude-fable-5-1-thinking-high", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-fable-5.1-low", upstream_model_id: "claude-fable-5-1-thinking-low", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-fable-5.1-max", upstream_model_id: "claude-fable-5-1-thinking-max", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-fable-5.1-medium", upstream_model_id: "claude-fable-5-1-thinking-medium", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-fable-5.1-xhigh", upstream_model_id: "claude-fable-5-1-thinking-xhigh", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gemini-3.8-flash-high", upstream_model_id: "gemini-3.8-flash-high", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gemini-3.8-flash-low", upstream_model_id: "gemini-3.8-flash-low", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gemini-3.8-flash-medium", upstream_model_id: "gemini-3.8-flash-medium", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-high", upstream_model_id: "gpt-5.6-luna-high", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-high-fast", upstream_model_id: "gpt-5.6-luna-high-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-low", upstream_model_id: "gpt-5.6-luna-low", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-low-fast", upstream_model_id: "gpt-5.6-luna-low-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-max", upstream_model_id: "gpt-5.6-luna-max", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-max-fast", upstream_model_id: "gpt-5.6-luna-max-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-medium", upstream_model_id: "gpt-5.6-luna-medium", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-medium-fast", upstream_model_id: "gpt-5.6-luna-medium-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-xhigh", upstream_model_id: "gpt-5.6-luna-xhigh", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-gpt-5.6-luna-xhigh-fast", upstream_model_id: "gpt-5.6-luna-xhigh-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-grok-4.5-high", upstream_model_id: "cursor-grok-4.5-high", state: "active", enabled: true, visibility: "hidden" },
      { model_id: "cursor-grok-4.6-high", upstream_model_id: "cursor-grok-4.6-high", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.6-high-fast", upstream_model_id: "cursor-grok-4.6-high-fast", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.6-low", upstream_model_id: "cursor-grok-4.6-low", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.6-low-fast", upstream_model_id: "cursor-grok-4.6-low-fast", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.6-medium", upstream_model_id: "cursor-grok-4.6-medium", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.6-medium-fast", upstream_model_id: "cursor-grok-4.6-medium-fast", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.6-xhigh", upstream_model_id: "cursor-grok-4.6-xhigh", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.6-xhigh-fast", upstream_model_id: "cursor-grok-4.6-xhigh-fast", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-grok-4.7-high", upstream_model_id: "grok-4.7-high", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-grok-4.7-high-fast", upstream_model_id: "grok-4.7-high-fast", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-grok-4.7-low", upstream_model_id: "grok-4.7-low", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-grok-4.7-low-fast", upstream_model_id: "grok-4.7-low-fast", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-grok-4.7-medium", upstream_model_id: "grok-4.7-medium", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-grok-4.7-medium-fast", upstream_model_id: "grok-4.7-medium-fast", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-grok-4.7-xhigh", upstream_model_id: "grok-4.7-xhigh", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-grok-4.7-xhigh-fast", upstream_model_id: "grok-4.7-xhigh-fast", state: "staged", enabled: false, visibility: "public" },
      { model_id: "cursor-opus-4.8-high", upstream_model_id: "claude-opus-4-8-thinking-high", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-high-fast", upstream_model_id: "claude-opus-4-8-thinking-high-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-low", upstream_model_id: "claude-opus-4-8-thinking-low", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-low-fast", upstream_model_id: "claude-opus-4-8-thinking-low-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-max", upstream_model_id: "claude-opus-4-8-thinking-max", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-max-fast", upstream_model_id: "claude-opus-4-8-thinking-max-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-medium", upstream_model_id: "claude-opus-4-8-thinking-medium", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-medium-fast", upstream_model_id: "claude-opus-4-8-thinking-medium-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-xhigh", upstream_model_id: "claude-opus-4-8-thinking-xhigh", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-4.8-xhigh-fast", upstream_model_id: "claude-opus-4-8-thinking-xhigh-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-high", upstream_model_id: "claude-opus-5-thinking-high", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-high-fast", upstream_model_id: "claude-opus-5-thinking-high-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-low", upstream_model_id: "claude-opus-5-thinking-low", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-low-fast", upstream_model_id: "claude-opus-5-thinking-low-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-max", upstream_model_id: "claude-opus-5-thinking-max", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-max-fast", upstream_model_id: "claude-opus-5-thinking-max-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-medium", upstream_model_id: "claude-opus-5-thinking-medium", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-medium-fast", upstream_model_id: "claude-opus-5-thinking-medium-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-xhigh", upstream_model_id: "claude-opus-5-thinking-xhigh", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-opus-5-xhigh-fast", upstream_model_id: "claude-opus-5-thinking-xhigh-fast", state: "active", enabled: true, visibility: "public" },
      { model_id: "cursor-sonnet-5-high", upstream_model_id: "claude-sonnet-5-thinking-high", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-sonnet-5-low", upstream_model_id: "claude-sonnet-5-thinking-low", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-sonnet-5-max", upstream_model_id: "claude-sonnet-5-thinking-max", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-sonnet-5-medium", upstream_model_id: "claude-sonnet-5-thinking-medium", state: "active", enabled: true, visibility: "admin" },
      { model_id: "cursor-sonnet-5-xhigh", upstream_model_id: "claude-sonnet-5-thinking-xhigh", state: "active", enabled: true, visibility: "admin" },
    ]);
  });

  test("0210 activates Cursor and grants only users 1/4 with append-only audit", async (t) => {
    if (skipIfNoPg(t)) return;
    await runBuiltInMigrationsThrough("0209_cursor_multimodel_shared_credential.sql");
    await query(
      `INSERT INTO users(id, email, email_verified, password_hash, role)
       VALUES
         (1, 'cursor-admin@example.com', TRUE, 'argon2$stub', 'admin'),
         (4, 'cursor-user@example.com', TRUE, 'argon2$stub', 'user')`,
    );
    await query(
      `INSERT INTO model_visibility_grants(user_id, model_id, granted_by)
       VALUES (4, 'cursor-auto', 1)`,
    );

    const applied = await runBuiltInMigrationsThrough("0210_cursor_multimodel_activation.sql");
    assert.deepEqual(applied.applied, ["0210_cursor_multimodel_activation"]);

    const grants = await query<{ user_id: string; model_id: string }>(
      `SELECT user_id::text AS user_id, model_id
         FROM model_visibility_grants
        WHERE model_id LIKE 'cursor-%'
        ORDER BY user_id, model_id`,
    );
    assert.equal(grants.rows.length, 12);
    assert.deepEqual(new Set(grants.rows.map((row) => row.user_id)), new Set(["1", "4"]));

    const audit = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM admin_audit
        WHERE action = 'model_grant.add'
          AND after->>'source' = 'migration:0210'`,
    );
    assert.equal(audit.rows[0].count, "11", "existing user4 Auto grant must not duplicate its audit");
  });

  test("0210 selfhost profile is an exact fail-closed opt-in", async (t) => {
    if (skipIfNoPg(t)) return;

    const profiles = [
      { label: "unset", pgOptions: undefined, succeeds: false },
      {
        label: "non-exact",
        pgOptions: "-c openclaude.migration_profile=v5-selfhost-preview",
        succeeds: false,
      },
      {
        label: "exact",
        pgOptions: "-c openclaude.migration_profile=v5-selfhost",
        succeeds: true,
      },
    ] as const;

    try {
      for (const profile of profiles) {
        await recreateTestPool(profile.pgOptions);
        await cleanCommercialSchema();
        await runBuiltInMigrationsThrough("0209_cursor_multimodel_shared_credential.sql");
        await query(
          `INSERT INTO users(id, email, email_verified, password_hash, role)
           VALUES (1, $1, TRUE, 'argon2$stub', 'user')`,
          [`selfhost-${profile.label}@example.com`],
        );

        const before = await query<{
          model_id: string;
          state: string;
          enabled: boolean;
          visibility: string;
          lock_version: number;
        }>(
          `SELECT c.model_id, c.state, p.enabled, p.visibility, p.lock_version
             FROM model_catalog c
             JOIN model_pricing p USING (model_id)
            WHERE c.engine = 'cursor'
            ORDER BY c.model_id`,
        );

        if (!profile.succeeds) {
          await assert.rejects(
            () => runBuiltInMigrationsThrough("0210_cursor_multimodel_activation.sql"),
            /0210 requires users 1 and 4 together when either exists/,
            profile.label,
          );
          const afterFailure = await query(
            `SELECT c.model_id, c.state, p.enabled, p.visibility, p.lock_version
               FROM model_catalog c
               JOIN model_pricing p USING (model_id)
              WHERE c.engine = 'cursor'
              ORDER BY c.model_id`,
          );
          assert.deepEqual(afterFailure.rows, before.rows, `${profile.label}: migration must roll back`);
        } else {
          const applied = await runBuiltInMigrationsThrough("0210_cursor_multimodel_activation.sql");
          assert.deepEqual(applied.applied, ["0210_cursor_multimodel_activation"]);
          const active = await query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
               FROM model_catalog c
               JOIN model_pricing p USING (model_id)
              WHERE c.engine = 'cursor'
                AND c.state = 'active'
                AND p.enabled IS TRUE
                AND p.visibility = 'hidden'`,
          );
          assert.equal(active.rows[0].count, "6");
        }

        const ledger = await query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
             FROM schema_migrations
            WHERE version = '0210_cursor_multimodel_activation'`,
        );
        assert.equal(ledger.rows[0].count, profile.succeeds ? "1" : "0", profile.label);
        const grants = await query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
             FROM model_visibility_grants
            WHERE model_id LIKE 'cursor-%'`,
        );
        assert.equal(grants.rows[0].count, "0", profile.label);
        const audit = await query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
             FROM admin_audit
            WHERE action = 'model_grant.add'
              AND after->>'source' = 'migration:0210'`,
        );
        assert.equal(audit.rows[0].count, "0", profile.label);
      }
    } finally {
      await recreateTestPool(ORIGINAL_PGOPTIONS);
    }
  });

  test("running migrate again is idempotent (no duplicate inserts, no changes)", async (t) => {
    if (skipIfNoPg(t)) return;
    const r1 = await runMigrations();
    const before = r1.applied.length;
    const r2 = await runMigrations();
    assert.equal(r2.applied.length, 0, "second run should apply nothing");
    assert.equal(r2.skipped.length, before, "second run should skip all");
    const cnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM schema_migrations",
    );
    assert.equal(cnt.rows[0].cnt, String(before), "schema_migrations count unchanged");
  });

  test("0194 rollback → 0195 reactivates exact DeepSeek V4 models and both rollbacks fail closed", async (t) => {
    if (skipIfNoPg(t)) return;
    await runBuiltInMigrationsBefore0194();
    // Production pricing legitimately differs from the historical seed.  The
    // context migration must accept and preserve the current commercial values.
    await query(
      `UPDATE model_pricing
          SET input_per_mtok = CASE model_id WHEN 'deepseek-v4-flash' THEN 150 ELSE 400 END,
              output_per_mtok = CASE model_id WHEN 'deepseek-v4-flash' THEN 300 ELSE 1500 END,
              cache_read_per_mtok = CASE model_id WHEN 'deepseek-v4-flash' THEN 5 ELSE 50 END,
              sort_order = CASE model_id WHEN 'deepseek-v4-flash' THEN 120 ELSE 80 END
        WHERE model_id IN ('deepseek-v4-flash', 'deepseek-v4-pro')`,
    );
    const applied = await runBuiltInMigrationsThrough("0194_deepseek_1m_context.sql");
    assert.deepEqual(applied.applied, ["0194_deepseek_1m_context"]);

    const expectedProfile = {
      supports_vision: false,
      reasoning: {
        supported: ["low", "medium", "high", "xhigh", "max"],
        codex_model_default: null,
      },
      ccb: { capability_zero: false, supports_thinking: true },
    };
    const readCatalog = () => query<{
      entry_id: string;
      model_id: string;
      engine: string;
      provider_id: string;
      upstream_model_id: string | null;
      context_window: number;
      capability_profile: Record<string, unknown>;
      capability_schema_version: number;
      state: string;
    }>(
      `SELECT entry_id::text, model_id, engine, provider_id, upstream_model_id,
              context_window, capability_profile, capability_schema_version, state
         FROM model_catalog
        WHERE model_id IN ('deepseek-v4-flash', 'deepseek-v4-pro')
        ORDER BY model_id, entry_id`,
    );
    const pricing = await query<{
      model_id: string;
      display_name: string;
      input_per_mtok: string;
      output_per_mtok: string;
      cache_read_per_mtok: string;
      cache_write_per_mtok: string;
      multiplier: string;
      enabled: boolean;
      sort_order: number;
      visibility: string;
    }>(
      `SELECT model_id, display_name, input_per_mtok::text, output_per_mtok::text,
              cache_read_per_mtok::text, cache_write_per_mtok::text,
              multiplier::text, enabled, sort_order, visibility
         FROM model_pricing
        WHERE model_id IN ('deepseek-v4-flash', 'deepseek-v4-pro')
        ORDER BY model_id`,
    );
    assert.deepEqual(pricing.rows, [
      {
        model_id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash (1M)",
        input_per_mtok: "150", output_per_mtok: "300", cache_read_per_mtok: "5",
        cache_write_per_mtok: "0", multiplier: "1.000", enabled: true,
        sort_order: 120, visibility: "public",
      },
      {
        model_id: "deepseek-v4-pro", display_name: "DeepSeek V4 Pro (1M)",
        input_per_mtok: "400", output_per_mtok: "1500", cache_read_per_mtok: "50",
        cache_write_per_mtok: "0", multiplier: "1.000", enabled: true,
        sort_order: 80, visibility: "public",
      },
    ]);

    const migrated = await readCatalog();
    assert.equal(migrated.rows.length, 4);
    for (const modelId of ["deepseek-v4-flash", "deepseek-v4-pro"]) {
      const rows = migrated.rows.filter((row) => row.model_id === modelId);
      assert.equal(rows.length, 2);
      const retired = rows.find((row) => row.state === "retired")!;
      const active = rows.find((row) => row.state === "active")!;
      assert.equal(retired.context_window, 200_000);
      assert.equal(active.context_window, 1_000_000);
      assert.ok(BigInt(active.entry_id) > BigInt(retired.entry_id));
      for (const row of rows) {
        assert.equal(row.engine, "ccb");
        assert.equal(row.provider_id, "deepseek");
        assert.equal(row.upstream_model_id, null);
        assert.equal(row.capability_schema_version, 1);
        assert.deepEqual(row.capability_profile, expectedProfile);
      }
    }

    const migrationSql = await readFile(
      new URL("../db/migrations/0194_deepseek_1m_context.sql", import.meta.url),
      "utf8",
    );
    await query(migrationSql);
    assert.deepEqual((await readCatalog()).rows, migrated.rows, "direct reapply must not add versions");

    const rollbackSql = testedManualRollbackSql(migrationSql, "0194");
    await tx(async (client) => { await client.query(rollbackSql); });
    const rolledBack = await readCatalog();
    assert.equal(rolledBack.rows.length, 6);
    for (const modelId of ["deepseek-v4-flash", "deepseek-v4-pro"]) {
      const rows = rolledBack.rows.filter((row) => row.model_id === modelId);
      assert.equal(rows.filter((row) => row.state === "active" && row.context_window === 200_000).length, 1);
      assert.equal(rows.filter((row) => row.state === "retired" && row.context_window === 1_000_000).length, 1);
      assert.equal(rows.filter((row) => row.state === "retired" && row.context_window === 200_000).length, 1);
    }
    const derived = await query<{ flash: number; pro: number }>(
      `SELECT fn_model_catalog_context_window('deepseek-v4-flash') AS flash,
              fn_model_catalog_context_window('deepseek-v4-pro') AS pro`,
    );
    assert.deepEqual(derived.rows, [{ flash: 200_000, pro: 200_000 }]);
    const ledger = await query<{ present: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM schema_migrations
                      WHERE version = '0194_deepseek_1m_context') AS present`,
    );
    assert.equal(ledger.rows[0].present, true, "manual rollback must retain the 0194 ledger");

    const beforeRejectedRerun = (await readCatalog()).rows;
    await assert.rejects(
      tx(async (client) => { await client.query(rollbackSql); }),
      /0194 rollback:/,
    );
    assert.deepEqual(
      (await readCatalog()).rows,
      beforeRejectedRerun,
      "rejected rollback re-run must not create another catalog version",
    );
    assert.deepEqual((await query(
      `SELECT model_id, display_name, input_per_mtok::text, output_per_mtok::text,
              cache_read_per_mtok::text, cache_write_per_mtok::text,
              multiplier::text, enabled, sort_order, visibility
         FROM model_pricing
        WHERE model_id IN ('deepseek-v4-flash', 'deepseek-v4-pro')
        ORDER BY model_id`,
    )).rows, pricing.rows, "0194 forward/rollback must not change pricing");

    const applied0195 = await runBuiltInMigrationsThrough(
      "0195_deepseek_1m_reactivate.sql",
    );
    assert.deepEqual(applied0195.applied, ["0195_deepseek_1m_reactivate"]);
    const reactivated = await readCatalog();
    assert.equal(reactivated.rows.length, 8);
    for (const modelId of ["deepseek-v4-flash", "deepseek-v4-pro"]) {
      const rows = reactivated.rows.filter((row) => row.model_id === modelId);
      assert.equal(rows.length, 4);
      assert.equal(
        rows.filter(
          (row) => row.state === "active" && row.context_window === 1_000_000,
        ).length,
        1,
      );
      assert.equal(
        rows.filter(
          (row) => row.state === "retired" && row.context_window === 1_000_000,
        ).length,
        1,
      );
      assert.equal(
        rows.filter(
          (row) => row.state === "retired" && row.context_window === 200_000,
        ).length,
        2,
      );
      for (const row of rows) {
        assert.equal(row.engine, "ccb");
        assert.equal(row.provider_id, "deepseek");
        assert.equal(row.upstream_model_id, null);
        assert.equal(row.capability_schema_version, 1);
        assert.deepEqual(row.capability_profile, expectedProfile);
      }
    }
    assert.deepEqual(
      (
        await query<{ flash: number; pro: number }>(
          `SELECT fn_model_catalog_context_window('deepseek-v4-flash') AS flash,
              fn_model_catalog_context_window('deepseek-v4-pro') AS pro`,
        )
      ).rows,
      [{ flash: 1_000_000, pro: 1_000_000 }],
    );

    const migration0195Sql = await readFile(
      new URL(
        "../db/migrations/0195_deepseek_1m_reactivate.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await query(migration0195Sql);
    assert.deepEqual(
      (await readCatalog()).rows,
      reactivated.rows,
      "0195 direct reapply must not add versions",
    );

    const rollback0195Sql = testedManualRollbackSql(migration0195Sql, "0195");
    await tx(async (client) => {
      await client.query(rollback0195Sql);
    });
    const rolledBack0195 = await readCatalog();
    assert.equal(rolledBack0195.rows.length, 10);
    for (const modelId of ["deepseek-v4-flash", "deepseek-v4-pro"]) {
      const rows = rolledBack0195.rows.filter(
        (row) => row.model_id === modelId,
      );
      assert.equal(rows.length, 5);
      assert.equal(
        rows.filter(
          (row) => row.state === "active" && row.context_window === 200_000,
        ).length,
        1,
      );
      assert.equal(
        rows.filter(
          (row) => row.state === "retired" && row.context_window === 1_000_000,
        ).length,
        2,
      );
      assert.equal(
        rows.filter(
          (row) => row.state === "retired" && row.context_window === 200_000,
        ).length,
        2,
      );
    }
    assert.deepEqual(
      (
        await query<{ flash: number; pro: number }>(
          `SELECT fn_model_catalog_context_window('deepseek-v4-flash') AS flash,
              fn_model_catalog_context_window('deepseek-v4-pro') AS pro`,
        )
      ).rows,
      [{ flash: 200_000, pro: 200_000 }],
    );
    const ledgers = await query<{ version: string }>(
      `SELECT version FROM schema_migrations
        WHERE version IN ('0194_deepseek_1m_context', '0195_deepseek_1m_reactivate')
        ORDER BY version`,
    );
    assert.deepEqual(
      ledgers.rows.map((row) => row.version),
      ["0194_deepseek_1m_context", "0195_deepseek_1m_reactivate"],
    );

    const before0195RejectedRerun = (await readCatalog()).rows;
    await assert.rejects(
      tx(async (client) => {
        await client.query(rollback0195Sql);
      }),
      /0195 rollback:/,
    );
    assert.deepEqual(
      (await readCatalog()).rows,
      before0195RejectedRerun,
      "rejected 0195 rollback re-run must not create another catalog version",
    );
    assert.deepEqual(
      (
        await query(
          `SELECT model_id, display_name, input_per_mtok::text, output_per_mtok::text,
              cache_read_per_mtok::text, cache_write_per_mtok::text,
              multiplier::text, enabled, sort_order, visibility
         FROM model_pricing
        WHERE model_id IN ('deepseek-v4-flash', 'deepseek-v4-pro')
        ORDER BY model_id`,
        )
      ).rows,
      pricing.rows,
      "0195 forward/rollback must not change pricing",
    );
  });

  test("0195 reapply/rollback refuse the later 0215 Flash provider lineage atomically", async (t) => {
    if (skipIfNoPg(t)) return;
    const first = await runMigrations();
    assert.ok(first.applied.includes("0194_deepseek_1m_context"));
    assert.ok(first.applied.includes("0195_deepseek_1m_reactivate"));
    const readLineage = () =>
      query<{
        model_id: string;
        state: string;
        context_window: number;
        provider_id: string | null;
      }>(
        `SELECT model_id, state, context_window, provider_id
         FROM model_catalog
        WHERE model_id IN ('deepseek-v4-flash', 'deepseek-v4-pro')
        ORDER BY model_id, entry_id`,
      );
    const clean = await readLineage();
    assert.equal(clean.rows.length, 5);
    assert.deepEqual(
      clean.rows
        .filter((row) => row.model_id === "deepseek-v4-flash")
        .map((row) => [row.state, row.context_window, row.provider_id]),
      [
        ["retired", 200_000, "deepseek"],
        ["retired", 1_000_000, "deepseek"],
        ["active", 1_000_000, "opencodego"],
      ],
    );
    assert.deepEqual(
      clean.rows
        .filter((row) => row.model_id === "deepseek-v4-pro")
        .map((row) => [row.state, row.context_window, row.provider_id]),
      [
        ["retired", 200_000, "deepseek"],
        ["active", 1_000_000, "deepseek"],
      ],
    );
    const migration0195Sql = await readFile(
      new URL(
        "../db/migrations/0195_deepseek_1m_reactivate.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await assert.rejects(query(migration0195Sql), /0195: deepseek-v4-flash execution descriptor history drifted/);
    assert.deepEqual(
      (await readLineage()).rows,
      clean.rows,
      "0195 direct reapply must refuse the later 0215 provider lineage atomically",
    );
    const rollback0195Sql = testedManualRollbackSql(migration0195Sql, "0195");
    await assert.rejects(
      tx(async (client) => {
        await client.query(rollback0195Sql);
      }),
      /0195 rollback:/,
    );
    assert.deepEqual(
      (await readLineage()).rows,
      clean.rows,
      "0195 rollback must not undo clean 0194 lineage",
    );

    await query(
      `SELECT fn_model_switch_version(
         model_id, engine, provider_id, upstream_model_id, 200000,
         capability_profile, capability_schema_version, NULL, lock_version
       )
         FROM model_catalog
        WHERE model_id = 'deepseek-v4-flash' AND state = 'active'`,
    );
    const mixed = await readLineage();
    await assert.rejects(query(migration0195Sql), /0195: deepseek-v4-flash execution descriptor history drifted/);
    assert.deepEqual(
      (await readLineage()).rows,
      mixed.rows,
      "0195 must keep rejecting after a later Flash version switch",
    );
    assert.deepEqual(
      (
        await query<{ flash: number; pro: number }>(
          `SELECT fn_model_catalog_context_window('deepseek-v4-flash') AS flash,
                  fn_model_catalog_context_window('deepseek-v4-pro') AS pro`,
        )
      ).rows,
      [{ flash: 1_000_000, pro: 1_000_000 }],
      "rejected mixed-lineage migration must not change the helper",
    );
    const second = await runMigrations();
    assert.equal(second.applied.length, 0);
  });

  test("0179/0186 keeps the Ark K3 copied price isolated from later Moonshot repricing", async (t) => {
    if (skipIfNoPg(t)) return;
    await runMigrations();

    const catalog = await query<{
      engine: string;
      provider_id: string;
      upstream_model_id: string;
      context_window: number;
      capability_profile: Record<string, unknown>;
      capability_schema_version: number;
      state: string;
    }>(
      `SELECT engine, provider_id, upstream_model_id, context_window,
              capability_profile, capability_schema_version, state
         FROM model_catalog
        WHERE model_id = 'kimi-k3-ark'`,
    );
    assert.equal(catalog.rows.length, 1);
    assert.equal(catalog.rows[0].engine, "ccb");
    assert.equal(catalog.rows[0].provider_id, "ark-k3");
    assert.equal(catalog.rows[0].upstream_model_id, "kimi-k3");
    assert.equal(catalog.rows[0].context_window, 1_048_576);
    assert.equal(catalog.rows[0].capability_schema_version, 1);
    assert.equal(catalog.rows[0].state, "active");
    assert.deepEqual(catalog.rows[0].capability_profile, {
      supports_vision: true,
      reasoning: { supported: [], codex_model_default: null },
      ccb: { capability_zero: true, supports_thinking: true },
    });

    const pricing = await query<{
      model_id: string;
      display_name: string;
      input_per_mtok: string;
      output_per_mtok: string;
      cache_read_per_mtok: string;
      cache_write_per_mtok: string;
      multiplier: string;
      enabled: boolean;
      sort_order: number;
      visibility: string;
    }>(
      `SELECT model_id, display_name,
              input_per_mtok::text, output_per_mtok::text,
              cache_read_per_mtok::text, cache_write_per_mtok::text,
              multiplier::text, enabled, sort_order, visibility
         FROM model_pricing
        WHERE model_id IN ('kimi-k3', 'kimi-k3-ark')
        ORDER BY model_id`,
    );
    assert.equal(pricing.rows.length, 2);
    const source = pricing.rows.find((row) => row.model_id === "kimi-k3")!;
    const target = pricing.rows.find((row) => row.model_id === "kimi-k3-ark")!;
    assert.equal(target.display_name, "Kimi K3（ark）");
    assert.deepEqual(
      {
        input: target.input_per_mtok,
        output: target.output_per_mtok,
        cacheRead: target.cache_read_per_mtok,
        cacheWrite: target.cache_write_per_mtok,
        multiplier: target.multiplier,
        enabled: target.enabled,
      },
      {
        input: "500",
        output: "2500",
        cacheRead: "50",
        cacheWrite: "0",
        multiplier: "1.000",
        enabled: true,
      },
      "0234 halves the copied Ark plan price without inheriting 0224/0238 Moonshot repricing",
    );
    assert.deepEqual(
      {
        input: source.input_per_mtok,
        output: source.output_per_mtok,
        cacheRead: source.cache_read_per_mtok,
        cacheWrite: source.cache_write_per_mtok,
      },
      { input: "914", output: "4569", cacheRead: "92", cacheWrite: "0" },
      "0238 keeps the Moonshot 1M tier at 1.5x its standard tier",
    );
    assert.equal(target.sort_order, 89);
    assert.equal(target.visibility, "public");

    const cache = new PricingCache();
    await cache.load();
    try {
      assert.ok(
        cache.listForUser({ role: "admin", grantedModelIds: new Set() })
          .some((model) => model.id === "kimi-k3-ark"),
      );
      assert.ok(
        cache.listForUser({ role: "user", grantedModelIds: new Set() })
          .some((model) => model.id === "kimi-k3-ark"),
      );
    } finally {
      await cache.shutdown();
    }

    const live = await query<{ lock_version: number }>(
      `SELECT lock_version
         FROM model_catalog
        WHERE model_id = 'kimi-k3-ark' AND state = 'active'`,
    );
    await query(
      `SELECT fn_model_switch_version(
         'kimi-k3-ark', 'ccb', 'moonshot', 'kimi-k3', 1048576,
         '{
           "supports_vision": true,
           "reasoning": { "supported": [], "codex_model_default": null },
           "ccb": { "capability_zero": true, "supports_thinking": true }
         }'::jsonb,
         1, NULL, $1
       )`,
      [live.rows[0].lock_version],
    );
    const migrationSql = await readFile(
      new URL("../db/migrations/0179_ark_plan_kimi_k3.sql", import.meta.url),
      "utf8",
    );
    await assert.rejects(
      query(migrationSql),
      /0179 kimi-k3-ark catalog verification failed/,
      "reapplying 0179 must fail closed when an existing live catalog row has drifted",
    );
  });

  test("0197/0199 preserve admin pricing while switching Qwen3.8 Max to Codex Responses across later repricing", async (t) => {
    if (skipIfNoPg(t)) return;
    await runMigrations();

    const catalog = await query<{
      engine: string;
      provider_id: string;
      upstream_model_id: string;
      context_window: number;
      capability_profile: Record<string, unknown>;
      capability_schema_version: number;
      state: string;
    }>(
      `SELECT engine, provider_id, upstream_model_id, context_window,
              capability_profile, capability_schema_version, state
         FROM model_catalog
        WHERE model_id = 'qwen3.8-max'
        ORDER BY entry_id`,
    );
    assert.deepEqual(catalog.rows, [
      {
        engine: "ccb",
        provider_id: "bailian",
        upstream_model_id: "qwen3.8-max",
        context_window: 983_616,
        capability_profile: {
          supports_vision: true,
          reasoning: { supported: [], codex_model_default: null },
          ccb: { capability_zero: true, supports_thinking: true },
        },
        capability_schema_version: 1,
        state: "retired",
      },
      {
        engine: "codex",
        provider_id: "codex",
        upstream_model_id: "qwen3.8-max",
        context_window: 983_616,
        capability_profile: {
          supports_vision: true,
          reasoning: {
            supported: ["low", "medium", "xhigh"],
            codex_model_default: "xhigh",
          },
          ccb: { capability_zero: false, supports_thinking: false },
        },
        capability_schema_version: 1,
        state: "active",
      },
    ]);

    const pricing = await query<{
      model_id: string;
      display_name: string;
      input_per_mtok: string;
      output_per_mtok: string;
      cache_read_per_mtok: string;
      cache_write_per_mtok: string;
      multiplier: string;
      enabled: boolean;
      sort_order: number;
      visibility: string;
      default_effort: string | null;
    }>(
      `SELECT model_id, display_name,
              input_per_mtok::text, output_per_mtok::text,
              cache_read_per_mtok::text, cache_write_per_mtok::text,
              multiplier::text, enabled, sort_order, visibility, default_effort
         FROM model_pricing
        WHERE model_id IN ('qwen3.7-max', 'qwen3.8-max')
        ORDER BY model_id`,
    );
    assert.equal(pricing.rows.length, 2);
    const source = pricing.rows.find((row) => row.model_id === "qwen3.7-max")!;
    const target = pricing.rows.find((row) => row.model_id === "qwen3.8-max")!;
    assert.deepEqual(
      {
        input: target.input_per_mtok,
        output: target.output_per_mtok,
        cacheRead: target.cache_read_per_mtok,
        cacheWrite: target.cache_write_per_mtok,
        multiplier: target.multiplier,
      },
      {
        input: "679",
        output: "2037",
        cacheRead: "85",
        cacheWrite: "0",
        multiplier: "1.000",
      },
      "0223 official CNY pricing followed by the 0234 global halving remains authoritative",
    );
    assert.equal(source.enabled, false);
    assert.equal(target.enabled, true);
    assert.equal(target.display_name, "Qwen3.8 Max");
    assert.equal(target.sort_order, 88);
    assert.equal(target.visibility, "admin");
    assert.equal(target.default_effort, "xhigh");

    const cache = new PricingCache();
    await cache.load();
    try {
      assert.ok(
        cache.listForUser({ role: "admin", grantedModelIds: new Set() })
          .some((model) => model.id === "qwen3.8-max"),
      );
      assert.ok(
        !cache.listForUser({ role: "user", grantedModelIds: new Set() })
          .some((model) => model.id === "qwen3.8-max"),
      );
    } finally {
      await cache.shutdown();
    }

    const migrationSql = await readFile(
      new URL("../db/migrations/0199_qwen38_codex_responses.sql", import.meta.url),
      "utf8",
    );
    await query(migrationSql);
    const active = await query<{ lock_version: number }>(
      `SELECT lock_version FROM model_catalog
        WHERE model_id = 'qwen3.8-max' AND state = 'active'`,
    );
    await query(
      `SELECT fn_model_switch_version(
         'qwen3.8-max', 'ccb', 'bailian', 'qwen3.8-max', 983616,
         '{
           "supports_vision": true,
           "reasoning": { "supported": [], "codex_model_default": null },
           "ccb": { "capability_zero": true, "supports_thinking": true }
         }'::jsonb,
         1, NULL, $1
       )`,
      [active.rows[0].lock_version],
    );
    await assert.rejects(
      query(migrationSql),
      /0199 qwen3.8-max catalog predecessor\/terminal verification failed/,
      "reapplying 0199 must fail closed when catalog history/current state drifted",
    );
  });

  test("0183/0184 activate hidden Luna and create release-bound verification fences", async (t) => {
    if (skipIfNoPg(t)) return;
    await runMigrations();

    const luna = await query<{
      state: string;
      enabled: boolean;
      visibility: string;
      default_effort: string;
      capability_profile: Record<string, unknown>;
    }>(
      `SELECT c.state,p.enabled,p.visibility,p.default_effort,c.capability_profile
         FROM model_catalog c
         JOIN model_pricing p ON p.model_id=c.model_id
        WHERE c.model_id='gpt-5.6-luna' AND c.state='active'`,
    );
    assert.deepEqual(luna.rows, [{
      state: "active",
      enabled: true,
      visibility: "public",
      default_effort: "medium",
      capability_profile: {
        ccb: { capability_zero: false, supports_thinking: false },
        reasoning: {
          supported: ["low", "medium", "high", "xhigh", "max"],
          codex_model_default: "medium",
        },
        supports_vision: true,
      },
    }]);

    const tables = await query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema='public'
          AND table_name IN (
            'verification_runs','verification_sponsored_requests',
            'release_verification_evidence','release_egress_transitions',
            'emergency_containment_authorizations','emergency_containment_debts'
          )
        ORDER BY table_name`,
    );
    assert.deepEqual(tables.rows.map((row) => row.table_name), [
      "emergency_containment_authorizations",
      "emergency_containment_debts",
      "release_egress_transitions",
      "release_verification_evidence",
      "verification_runs",
      "verification_sponsored_requests",
    ]);
  });

  test("bad migration rolls back that migration's DDL (0001 stays, 0002 doesn't)", async (t) => {
    if (skipIfNoPg(t)) return;

    const dir = await mkdtemp(path.join(tmpdir(), "mig-bad-"));
    try {
      await writeFile(
        path.join(dir, "0001_good.sql"),
        "CREATE TABLE good_one (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      // 0002 故意 SQL 错误:引用不存在的表
      await writeFile(
        path.join(dir, "0002_bad.sql"),
        "CREATE TABLE bad_two (id BIGSERIAL PRIMARY KEY); INSERT INTO nonexistent_table VALUES (1);",
        "utf8",
      );

      await assert.rejects(runMigrations({ dir }), /nonexistent_table/i);

      // 0001 的 good_one 表应该已经独立提交并存活
      const tbls = await query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('good_one','bad_two')",
      );
      const names = new Set(tbls.rows.map((r) => r.table_name));
      assert.ok(names.has("good_one"), "0001 table must survive");
      assert.ok(!names.has("bad_two"), "0002 table must be rolled back");

      // schema_migrations 只应有 0001
      const versions = await query<{ version: string }>(
        "SELECT version FROM schema_migrations ORDER BY version",
      );
      assert.deepEqual(versions.rows.map((r) => r.version), ["0001_good"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      // 清理遗留
      await query("DROP TABLE IF EXISTS good_one, bad_two CASCADE");
    }
  });

  test("migrations are applied in lexical filename order", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-order-"));
    try {
      await writeFile(
        path.join(dir, "0010_late.sql"),
        "CREATE TABLE _order_a (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await writeFile(
        path.join(dir, "0001_early.sql"),
        "CREATE TABLE _order_b (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await writeFile(
        path.join(dir, "0005_middle.sql"),
        "CREATE TABLE _order_c (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );

      const r = await runMigrations({ dir });
      assert.deepEqual(r.applied, ["0001_early", "0005_middle", "0010_late"]);

      const versions = await query<{ version: string }>(
        "SELECT version FROM schema_migrations ORDER BY applied_at, version",
      );
      assert.deepEqual(
        versions.rows.map((r) => r.version),
        ["0001_early", "0005_middle", "0010_late"],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _order_a, _order_b, _order_c CASCADE");
    }
  });

  test("ignores non-.sql files in migrations dir", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-filter-"));
    try {
      await writeFile(path.join(dir, "0001_a.sql"), "CREATE TABLE _flt_a (id INTEGER);", "utf8");
      await writeFile(path.join(dir, "README.md"), "not a migration", "utf8");
      await writeFile(path.join(dir, "0002_b.sql.bak"), "should be ignored", "utf8");

      const r = await runMigrations({ dir });
      assert.deepEqual(r.applied, ["0001_a"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _flt_a CASCADE");
    }
  });

  test("built-in 0001 creates expected columns (regression against DDL drift)", async (t) => {
    if (skipIfNoPg(t)) return;
    await runMigrations();
    const cols = await query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='users' ORDER BY ordinal_position",
    );
    const names = cols.rows.map((r) => r.column_name);
    // 不做完整断言,挑几个关键字段
    for (const expected of ["id", "email", "password_hash", "role", "credits", "status"]) {
      assert.ok(names.includes(expected), `users.${expected} missing`);
    }
  });

  test("fails when a previously-applied migration is missing from dir (integrity drift)", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-drift-"));
    try {
      await writeFile(
        path.join(dir, "0001_keep.sql"),
        "CREATE TABLE _drift_a (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await writeFile(
        path.join(dir, "0002_will_be_deleted.sql"),
        "CREATE TABLE _drift_b (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await runMigrations({ dir });

      // 模拟有人删了 0002 文件
      await rm(path.join(dir, "0002_will_be_deleted.sql"));

      await assert.rejects(
        runMigrations({ dir }),
        (err: unknown) =>
          err instanceof MigrationIntegrityError &&
          /0002_will_be_deleted/.test(err.message),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _drift_a, _drift_b CASCADE");
    }
  });

  test("fails when a new migration has a version <= max(applied) (out-of-order)", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-ooo-"));
    try {
      await writeFile(
        path.join(dir, "0001_first.sql"),
        "CREATE TABLE _ooo_a (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await writeFile(
        path.join(dir, "0005_fifth.sql"),
        "CREATE TABLE _ooo_b (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await runMigrations({ dir });

      // 有人后来塞了一个 0003,版本小于已 applied 的 0005
      await writeFile(
        path.join(dir, "0003_backfill.sql"),
        "CREATE TABLE _ooo_c (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );

      await assert.rejects(
        runMigrations({ dir }),
        (err: unknown) =>
          err instanceof MigrationIntegrityError &&
          /out-of-order/.test(err.message) &&
          /0003_backfill/.test(err.message),
      );

      // 确保 0003 的表没被偷偷建
      const tbls = await query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = '_ooo_c'",
      );
      assert.equal(tbls.rows.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _ooo_a, _ooo_b, _ooo_c CASCADE");
    }
  });

  test("fails closed when a declared order-dependency is neither applied nor in this run", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-dep-missing-"));
    try {
      await writeFile(
        path.join(dir, "0001_first.sql"),
        "CREATE TABLE _dep_a (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await runMigrations({ dir });

      // 并行分支占着 0002,本支只有 0003 —— 对方还没合并,本支不该先落地。
      await writeFile(
        path.join(dir, "0003_needs_0002.sql"),
        "-- order-dependency: 0002_other_branch\nCREATE TABLE _dep_c (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );

      await assert.rejects(
        runMigrations({ dir }),
        (err: unknown) =>
          err instanceof MigrationIntegrityError &&
          /order-dependency/.test(err.message) &&
          /0002_other_branch/.test(err.message),
      );

      // 断言发生在 apply 之前:0003 的表不能被建出来
      const tbls = await query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = '_dep_c'",
      );
      assert.equal(tbls.rows.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _dep_a, _dep_c CASCADE");
    }
  });

  test("declared order-dependency satisfied in the same run (lexically earlier) applies fine", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-dep-same-run-"));
    try {
      await writeFile(
        path.join(dir, "0002_other_branch.sql"),
        "CREATE TABLE _dep_b (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );
      await writeFile(
        path.join(dir, "0003_needs_0002.sql"),
        "-- order-dependency: 0002_other_branch\nCREATE TABLE _dep_c (id BIGSERIAL PRIMARY KEY);",
        "utf8",
      );

      // 依赖未 applied,但排序在前 → 同一次运行里会先落,不该被拒。
      const r = await runMigrations({ dir });
      assert.deepEqual(r.applied, ["0002_other_branch", "0003_needs_0002"]);

      // 依赖已 applied 之后重跑同样通过(幂等,且不因历史声明反复校验而变红)。
      const again = await runMigrations({ dir });
      assert.deepEqual(again.applied, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _dep_b, _dep_c CASCADE");
    }
  });

  test("credit_ledger UPDATE/DELETE are no-ops (append-only RULE)", async (t) => {
    if (skipIfNoPg(t)) return;
    await runMigrations();
    // 插入一条 test user
    const u = await query<{ id: string }>(
      "INSERT INTO users(email, password_hash) VALUES ($1, $2) RETURNING id",
      ["rule-test@example.com", "argon2$stub"],
    );
    const userId = u.rows[0].id;
    await query(
      "INSERT INTO credit_ledger(user_id, delta, balance_after, reason) VALUES ($1, $2, $3, $4)",
      [userId, 100, 100, "topup"],
    );

    await query(
      "UPDATE credit_ledger SET delta = 999 WHERE user_id = $1",
      [userId],
    );
    await query("DELETE FROM credit_ledger WHERE user_id = $1", [userId]);

    const check = await query<{ delta: string; cnt: string }>(
      "SELECT delta::text AS delta, COUNT(*) OVER()::text AS cnt FROM credit_ledger WHERE user_id = $1",
      [userId],
    );
    assert.equal(check.rows.length, 1, "row must still exist (DELETE blocked)");
    assert.equal(check.rows[0].delta, "100", "delta must be unchanged (UPDATE blocked)");
  });

  test("timestamp migrations allow concurrent out-of-order apply while blocking legacy 4-digit insertion and missing order-dependency", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-ts-ooo-"));
    try {
      await writeFile(
        path.join(dir, "0352_legacy_tail.sql"),
        "CREATE TABLE _ts_legacy (id BIGINT PRIMARY KEY);",
        "utf8",
      );
      await writeFile(
        path.join(dir, "20261202120000_branch_b.sql"),
        "CREATE TABLE _ts_b (id BIGINT PRIMARY KEY);",
        "utf8",
      );
      const r1 = await runMigrations({ dir });
      assert.deepEqual(r1.applied, ["0352_legacy_tail", "20261202120000_branch_b"]);

      // 并行分支 earlier timestamp 晚合入 → 允许补跑
      await writeFile(
        path.join(dir, "20261202110000_branch_a.sql"),
        "CREATE TABLE _ts_a (id BIGINT PRIMARY KEY);",
        "utf8",
      );
      const r2 = await runMigrations({ dir });
      assert.deepEqual(r2.applied, ["20261202110000_branch_a"]);

      // 声明未满足依赖的时间戳迁移 → fail-closed
      await writeFile(
        path.join(dir, "20261202130000_needs_missing.sql"),
        "-- order-dependency: 20261202125000_not_merged\nCREATE TABLE _ts_c (id BIGINT PRIMARY KEY);",
        "utf8",
      );
      await assert.rejects(
        runMigrations({ dir }),
        (err: unknown) =>
          err instanceof MigrationIntegrityError && /20261202125000_not_merged/.test(err.message),
      );
      await rm(path.join(dir, "20261202130000_needs_missing.sql"));

      // 时间戳之后试图再塞 4 位迁移 → fail-closed
      await writeFile(
        path.join(dir, "0357_bad_legacy.sql"),
        "CREATE TABLE _ts_bad (id BIGINT PRIMARY KEY);",
        "utf8",
      );
      await assert.rejects(
        runMigrations({ dir }),
        (err: unknown) =>
          err instanceof MigrationIntegrityError && /legacy 4-digit/.test(err.message),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _ts_legacy, _ts_a, _ts_b, _ts_c, _ts_bad CASCADE");
    }
  });

  test("commercial flavor auto-injects lock/statement timeout, honors overrides, resets after no-transaction failure, and rejects invalid timeout", async (t) => {
    if (skipIfNoPg(t)) return;
    const dir = await mkdtemp(path.join(tmpdir(), "mig-guc-"));
    const root = await mkdtemp(path.join(tmpdir(), "mig-guc-root-"));
    try {
      const manifestPath = path.join(root, "flavor.manifest.json");
      const manifest = buildFlavorManifest({
        flavor: "commercial",
        sourceCommit: "a".repeat(40),
        expectedHosts: ["kl-mirror"],
        expectedRoots: [root],
        expectedDbNames: ["openclaude_test"],
      });
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

      await writeFile(
        path.join(dir, "20261202140000_capture_default_guc.sql"),
        `CREATE TABLE _guc_obs (version TEXT PRIMARY KEY, lt TEXT, st TEXT);
         INSERT INTO _guc_obs VALUES ('default', current_setting('lock_timeout'), current_setting('statement_timeout'));`,
        "utf8",
      );
      await writeFile(
        path.join(dir, "20261202140001_capture_override_guc.sql"),
        `-- lock-timeout: 11s
         -- statement-timeout: 120s
         INSERT INTO _guc_obs VALUES ('override', current_setting('lock_timeout'), current_setting('statement_timeout'));`,
        "utf8",
      );

      const commercialFlavor = {
        manifestPath,
        hostname: "kl-mirror",
        installRoot: root,
        dbName: "openclaude_test",
        dbProfile: "",
        env: {},
      };
      const res = await runMigrations({ dir, flavor: commercialFlavor, testCatalogMode: "synthetic" });
      assert.deepEqual(res.applied, [
        "20261202140000_capture_default_guc",
        "20261202140001_capture_override_guc",
      ]);

      const obs = await query<{ version: string; lt: string; st: string }>(
        "SELECT version, lt, st FROM _guc_obs ORDER BY version",
      );
      assert.deepEqual(obs.rows, [
        { version: "default", lt: "3s", st: "1min" },
        { version: "override", lt: "11s", st: "2min" },
      ]);

      // 非法超时值 fail-closed
      await writeFile(
        path.join(dir, "20261202140002_bad_timeout.sql"),
        "-- lock-timeout: 3s'; DROP TABLE _guc_obs; --\nSELECT 1;",
        "utf8",
      );
      await assert.rejects(
        runMigrations({ dir, flavor: commercialFlavor, testCatalogMode: "synthetic" }),
        MigrationDirectiveError,
      );
      await rm(path.join(dir, "20261202140002_bad_timeout.sql"));

      // -- no-transaction 异常后必定恢复原会话 lock_timeout / statement_timeout
      await writeFile(
        path.join(dir, "20261202140003_notx_fail.sql"),
        "-- no-transaction\n-- lock-timeout: 9s\n-- statement-timeout: 90s\nSELECT * FROM _nonexistent_notx_table;",
        "utf8",
      );
      await assert.rejects(
        runMigrations({ dir, flavor: commercialFlavor, testCatalogMode: "synthetic" }),
        /_nonexistent_notx_table/i,
      );
      const afterReset = await query<{ lt: string; st: string }>(
        "SELECT current_setting('lock_timeout') AS lt, current_setting('statement_timeout') AS st",
      );
      assert.notEqual(afterReset.rows[0].lt, "9s");
      assert.notEqual(afterReset.rows[0].st, "90s");
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
      await query("DROP TABLE IF EXISTS _guc_obs CASCADE");
    }
  });

  test("B1/B2/B3/B7 + F1/F3/F4: explicit declared ACL grants, zero-write dry-run, concurrent table isolation, no-tx create+timeout retry convergence, and freeze parity", async (t) => {
    if (skipIfNoPg(t)) return;
    const root = await mkdtemp(path.join(tmpdir(), "mig-r3-root-"));
    const dir = path.join(root, "packages", "commercial", "src", "db", "migrations");
    await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true }));
    let createdAppRole = false;
    try {
      const manifestPath = path.join(root, "flavor.manifest.json");
      const manifest = buildFlavorManifest({
        flavor: "commercial",
        sourceCommit: "b".repeat(40),
        expectedHosts: ["kl-mirror"],
        expectedRoots: [root],
        expectedDbNames: ["openclaude_test"],
      });
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
      const commercialFlavor = {
        manifestPath,
        hostname: "kl-mirror",
        installRoot: root,
        dbName: "openclaude_test",
        dbProfile: "",
        env: {},
      };
      const curUser = (await query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u;

      const roleCheck = await query<{ exists: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') AS exists",
      );
      if (!roleCheck.rows[0]?.exists) {
        await query("CREATE ROLE openclaude_app NOLOGIN");
        createdAppRole = true;
      }
      await query(`
        CREATE TABLE IF NOT EXISTS model_catalog (entry_id BIGSERIAL PRIMARY KEY, model_id TEXT);
        CREATE TABLE IF NOT EXISTS model_authority_deploy_state (key TEXT PRIMARY KEY, value JSONB NOT NULL);
        CREATE TABLE IF NOT EXISTS _f1_concurrent_private (id INT PRIMARY KEY);
        REVOKE ALL ON TABLE model_catalog, model_authority_deploy_state, _f1_concurrent_private FROM openclaude_app;
        GRANT SELECT ON TABLE model_catalog TO openclaude_app;
      `);

      // F3: 空库(无 schema_migrations 表)下 --dry-run 必须严格零写库(绝不建 schema_migrations!)
      await query("DROP TABLE IF EXISTS schema_migrations");
      await writeFile(
        path.join(dir, "20261202150000_f1_data_only.sql"),
        "SELECT 1;",
        "utf8",
      );
      const dryRes = await applyCommercialManualMigration({
        filePath: path.join(dir, "20261202150000_f1_data_only.sql"),
        flavor: commercialFlavor,
        ownerRole: curUser,
        dryRun: true,
        testCatalogMode: "synthetic",
      });
      assert.equal(dryRes.status, "dry-run");
      assert.equal(dryRes.needsBootstrap, true);
      const afterDry = await query<{ exists: boolean }>(
        "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists",
      );
      assert.equal(afterDry.rows[0]?.exists, false, "F3: --dry-run must NOT create schema_migrations");

      // F3: 缺 ownerRole 必须拒绝
      await assert.rejects(
        applyCommercialManualMigration({
          filePath: path.join(dir, "20261202150000_f1_data_only.sql"),
          flavor: commercialFlavor,
          ownerRole: "",
          dryRun: true,
          testCatalogMode: "synthetic",
        }),
        MigrationDirectiveError,
      );

      // F1-a: 显式声明只对 _f1_biz_items / _f1_biz_items_id_seq 授权,同文件里的只读表 _f1_ro_table 与
      //       并发第三方私表 _f1_concurrent_private、0144 权威表 ACL 100% 不受影响
      await writeFile(
        path.join(dir, "20261202150001_f1_declared_grants.sql"),
        [
          "-- app-grant-table: _f1_biz_items",
          "-- app-grant-sequence: _f1_biz_items_id_seq",
          "CREATE TABLE _f1_biz_items (id BIGSERIAL PRIMARY KEY, label TEXT);",
          "CREATE TABLE _f1_ro_table (id INT PRIMARY KEY);",
          "REVOKE ALL ON TABLE _f1_ro_table FROM openclaude_app;",
          "GRANT SELECT ON TABLE _f1_ro_table TO openclaude_app;",
        ].join("\n"),
        "utf8",
      );
      const rBiz = await applyCommercialManualMigration({
        filePath: path.join(dir, "20261202150001_f1_declared_grants.sql"),
        flavor: commercialFlavor,
        ownerRole: curUser,
        testCatalogMode: "synthetic",
      });
      assert.equal(rBiz.status, "applied");
      assert.deepEqual(rBiz.grantedTables, ["_f1_biz_items"]);
      assert.deepEqual(rBiz.grantedSequences, ["_f1_biz_items_id_seq"]);

      const acl = await query<{
        biz_dml: boolean;
        biz_seq: boolean;
        ro_sel: boolean;
        ro_dml: boolean;
        priv_any: boolean;
        catalog_sel: boolean;
        catalog_dml: boolean;
        deploy_any: boolean;
      }>(`
        SELECT
          has_table_privilege('openclaude_app', 'public._f1_biz_items', 'SELECT,INSERT,UPDATE,DELETE') AS biz_dml,
          has_sequence_privilege('openclaude_app', 'public._f1_biz_items_id_seq', 'USAGE,SELECT') AS biz_seq,
          has_table_privilege('openclaude_app', 'public._f1_ro_table', 'SELECT') AS ro_sel,
          has_table_privilege('openclaude_app', 'public._f1_ro_table', 'INSERT,UPDATE,DELETE') AS ro_dml,
          has_table_privilege('openclaude_app', 'public._f1_concurrent_private', 'SELECT,INSERT,UPDATE,DELETE') AS priv_any,
          has_table_privilege('openclaude_app', 'public.model_catalog', 'SELECT') AS catalog_sel,
          has_table_privilege('openclaude_app', 'public.model_catalog', 'INSERT,UPDATE,DELETE') AS catalog_dml,
          has_table_privilege('openclaude_app', 'public.model_authority_deploy_state', 'SELECT,INSERT,UPDATE,DELETE') AS deploy_any
      `);
      assert.deepEqual(acl.rows[0], {
        biz_dml: true,
        biz_seq: true,
        ro_sel: true,
        ro_dml: false,
        priv_any: false,
        catalog_sel: true,
        catalog_dml: false,
        deploy_any: false,
      });

      // F1-b + B7: -- no-transaction 建表 + 序列并在后置短事务因 150ms 锁超时回滚 → 表已建但无权限且无 ledger;
      //            放锁后幂等重跑 → 按显式声明精准补齐表+序列权限并成功记账(0 漏授,恢复原 7s/45s 会话 GUC)!
      const notxCreateSql = [
        "-- no-transaction",
        "-- lock-timeout: 150ms",
        "-- statement-timeout: 30s",
        "-- app-grant-table: _f1_notx_items",
        "-- app-grant-sequence: _f1_notx_items_id_seq",
        "CREATE TABLE IF NOT EXISTS _f1_notx_items (id BIGSERIAL PRIMARY KEY, label TEXT);",
        "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_f1_notx_label ON _f1_notx_items(label);",
      ].join("\n");
      const notxFile = path.join(dir, "20261202150003_f1_notx_retry.sql");
      await writeFile(notxFile, notxCreateSql, "utf8");

      const runnerPool = createPool({ connectionString: TEST_DB_URL, max: 1 });
      const blockerPool = createPool({ connectionString: TEST_DB_URL, max: 1 });
      const runnerClient = await runnerPool.connect();
      const blocker = await blockerPool.connect();
      try {
        await runnerClient.query("SET lock_timeout = '7s'");
        await runnerClient.query("SET statement_timeout = '45s'");
        await blocker.query("BEGIN");
        await blocker.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
        await assert.rejects(
          applySingleMigration(runnerClient, {
            version: "20261202150003_f1_notx_retry",
            sql: notxCreateSql,
            commercialGuards: true,
            ownerRole: curUser,
          }),
          /lock timeout/i,
        );
        const restored = await runnerClient.query<{ lt: string; st: string }>(
          "SELECT current_setting('lock_timeout') AS lt, current_setting('statement_timeout') AS st",
        );
        assert.deepEqual(restored.rows[0], { lt: "7s", st: "45s" });
      } finally {
        try { await blocker.query("ROLLBACK"); } catch { /* ignore */ }
        blocker.release();
        runnerClient.release();
        await blockerPool.end();
        await runnerPool.end();
      }

      // 首次超时后:表已创建,但授权与账本已原子回滚
      const midState = await query<{ priv: boolean; ledger: string }>(`
        SELECT
          has_table_privilege('openclaude_app', 'public._f1_notx_items', 'INSERT') AS priv,
          (SELECT count(*)::text FROM schema_migrations WHERE version = '20261202150003_f1_notx_retry') AS ledger
      `);
      assert.deepEqual(midState.rows[0], { priv: false, ledger: "0" });

      // 放锁后幂等重试 → 显式声明权限精准补齐且账本落账
      const retryRes = await applyCommercialManualMigration({
        filePath: notxFile,
        flavor: commercialFlavor,
        ownerRole: curUser,
        testCatalogMode: "synthetic",
      });
      assert.equal(retryRes.status, "applied");
      assert.deepEqual(retryRes.grantedTables, ["_f1_notx_items"]);
      assert.deepEqual(retryRes.grantedSequences, ["_f1_notx_items_id_seq"]);

      const afterRetry = await query<{ tbl_priv: boolean; seq_priv: boolean; ledger: string }>(`
        SELECT
          has_table_privilege('openclaude_app', 'public._f1_notx_items', 'SELECT,INSERT,UPDATE,DELETE') AS tbl_priv,
          has_sequence_privilege('openclaude_app', 'public._f1_notx_items_id_seq', 'USAGE,SELECT') AS seq_priv,
          (SELECT count(*)::text FROM schema_migrations WHERE version = '20261202150003_f1_notx_retry') AS ledger
      `);
      assert.deepEqual(afterRetry.rows[0], { tbl_priv: true, seq_priv: true, ledger: "1" });

      // B3/F4: 真实冻结清单下,未含时间戳的新库与已有时间戳的升级库均硬拒 0353_audit_fixture,也硬拒同秒重号
      const freeze = await loadDefaultLegacyFreezeVersions();
      await writeFile(path.join(dir, "0353_audit_fixture.sql"), "SELECT 353;", "utf8");
      await assert.rejects(
        runMigrations({
          dir,
          flavor: commercialFlavor,
          legacyFreezeVersions: freeze,
          testCatalogMode: "legacy-subset",
        }),
        (err: unknown) => err instanceof MigrationIntegrityError && /UNFROZEN_LEGACY_4DIGIT/.test(err.message),
      );
      await query("TRUNCATE schema_migrations");
      await assert.rejects(
        runMigrations({
          dir,
          flavor: commercialFlavor,
          legacyFreezeVersions: freeze,
          testCatalogMode: "legacy-subset",
        }),
        (err: unknown) => err instanceof MigrationIntegrityError && /UNFROZEN_LEGACY_4DIGIT/.test(err.message),
      );
      await rm(path.join(dir, "0353_audit_fixture.sql"));

      // F4: 非制品根外文件拒绝
      const outsideFile = path.join(root, "20261202150099_outside.sql");
      await writeFile(outsideFile, "SELECT 1;", "utf8");
      await assert.rejects(
        applyCommercialManualMigration({
          filePath: outsideFile,
          flavor: commercialFlavor,
          ownerRole: curUser,
          dryRun: true,
          testCatalogMode: "synthetic",
        }),
        (err: unknown) => err instanceof MigrationIntegrityError && /outside verified migrations directory/.test(err.message),
      );

      // 无 manifest 强制管理身份拒绝
      await assert.rejects(
        runMigrations({
          dir,
          requireManagedIdentity: true,
          flavor: { manifestPath: path.join(root, "missing.manifest.json") },
        }),
        FlavorIdentityError,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await query(
        "DROP TABLE IF EXISTS _f1_biz_items, _f1_ro_table, _f1_concurrent_private, _f1_notx_items, model_catalog, model_authority_deploy_state CASCADE",
      );
      if (createdAppRole) {
        try { await query("DROP ROLE IF EXISTS openclaude_app"); } catch { /* ignore */ }
      }
    }
  });
});
