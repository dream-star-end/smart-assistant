import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { MERGE_STRATEGY_REMINDER, type PreflightReport } from "../oc-sync-preflight.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const V5_CI_YML = join(ROOT, ".github/workflows/v5-ci.yml");
const RECEIPTS_YML = join(ROOT, ".github/workflows/v5-commercial-gate-receipts.yml");
const SAME_TREE_SH = join(ROOT, ".github/scripts/ci-same-tree-evidence.sh");
const PATHS_FILTER_SH = join(ROOT, ".github/scripts/ci-commercial-paths-filter.sh");
const E2E_SELECTORS_TS = join(ROOT, "scripts/check-v5-e2e-selectors.ts");
const SYNC_PREFLIGHT_TS = join(ROOT, "scripts/oc-sync-preflight.ts");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function writeRel(base: string, rel: string, content: string): void {
  const full = join(base, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("1. v5-commercial-gate-receipts.yml installs ripgrep and builds mcp-memory before running policy gates", () => {
  const wf = parseYaml(readFileSync(RECEIPTS_YML, "utf8")) as {
    jobs: {
      gates: {
        permissions: Record<string, string>;
        steps: Array<{ id?: string; name?: string; run?: string }>;
      };
    };
  };
  assert.deepEqual(wf.jobs.gates.permissions, { contents: "read" });
  const steps = wf.jobs.gates.steps;
  const firstGateIdx = steps.findIndex((s) => (s.id ?? "").startsWith("gate_"));
  assert.ok(firstGateIdx > 0, "gates job must contain gate_* steps");

  const rgIdx = steps.findIndex((s) => (s.run ?? "").includes("ripgrep"));
  const mcpBuildIdx = steps.findIndex((s) => (s.run ?? "").includes("build-oc-memory-mcp.sh"));
  assert.ok(rgIdx >= 0 && rgIdx < firstGateIdx, "ripgrep must be installed before any gate_* step runs");
  assert.ok(mcpBuildIdx >= 0 && mcpBuildIdx < firstGateIdx, "mcp-memory bundle must build before gate_* steps");

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.["sync:preflight"], "tsx scripts/oc-sync-preflight.ts");
});

test("2. v5-ci.yml ci-queue-sentinel waits for changes so first-wave suite required checks claim runners first", () => {
  const wf = parseYaml(readFileSync(V5_CI_YML, "utf8")) as {
    jobs: Record<string, { needs?: string[] | string; if?: string; steps?: Array<{ run?: string }> }>;
  };
  const needsOf = (k: string): string[] => {
    const raw = wf.jobs[k]?.needs;
    return Array.isArray(raw) ? raw : raw ? [raw] : [];
  };

  const sentinelNeeds = needsOf("ci-queue-sentinel");
  assert.deepEqual(sentinelNeeds, ["same-tree", "changes"]);
  assert.match(wf.jobs["ci-queue-sentinel"]?.if ?? "", /\balways\(\)\s*&&\s*!cancelled\(\)/);

  const sleepRun = wf.jobs["ci-queue-sentinel"]?.steps?.map((s) => s.run ?? "").join("\n") ?? "";
  const sleepMatch = /\bsleep\s+(\d+)\b/.exec(sleepRun);
  assert.ok(sleepMatch && Number(sleepMatch[1]) >= 20, `expected sentinel sleep >= 20s, got: ${sleepRun}`);

  for (const firstWave of ["suite", "v5-ops", "commercial-unit"]) {
    assert.ok(!needsOf(firstWave).includes("ci-queue-sentinel"), `${firstWave} must NOT wait on ci-queue-sentinel`);
  }
  for (const secondWave of ["web-react-browser", "node-agent-go", "integ-budget", "commercial-integ"]) {
    assert.ok(needsOf(secondWave).includes("ci-queue-sentinel"), `${secondWave} MUST wait on ci-queue-sentinel`);
  }
});

test("3. ci-same-tree-evidence.sh supports Squash Merge PR heads and verified rerun --failed attempts while staying fail-closed", (t) => {
  const SHA = "a".repeat(40);
  const P_BASE = "b".repeat(40);
  const P_SQUASH = "c".repeat(40);
  const P_OPEN = "d".repeat(40);
  const TREE = "1".repeat(40);
  const OTHER = "2".repeat(40);

  const runSameTree = (
    responses: Record<string, unknown>,
    artifact: { tree: string; coverage: string; run_id: string; run_attempt: string },
  ): { status: number | null; skipOutput: string; stdout: string } => {
    const dir = mkdtempSync(join(tmpdir(), "oc-same-tree-perf-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(dir, "responses.json"), JSON.stringify(responses), "utf8");
    writeFileSync(join(dir, "artifact.json"), JSON.stringify(artifact), "utf8");
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == run && "$2" == download ]]; then
  dest=""; name=""
  shift 3
  while [[ $# -gt 0 ]]; do case "$1" in -D) dest="$2"; shift 2;; -n) name="$2"; shift 2;; *) shift;; esac; done
  [[ "$name" == ci-tested-tree ]] || exit 1
  mkdir -p "$dest"
  jq -r '.tree' '${dir}/artifact.json' > "$dest/tree"
  jq -r '.coverage' '${dir}/artifact.json' > "$dest/coverage"
  jq -r '.run_id' '${dir}/artifact.json' > "$dest/run_id"
  jq -r '.run_attempt' '${dir}/artifact.json' > "$dest/run_attempt"
  exit 0
fi
[[ "$1" == api ]] || exit 1
shift
url=""; jqexpr=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paginate) shift ;;
    --jq) jqexpr="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
body="$(jq -c --arg u "$url" '.[$u] // empty' '${dir}/responses.json')"
[[ -n "$body" ]] || exit 1
if [[ -n "$jqexpr" ]]; then jq -r "$jqexpr" <<<"$body"; else printf '%s\\n' "$body"; fi
`,
      "utf8",
    );
    chmodSync(join(bin, "gh"), 0o755);
    const out = join(dir, "gh-out");
    writeFileSync(out, "", "utf8");
    const res = spawnSync("bash", [SAME_TREE_SH, SHA], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, GH_REPO: "o/r", GITHUB_OUTPUT: out },
    });
    return { status: res.status, skipOutput: readFileSync(out, "utf8"), stdout: res.stdout };
  };

  // Case A + B combined: Squash merge (only P_BASE in .parents[], merged PR head P_SQUASH via /pulls, plus open PR ignored)
  // AND gh run rerun --failed (run_attempt=2, artifact run_attempt=1, runs/55/jobs all green including tested-tree)
  const squashAndRerun = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_BASE }] },
      [`repos/o/r/git/commits/${P_BASE}`]: { tree: { sha: OTHER } },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/commits/${SHA}/pulls`]: [
        { number: 1489, state: "open", merged_at: null, merge_commit_sha: "f".repeat(40), head: { sha: P_OPEN } },
        { number: 1486, state: "closed", merged_at: "2026-12-08T02:50:42Z", merge_commit_sha: SHA, head: { sha: P_SQUASH } },
      ],
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 55, run_attempt: 2 }],
      },
      "repos/o/r/branches/feat%2Fv5-aurora-rewrite/protection/required_status_checks": {
        contexts: ["typecheck", "storage", "gateway", "web-react"],
      },
      "repos/o/r/actions/runs/55/jobs?per_page=100": {
        jobs: [
          { name: "same-tree-evidence", status: "completed", conclusion: "skipped", run_attempt: 1 },
          { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "typecheck", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "storage", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "web-react", status: "completed", conclusion: "success", run_attempt: 2 },
          { name: "gateway", status: "completed", conclusion: "success", run_attempt: 1 },
        ],
      },
    },
    { tree: TREE, coverage: "full", run_id: "55", run_attempt: "1" },
  );
  assert.equal(squashAndRerun.status, 0);
  assert.equal(squashAndRerun.skipOutput, "skip=true\n", squashAndRerun.stdout);

  // Negative 0: Missing required context (storage/typecheck) on rerun --failed -> MUST reject!
  const rerunMissingRequired = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_BASE }] },
      [`repos/o/r/git/commits/${P_BASE}`]: { tree: { sha: OTHER } },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/commits/${SHA}/pulls`]: [
        { number: 1486, state: "closed", merged_at: "2026-12-08T02:50:42Z", merge_commit_sha: SHA, head: { sha: P_SQUASH } },
      ],
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 60, run_attempt: 2 }],
      },
      "repos/o/r/branches/feat%2Fv5-aurora-rewrite/protection/required_status_checks": {
        contexts: ["typecheck", "storage", "gateway", "web-react"],
      },
      "repos/o/r/actions/runs/60/jobs?per_page=100": {
        jobs: [
          { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "web-react", status: "completed", conclusion: "success", run_attempt: 2 },
          { name: "gateway", status: "completed", conclusion: "success", run_attempt: 1 },
        ],
      },
    },
    { tree: TREE, coverage: "full", run_id: "60", run_attempt: "1" },
  );
  assert.equal(rerunMissingRequired.skipOutput, "skip=false\n", "missing required check (typecheck/storage) must reject");

  // Negative 0a: Required job skipped on rerun --failed -> MUST reject!
  const rerunWithSkippedRequired = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_BASE }] },
      [`repos/o/r/git/commits/${P_BASE}`]: { tree: { sha: OTHER } },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/commits/${SHA}/pulls`]: [
        { number: 1486, state: "closed", merged_at: "2026-12-08T02:50:42Z", merge_commit_sha: SHA, head: { sha: P_SQUASH } },
      ],
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 58, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/58/jobs?per_page=100": {
        jobs: [
          { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "web-react", status: "completed", conclusion: "success", run_attempt: 2 },
          { name: "gateway", status: "completed", conclusion: "skipped", run_attempt: 1 },
        ],
      },
    },
    { tree: TREE, coverage: "full", run_id: "58", run_attempt: "1" },
  );
  assert.equal(rerunWithSkippedRequired.skipOutput, "skip=false\n", "skipped required job must reject");

  // Negative 0b: tested-tree missing run_attempt or re-ran on attempt 2 -> MUST reject!
  const missingTestedTreeAttempt = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 59, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/59/jobs?per_page=100": {
        jobs: [
          { name: "tested-tree", status: "completed", conclusion: "success" },
          { name: "web-react", status: "completed", conclusion: "success", run_attempt: 2 },
        ],
      },
    },
    { tree: TREE, coverage: "full", run_id: "59", run_attempt: "1" },
  );
  assert.equal(missingTestedTreeAttempt.skipOutput, "skip=false\n", "tested-tree without run_attempt must reject");

  // Negative 1: Squash merge PR had coverage=filtered -> MUST reject
  const squashFiltered = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_BASE }] },
      [`repos/o/r/git/commits/${P_BASE}`]: { tree: { sha: OTHER } },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/commits/${SHA}/pulls`]: [
        { number: 1488, state: "closed", merged_at: "2026-12-08T02:50:42Z", merge_commit_sha: SHA, head: { sha: P_SQUASH } },
      ],
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 56, run_attempt: 1 }],
      },
    },
    { tree: TREE, coverage: "filtered", run_id: "56", run_attempt: "1" },
  );
  assert.equal(squashFiltered.skipOutput, "skip=false\n");

  // Negative 2: Forged art_attempt > attempt (3 > 2) -> MUST reject
  const futureAttempt = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 57, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/57/jobs?per_page=100": {
        jobs: [{ name: "tested-tree", status: "completed", conclusion: "success" }],
      },
    },
    { tree: TREE, coverage: "full", run_id: "57", run_attempt: "3" },
  );
  assert.equal(futureAttempt.skipOutput, "skip=false\n");
});

test("4. ci-commercial-paths-filter.sh scopes incident ledger/waivers and oc-sync-preflight.ts to incidents=true only", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "oc-paths-perf-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init", "-b", "main");
  writeRel(repo, "e2e/session-display/incident-waivers.json", '{"schema":1,"waivers":[]}\n');
  writeRel(repo, "e2e/session-display/incidents.json", '{"schema":1,"incidents":[]}\n');
  writeRel(repo, "e2e/session-display/tests/01-smoke.spec.ts", "export const x = 1\n");
  writeRel(repo, "scripts/check-v5-incident-regressions.ts", "export const y = 1\n");
  writeRel(repo, "scripts/oc-sync-preflight.ts", "export const z = 1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");

  const evalTouch = (rel: string, content: string): Record<string, boolean> => {
    git(repo, "checkout", "-B", "pr", baseSha);
    writeRel(repo, rel, content);
    git(repo, "add", "-A");
    git(repo, "commit", "-m", `touch ${rel}`);
    const headSha = git(repo, "rev-parse", "HEAD");
    const res = spawnSync("bash", [PATHS_FILTER_SH], {
      cwd: repo,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", EVENT: "pull_request", PR_BASE_SHA: baseSha, PR_HEAD_SHA: headSha },
    });
    assert.equal(res.status, 0, res.stderr);
    return Object.fromEntries(
      res.stdout
        .trim()
        .split("\n")
        .map((line) => {
          const [k, v] = line.split("=");
          return [k, v === "true"];
        }),
    );
  };

  for (const incidentOnlyFile of [
    "e2e/session-display/incident-waivers.json",
    "e2e/session-display/incidents.json",
    "scripts/check-v5-incident-regressions.ts",
    "scripts/oc-sync-preflight.ts",
  ]) {
    const out = evalTouch(incidentOnlyFile, "// updated\n");
    assert.equal(out.incidents, true, `${incidentOnlyFile} must trigger incidents=true`);
    for (const heavy of ["gateway", "storage", "web_react", "protocol", "channels", "commercial_integ", "node_agent_go", "browser"]) {
      assert.equal(out[heavy], false, `${incidentOnlyFile} must NOT trigger ${heavy}`);
    }
  }

  // Other e2e/* specs still trigger web_react + incidents + browser
  const specOut = evalTouch("e2e/session-display/tests/01-smoke.spec.ts", "export const x = 2\n");
  assert.equal(specOut.web_react, true);
  assert.equal(specOut.browser, true);
  assert.equal(specOut.incidents, true);
});

test("5. check-v5-e2e-selectors.ts validates v5-e2e-journey-canary.mjs testids and fails closed on drift", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oc-journey-sel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeRel(
    dir,
    "scripts/v5-e2e-journey-canary.mjs",
    `
    // retired comment: data-testid="retired-in-comment-only"
    await page.getByTestId("composer-goal-draft-chip").waitFor();
    await page.getByTestId("composer-goal-card-toggle").click();
    `,
  );
  writeRel(
    dir,
    "scripts/lib/journey-browser.mjs",
    `const el = document.querySelector('[data-testid="composer-shell"]');`,
  );
  writeRel(
    dir,
    "packages/web-react/src/Composer.tsx",
    `export const C = () => <div data-testid="composer-shell"><span data-testid="composer-goal-draft-chip" /><button data-testid="composer-goal-card-toggle" /></div>;\n`,
  );

  const okRes = spawnSync("npx", ["--no-install", "tsx", E2E_SELECTORS_TS, "--root", dir], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.match(okRes.stdout, /PASS: 3 个 e2e 选择器/);

  // Remove composer-goal-card-toggle from web-react component -> must fail immediately
  writeRel(
    dir,
    "packages/web-react/src/Composer.tsx",
    `export const C = () => <div data-testid="composer-shell"><span data-testid="composer-goal-draft-chip" /></div>;\n`,
  );
  const badRes = spawnSync("npx", ["--no-install", "tsx", E2E_SELECTORS_TS, "--root", dir], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /composer-goal-card-toggle/);
  assert.match(badRes.stderr, /scripts\/v5-e2e-journey-canary\.mjs/);
});

test("6. oc-sync-preflight.ts aggregates all topology/migration/incident/gate/T2 findings under --keep-going", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "oc-sync-preflight-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init", "-b", "feat/v5-aurora-rewrite");

  writeRel(repo, "shared.txt", "line-base\n");
  writeRel(repo, "scripts/migration-legacy-freeze.json", JSON.stringify({ frozenVersions: ["0001_init"] }));
  writeRel(
    repo,
    "scripts/check-v5-incident-regressions.ts",
    `const IMPORTED_TRAILER_HISTORY_TIPS = [\n  "${"0".repeat(40)}",\n] as const;\n`,
  );
  writeRel(repo, "e2e/session-display/incidents.json", JSON.stringify({ incidents: [] }));
  writeRel(repo, "e2e/session-display/incident-waivers.json", JSON.stringify({ schema: 1, waivers: [] }));
  writeRel(repo, "scripts/check-migration-order.ts", "process.exit(0);\n");
  writeRel(repo, "scripts/check-ci-parity.ts", 'console.error("parity drift"); process.exit(1);\n');
  writeRel(repo, "scripts/check-v5-e2e-selectors.ts", "process.exit(0);\n");
  writeRel(repo, "scripts/check-v5-tutorials.ts", "process.exit(0);\n");
  writeRel(repo, "scripts/check-integ-tiers.ts", "process.exit(0);\n");
  writeRel(repo, "scripts/check-v5-queued-consumer.ts", 'console.error("slow should skip"); process.exit(1);\n');
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");

  // Commercial branch advances with conflicting edit
  writeRel(repo, "shared.txt", "commercial-edit\n");
  git(repo, "add", "shared.txt");
  git(repo, "commit", "-m", "feat(commercial): diverge");

  // Selfhost branch introduces: conflict + 4-digit migration + destructive 14-digit DDL + egress + web-react + unfenced fix(v5) + merge-commit incident lineage
  git(repo, "checkout", "-b", "side-branch", baseSha);
  writeRel(repo, "packages/web-react/src/View.tsx", "export const V = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "feat(web-react): view");
  const sideSha = git(repo, "rev-parse", "HEAD");

  git(repo, "checkout", "-b", "feat/v5-selfhost", baseSha);
  writeRel(repo, "shared.txt", "selfhost-edit\n");
  writeRel(repo, "packages/commercial/src/db/migrations/0366_legacy_bad.sql", "SELECT 1;\n");
  writeRel(
    repo,
    "packages/commercial/src/db/migrations/20261208120000_drop_old.sql",
    "ALTER TABLE users DROP COLUMN legacy_token;\n",
  );
  writeRel(repo, "packages/commercial/src/egress/proxy.ts", "export const e = 1;\n");
  writeRel(repo, "packages/gateway/src/runner.ts", "export const r = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "fix(v5): unfenced gateway fix without incident trailer");

  git(repo, "merge", "--no-ff", sideSha, "-m", "Merge side-branch");
  const mergeSha8 = git(repo, "rev-parse", "HEAD").slice(0, 8);
  writeRel(
    repo,
    "e2e/session-display/incidents.json",
    JSON.stringify({
      incidents: [
        {
          id: "INC-20261208-MERGE-LINEAGE",
          rootFixCommit: mergeSha8,
          regressions: [{ path: "packages/gateway/src/runner.test.ts" }],
        },
      ],
    }),
  );
  git(repo, "add", "e2e/session-display/incidents.json");
  git(repo, "commit", "-m", "test(incidents): register bad merge commit lineage");

  git(repo, "checkout", "feat/v5-aurora-rewrite");

  const res = spawnSync(
    "npx",
    ["--no-install", "tsx", SYNC_PREFLIGHT_TS, "--root", repo, "--from", "feat/v5-selfhost", "--to", "HEAD", "--skip-slow", "--json"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(res.status, 1, res.stderr);
  const report = JSON.parse(res.stdout) as PreflightReport;
  assert.equal(report.ok, false);
  assert.equal(report.mergeStrategyReminder, MERGE_STRATEGY_REMINDER);
  assert.deepEqual(report.conflictFiles, ["shared.txt"]);

  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId["git-topology"]?.status, "fail");
  assert.equal(byId["migration-order-and-format"]?.status, "fail");
  assert.match((byId["migration-order-and-format"]?.details ?? []).join("\n"), /0366_legacy_bad\.sql/);

  assert.equal(byId["incident-trailers-and-lineage"]?.status, "fail");
  const incDetails = (byId["incident-trailers-and-lineage"]?.details ?? []).join("\n");
  assert.match(incDetails, /INC-20261208-MERGE-LINEAGE.*merge commit/);
  assert.match(incDetails, /unfenced gateway fix without incident trailer/);

  // Proves --keep-going did NOT stop early: gates and T2 assessment still executed!
  assert.equal(byId["gate:check:ci-parity"]?.status, "fail");
  assert.equal(byId["gate:check:v5:e2e-selectors"]?.status, "pass");
  assert.equal(byId["gate:queued-consumer"]?.status, "skipped");

  assert.ok(report.t2.touchedCategories.includes("migrations"));
  assert.ok(report.t2.touchedCategories.includes("egress"));
  assert.deepEqual(report.t2.destructiveDdlFiles, ["packages/commercial/src/db/migrations/20261208120000_drop_old.sql"]);
  assert.deepEqual(report.t2.recommendedDeployFlags, ["--with-dist", "--egress"]);
  assert.equal(report.t2.requiresManualMigrationDualLock, true);
  assert.equal(report.t2.requiresCrossFamilyT2Audit, true);
});

test("7. oc-sync-preflight.ts evaluates clean merges on the frozen merged tree, fails closed on missing gate scripts, and marks --skip-slow as PARTIAL", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "oc-sync-preflight-merged-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init", "-b", "feat/v5-aurora-rewrite");

  writeRel(repo, "scripts/migration-legacy-freeze.json", JSON.stringify({ frozenVersions: [] }));
  writeRel(repo, "scripts/check-v5-incident-regressions.ts", `const IMPORTED_TRAILER_HISTORY_TIPS = [] as const;\n`);
  writeRel(repo, "e2e/session-display/incidents.json", JSON.stringify({ incidents: [] }));
  writeRel(repo, "e2e/session-display/incident-waivers.json", JSON.stringify({ schema: 1, waivers: [] }));
  writeRel(repo, "scripts/check-migration-order.ts", "process.exit(0);\n");
  // Gate checks for a file that ONLY exists on feat/v5-selfhost (proves execution runs on the frozen merged tree!)
  writeRel(
    repo,
    "scripts/check-ci-parity.ts",
    'import { existsSync } from "node:fs"; if (!existsSync("only-in-selfhost.txt")) { console.error("not on merged tree"); process.exit(1); }\n',
  );
  writeRel(repo, "scripts/check-v5-e2e-selectors.ts", "process.exit(0);\n");
  writeRel(repo, "scripts/check-v5-tutorials.ts", "process.exit(0);\n");
  writeRel(repo, "scripts/check-integ-tiers.ts", "process.exit(0);\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");

  git(repo, "checkout", "-b", "feat/v5-selfhost", baseSha);
  writeRel(repo, "only-in-selfhost.txt", "incoming\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "feat(v5): add incoming file");

  git(repo, "checkout", "feat/v5-aurora-rewrite");
  const partialRes = spawnSync(
    "npx",
    ["--no-install", "tsx", SYNC_PREFLIGHT_TS, "--root", repo, "--from", "feat/v5-selfhost", "--to", "HEAD", "--skip-slow"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(partialRes.status, 0, partialRes.stderr + partialRes.stdout);
  assert.match(partialRes.stdout, /Result: PARTIAL/, "skipping slow gates must report PARTIAL, never READY");
  assert.doesNotMatch(partialRes.stdout, /Result: READY/);

  // Removing a required gate script must fail closed (never skipped!)
  rmSync(join(repo, "scripts/check-integ-tiers.ts"));
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "chore: remove required gate script");
  const missingGateRes = spawnSync(
    "npx",
    ["--no-install", "tsx", SYNC_PREFLIGHT_TS, "--root", repo, "--from", "feat/v5-selfhost", "--to", "HEAD", "--skip-slow", "--json"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(missingGateRes.status, 1, "missing required gate script must fail closed");
  const missingReport = JSON.parse(missingGateRes.stdout) as PreflightReport;
  assert.equal(missingReport.ok, false);
  const integCheck = missingReport.checks.find((c) => c.id === "gate:lint:integ-tiers");
  assert.equal(integCheck?.status, "fail");
});
