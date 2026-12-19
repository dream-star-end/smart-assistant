import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readDeploySelfhostSourceSync } from "../lib/deploySelfhostSource.ts";
import { readMasterReleaseLibSourceSync } from "../lib/masterReleaseLibSource.ts";

import {
  CANONICAL_REPLACEMENT_VERSIONS,
  LEGACY_SELFHOST_ONLY_VERSIONS,
  buildAtomicLedgerRewriteSql,
  isAllowedDogfoodLedgerDb,
  loadCanonicalCatalogVersions,
  planDogfoodLedgerRewrite,
} from "../v5-dogfood-ledger-unify.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const migrationsDir = path.join(root, "packages/commercial/src/db/migrations");

describe("OCV5-1163 dogfood schema_migrations atomic ledger alignment", () => {
  test("frozen 351-row selfhost ledger maps bijectively onto the 341-file canonical catalog", () => {
    const canonical = loadCanonicalCatalogVersions(migrationsDir);
    assert.equal(canonical.length, 341);

    const replacementSet = new Set(CANONICAL_REPLACEMENT_VERSIONS);
    const shared = canonical.filter((v) => !replacementSet.has(v));
    const frozenSelfhostLedger = [...shared, ...LEGACY_SELFHOST_ONLY_VERSIONS].sort();
    assert.equal(frozenSelfhostLedger.length, 351);

    const plan = planDogfoodLedgerRewrite(frozenSelfhostLedger, canonical);
    assert.equal(plan.status, "rewrite_required");
    assert.equal(plan.beforeCount, 351);
    assert.equal(plan.afterCount, 341);
    assert.equal(plan.toDelete.length, 57);
    assert.equal(plan.toInsert.length, 47);

    const sql = buildAtomicLedgerRewriteSql("openclaude_dogfood_shadow_test", plan);
    assert.match(sql, /^BEGIN;/);
    assert.match(sql, /SET LOCAL lock_timeout = '15s'/);
    assert.match(sql, /LOCK TABLE public\.schema_migrations IN ACCESS EXCLUSIVE MODE;/);
    assert.match(sql, /current_database\(\) <> 'openclaude_dogfood_shadow_test'/);
    assert.match(sql, /pre-state drifted under lock/);
    assert.doesNotMatch(sql, /ON CONFLICT \(version\) DO NOTHING/);
    assert.match(sql, /IF cnt <> 341 OR extra_after IS NOT NULL OR missing_after IS NOT NULL THEN/);
    assert.match(sql, /COMMIT;\n$/);

    // Idempotent when already aligned to canonical 341
    const aligned = planDogfoodLedgerRewrite(canonical, canonical);
    assert.equal(aligned.status, "already_aligned");
    assert.equal(aligned.toDelete.length, 0);
    assert.equal(aligned.toInsert.length, 0);
  });

  test("fail-closes on commercial DB names, partial alignment, and same-count version drift", () => {
    assert.equal(isAllowedDogfoodLedgerDb("openclaude"), false);
    assert.equal(isAllowedDogfoodLedgerDb("openclaude_v5"), false);
    assert.equal(isAllowedDogfoodLedgerDb("openclaude_v5_selfhost"), true);
    assert.equal(isAllowedDogfoodLedgerDb("openclaude_dogfood_shadow_test"), true);

    const canonical = loadCanonicalCatalogVersions(migrationsDir);
    const replacementSet = new Set(CANONICAL_REPLACEMENT_VERSIONS);
    const shared = canonical.filter((v) => !replacementSet.has(v));
    const frozenSelfhostLedger = [...shared, ...LEGACY_SELFHOST_ONLY_VERSIONS].sort();

    const plan = planDogfoodLedgerRewrite(canonical, canonical);
    assert.throws(
      () => buildAtomicLedgerRewriteSql("openclaude", plan),
      /refused non-dogfood/,
    );
    assert.throws(
      () => planDogfoodLedgerRewrite([...canonical, "9999_rogue_migration"], canonical),
      /unexpected\/partial-alignment versions/,
    );
    // Partial alignment: 351 frozen selfhost rows + 1 canonical replacement already present (352 rows)
    assert.throws(
      () => planDogfoodLedgerRewrite([...frozenSelfhostLedger, CANONICAL_REPLACEMENT_VERSIONS[0]!], canonical),
      /unexpected\/partial-alignment versions/,
    );
    // Same-count partial alignment: 56 legacy + 1 canonical replacement (351 rows)
    assert.throws(
      () =>
        planDogfoodLedgerRewrite(
          [...shared, ...LEGACY_SELFHOST_ONLY_VERSIONS.slice(1), CANONICAL_REPLACEMENT_VERSIONS[0]!],
          canonical,
        ),
      /unexpected\/partial-alignment versions/,
    );
    // Same-count target drift: 341 rows with one canonical version replaced by a legacy version
    assert.throws(
      () =>
        planDogfoodLedgerRewrite(
          [...canonical.slice(0, -1), LEGACY_SELFHOST_ONLY_VERSIONS[0]!],
          canonical,
        ),
      /does not match exact frozen source or canonical target/,
    );
  });

  test("historical 0210 grant guard remains bound to v5-selfhost profile in both dogfood migration runners", () => {
    const sql0210 = readFileSync(path.join(migrationsDir, "0210_cursor_multimodel_activation.sql"), "utf8");
    assert.match(sql0210, /current_setting\('openclaude\.migration_profile', true\) = 'v5-selfhost'/);

    const deploySelfhost = readDeploySelfhostSourceSync(root);
    const releaseLib = readMasterReleaseLibSourceSync(root);
    assert.match(deploySelfhost, /-c openclaude\.migration_profile=v5-selfhost -c lock_timeout=15s/);
    assert.match(releaseLib, /-c openclaude\.migration_profile=v5-selfhost -c lock_timeout=15s/);
  });
});
