import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkIncidentLedgerSuperset,
  loadPreviousBaseline,
  loadPreviousTombstones,
  parseImportedTrailerTips,
  type LedgerBaseline,
  type LedgerIncident,
  type Tombstone,
} from "../check-incident-ledger-superset.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/incident-ledger");
const PHASE_B = "INC-20260827-PHASE-B-DEFER-VANISH";

function loadIds(name: string): string[] {
  return (JSON.parse(readFileSync(path.join(fixtures, name), "utf8")) as { ids: string[] }).ids;
}

function baseline(): LedgerBaseline {
  return JSON.parse(
    readFileSync(path.join(root, "e2e/session-display/incident-ledger-baseline.json"), "utf8"),
  ) as LedgerBaseline;
}

function asIncidents(ids: string[]): LedgerIncident[] {
  const frozen = baseline().incidents;
  return ids.map((id) => ({
    id,
    rootFixCommit: frozen[id]?.rootFixCommit ?? "0002df13",
    coverageCommits: frozen[id]?.coverageCommits ?? [],
  }));
}

const trailerTips = parseImportedTrailerTips(
  readFileSync(path.join(root, "scripts/check-v5-incident-regressions.ts"), "utf8"),
);

describe("incident ledger superset", () => {
  test("current tree is a superset of the dual-branch baseline", () => {
    const result = checkIncidentLedgerSuperset({ root });
    assert.equal(result.ok, true, result.ok ? "" : result.errors.join("\n"));
  });

  test("replay: 4a03d9200 has PHASE-B, 24d43a6cf dropped it without tombstone → FAIL", () => {
    const parent = loadIds("parent-4a03d9200.ids.json");
    const child = loadIds("child-24d43a6cf.ids.json");
    assert.ok(parent.includes(PHASE_B));
    assert.ok(!child.includes(PHASE_B));
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      baseline: baseline(),
      mergedIncidents: asIncidents(child),
      tombstones: [],
      trailerTips,
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => err.includes(PHASE_B)), result.ok ? "" : result.errors.join("\n"));
  });

  test("union of both sides passes", () => {
    const selfhost = (JSON.parse(
      readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
    ) as { incidents: LedgerIncident[] }).incidents;
    const auroraIds = loadIds("aurora-tip.ids.json");
    const byId = new Map(selfhost.map((item) => [item.id, item]));
    for (const id of auroraIds) {
      if (!byId.has(id)) byId.set(id, { id, rootFixCommit: baseline().incidents[id]?.rootFixCommit ?? "deadbeef" });
    }
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      baseline: baseline(),
      mergedIncidents: [...byId.values()],
      tombstones: [],
      trailerTips,
    });
    assert.equal(result.ok, true, result.ok ? "" : result.errors.join("\n"));
  });

  test("selecting aurora-only ids (missing selfhost PHASE-B) fails", () => {
    const auroraIds = loadIds("aurora-tip.ids.json");
    assert.ok(!auroraIds.includes(PHASE_B));
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      baseline: baseline(),
      mergedIncidents: asIncidents(auroraIds),
      tombstones: [],
      trailerTips,
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => err.includes(PHASE_B)));
  });

  test("B7: fake approver human without Tombstone-Approval trailer is red", () => {
    const selfhost = (JSON.parse(
      readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
    ) as { incidents: LedgerIncident[] }).incidents.filter((item) => item.id !== PHASE_B);
    const stone: Tombstone = {
      id: PHASE_B,
      removedAt: "2026-08-27",
      removedInCommit: "24d43a6cf",
      reason: "fence proofPending baseline; replay fixture",
      approver: "human",
      codeStillInTree: "0002df137",
      approval: { trailer: "looks-approved", commit: "notasha" },
    };
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      previousBaseline: null,
      baseline: baseline(),
      mergedIncidents: selfhost,
      tombstones: [stone],
      trailerTips,
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => /approval|40-hex|Tombstone-Approval/.test(err)));
  });

  test("B7: fake approver, mismatched trailer, and fictional deletion SHA are red", () => {
    const selfhost = (JSON.parse(
      readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
    ) as { incidents: LedgerIncident[] }).incidents.filter((item) => item.id !== PHASE_B);
    const stone: Tombstone = {
      id: PHASE_B,
      removedAt: "2026-08-27",
      removedInCommit: "a".repeat(40),
      reason: "fence proofPending baseline; replay fixture",
      approver: "fake-approver",
      codeStillInTree: "0002df137",
      approval: {
        trailer: `Tombstone-Approval: ${PHASE_B} claimed-boss`,
        commit: "b".repeat(40),
      },
    };
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      previousBaseline: null,
      baseline: baseline(),
      mergedIncidents: selfhost,
      tombstones: [stone],
      trailerTips,
    });
    assert.equal(result.ok, false);
    const blob = result.ok ? "" : result.errors.join("\n");
    assert.ok(/trusted human|dual DAG|trailer approver/.test(blob), blob);
  });

  test("B7: trusted approver with real dual-DAG SHAs may tombstone under skipGit", () => {
    const selfhost = (JSON.parse(
      readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
    ) as { incidents: LedgerIncident[] }).incidents.filter((item) => item.id !== PHASE_B);
    const stone: Tombstone = {
      id: PHASE_B,
      removedAt: "2026-08-27",
      removedInCommit: "24d43a6cf3a83609a598a1798fe90076fff29a5e",
      reason: "fence proofPending baseline; replay fixture",
      approver: "dream-star-end",
      codeStillInTree: "0002df137deb056dfc501146aa621dcfb912bf0e",
      approval: {
        trailer: `Tombstone-Approval: ${PHASE_B} dream-star-end`,
        commit: "0002df137deb056dfc501146aa621dcfb912bf0e",
      },
    };
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      previousBaseline: null,
      baseline: baseline(),
      mergedIncidents: selfhost,
      tombstones: [stone],
      trailerTips,
    });
    assert.equal(result.ok, true, result.ok ? "" : result.errors.join("\n"));
  });

  test("B7: rewriting an existing tombstone in place is red", () => {
    const selfhost = (JSON.parse(
      readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
    ) as { incidents: LedgerIncident[] }).incidents.filter((item) => item.id !== PHASE_B);
    const original: Tombstone = {
      id: PHASE_B,
      removedAt: "2026-08-27",
      removedInCommit: "24d43a6cf3a83609a598a1798fe90076fff29a5e",
      reason: "original reason",
      approver: "dream-star-end",
      codeStillInTree: "0002df137deb056dfc501146aa621dcfb912bf0e",
      approval: {
        trailer: `Tombstone-Approval: ${PHASE_B} dream-star-end`,
        commit: "0002df137deb056dfc501146aa621dcfb912bf0e",
      },
    };
    const rewritten: Tombstone = { ...original, reason: "rewritten in place" };
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      previousBaseline: null,
      baseline: baseline(),
      mergedIncidents: selfhost,
      previousTombstones: [original],
      tombstones: [rewritten],
      trailerTips,
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => err.includes("rewritten in place")), result.ok ? "" : result.errors.join("\n"));
  });

  test("B6: wrong sha256 pin is red even when previous freeze exists", () => {
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      previousBaseline: baseline(),
      pin: "0".repeat(64),
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => /sha256/.test(err) && /pin/.test(err)), result.ok ? "" : result.errors.join("\n"));
  });

  test("B6: shrinking baseline together with the ledger is still red", () => {
    const full = baseline();
    const shrunk = {
      ...full,
      incidentIds: full.incidentIds.filter((id) => id !== PHASE_B),
      historicallyPresentIds: [],
    };
    delete shrunk.incidents[PHASE_B];
    const merged = (JSON.parse(
      readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
    ) as { incidents: LedgerIncident[] }).incidents.filter((item) => item.id !== PHASE_B);
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      previousBaseline: full,
      baseline: shrunk,
      mergedIncidents: merged,
      tombstones: [],
      trailerTips,
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => err.includes("shrank") && err.includes(PHASE_B)));
  });

  test("B7: deleting a previous tombstone is red", () => {
    const stone: Tombstone = {
      id: PHASE_B,
      removedAt: "2026-08-27",
      removedInCommit: "24d43a6cf3a83609a598a1798fe90076fff29a5e",
      reason: "x",
      approver: "dream-star-end",
      codeStillInTree: "0002df137deb056dfc501146aa621dcfb912bf0e",
      approval: {
        trailer: `Tombstone-Approval: ${PHASE_B} dream-star-end`,
        commit: "0002df137deb056dfc501146aa621dcfb912bf0e",
      },
    };
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      previousBaseline: null,
      baseline: baseline(),
      mergedIncidents: (JSON.parse(
        readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
      ) as { incidents: LedgerIncident[] }).incidents,
      previousTombstones: [stone],
      tombstones: [],
      trailerTips,
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => err.includes("tombstones shrank")));
  });

  test("dropping a trailer tip fails", () => {
    const selfhost = (JSON.parse(
      readFileSync(path.join(root, "e2e/session-display/incidents.json"), "utf8"),
    ) as { incidents: LedgerIncident[] }).incidents;
    const frozen = baseline();
    const droppedTip = frozen.importedTrailerHistoryTips.at(-1);
    assert.ok(droppedTip);
    const result = checkIncidentLedgerSuperset({
      root,
      skipGit: true,
      baseline: frozen,
      mergedIncidents: selfhost,
      tombstones: [],
      trailerTips: trailerTips.filter((tip) => tip !== droppedTip),
    });
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.errors.some((err) => err.includes("TRAILER") || err.includes("trailer") || err.includes("missing baseline tips")));
  });

  test("loadPreviousBaseline and loadPreviousTombstones default to origin/feat/v5-aurora-rewrite and skip self-comparison at HEAD", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "oc-ledger-base-ref-"));
    const prevEnv = process.env.INCIDENT_LEDGER_BASE_REF;
    try {
      Reflect.deleteProperty(process.env, "INCIDENT_LEDGER_BASE_REF");
      const runGit = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
          cwd: dir,
          encoding: "utf8",
          env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        }).trim();
      const put = (rel: string, data: unknown) => {
        const abs = path.join(dir, rel);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, JSON.stringify(data));
      };
      runGit("init", "-q", "-b", "feat/v5-aurora-rewrite");
      put("e2e/session-display/incident-ledger-baseline.json", { schema: 1, incidentIds: ["INC-20260909-AURORA"], incidents: {}, importedTrailerHistoryTips: [], historicallyPresentIds: [] });
      put("e2e/session-display/incident-tombstones.json", { schema: 1, tombstones: [{ id: "INC-20260909-STONE" }] });
      runGit("add", ".");
      runGit("commit", "-qm", "aurora base");
      const auroraSha = runGit("rev-parse", "HEAD");
      runGit("update-ref", "refs/remotes/origin/feat/v5-aurora-rewrite", auroraSha);

      put("e2e/session-display/incident-ledger-baseline.json", { schema: 1, incidentIds: ["INC-20260909-HEAD-PARENT"], incidents: {}, importedTrailerHistoryTips: [], historicallyPresentIds: [] });
      put("e2e/session-display/incident-tombstones.json", { schema: 1, tombstones: [{ id: "INC-20260909-PARENT-STONE" }] });
      runGit("add", ".");
      runGit("commit", "-qm", "parent commit");

      put("e2e/session-display/incident-ledger-baseline.json", { schema: 1, incidentIds: ["INC-20260909-HEAD-SELF"], incidents: {}, importedTrailerHistoryTips: [], historicallyPresentIds: [] });
      put("e2e/session-display/incident-tombstones.json", { schema: 1, tombstones: [{ id: "INC-20260909-SELF-STONE" }] });
      runGit("add", ".");
      runGit("commit", "-qm", "head commit");
      const headSha = runGit("rev-parse", "HEAD");

      // Branch ahead of origin/feat/v5-aurora-rewrite -> uses origin/feat/v5-aurora-rewrite
      assert.deepEqual(loadPreviousBaseline(dir)?.incidentIds, ["INC-20260909-AURORA"]);
      assert.deepEqual(loadPreviousTombstones(dir).map((t) => t.id), ["INC-20260909-STONE"]);

      // Trunk where origin/feat/v5-aurora-rewrite === HEAD -> skips self-comparison and falls back to HEAD~1
      runGit("update-ref", "refs/remotes/origin/feat/v5-aurora-rewrite", headSha);
      assert.deepEqual(loadPreviousBaseline(dir)?.incidentIds, ["INC-20260909-HEAD-PARENT"]);
      assert.deepEqual(loadPreviousTombstones(dir).map((t) => t.id), ["INC-20260909-PARENT-STONE"]);

      // Explicit INCIDENT_LEDGER_BASE_REF is honored directly even when equal to HEAD
      process.env.INCIDENT_LEDGER_BASE_REF = headSha;
      assert.deepEqual(loadPreviousBaseline(dir)?.incidentIds, ["INC-20260909-HEAD-SELF"]);
      assert.deepEqual(loadPreviousTombstones(dir).map((t) => t.id), ["INC-20260909-SELF-STONE"]);
    } finally {
      if (prevEnv === undefined) Reflect.deleteProperty(process.env, "INCIDENT_LEDGER_BASE_REF");
      else process.env.INCIDENT_LEDGER_BASE_REF = prevEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// OCV5-188: executes the unmodified candidate CLI against metadata fixtures.
// No marker is installed here: this does NOT claim historical trailer coverage,
// nor execution of the synthetic proof artifact. Full repository gate is separate.
const severityCheckerPath = path.join(root, "scripts/check-v5-incident-regressions.ts");
const severityCheckerBytes = readFileSync(severityCheckerPath);
const severityCheckerHash = createHash("sha256").update(severityCheckerBytes).digest("hex");
const severityLoader = createRequire(import.meta.url).resolve("tsx");
const severityCatalog = [
  "P0 accepted", "P1 accepted", "P2 accepted", "P3 rejected", "lowercase rejected",
  "empty rejected", "numeric rejected", "missing rejected", "padded rejected",
  "regressions required", "proof declaration required", "artifact required",
  "assertion required", "runner required", "lineage required", "pending ceiling preserved",
] as const;

type SeverityFixture = {
  dir: string;
  manifest: { schema: number; scope: string; fixedLiveMatrix: object[]; incidents: any[] };
  unanchored: string;
  write: (rel: string, data: string) => void;
};
function makeSeverityFixture(): SeverityFixture {
  const dir = mkdtempSync(path.join(tmpdir(), "oc-incident-severity-"));
  const write = (rel: string, data: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), data);
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Incident Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: dir, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  try {
    write("README.md", "isolated metadata admission fixture\n");
    git("init", "-q"); git("add", "."); git("commit", "-qm", "chore: fixture baseline");
    const unanchored = git("rev-parse", "HEAD").slice(0, 8);
    write("scripts/check-v5-incident-regressions.ts", severityCheckerBytes.toString("utf8"));
    write("scripts/lib/lineage.ts", readFileSync(path.join(root, "scripts/lib/lineage.ts"), "utf8"));
    write("package.json", JSON.stringify({ type: "module", fixture: "scripts/__tests__/p2Fixture.test.ts" }));
    write("scripts/__tests__/p2Fixture.test.ts", "// P2_UNIT_ASSERTION\n");
    write("scripts/p2-proof-fixture.ts", "// P2_PROOF_ASSERTION\n");
    write(".github/workflows/v5-ci.yml", "# test:v5:ops\n");
    write("scripts/deploy-v5.sh", "# p2-proof-fixture.ts\n");
    write("e2e/session-display/run.sh", 'MATRIX=(gpt-5.6-luna deepseek-v4-flash)\nOC_E2E_REQUIRE_DIRECT_TIMELINE=1\nOC_E2E_EMAIL="v5-evals@claudeai.chat"\nexport CI=1\n');
    mkdirSync(path.join(dir, "e2e/session-display/tests"), { recursive: true });
    git("add", "."); git("commit", "-qm", "test: fixture proof metadata");
    const rootFixCommit = git("rev-parse", "HEAD").slice(0, 8);
    const manifest = {
      schema: 2, scope: "metadata fixture; not a live deployment proof",
      fixedLiveMatrix: [{ engine: "codex", model: "gpt-5.6-luna" }, { engine: "ccb", model: "deepseek-v4-flash" }],
      incidents: [{ id: "INC-20260909-P2-GATE-SCHEMA", occurredAt: "2026-09-09", severity: "P2",
        symptom: "synthetic metadata admission", rootFixCommit,
        regressions: [
          { layer: "unit", path: "scripts/__tests__/p2Fixture.test.ts", assertion: "P2_UNIT_ASSERTION" },
          { layer: "deploy-gate", path: "scripts/p2-proof-fixture.ts", assertion: "P2_PROOF_ASSERTION" },
        ],
      }],
    };
    return { dir, write, manifest, unanchored };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
function runSeverityCli(f: SeverityFixture, args: string[] = [], extraEnv: Record<string, string> = {}) {
  f.write("e2e/session-display/incidents.json", JSON.stringify(f.manifest));
  const result = spawnSync(process.execPath, ["--import", severityLoader, path.join(f.dir, "scripts/check-v5-incident-regressions.ts"), ...args], {
    cwd: f.dir, encoding: "utf8", timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: f.dir, LANG: "C.UTF-8", TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extraEnv },
  });
  return { exit: result.status, signal: result.signal, error: result.error?.message ?? null,
    stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("incident CLI batches repeated commits without lending a different incident its proof", (t) => {
  const f = makeSeverityFixture();
  t.after(() => rmSync(f.dir, { recursive: true, force: true }));
  const trace = path.join(f.dir, "git-trace.jsonl");
  const item = f.manifest.incidents[0];
  item.coverageCommits = Array(32).fill(f.unanchored);
  const ok = runSeverityCli(f, [], { GIT_TRACE2_EVENT: trace });
  assert.equal(ok.exit, 0, JSON.stringify(ok));
  const calls = readFileSync(trace, "utf8").trim().split("\n").map(s => JSON.parse(s))
    .filter(x => x.event === "start").map(x => x.argv.slice(1) as string[]);
  // Count actual Git commands (not a wall-clock threshold). Fixture has no trailer marker.
  const probes = calls.filter(a => ["cat-file", "show", "rev-list", "merge-base"].includes(a[0]));
  assert.ok(probes.length > 0 && probes.length <= 4, "Git lineage probes: " + probes.length);
  t.diagnostic("Git lineage probes: " + probes.length);
  f.manifest.incidents.push({ ...item, id: "INC-20260909-UNRELATED", rootFixCommit: f.unanchored, coverageCommits: [] });
  const bad = runSeverityCli(f);
  assert.notEqual(bad.exit, 0);
  assert.match(bad.stderr, /INC-20260909-UNRELATED.*没有动过任何一条登记的证据/);
});

describe("incident severity CLI admission", () => {
  for (const name of severityCatalog) {
    test(name, () => {
      let f: SeverityFixture | undefined;
      let phase = "fixture";
      let before: ReturnType<typeof runSeverityCli> | undefined;
      let actual: ReturnType<typeof runSeverityCli> | undefined;
      let failure: string | null = null;
      let expected: { exit: string; reason: string } = { exit: "0", reason: "PASS" };
      try {
        f = makeSeverityFixture();
        // Every negative begins with the same real valid P2 fixture, not a
        // disconnected mock validator. P0/P1 positives also verify no regression.
        const item = f.manifest.incidents[0];
        if (name === "P0 accepted") item.severity = "P0";
        if (name === "P1 accepted") item.severity = "P1";
        phase = "positive precondition";
        before = runSeverityCli(f);
        assert.equal(before.error, null, JSON.stringify(before));
        assert.equal(before.signal, null, JSON.stringify(before));
        assert.equal(before.exit, 0, JSON.stringify(before));
        assert.match(before.stdout, /\[incident-regressions\] PASS:/);
        if (name.endsWith("accepted")) { actual = before; return; }
        phase = "mutation";
        let reason: RegExp;
        switch (name) {
          case "P3 rejected": item.severity = "P3"; reason = /severity must be P0\/P1\/P2/; break;
          case "lowercase rejected": item.severity = "p2"; reason = /severity must be P0\/P1\/P2/; break;
          case "empty rejected": item.severity = ""; reason = /severity must be P0\/P1\/P2/; break;
          case "numeric rejected": item.severity = 2; reason = /severity must be P0\/P1\/P2/; break;
          case "missing rejected": delete item.severity; reason = /severity must be P0\/P1\/P2/; break;
          case "padded rejected": item.severity = " P2 "; reason = /severity must be P0\/P1\/P2/; break;
          case "regressions required": item.regressions = []; reason = /no automated regression/; break;
          case "proof declaration required": item.regressions.pop(); reason = /必须写 proofPending/; break;
          case "artifact required": rmSync(path.join(f.dir, "scripts/p2-proof-fixture.ts")); reason = /missing scripts\/p2-proof-fixture/; break;
          case "assertion required": item.regressions[1].assertion = "ABSENT_ASSERTION"; reason = /找不到 assertion 锚点/; break;
          case "runner required": f.write("scripts/deploy-v5.sh", "# no proof call\n"); reason = /未调用 scripts\/p2-proof-fixture/; break;
          case "lineage required": item.rootFixCommit = f.unanchored; reason = /没有动过任何一条登记的证据/; break;
          case "pending ceiling preserved":
            item.regressions.pop();
            item.proofPending = { reason: "isolated valid unit-only record", since: "2026-09-09" };
            f.manifest.incidents = Array.from({ length: 20 }, (_, i) => ({ ...item, id: `INC-20260909-P2-PENDING-${String(i).padStart(2, "0")}` }));
            reason = /proofPending 事故 20 条 > 基线 19/; break;
          default: throw new Error(`unexpected catalog member: ${name}`);
        }
        expected = { exit: "nonzero", reason: reason.source };
        phase = "mutated CLI";
        actual = runSeverityCli(f);
        assert.equal(actual.error, null, JSON.stringify(actual));
        assert.equal(actual.signal, null, JSON.stringify(actual));
        assert.ok(typeof actual.exit === "number" && actual.exit !== 0, JSON.stringify(actual));
        assert.match(actual.stderr, reason);
        assert.doesNotMatch(actual.stdout, /\[incident-regressions\] PASS:/);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        if (f) rmSync(f.dir, { recursive: true, force: true });
        console.log(JSON.stringify({ contractId: `incident-severity:${name}`, catalogCount: severityCatalog.length,
          phase, sourceHash: severityCheckerHash, expected,
          precondition: before ? { exit: before.exit, signal: before.signal, error: before.error, pass: before.stdout.includes("[incident-regressions] PASS:") } : null,
          actual: actual ?? before ?? { notRun: true }, failure,
          cleanup: { directoryRemoved: f ? !existsSync(f.dir) : true },
          boundary: "real checker CLI/Git/metadata; synthetic proof not executed; no historical marker" }));
      }
    });
  }
});

// OCV5-376: --edition=selfhost replaces the proofPending count with an explicit, shrink-only list.
describe("incident selfhost edition", () => {
  const debt = (f: SeverityFixture, incidents: Record<string, string>) =>
    f.write("e2e/session-display/selfhost-proof-debt.json", JSON.stringify({ schema: 1, incidents }));
  const fixtureGit = (f: SeverityFixture, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Incident Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: f.dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: f.dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
  // The base branch's list (committed) vs the working list: ids may only leave it.
  const withBaseList = (f: SeverityFixture, base: Record<string, string>) => {
    debt(f, base);
    fixtureGit(f, "add", ".");
    fixtureGit(f, "commit", "-qm", "base list");
    return fixtureGit(f, "rev-parse", "HEAD");
  };
  test("a list id the base branch does not have fails even when the count stays the same", () => {
    const f = makeSeverityFixture();
    try {
      f.manifest.incidents[0].regressions.pop();
      const second = { ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-SECOND" };
      f.manifest.incidents.push(second);
      const base = withBaseList(f, { "INC-20260909-P2-GATE-SCHEMA": "old debt", "INC-20260909-P2-GATE-OTHER": "retired" });
      debt(f, { "INC-20260909-P2-GATE-SCHEMA": "old debt", "INC-20260909-P2-GATE-SECOND": "swapped in" });
      const r = runSeverityCli(f, ["--edition=selfhost"], { INCIDENT_LEDGER_BASE_REF: base });
      assert.ok(typeof r.exit === "number" && r.exit !== 0, JSON.stringify(r));
      assert.match(r.stderr, /INC-20260909-P2-GATE-SECOND 不在 .* 的清单里/);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
  test("removing an id the base branch had passes", () => {
    const f = makeSeverityFixture();
    try {
      f.manifest.incidents[0].regressions.pop();
      const base = withBaseList(f, { "INC-20260909-P2-GATE-SCHEMA": "old debt", "INC-20260909-P2-GATE-OTHER": "fixed since" });
      debt(f, { "INC-20260909-P2-GATE-SCHEMA": "old debt" });
      const r = runSeverityCli(f, ["--edition=selfhost"], { INCIDENT_LEDGER_BASE_REF: base });
      assert.equal(r.exit, 0, JSON.stringify(r));
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
  test("selfhost debt check skips self-comparison when origin/feat/v5-aurora-rewrite === HEAD and checks HEAD~1", () => {
    const f = makeSeverityFixture();
    try {
      f.manifest.incidents[0].regressions.pop();
      const second = { ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-SECOND" };
      f.manifest.incidents.push(second);
      withBaseList(f, { "INC-20260909-P2-GATE-SCHEMA": "old debt" });
      const headSha = withBaseList(f, {
        "INC-20260909-P2-GATE-SCHEMA": "old debt",
        "INC-20260909-P2-GATE-SECOND": "added in HEAD",
      });
      fixtureGit(f, "update-ref", "refs/remotes/origin/feat/v5-aurora-rewrite", headSha);
      const r = runSeverityCli(f, ["--edition=selfhost"]);
      assert.ok(typeof r.exit === "number" && r.exit !== 0, JSON.stringify(r));
      assert.match(r.stderr, /INC-20260909-P2-GATE-SECOND 不在 HEAD~1 的清单里/);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
  // OCV5-432: the incident's proof is a script only the selfhost release runs.
  const selfhostProof = (f: SeverityFixture, called: boolean) => {
    f.write("scripts/selfhost-proof-fixture.mjs", "// SELFHOST_PROOF_ASSERTION\n");
    f.write("scripts/deploy-v5-selfhost.sh", called ? 'node "$SCRIPT_DIR/selfhost-proof-fixture.mjs"\n' : "# no proof call\n");
    f.manifest.incidents[0].regressions[1] = { layer: "deploy-gate", path: "scripts/selfhost-proof-fixture.mjs", assertion: "SELFHOST_PROOF_ASSERTION" };
  };
  // Metadata reachability only: the actual proof is executed by release-gates CI.
  const shellGateProof = (f: SeverityFixture, body: string, sourced: boolean, outside: boolean) => {
    const gate = "scripts/ocv5-763-shell-fixture.sh";
    f.write(gate, "#!/usr/bin/env bash\n# UNIQUE_SHELL_GATE_ASSERTION\n");
    f.write("scripts/deploy-v5-selfhost.sh", sourced
      ? 'MASTER_RELEASE_LIB="$SCRIPT_DIR/v5-selfhost-master-release-lib.sh"\nsource "$MASTER_RELEASE_LIB"\n'
      : "# library deliberately not sourced\n");
    f.write("scripts/v5-selfhost-master-release-lib.sh", outside
      ? `outside_gate() {\n${body}\n}\nbuild_master_release() {\n  :\n}\n`
      : `build_master_release() {\n${body}\n}\n`);
    f.manifest.incidents[0].regressions[1] = { layer: "deploy-gate", path: gate, assertion: "UNIQUE_SHELL_GATE_ASSERTION" };
    debt(f, {});
  };
  const cases: Array<{ name: string; arrange: (f: SeverityFixture) => string[]; pass: boolean; reason: RegExp }> = [
    {
      name: "a listed unit-only incident passes",
      arrange: (f) => {
        f.manifest.incidents[0].regressions.pop();
        debt(f, { "INC-20260909-P2-GATE-SCHEMA": "selfhost release does not run the proof" });
        return ["--edition=selfhost"];
      },
      pass: true,
      reason: /selfhost proof debt 1\//,
    },
    {
      name: "an unlisted unit-only incident without proofPending fails",
      arrange: (f) => {
        f.manifest.incidents[0].regressions.pop();
        debt(f, {});
        return ["--edition=selfhost"];
      },
      pass: false,
      reason: /必须写 proofPending/,
    },
    {
      name: "a new unit-only incident with proofPending passes within the selfhost baseline",
      arrange: (f) => {
        f.manifest.incidents[0].regressions.pop();
        f.manifest.incidents[0].proofPending = { reason: "selfhost cannot run its proof", since: "2026-10-11" };
        debt(f, {});
        return ["--edition=selfhost"];
      },
      pass: true,
      reason: /proofPending 1\/4/,
    },
    {
      name: "new proofPending incidents up to the selfhost baseline pass",
      arrange: (f) => {
        f.manifest.incidents[0].regressions.pop();
        f.manifest.incidents[0].proofPending = { reason: "selfhost cannot run its proof", since: "2026-10-11" };
        f.manifest.incidents.push({ ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-SECOND" });
        f.manifest.incidents.push({ ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-THIRD" });
        f.manifest.incidents.push({ ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-FOURTH" });
        debt(f, {});
        return ["--edition=selfhost"];
      },
      pass: true,
      reason: /proofPending 4\/4/,
    },
    {
      name: "one more new proofPending incident than the selfhost baseline fails",
      arrange: (f) => {
        f.manifest.incidents[0].regressions.pop();
        f.manifest.incidents[0].proofPending = { reason: "selfhost cannot run its proof", since: "2026-10-11" };
        f.manifest.incidents.push({ ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-SECOND" });
        f.manifest.incidents.push({ ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-THIRD" });
        f.manifest.incidents.push({ ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-FOURTH" });
        f.manifest.incidents.push({ ...f.manifest.incidents[0], id: "INC-20260909-P2-GATE-FIFTH" });
        debt(f, {});
        return ["--edition=selfhost"];
      },
      pass: false,
      reason: /个人版 proofPending 事故 5 条 > 基线 4/,
    },
    {
      name: "a listed incident that has proof must leave the list",
      arrange: (f) => {
        debt(f, { "INC-20260909-P2-GATE-SCHEMA": "stale" });
        return ["--edition=selfhost"];
      },
      pass: false,
      reason: /从清单删掉/,
    },
    {
      name: "a list entry without a reason fails",
      arrange: (f) => {
        f.manifest.incidents[0].regressions.pop();
        debt(f, { "INC-20260909-P2-GATE-SCHEMA": " " });
        return ["--edition=selfhost"];
      },
      pass: false,
      reason: /缺原因/,
    },
    {
      name: "OCV5-432: a proof the selfhost release script calls is wired in the selfhost edition",
      arrange: (f) => {
        selfhostProof(f, true);
        debt(f, {});
        return ["--edition=selfhost"];
      },
      pass: true,
      reason: /\[incident-regressions\] PASS:/,
    },
    {
      name: "OCV5-432: a deploy-gate script neither release calls is refused in the selfhost edition",
      arrange: (f) => {
        selfhostProof(f, false);
        debt(f, {});
        return ["--edition=selfhost"];
      },
      pass: false,
      reason: /deploy-v5\.sh 与 deploy-v5-selfhost\.sh 都未调用 scripts\/selfhost-proof-fixture\.mjs/,
    },
    {
      name: "OCV5-432: the commercial edition does not accept the selfhost release script",
      arrange: (f) => {
        selfhostProof(f, true);
        return [];
      },
      pass: false,
      reason: /deploy-v5\.sh 未调用 scripts\/selfhost-proof-fixture\.mjs/,
    },
    {
      name: "an unknown edition is refused",
      arrange: () => ["--edition=personal"],
      pass: false,
      reason: /--edition 只能是 selfhost/,
    },
  ];
  for (const c of [
    { name: "OCV5-763 shell gate: real sourced build command", body: "  if ! ( cd \"$staging\" && TMPDIR=\"$MASTER_GATE_TMPDIR\" bash scripts/ocv5-763-shell-fixture.sh ); then\n    return 1\n  fi", sourced: true, outside: false, edition: "selfhost", pass: true },
    { name: "OCV5-763 shell gate: comment is not a run", body: "# bash scripts/ocv5-763-shell-fixture.sh", sourced: true, outside: false, edition: "selfhost", pass: false },
    { name: "OCV5-763 shell gate: quoted text is not a run", body: "printf '%s\\n' 'bash scripts/ocv5-763-shell-fixture.sh'", sourced: true, outside: false, edition: "selfhost", pass: false },
    { name: "OCV5-763 shell gate: heredoc is not a run", body: "cat <<'DATA'\nbash scripts/ocv5-763-shell-fixture.sh\nDATA", sourced: true, outside: false, edition: "selfhost", pass: false },
    { name: "OCV5-763 shell gate: unsourced library is rejected", body: "  if ! ( cd \"$staging\" && TMPDIR=\"$MASTER_GATE_TMPDIR\" bash scripts/ocv5-763-shell-fixture.sh ); then\n    return 1\n  fi", sourced: false, outside: false, edition: "selfhost", pass: false },
    { name: "OCV5-763 shell gate: another function is not build_master_release", body: "  if ! ( cd \"$staging\" && TMPDIR=\"$MASTER_GATE_TMPDIR\" bash scripts/ocv5-763-shell-fixture.sh ); then\n    return 1\n  fi", sourced: true, outside: true, edition: "selfhost", pass: false },
    { name: "OCV5-763 shell gate: commercial cannot borrow a selfhost gate", body: "  if ! ( cd \"$staging\" && TMPDIR=\"$MASTER_GATE_TMPDIR\" bash scripts/ocv5-763-shell-fixture.sh ); then\n    return 1\n  fi", sourced: true, outside: false, edition: "commercial", pass: false },
  ]) cases.push({
    name: c.name,
    arrange: (f) => {
      shellGateProof(f, c.body, c.sourced, c.outside);
      return c.edition === "selfhost" ? ["--edition=selfhost"] : [];
    },
    pass: c.pass,
    reason: c.pass ? /\[incident-regressions\] PASS:/ : /未调用 scripts\/ocv5-763-shell-fixture\.sh/,
  });
  for (const c of cases) {
    test(c.name, () => {
      const f = makeSeverityFixture();
      try {
        const args = c.arrange(f);
        const r = runSeverityCli(f, args);
        assert.equal(r.error, null, JSON.stringify(r));
        if (c.pass) {
          assert.equal(r.exit, 0, JSON.stringify(r));
          assert.match(r.stdout, c.reason);
        } else {
          assert.ok(typeof r.exit === "number" && r.exit !== 0, JSON.stringify(r));
          assert.match(r.stderr, c.reason);
          assert.doesNotMatch(r.stdout, /\[incident-regressions\] PASS:/);
        }
      } finally {
        rmSync(f.dir, { recursive: true, force: true });
      }
    });
  }
});
