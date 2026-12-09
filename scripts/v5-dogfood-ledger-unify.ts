#!/usr/bin/env tsx
/**
 * OCV5-1163 / OCV5-1164 — Atomic schema_migrations ledger alignment for v3-dev-sg
 * dogfood in-place conversion onto the unified single-trunk 341-migration catalog.
 *
 * Precondition (already proven via full PG catalog object diff in 01-db-inplace-conversion.md):
 *   The live `openclaude_v5_selfhost` database at frozen tip `fde7ff334` already contains
 *   100% of the 278 tables, 3,507 columns, 2 views, 103 functions, 47 triggers, 88 sequences,
 *   1,799 constraints, and 823 indexes of the unified commercial schema (0 structural gaps).
 *   Only the `schema_migrations` version ledger differs by 57 legacy selfhost version names
 *   versus 47 canonical single-trunk version names (351 - 57 + 47 = 341).
 *
 * Safety invariants (fail-closed):
 *   - Refuses commercial production DB names (`openclaude`, `openclaude_v5`, etc.) unconditionally.
 *   - Only allows `openclaude_v5_selfhost` or `*_test` shadow/test databases.
 *   - Refuses any DB whose ledger contains unexpected/unaccounted versions outside the exact
 *     proven frozen selfhost set (351) or already-aligned canonical set (341).
 *   - Executes inside ONE atomic transaction with an in-transaction count & bijection assertion.
 *   - Defaults to `--dry-run`; requires explicit `--apply` to execute.
 */
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LEGACY_SELFHOST_ONLY_VERSIONS: readonly string[] = [
  "0280_cursor_haiku_45",
  "0281_cursor_sand_usable_families",
  "0283_cursor_grok_47_and_grok_build",
  "0284_grok_build_fast_retire_grok_46",
  "0286_claude_opus_55",
  "0287_claude_opus_55_context_1m",
  "0288_gpt6_sol_luna_retire_gpt56",
  "0289_luna_x04_opus55_match_retire_opus5",
  "0290_retire_cursor_sand_for_box_claude",
  "0291_box_claude_cursor_audit",
  "0292_gpt61_sol_retire_gpt6_sol",
  "0300_box_claude_haiku_5_5",
  "0303_box_claude_profiles",
  "0313_selfhost_go_beam_minimax31",
  "0314_selfhost_box_gpt_6_astra_pro",
  "0315_selfhost_muse_media",
  "0320_community_blog",
  "0321_community_tutorial_moderation",
  "0322_selfhost_literature_captcha_requests",
  "0326_community_tutorial_revisions",
  "0327_system_action_receipts",
  "0328_minimax_voices",
  "0330_turn_lease_binding",
  "0331_refresh_reissue_client_ip",
  "0332_turn_dispatch_turn_key",
  "0333_remote_agent_pool",
  "0335_codex_remote_native",
  "0337_remote_engine_concurrency",
  "0338_antigravity_gemini_4_carbon",
  "0339_remote_driver_core_v4",
  "0341_selfhost_sync_compat",
  "0342_antigravity_gemini_4_hydrogen",
  "0343_antigravity_orchestrator_carbon",
  "0344_drop_delegate_antigravity_budget_trigger",
  "0345_user_sites",
  "0346_selfhost_gpt62_sol_astra_retire_legacy",
  "0347_user_sites_fullstack",
  "0348_antigravity_gemini_4_neon",
  "0349_user_site_collaborators",
  "0350_perf_timeline_and_live_snapshot",
  "0351_perf_timeline_and_live_snapshot_indexes",
  "0352_pending_browser_handoffs",
  "0353_context_eval_observability",
  "0354_three_layer_pool_unification",
  "0355_turn_dispatches_active_user_turn_key_unique",
  "0356_sites_overhaul_p0_p2",
  "0357_antigravity_gemini_vision",
  "0358_model_logical_pool_bindings_admin_disabled",
  "0359_user_remote_mcp_servers",
  "0360_agent_audit_privacy_guard_sentinels",
  "0361_selfhost_minimax_m4_catalog",
  "0362_developer_api_and_antigravity_egress",
  "0363_developer_api_indexes",
  "0364_gemini_oauth_egress_fk_not_valid",
  "0365_gemini_oauth_egress_fk_validate",
  "0366_config_sync_bus",
  "0367_tape_payload_compression_and_tier",
];

