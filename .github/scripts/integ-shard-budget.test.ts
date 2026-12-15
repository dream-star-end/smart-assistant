import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CLEANUP_MARGIN_MS,
  DEFAULT_FILE_TIMEOUT_MS,
  DEFAULT_MUTEX_TIMEOUT_SECONDS,
  INSTALL_MARGIN_SECONDS,
  parseShardBudget,
  workflowBudgetDrift,
} from "./integ-shard-budget.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const TIERS = join(ROOT, ".github/integ-tiers");

function manifest(name: string): string {
  return readFileSync(join(TIERS, name), "utf8");
}

function gate(args: string[], env: NodeJS.ProcessEnv = {}): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("bash", [".github/scripts/commercial-integ-gate.sh", ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

test("PR 1/3 keep the measured execution floors and original serial budgets", () => {
  for (const [name, floor, minutes] of [["pr-1.txt", 598, 30], ["pr-3.txt", 366, 20]] as const) {
    const budget = parseShardBudget(manifest(name), {});
    assert.equal(budget.fileTimeoutMs, DEFAULT_FILE_TIMEOUT_MS, name);
    assert.equal(budget.mutexTimeoutSeconds, DEFAULT_MUTEX_TIMEOUT_SECONDS, name);
    assert.equal(budget.maxMinutes, minutes, name);
    assert.ok(budget.minTests >= floor, name);
    assert.equal(budget.declaredNewFields, false, name);
  }
});

test("all dedicated operator groups run once on pr-1, separate from the migration replays", () => {
  const dir = "packages/commercial/src/__tests__";
  const isGroup = (file: string) => /^modelReleaseOperator(?:\.group[A-Z])?\.integ\.test\.ts$/.test(file);
  const groups = readdirSync(join(ROOT, dir)).filter(isGroup).map(file => dir + "/" + file).sort();
  assert.equal(groups.length, 5);
  const files = (name: string) => parseShardBudget(manifest(name), {}).files;
  const operatorFiles = (name: string) => files(name).filter(file => groups.includes(file)).sort();
  assert.deepEqual(operatorFiles("pr-1.txt"), groups);
  assert.deepEqual(operatorFiles("pr-3.txt"), []);
  for (const file of ["migrate.integ.test.ts", "migrate_full.integ.test.ts"]) {
    assert.ok(files("pr-3.txt").includes(dir + "/" + file), file);
  }
});

test("pr-4/5/8/9 budgets cover serial files plus cleanup and leave install room", () => {
  const expect: Record<string, { file: number; mutex: number; job: number; files: number; min: number }> = {
    "pr-4.txt": { file: 180_000, mutex: 1260, job: 30, files: 6, min: 12 },
    "pr-5.txt": { file: 3_000_000, mutex: 3300, job: 70, files: 1, min: 5 },
    "pr-8.txt": { file: 900_000, mutex: 1080, job: 25, files: 1, min: 1 },
    "pr-9.txt": { file: 180_000, mutex: 900, job: 20, files: 3, min: 3 },
  };
  for (const [name, row] of Object.entries(expect)) {
    const budget = parseShardBudget(manifest(name), {});
    assert.equal(budget.fileTimeoutMs, row.file, name);
    assert.equal(budget.mutexTimeoutSeconds, row.mutex, name);
    assert.equal(budget.maxMinutes, row.job, name);
    assert.equal(budget.minTests, row.min, name);
    assert.equal(budget.files.length, row.files, name);
    assert.ok(budget.files.length * budget.fileTimeoutMs + CLEANUP_MARGIN_MS <= budget.mutexTimeoutSeconds * 1000);
    assert.ok(budget.mutexTimeoutSeconds + INSTALL_MARGIN_SECONDS <= budget.maxMinutes * 60);
  }
});

test("nightly without the new fields keeps the old defaults", () => {
  const budget = parseShardBudget(manifest("nightly-1.txt"), {});
  assert.equal(budget.fileTimeoutMs, 180_000);
  assert.equal(budget.mutexTimeoutSeconds, 3600);
  assert.equal(budget.declaredNewFields, false);
});

test("legal env override on an old shard, illegal values rejected", () => {
  const old = manifest("pr-2.txt");
  assert.equal(parseShardBudget(old, { OC_INTEG_TEST_TIMEOUT_MS: "200000" }).fileTimeoutMs, 200_000);
  assert.equal(parseShardBudget(old, { OC_TEST_MUTEX_TIMEOUT: "4000" }).mutexTimeoutSeconds, 4000);
  for (const raw of ["", "0", "-1", "1.5", "NaN", "Infinity", "01", "1e3"]) {
    assert.throws(() => parseShardBudget(old, { OC_INTEG_TEST_TIMEOUT_MS: raw }), /正整数|越界/, raw);
  }
});

test("declared shard rejects a conflicting override and a missing twin field", () => {
  const text = manifest("pr-5.txt");
  assert.throws(() => parseShardBudget(text, { OC_INTEG_TEST_TIMEOUT_MS: "180000" }), /冲突/);
  assert.equal(parseShardBudget(text, { OC_INTEG_TEST_TIMEOUT_MS: "3000000" }).fileTimeoutMs, 3_000_000);
  assert.throws(() => parseShardBudget("# min-tests: 1\n# max-minutes: 70\n# file-timeout-ms: 1000\nfile.ts\n"), /必须同时声明/);
});

test("mutex/job margin conflicts are red", () => {
  const tightMutex = "# min-tests: 1\n# max-minutes: 70\n# file-timeout-ms: 3000000\n# mutex-timeout-seconds: 3000\nfile.ts\n";
  assert.throws(() => parseShardBudget(tightMutex), /超过 mutex/);
  const tightJob = "# min-tests: 1\n# max-minutes: 20\n# file-timeout-ms: 180000\n# mutex-timeout-seconds: 1200\nfile.ts\n";
  assert.throws(() => parseShardBudget(tightJob), /超过 job/);
});

test("workflow job ceilings match manifest max-minutes", () => {
  const yaml = readFileSync(join(ROOT, ".github/workflows/v5-ci.yml"), "utf8");
  assert.deepEqual(workflowBudgetDrift(yaml, TIERS), []);
});

test("gate print-budget matches the parser and does not claim an integ pass", () => {
  const printed = gate(["--print-budget", "pr-5"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /shard=pr-5 file_timeout_ms=3000000 mutex_timeout_seconds=3300 max_minutes=70 files=1/);
  assert.doesNotMatch(printed.stdout, /G1|PASS:/);
});

test("aggregate does not string a parent timeout onto every shard", () => {
  const printed = gate(["--print-budget", "pr"], { OC_INTEG_TEST_TIMEOUT_MS: "111" });
  assert.equal(printed.status, 0, printed.stderr);
  assert.match(printed.stdout, /shard=pr-1 file_timeout_ms=180000 /);
  assert.match(printed.stdout, /shard=pr-5 file_timeout_ms=3000000 /);
  assert.match(printed.stdout, /shard=pr-8 file_timeout_ms=900000 /);
  assert.doesNotMatch(printed.stdout, /file_timeout_ms=111/);
});

test("a conflicting override on one shard is red", () => {
  const printed = gate(["--print-budget", "pr-5"], { OC_TEST_MUTEX_TIMEOUT: "3600" });
  assert.notEqual(printed.status, 0);
  assert.match(printed.stderr, /冲突/);
});