export const CANONICAL_REPLACEMENT_VERSIONS: readonly string[] = [
  "0282_scnet_glm53_flash",
  "0283_cursor_gpt56_luna_sand",
  "0293_commercial_new_models_prepare",
  "0294_commercial_box_api_model",
  "0295_commercial_box_api_sonnet_haiku",
  "0296_commercial_retire_minimax_m3_gpt56_sol",
  "0297_commercial_minimax_refs_to_grok_build",
  "0298_commercial_box_api_context_1m",
  "0299_commercial_box_claude_profiles",
  "0301_commercial_box_api_haiku_5_5",
  "0313_commercial_overnight_catalog_20261020",
  "0314_commercial_muse_spark_go",
  "0315_commercial_reviewer_off_zai",
  "0316_commercial_literature_captcha_requests",
  "0317_commercial_muse_media",
  "0318_commercial_box_gpt_6_astra_pro",
  "0319_commercial_muse_billing",
  "0322_minimax_voices",
  "0324_media_studio",
  "0326_community_blog",
  "0327_community_tutorial_moderation",
  "0328_community_tutorial_revisions",
  "0329_media_studio_music",
  "0340_commercial_sync_compat",
  "0341_commercial_antigravity_gemini_4_models",
  "0342_commercial_user_sites",
  "0343_commercial_gpt62_sol_astra_models",
  "0344_commercial_antigravity_gemini_4_neon",
  "0345_commercial_user_site_collaborators",
  "0346_commercial_perf_timeline_and_live_snapshot",
  "0347_commercial_perf_timeline_and_live_snapshot_indexes",
  "0348_commercial_pending_browser_handoffs",
  "0349_commercial_context_eval_observability",
  "0350_commercial_three_layer_pool_unification",
  "0351_commercial_turn_dispatches_active_user_turn_key_unique",
  "0352_commercial_sites_overhaul_p0_p2",
  "20261207095944_antigravity_gemini_vision",
  "20261207095945_model_logical_pool_bindings_admin_disabled",
  "20261207095946_user_remote_mcp_servers",
  "20261207095947_agent_audit_privacy_guard_sentinels",
  "20261207095948_commercial_minimax_m4_catalog",
  "20261207095949_developer_api_and_antigravity_egress",
  "20261207095950_developer_api_indexes",
  "20261207095951_gemini_oauth_egress_fk_not_valid",
  "20261207095952_gemini_oauth_egress_fk_validate",
  "20261208160000_config_sync_bus",
  "20261208160001_tape_payload_compression_and_tier",
];

const SAFE_VERSION_RE = /^[0-9A-Za-z_]+$/;

export function isAllowedDogfoodLedgerDb(dbName: string): boolean {
  const trimmed = dbName.trim();
  return trimmed === "openclaude_v5_selfhost" || /^[a-z0-9_]+_test$/.test(trimmed);
}

export function loadCanonicalCatalogVersions(migrationsDir: string): string[] {
  return readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => f.slice(0, -4))
    .sort();
}

export interface LedgerRewritePlan {
  status: "already_aligned" | "rewrite_required";
  beforeCount: number;
  afterCount: number;
  toDelete: string[];
  toInsert: string[];
  expectedSourceVersions: string[];
  canonicalVersions: string[];
}

export function computeExpectedFrozenSelfhostVersions(
  canonicalVersions: readonly string[],
): string[] {
  const canonical = new Set(canonicalVersions);
  const legacySet = new Set(LEGACY_SELFHOST_ONLY_VERSIONS);
  const replacementSet = new Set(CANONICAL_REPLACEMENT_VERSIONS);
  for (const v of [...legacySet, ...replacementSet, ...canonical]) {
    if (!SAFE_VERSION_RE.test(v)) {
      throw new Error(`[dogfood-ledger-unify] unsafe version identifier: ${v}`);
    }
  }
  for (const v of replacementSet) {
    if (!canonical.has(v)) {
      throw new Error(`[dogfood-ledger-unify] replacement version missing from canonical catalog: ${v}`);
    }
  }
  for (const v of legacySet) {
    if (canonical.has(v)) {
      throw new Error(`[dogfood-ledger-unify] legacy-only version unexpectedly present in canonical catalog: ${v}`);
    }
  }
  const shared = [...canonical].filter((v) => !replacementSet.has(v));
  return [...shared, ...legacySet].sort();
}

export function planDogfoodLedgerRewrite(
  appliedVersions: readonly string[],
  canonicalVersions: readonly string[],
): LedgerRewritePlan {
  const applied = new Set(appliedVersions);
  for (const v of applied) {
    if (!SAFE_VERSION_RE.test(v)) {
      throw new Error(`[dogfood-ledger-unify] unsafe applied version identifier: ${v}`);
    }
  }
  const canonicalSorted = [...new Set(canonicalVersions)].sort();
  const canonical = new Set(canonicalSorted);
  const expectedSourceSorted = computeExpectedFrozenSelfhostVersions(canonicalSorted);
  const expectedSource = new Set(expectedSourceSorted);

  const extraVsCanonical = [...applied].filter((v) => !canonical.has(v)).sort();
  const missingVsCanonical = canonicalSorted.filter((v) => !applied.has(v));

  if (extraVsCanonical.length === 0 && missingVsCanonical.length === 0) {
    return {
      status: "already_aligned",
      beforeCount: applied.size,
      afterCount: canonicalSorted.length,
      toDelete: [],
      toInsert: [],
      expectedSourceVersions: expectedSourceSorted,
      canonicalVersions: canonicalSorted,
    };
  }

  // Fail-closed: only the exact frozen 351-row selfhost source set is eligible for rewrite.
  // Rejects partial-alignment states (e.g. some canonical replacements already applied alongside
  // legacy rows), unexpected extra versions, or missing shared/legacy rows.
  const extraVsSource = [...applied].filter((v) => !expectedSource.has(v)).sort();
  const missingVsSource = expectedSourceSorted.filter((v) => !applied.has(v));
  if (extraVsSource.length > 0 || missingVsSource.length > 0) {
    const parts: string[] = [];
    if (extraVsSource.length > 0) {
      parts.push(`unexpected/partial-alignment versions in ledger: ${extraVsSource.join(", ")}`);
    }
    if (missingVsSource.length > 0) {
      parts.push(`missing expected frozen selfhost versions: ${missingVsSource.join(", ")}`);
    }
    throw new Error(`[dogfood-ledger-unify] live ledger does not match exact frozen source or canonical target (${parts.join("; ")})`);
  }

  const toDelete = [...LEGACY_SELFHOST_ONLY_VERSIONS].sort();
  const toInsert = [...CANONICAL_REPLACEMENT_VERSIONS].sort();
  const after = new Set(applied);
  for (const v of toDelete) after.delete(v);
  for (const v of toInsert) after.add(v);

  if (after.size !== canonical.size || canonicalSorted.some((v) => !after.has(v))) {
    throw new Error(
      `[dogfood-ledger-unify] post-rewrite ledger bijection failed (after=${after.size}, canonical=${canonical.size})`,
    );
  }

  return {
    status: "rewrite_required",
    beforeCount: applied.size,
    afterCount: canonicalSorted.length,
    toDelete,
    toInsert,
    expectedSourceVersions: expectedSourceSorted,
    canonicalVersions: canonicalSorted,
  };
}

function sqlTextArrayLiteral(versions: readonly string[]): string {
  for (const v of versions) {
    if (!SAFE_VERSION_RE.test(v)) {
      throw new Error(`[dogfood-ledger-unify] unsafe version identifier in SQL array: ${v}`);
    }
  }
  return `ARRAY[\n${versions.map((v) => `    '${v}'`).join(",\n")}\n  ]::text[]`;
}

export function buildAtomicLedgerRewriteSql(dbName: string, plan: LedgerRewritePlan): string {
  if (!isAllowedDogfoodLedgerDb(dbName)) {
    throw new Error(`[dogfood-ledger-unify] refused non-dogfood/non-test database: ${dbName}`);
  }
  if (plan.status === "already_aligned") {
    return "-- already aligned; no-op\nSELECT count(*) FROM public.schema_migrations;\n";
  }
  const sourceArray = sqlTextArrayLiteral(plan.expectedSourceVersions);
  const canonicalArray = sqlTextArrayLiteral(plan.canonicalVersions);
  const delList = plan.toDelete.map((v) => `  '${v}'`).join(",\n");
  const insList = plan.toInsert.map((v) => `  ('${v}', NOW())`).join(",\n");
  return [
    "BEGIN;",
    "SET LOCAL lock_timeout = '15s';",
    "SET LOCAL statement_timeout = '60s';",
    "LOCK TABLE public.schema_migrations IN ACCESS EXCLUSIVE MODE;",
    "DO $$",
    "DECLARE",
    `  expected_source TEXT[] := ${sourceArray};`,
    `  expected_target TEXT[] := ${canonicalArray};`,
    "  extra_source TEXT[];",
    "  missing_source TEXT[];",
    "  extra_target TEXT[];",
    "  missing_target TEXT[];",
    "BEGIN",
    `  IF current_database() <> '${dbName}' THEN`,
    `    RAISE EXCEPTION 'database mismatch: expected ${dbName}, got %', current_database();`,
    "  END IF;",
    "  SELECT array_agg(version ORDER BY version) INTO extra_target",
    "    FROM public.schema_migrations WHERE version <> ALL(expected_target);",
    "  SELECT array_agg(v ORDER BY v) INTO missing_target",
    "    FROM unnest(expected_target) AS v",
    "   WHERE NOT EXISTS (SELECT 1 FROM public.schema_migrations s WHERE s.version = v);",
    "  IF extra_target IS NULL AND missing_target IS NULL THEN",
    "    RAISE EXCEPTION 'schema_migrations already aligned inside tx; aborting redundant rewrite';",
    "  END IF;",
    "  SELECT array_agg(version ORDER BY version) INTO extra_source",
    "    FROM public.schema_migrations WHERE version <> ALL(expected_source);",
    "  SELECT array_agg(v ORDER BY v) INTO missing_source",
    "    FROM unnest(expected_source) AS v",
    "   WHERE NOT EXISTS (SELECT 1 FROM public.schema_migrations s WHERE s.version = v);",
    "  IF extra_source IS NOT NULL OR missing_source IS NOT NULL THEN",
    "    RAISE EXCEPTION 'schema_migrations pre-state drifted under lock: extra=% missing=%', extra_source, missing_source;",
    "  END IF;",
    "END $$;",
    "DELETE FROM public.schema_migrations WHERE version IN (",
    delList,
    ");",
    "INSERT INTO public.schema_migrations (version, applied_at) VALUES",
    insList,
    ";",
    "DO $$",
    "DECLARE",
    `  expected_target TEXT[] := ${canonicalArray};`,
    "  cnt INT;",
    "  extra_after TEXT[];",
    "  missing_after TEXT[];",
    "BEGIN",
    "  SELECT count(*) INTO cnt FROM public.schema_migrations;",
    "  SELECT array_agg(version ORDER BY version) INTO extra_after",
    "    FROM public.schema_migrations WHERE version <> ALL(expected_target);",
    "  SELECT array_agg(v ORDER BY v) INTO missing_after",
    "    FROM unnest(expected_target) AS v",
    "   WHERE NOT EXISTS (SELECT 1 FROM public.schema_migrations s WHERE s.version = v);",
    `  IF cnt <> ${plan.afterCount} OR extra_after IS NOT NULL OR missing_after IS NOT NULL THEN`,
    `    RAISE EXCEPTION 'schema_migrations post-rewrite set mismatch: count=% expected=${plan.afterCount} extra=% missing=%', cnt, extra_after, missing_after;`,
    "  END IF;",
    "END $$;",
    "COMMIT;",
    "",
  ].join("\n");
}

function main(): void {
  const args = process.argv.slice(2);
  let dbName = "";
  let apply = false;
  let printSql = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--db") {
      dbName = args[++i] ?? "";
    } else if (args[i] === "--apply") {
      apply = true;
    } else if (args[i] === "--print-sql") {
      printSql = true;
    }
  }
  if (!dbName) {
    throw new Error("usage: v5-dogfood-ledger-unify.ts --db <openclaude_v5_selfhost|*_test> [--print-sql] [--apply]");
  }
  if (!isAllowedDogfoodLedgerDb(dbName)) {
    throw new Error(`[dogfood-ledger-unify] refused database: ${dbName}`);
  }

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const migrationsDir = path.join(root, "packages/commercial/src/db/migrations");
  const canonical = loadCanonicalCatalogVersions(migrationsDir);
  const rawApplied = execFileSync(
    "sudo",
    ["-u", "postgres", "psql", "-d", dbName, "-X", "-v", "ON_ERROR_STOP=1", "-tAc", "SELECT version FROM public.schema_migrations ORDER BY version"],
    { encoding: "utf8" },
  );
  const applied = rawApplied.split("\n").map((s) => s.trim()).filter(Boolean);
  const plan = planDogfoodLedgerRewrite(applied, canonical);
  const sql = buildAtomicLedgerRewriteSql(dbName, plan);

  if (printSql) {
    process.stdout.write(sql);
    return;
  }
  console.log(
    JSON.stringify({
      dbName,
      mode: apply ? "apply" : "dry-run",
      status: plan.status,
      beforeCount: plan.beforeCount,
      afterCount: plan.afterCount,
      deleteCount: plan.toDelete.length,
      insertCount: plan.toInsert.length,
    }),
  );
  if (!apply || plan.status === "already_aligned") return;

  execFileSync("sudo", ["-u", "postgres", "psql", "-d", dbName, "-X", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    stdio: ["pipe", "inherit", "inherit"],
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
