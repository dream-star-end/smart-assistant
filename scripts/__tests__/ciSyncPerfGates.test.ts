import assert from "node:assert/strict";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const V5_CI_YML = join(ROOT, ".github/workflows/v5-ci.yml");
const RECEIPTS_YML = join(ROOT, ".github/workflows/v5-commercial-gate-receipts.yml");
const SAME_TREE_SH = join(ROOT, ".github/scripts/ci-same-tree-evidence.sh");
const PATHS_FILTER_SH = join(ROOT, ".github/scripts/ci-commercial-paths-filter.sh");
const E2E_SELECTORS_TS = join(ROOT, "scripts/check-v5-e2e-selectors.ts");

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
});

test("parallel master proofs provision the PostgreSQL lock budget only inside their CI service", () => {
  const { jobs, env } = parseYaml(readFileSync(RECEIPTS_YML, "utf8")) as {
    env?: Record<string, string>;
    jobs: Record<string, {
      permissions: Record<string, string>;
      services: { postgres: { env: Record<string, string> } };
      steps: Array<{ id?: string; run?: string }>;
    }>;
  };
  const job = jobs["gates-master-db"];
  assert.equal(job.services.postgres.env.POSTGRES_INITDB_ARGS, "--set=max_locks_per_transaction=256");
  assert.equal(env?.POSTGRES_INITDB_ARGS, undefined);
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.ok(job.steps.some(step => step.id === "gate_master_incident_proofs" &&
    step.run?.includes("scripts/check-v5-master-incident-proofs.ts")));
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
  assert.deepEqual(sentinelNeeds, ["same-tree", "changes", "integ-budget"]);
  assert.match(wf.jobs["ci-queue-sentinel"]?.if ?? "", /\balways\(\)\s*&&\s*!cancelled\(\)/);

  const sleepRun = wf.jobs["ci-queue-sentinel"]?.steps?.map((s) => s.run ?? "").join("\n") ?? "";
  const sleepMatch = /\bsleep\s+(\d+)\b/.exec(sleepRun);
  assert.ok(sleepMatch && Number(sleepMatch[1]) >= 20, `expected sentinel sleep >= 20s, got: ${sleepRun}`);

  for (const firstWave of ["suite", "web-react-parts", "web-react", "gateway-parts", "v5-ops-parts", "v5-ops", "commercial-unit"]) {
    assert.ok(!needsOf(firstWave).includes("ci-queue-sentinel"), `${firstWave} must NOT wait on ci-queue-sentinel`);
  }
  // The metadata reader is independent of the sentinel. Real service jobs
  // still require both successful results, not merely completion.
  assert.deepEqual(needsOf("integ-budget"), ["same-tree", "changes"]);
  assert.deepEqual(needsOf("commercial-integ"), ["same-tree", "changes", "ci-queue-sentinel", "integ-budget"]);
  const budget = wf.jobs["integ-budget"]!;
  assert.ok(!("services" in budget));
  const scripts = budget.steps!.map(s => s.run).filter(Boolean);
  assert.equal(scripts.length, 2);
  assert.equal(scripts[1], "node --experimental-strip-types .github/scripts/integ-shard-budget.ts check-workflow .github/workflows/v5-ci.yml .github/integ-tiers");
  for (const secondWave of ["protocol", "client-core", "channels", "web-react-browser", "node-agent-go", "commercial-integ"]) {
    assert.ok(needsOf(secondWave).includes("ci-queue-sentinel"), `${secondWave} MUST wait on ci-queue-sentinel`);
  }
});

test("CI queue: metadata waits outside the initial burst without becoming a success prerequisite", () => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const gate = jobs["ci-queue-sentinel"];
  assert.deepEqual(jobs["tested-tree"].needs, ["changes", "integ-budget"]);
  assert.equal(jobs["tested-tree"].if, "${{ always() && !cancelled() && github.event_name == 'pull_request' }}");
  assert.ok(gate.if.replace(/\s+/g, " ").startsWith("${{ always() && !cancelled() && !(needs.same-tree.result == 'success' && needs.same-tree.outputs.skip == 'true') && "));
  for (const key of ["suite", "web-react-parts", "gateway-parts", "v5-ops-parts", "commercial-unit"]) {
    for (const meta of ["tested-tree", "ci-queue-sentinel", "integ-budget"]) {
      assert.ok(!jobs[key].needs.includes(meta), key + " must not wait for " + meta);
    }
  }
  const budget = jobs["integ-budget"];
  assert.equal(budget.steps[0].id, "wave");
  assert.equal(budget.outputs.started_s, "${{ steps.wave.outputs.started_s }}");
  const step = gate.steps[0];
  assert.deepEqual(step.env, {
    BUDGET_RESULT: "${{ needs.integ-budget.result }}",
    STARTED_S: "${{ needs.integ-budget.outputs.started_s }}",
  });
  const dir = mkdtempSync(join(tmpdir(), "queue-gate-"));
  try {
    const output = join(dir, "output");
    const fakeClock = "date() { printf '%s\\n' 1800000000; }\n";
    const dispatch = jobs.changes.steps.at(-1);
    assert.equal(dispatch.id, "dispatch");
    assert.equal(jobs.changes.outputs.wave_s, "${{ steps.dispatch.outputs.wave_s }}");
    execFileSync("bash", ["-euo", "pipefail", "-c", fakeClock + dispatch.run],
      { env: { ...process.env, GITHUB_OUTPUT: output } });
    assert.equal(readFileSync(output, "utf8"), "wave_s=1800000000\n");
    assert.deepEqual(budget.steps[0].env, {
      EVENT: "${{ github.event_name }}", DISPATCH_S: "${{ needs.changes.outputs.wave_s }}",
    });
    assert.equal(budget.outputs.parallel, "${{ steps.wave.outputs.parallel }}");
    assert.equal(jobs["commercial-integ"].strategy["max-parallel"],
      "${{ fromJSON(needs.integ-budget.outputs.parallel == '4' && '4' || '7') }}");
    const wave = (dispatchTime: string, expected: number, event = "pull_request") => {
      writeFileSync(output, "");
      execFileSync("bash", ["-euo", "pipefail", "-c", fakeClock + budget.steps[0].run],
        { env: { ...process.env, GITHUB_OUTPUT: output, DISPATCH_S: dispatchTime, EVENT: event } });
      assert.equal(readFileSync(output, "utf8"), "started_s=1800000000\nparallel=" + expected + "\n");
    };
    for (const value of ["", "1+1", "1800000001", "1799999941", "1799996399"]) wave(value, 7);
    for (const value of ["1799999940", "1799996400"]) wave(value, 4);
    for (const event of ["push", "workflow_dispatch", ""]) wave("1799999940", 7, event);
    const wait = (started: string, result = "success") => execFileSync("bash",
      ["-euo", "pipefail", "-c", fakeClock + 'sleep() { echo "$1"; }\n' + step.run],
      { encoding: "utf8", env: { ...process.env, STARTED_S: started, BUDGET_RESULT: result } }).trim();
    for (const status of ["failure", "skipped", "cancelled", ""]) assert.equal(wait("1799999970", status), "20");
    for (const time of ["", "0", "1+1", "1800000001", "1799999399", "1800000000", "1799999999"]) {
      assert.equal(wait(time), "20", time);
    }
    assert.equal(wait("1799999992"), "13");
    assert.equal(wait("1799999980"), "1");
    assert.equal(wait("1799999979"), "");
    assert.equal(wait("1799999800"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a push proof queues behind its merged PR; no runner sleep or cancelled PR", () => {
  const workflow = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const { changes, "same-tree": proof } = workflow.jobs;
  assert.equal(workflow.concurrency.group, "v5-ci-${{ github.event.pull_request.number || github.ref }}");
  assert.equal(changes.needs, undefined, "changes must not depend on its consumer");
  assert.equal(changes.outputs.preview_pr, "${{ steps.preview.outputs.preview_pr }}");
  assert.equal(changes.outputs.preview_run, "${{ steps.preview.outputs.preview_run }}");
  const plan = changes.steps.find((s: { id?: string }) => s.id === "preview");
  assert.equal(plan.if, "github.event_name == 'push'");
  assert.equal(plan.run, "bash .github/scripts/ci-same-tree-evidence.sh '${{ github.sha }}' --queue");
  assert.equal(changes.outputs.skip, undefined);
  assert.deepEqual(proof.needs, ["changes"]);
  assert.equal(proof.if, "${{ github.event_name == 'push' && needs.changes.result == 'success' }}");
  assert.deepEqual(proof.concurrency, {
    group: "v5-ci-${{ needs.changes.outputs.preview_pr || format('proof-{0}', github.run_id) }}",
    "cancel-in-progress": false,
  });
  assert.equal(proof.outputs.skip, "${{ steps.decide.outputs.skip }}");
  const decision = proof.steps.find((s: { id?: string }) => s.id === "decide");
  assert.equal(decision.env.CI_QUEUED_RUN, "${{ needs.changes.outputs.preview_run }}");
  assert.equal(decision.run, "bash .github/scripts/ci-same-tree-evidence.sh '${{ github.sha }}'");
  assert.doesNotMatch(readFileSync(SAME_TREE_SH, "utf8"), /\bsleep\s|\bgh run watch\b/);
});

test("changes uses the complete commit graph; integration jobs keep full installs and their budgets", () => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const steps = jobs.changes.steps;
  const checkout = steps.find((s: { uses?: string }) => s.uses === "actions/checkout@v4");
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["sparse-checkout"], ".github/scripts");
  assert.equal(steps.find((s: { id?: string }) => s.id === "filter").run, "bash .github/scripts/ci-commercial-paths-filter.sh");
  const job = jobs["commercial-integ"];
  const matrix = job.strategy.matrix.include;
  assert.equal(matrix.length, 7);
  assert.deepEqual(matrix.map((r: { shard: string }) => r.shard).sort(),
    ["pr-1", "pr-2", "pr-3", "pr-4", "pr-5", "pr-8", "pr-9"]);
  assert.equal(job.strategy["fail-fast"], false);
  const install = job.steps.find((s: { name: string }) => s.name === "Install dependencies").run;
  assert.match(install, /pr-2\|pr-9\)[\s\S]*'npm ci --prefer-offline'/);
  assert.match(install, /\*\) npm ci ;;/);
  assert.doesNotMatch(install, /--omit|--ignore-scripts|--workspace(?:s)?\b/);
});

test("protocol and client-core install only their locked workspaces, never trim the test commands", () => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const cache = ["package-lock.json", "package.json", "packages/protocol/package.json",
    "packages/kernel/package.json", "packages/client-core/package.json"];
  for (const [job, workspaces, run] of [
    ["protocol", ["packages/protocol", "packages/kernel"], "npm run test:protocol && npm run test:kernel"],
    ["client-core", ["packages/client-core"], "npm run test:client-core"],
  ] as const) {
    const steps = jobs[job].steps;
    assert.deepEqual(steps.map((s: {name: string}) => s.name),
      ["Checkout", "Setup Node", "Install dependencies", "Run " + job]);
    const setup = steps[1];
    assert.equal(setup.uses, "actions/setup-node@v4");
    assert.equal(setup.with.cache, "npm");
    assert.deepEqual(setup.with["cache-dependency-path"].trim().split("\n"), cache);
    for (const pkg of workspaces) assert.ok(manifest.workspaces.includes(pkg));
    const install = steps[2];
    assert.equal(install.if, undefined);
    assert.equal(install["continue-on-error"], undefined);
    const expected = ["ci", "--prefer-offline", "--include-workspace-root",
      ...workspaces.flatMap(w => ["--workspace", w])];
    assert.equal(install.run, ["npm", ...expected].join(" "));
    assert.equal(steps[3].run, run);
    assert.equal(steps[3].if, undefined);
  }
  // These jobs exercise code beyond their apparent workspace boundary.
  assert.equal(jobs.channels.steps[2].run, "npm ci");
  const suite = jobs.suite.steps.find((s: {name: string}) => s.name === "Install dependencies");
  assert.match(suite.run, /run-parallel\.sh 'npm ci --prefer-offline' /);
});

test("required jobs: real parallel installer waits for both sides and cannot hide either failure", (t) => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const step = (job: string, name: string): string =>
    jobs[job].steps.find((item: { name: string }) => item.name === name).run;
  const gateway = step("gateway-parts", "Run gateway");
  assert.ok(gateway.indexOf("cp -a") >= 0 && gateway.indexOf("cp -a") < gateway.indexOf("npm ci"));
  assert.ok(!jobs["gateway-parts"].steps.some((item: { name: string; run?: string }) =>
    item.name !== "Run gateway" && item.run?.includes("npm ci")));
  assert.match(gateway, /cd "\$runtime_tree"\s+bash .*run-parallel\.sh .*npm ci .*ripgrep/);
  for (const job of ["suite", "web-react-parts"]) {
    assert.match(step(job, "Install dependencies"), /run-parallel\.sh .*npm ci .*ripgrep/);
  }
  const install = step("commercial-unit", "Install dependencies");
  const unitSteps = jobs["commercial-unit"].steps;
  const start = unitSteps[0];
  assert.equal(start.id, "unit_apt");
  assert.match(unitSteps[1].uses, /^actions\/checkout@/);
  assert.match(unitSteps[2].uses, /^actions\/setup-node@/);
  assert.equal(unitSteps[3].run, install);
  assert.equal(unitSteps[3].env.UNIT_APT_DIR, "${{ steps.unit_apt.outputs.state }}");
  assert.equal(unitSteps[4].name, "Verify isolated proof runtimes");
  for (const s of [start, unitSteps[3], unitSteps[4]]) {
    assert.equal(s.if, undefined);
    assert.equal(s["continue-on-error"], undefined);
  }
  const packages = "redis-server python3-docx python3-pil python3-fonttools python3-brotli fonts-noto-cjk pandoc libreoffice-writer libreoffice-math poppler-utils";
  assert.ok(start.run.includes("packages=(" + packages + ")"));
  assert.ok(start.run.includes("sudo apt-get update -qq || return $?"));
  assert.doesNotMatch(start.run, /allow-unauthenticated|trusted=yes|AllowInsecureRepositories/i);
  assert.ok(unitSteps[4].run.includes("dpkg-query -W " + packages));
  assert.match(unitSteps[4].run, /import docx, PIL, fontTools, brotli/);
  assert.match(install, /npm ci --prefer-offline/);
  const browser = step("web-react-browser", "Install dependencies");
  const integration = step("commercial-integ", "Install dependencies");
  assert.equal(browser, "bash .github/scripts/run-parallel.sh 'npm ci --prefer-offline' 'bash .github/scripts/install-cjk-fonts.sh'");
  const fontStep = jobs["web-react-browser"].steps.find((s: { name: string }) => s.name === "Install dependencies");
  assert.equal(fontStep.if, undefined);
  assert.equal(fontStep["continue-on-error"], undefined);
  assert.match(integration, /apt-get install -y --no-install-recommends redis-server/);
  assert.equal(jobs["commercial-integ"].steps.find((s: { name: string }) => s.name === "Install dependencies").env.SHARD,
    "${{ matrix.shard }}");
  assert.match(step("commercial-integ", "Verify isolated Redis proof runtime"), /redis-server --version\s+dpkg-query -W redis-server/);
  for (const [command, shard] of [[install, ""], [browser, ""], [integration, "pr-2"], [integration, "pr-9"]] as const) {
    const unit = command === install;
    const slow = ["slow", "unsupported", "bad-index", "slow-alt", "alt-install", "fallback-install"];
    const cases = unit ? ["none", "npm", "sudo", "install", ...slow] : ["none", "npm", "sudo"];
    if (command === browser) cases.push("font");
    for (const fail of cases) {
      const dir = mkdtempSync(join(tmpdir(), "ci-install-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      if (command === browser) {
        // Keep the real workflow and helper. Stub only the runner's package/font tools.
        for (const [name, response] of Object.entries({
          "apt-cache": "echo '  Candidate: 1:20240730+repack1-1build1'",
          "dpkg-query": 'if [[ "$*" == *Version* ]]; then echo 1:20240730+repack1-1build1; else echo installed; fi',
          "fc-match": 'if [[ "$FAIL" == font ]]; then echo DejaVu; else echo "Noto Sans CJK SC"; fi',
        })) writeFileSync(join(dir, name), "#!/bin/bash\n" + response + "\n", { mode: 0o755 });
      }
      writeFileSync(join(dir, "lsb_release"), [
        "#!/bin/bash", 'if [[ "$FAIL" == unsupported ]]; then echo unknown',
        'elif [[ "$1" == -is ]]; then echo Ubuntu; else echo noble; fi', "",
      ].join("\n"), { mode: 0o755 });
      for (const [name, other] of [["npm", "sudo"], ["sudo", "npm"]] as const) {
        const path = join(dir, name);
        writeFileSync(path, [
          "#!/bin/bash", "set -eu", 'touch "$FIXTURE/' + name + '.started"',
          'for i in {1..100}; do [[ ! -f "$FIXTURE/' + other + '.started" ]] || break; sleep .02; done',
          '[[ -f "$FIXTURE/' + other + '.started" ]] || exit 24',
          'if [[ "$0" == "$FIXTURE/sudo" ]]; then',
          '  echo "$*" >> "$FIXTURE/apt.trace"',
          '  if [[ "$BROWSER" == 1 && "$*" != *--no-download* ]]; then exit 0; fi',
          '  case "$*" in',
          '    "timeout -k 5s 45s "*) [[ "$SLOW" == 0 ]] || exit 124 ;;',
          '    "timeout -k 5s 60s "*) [[ "$FAIL" != bad-index ]] || exit 100 ;;',
          '    "timeout -k 5s 90s "*) [[ "$FAIL" != slow-alt && "$FAIL" != fallback-install ]] || exit 124 ;;',
          '    "apt-get install "*) [[ "$FAIL" != *install ]] || exit 41 ;;',
          '  esac',
          'fi',
          '[[ "$FAIL" != ' + name + ' ]] || exit 41', "",
        ].join("\n"));
        chmodSync(path, 0o755);
      }
      const env: Record<string, string> = {
        PATH: dir + ":/usr/bin:/bin", FAIL: fail, FIXTURE: dir, SHARD: shard, SLOW: slow.includes(fail) ? "1" : "0",
        RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "output"), UNIT_APT_DIR: "",
        BROWSER: command === browser ? "1" : "0", GITHUB_ACTIONS: "true",
      };
      if (unit) {
        // Run the two steps in separate shells. No checkout exists at launch.
        const launch = spawnSync("bash", ["-eo", "pipefail", "-c", start.run], {
          cwd: dir, env, encoding: "utf8", timeout: 5_000,
        });
        assert.equal(launch.status, 0, launch.stderr);
        const output = readFileSync(env.GITHUB_OUTPUT, "utf8").trim();
        assert.ok(output.startsWith("state=" + dir + "/unit-apt."));
        env.UNIT_APT_DIR = output.slice("state=".length);
      }
      const r: SpawnSyncReturns<string> = spawnSync("bash", ["-eo", "pipefail", "-c", command], {
        cwd: ROOT, encoding: "utf8", timeout: 10_000, env,
      });
      const shouldFail = fail === "npm" || fail === "sudo" || fail.endsWith("install") || fail === "font";
      assert.equal(r.status, shouldFail ? 1 : 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /rc=24/);
      if (fail === "font") assert.match(r.stdout, /group=2 seconds=\d+ rc=1\b/);
      else if (shouldFail) assert.match(r.stdout, /rc=41/);
      if (command === browser) {
        const apt = readFileSync(join(dir, "apt.trace"), "utf8").trim().split("\n");
        assert.equal(apt.length, 3);
        assert.match(apt[0], /60s apt-get .*update --error-on=any/);
        assert.match(apt[1], /45s apt-get .*--download-only fonts-noto-cjk=1:20240730\+repack1-1build1/);
        assert.match(apt[2], /--no-download fonts-noto-cjk=1:20240730\+repack1-1build1/);
      }
      if (unit) {
        const calls = readFileSync(join(dir, "apt.trace"), "utf8").trim().split("\n");
        assert.equal(calls[0], "apt-get update -qq");
        if (fail === "sudo") {
          assert.equal(calls.length, 1, "a failed primary index refresh is terminal");
          continue;
        }
        const installArgs = "apt-get install -y --no-install-recommends ";
        assert.equal(calls[1], "timeout -k 5s 45s " + installArgs + "--download-only " + packages);
        const opts = `-o Dir::Etc::sourcelist=${env.UNIT_APT_DIR}/ubuntu.list -o Dir::Etc::sourceparts=- -o Dir::State::lists=${env.UNIT_APT_DIR}/lists -o Dir::Cache::archives=${env.UNIT_APT_DIR}/archives`;
        const alternate = slow.includes(fail) && fail !== "unsupported";
        const fetches = [];
        if (alternate) {
          const source = readFileSync(join(env.UNIT_APT_DIR, "ubuntu.list"), "utf8").trim().split("\n");
          assert.deepEqual(source, ["noble", "noble-updates", "noble-security"].map(pocket =>
            `deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://${pocket.endsWith("-security") ? "security" : "archive"}.ubuntu.com/ubuntu ${pocket} main universe restricted multiverse`));
          fetches.push("timeout -k 5s 60s apt-get update --error-on=any -qq " + opts);
          if (fail !== "bad-index") fetches.push("timeout -k 5s 90s " + installArgs + "--download-only " + packages + " " + opts);
        }
        const verified = fail === "slow" || fail === "alt-install";
        assert.deepEqual(calls.slice(2), [...fetches,
          installArgs + (verified ? "--no-download " + packages + " " + opts : packages)],
        "only the completed alternate fetch may select alternate lists and archives; install once");
      }
      if (unit && fail === "none") {
        // A terminated writer releases its lock too. Only a complete success counts.
        const status = join(env.UNIT_APT_DIR, "status");
        for (const incomplete of [undefined, "0", "0\n1\n"]) {
          if (incomplete === undefined) rmSync(status);
          else writeFileSync(status, incomplete);
          const missing: SpawnSyncReturns<string> = spawnSync("bash", ["-eo", "pipefail", "-c", command], {
            cwd: ROOT, encoding: "utf8", timeout: 5_000, env,
          });
          assert.equal(missing.status, 1, missing.stdout + missing.stderr);
          assert.match(missing.stdout, /unit apt failed or incomplete/);
        }
      }
    }
  }
  for (const shard of ["pr-1", "pr-3", "pr-4", "pr-5", "pr-8"]) {
    const result = spawnSync("bash", ["-ec", 'PATH=/nonexistent; npm() { echo "npm $*"; }; sudo() { exit 42; }; ' + integration], {
      env: { SHARD: shard }, encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "npm ci");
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
    extraEnv: Record<string, string> = {},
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
  rid="$3"; dest=""; name=""
  shift 3
  while [[ $# -gt 0 ]]; do case "$1" in -D) dest="$2"; shift 2;; -n) name="$2"; shift 2;; *) shift;; esac; done
  [[ "$name" == ci-tested-tree ]] || exit 1
  expected_rid="$(jq -r '.expected_download_run_id // .run_id' '${dir}/artifact.json')"
  [[ "$rid" == "$expected_rid" ]] || exit 1
  mkdir -p "$dest"
  jq -r '.tree' '${dir}/artifact.json' > "$dest/tree"
  jq -r '.coverage' '${dir}/artifact.json' > "$dest/coverage"
  jq -r '.run_id' '${dir}/artifact.json' > "$dest/run_id"
  jq -r '.run_attempt' '${dir}/artifact.json' > "$dest/run_attempt"
  exit 0
fi
[[ "$1" == api ]] || exit 1
shift
paginate=0; url=""; jqexpr=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paginate) paginate=1; shift ;;
    --jq) jqexpr="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
if [[ "$url" == *"/protection/required_status_checks"* ]]; then
  echo "FORBIDDEN_BRANCH_PROTECTION_API: $url" >&2
  exit 99
fi
body="$(jq -c --arg u "$url" '.[$u] // empty' '${dir}/responses.json')"
[[ -n "$body" ]] || exit 1
if [[ "$paginate" == 1 ]] && jq -e 'type == "object" and has("__pages")' >/dev/null <<<"$body"; then
  # Support multi-page NDJSON simulation; optional "__failAfterPage" fails mid-pagination.
  jq -c '.__pages[]' <<<"$body"
  if jq -e '.__failAfterPage == true' >/dev/null <<<"$body"; then
    exit 1
  fi
  exit 0
fi
if [[ -n "$jqexpr" ]]; then jq -r "$jqexpr" <<<"$body"; else printf '%s\\n' "$body"; fi
`,
      "utf8",
    );
    chmodSync(join(bin, "gh"), 0o755);
    const out = join(dir, "gh-out");
    writeFileSync(out, "", "utf8");
    const res = spawnSync("bash", [SAME_TREE_SH, SHA], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        GH_REPO: "o/r",
        GITHUB_OUTPUT: out,
        ...extraEnv,
      },
    });
    assert.ok(
      !res.stderr.includes("FORBIDDEN_BRANCH_PROTECTION_API"),
      `must not call branch protection API: ${res.stderr}`,
    );
    return { status: res.status, skipOutput: readFileSync(out, "utf8"), stdout: res.stdout };
  };

  const T_START = "2026-12-08T08:39:24Z";
  const T_END = "2026-12-08T08:39:31Z";
  const defaultCoreJobs = (attempt: number, idBase = 1000) => [
    { id: idBase + 1, name: "typecheck", status: "completed", conclusion: "success", run_attempt: attempt },
    { id: idBase + 2, name: "gateway", status: "completed", conclusion: "success", run_attempt: attempt },
    { id: idBase + 3, name: "storage", status: "completed", conclusion: "success", run_attempt: attempt },
    { id: idBase + 4, name: "web-react", status: "completed", conclusion: "success", run_attempt: attempt },
    { id: idBase + 5, name: "commercial-unit (known-failures diff gate)", status: "completed", conclusion: "success", run_attempt: attempt },
    { id: idBase + 6, name: "v5-ops", status: "completed", conclusion: "success", run_attempt: attempt },
    { id: idBase + 7, name: "lint", status: "completed", conclusion: "success", run_attempt: attempt },
  ];
  const jobsPage = (jobs: Array<Record<string, unknown>>, totalCount = jobs.length, idStart = 1) => ({
    total_count: totalCount,
    jobs: jobs.map((j, idx) => (j.id !== undefined ? j : { id: idStart + idx, ...j })),
  });

  // Static drift guard: expand matrix templates from v5-ci.yml (full template expansion, not raw entry.name or substring)
  // and verify DEFAULT_REQUIRED_CHECKS has no duplicates and matches the protected 7.
  const sameTreeSrc = readFileSync(SAME_TREE_SH, "utf8");
  const wf = parseYaml(readFileSync(V5_CI_YML, "utf8")) as {
    jobs: Record<string, { name?: string; strategy?: { matrix?: { include?: Array<{ name?: string }> } } }>;
  };
  const workflowJobNames = new Set<string>();
  for (const [key, job] of Object.entries(wf.jobs)) {
    const includes = job.strategy?.matrix?.include;
    if (Array.isArray(includes) && includes.length > 0 && job.name?.includes("${{ matrix.name }}")) {
      for (const entry of includes) {
        if (entry.name) {
          workflowJobNames.add(job.name.replace(/\$\{\{\s*matrix\.name\s*\}\}/g, entry.name));
        }
      }
    } else if (job.name && !job.name.includes("${{")) {
      workflowJobNames.add(job.name);
    } else {
      workflowJobNames.add(key);
    }
  }
  const reqMatch = sameTreeSrc.match(/DEFAULT_REQUIRED_CHECKS=\$'([^']+)'/);
  assert.ok(reqMatch, "DEFAULT_REQUIRED_CHECKS must be declared in ci-same-tree-evidence.sh");
  const defaultRequired = reqMatch[1].split("\\n").map((s) => s.trim()).filter(Boolean);
  assert.equal(new Set(defaultRequired).size, defaultRequired.length, "DEFAULT_REQUIRED_CHECKS must not contain duplicates");
  assert.deepEqual(
    [...defaultRequired].sort(),
    ["commercial-unit (known-failures diff gate)", "gateway", "lint", "storage", "typecheck", "v5-ops", "web-react"],
  );
  for (const ctx of defaultRequired) {
    assert.ok(workflowJobNames.has(ctx), `default required check "${ctx}" must be an actual job in v5-ci.yml`);
  }

  // Case A + B combined: Squash merge + real GitHub Actions gh run rerun --failed across 2 paginated pages
  // (latest runs/55/jobs marks inherited tested-tree as run_attempt=2 with identical started_at/completed_at as attempts/1/jobs;
  //  zero dependency on branch protection API).
  const core55 = defaultCoreJobs(2);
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
      "repos/o/r/actions/runs/55/attempts/1/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
        { name: "web-react", status: "completed", conclusion: "failure", run_attempt: 1 },
      ]),
      "repos/o/r/actions/runs/55/jobs?per_page=100": {
        __pages: [
          jobsPage(
            [
              { id: 5501, name: "same-tree-evidence", status: "completed", conclusion: "skipped", run_attempt: 2 },
              { id: 5502, name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
              ...core55.slice(0, 3),
            ],
            9,
          ),
          jobsPage(core55.slice(3), 9),
        ],
      },
    },
    { tree: TREE, coverage: "full", run_id: "55", run_attempt: "1" },
  );
  assert.equal(squashAndRerun.status, 0);
  assert.equal(squashAndRerun.skipOutput, "skip=true\n", squashAndRerun.stdout);

  // Case C: Multi-attempt inheritance across 3 attempts (attempt=3, artifact from attempt=1) -> skip=true
  const threeAttemptInherit = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 63, run_attempt: 3 }],
      },
      "repos/o/r/actions/runs/63/attempts/1/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
      ]),
      "repos/o/r/actions/runs/63/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 3, started_at: T_START, completed_at: T_END },
        ...defaultCoreJobs(3),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "63", run_attempt: "1" },
  );
  assert.equal(threeAttemptInherit.skipOutput, "skip=true\n", threeAttemptInherit.stdout);

  // Negative 0: Missing one of the default required checks (v5-ops) on rerun --failed -> MUST reject!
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
      "repos/o/r/actions/runs/60/attempts/1/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
      ]),
      "repos/o/r/actions/runs/60/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
        ...defaultCoreJobs(2).filter((j) => j.name !== "v5-ops"),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "60", run_attempt: "1" },
  );
  assert.equal(rerunMissingRequired.skipOutput, "skip=false\n", "missing default required check (v5-ops) must reject");

  // Negative 0-same-att: attempt=2 AND artifact claims run_attempt=2, but missing required job -> MUST still verify jobs & reject!
  const sameAttemptMissingRequired = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 64, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/64/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
        ...defaultCoreJobs(2).filter((j) => j.name !== "gateway"),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "64", run_attempt: "2" },
  );
  assert.equal(
    sameAttemptMissingRequired.skipOutput,
    "skip=false\n",
    "attempt=2 with artifact run_attempt=2 must still verify required checks",
  );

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
      "repos/o/r/actions/runs/58/attempts/1/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
      ]),
      "repos/o/r/actions/runs/58/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
        ...defaultCoreJobs(2).map((j) => (j.name === "gateway" ? { ...j, conclusion: "skipped" } : j)),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "58", run_attempt: "1" },
  );
  assert.equal(rerunWithSkippedRequired.skipOutput, "skip=false\n", "skipped required job must reject");

  // Negative 0b: tested-tree actually re-ran in attempt 2 (timestamps changed) while artifact stayed attempt 1 -> MUST reject!
  const rerunTestedTreeChanged = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 59, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/59/attempts/1/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
      ]),
      "repos/o/r/actions/runs/59/jobs?per_page=100": jobsPage([
        {
          name: "tested-tree",
          status: "completed",
          conclusion: "success",
          run_attempt: 2,
          started_at: "2026-12-08T09:00:00Z",
          completed_at: "2026-12-08T09:00:07Z",
        },
        ...defaultCoreJobs(2),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "59", run_attempt: "1" },
  );
  assert.equal(rerunTestedTreeChanged.skipOutput, "skip=false\n", "re-executed tested-tree with mismatched timestamps must reject");

  // Negative 0b2: Duplicate tested-tree jobs (one matching timestamp + one newer timestamp) -> MUST reject!
  const duplicateTestedTree = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 65, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/65/attempts/1/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
      ]),
      "repos/o/r/actions/runs/65/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: "2026-12-08T09:05:00Z", completed_at: "2026-12-08T09:05:06Z" },
        ...defaultCoreJobs(2),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "65", run_attempt: "1" },
  );
  assert.equal(duplicateTestedTree.skipOutput, "skip=false\n", "duplicate tested-tree jobs must reject");

  // Negative 0c: attempts/1/jobs API missing/failed -> MUST fail-closed reject!
  const missingArtAttemptJobs = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 61, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/61/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
        ...defaultCoreJobs(2),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "61", run_attempt: "1" },
  );
  assert.equal(missingArtAttemptJobs.skipOutput, "skip=false\n", "missing attempts/1/jobs must fail-closed");

  // Negative 0d: explicitly empty CI_REQUIRED_CHECKS -> MUST fail-closed reject!
  const emptyRequiredEnv = runSameTree(
    {
      [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
      [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
      [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id: 62, run_attempt: 2 }],
      },
      "repos/o/r/actions/runs/62/attempts/1/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
      ]),
      "repos/o/r/actions/runs/62/jobs?per_page=100": jobsPage([
        { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
        ...defaultCoreJobs(2),
      ]),
    },
    { tree: TREE, coverage: "full", run_id: "62", run_attempt: "1" },
    { CI_REQUIRED_CHECKS: "" },
  );
  assert.equal(emptyRequiredEnv.skipOutput, "skip=false\n", "empty CI_REQUIRED_CHECKS must fail-closed");

  // Negative 0e: Malformed/truncated pagination (page 2 has jobs: null, total_count mismatch, or later page error) -> MUST reject!
  for (const [id, pagePayload, label] of [
    [
      66,
      {
        __pages: [
          jobsPage([{ name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END }, ...defaultCoreJobs(2)], 8),
          { total_count: 8, jobs: null },
        ],
      },
      "page 2 jobs=null",
    ],
    [
      67,
      {
        __pages: [
          jobsPage([{ name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END }, ...defaultCoreJobs(2)], 9),
        ],
      },
      "truncated pagination total_count mismatch",
    ],
    [
      68,
      {
        __pages: [
          jobsPage([{ name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END }, ...defaultCoreJobs(2)], 8),
        ],
        __failAfterPage: true,
      },
      "mid-pagination API error",
    ],
    [
      69,
      {
        __pages: [
          jobsPage(
            [
              { id: 6900, name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 2, started_at: T_START, completed_at: T_END },
              ...defaultCoreJobs(2, 6900),
            ],
            9,
          ),
          // Overlapping duplicate job id=6901 makes total items == total_count (9) while hiding a missing job -> MUST reject!
          jobsPage([defaultCoreJobs(2, 6900)[0]], 9),
        ],
      },
      "overlapping duplicate job id across pages",
    ],
  ] as const) {
    const badPage = runSameTree(
      {
        [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: [{ sha: P_SQUASH }] },
        [`repos/o/r/git/commits/${P_SQUASH}`]: { tree: { sha: TREE } },
        [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${P_SQUASH}&event=pull_request&per_page=50`]: {
          workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-08T02:00:00Z", id, run_attempt: 2 }],
        },
        [`repos/o/r/actions/runs/${id}/attempts/1/jobs?per_page=100`]: jobsPage([
          { name: "tested-tree", status: "completed", conclusion: "success", run_attempt: 1, started_at: T_START, completed_at: T_END },
        ]),
        [`repos/o/r/actions/runs/${id}/jobs?per_page=100`]: pagePayload,
      },
      { tree: TREE, coverage: "full", run_id: String(id), run_attempt: "1" },
    );
    assert.equal(badPage.skipOutput, "skip=false\n", `${label} must fail-closed`);
  }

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

test("4. ci-commercial-paths-filter.sh scopes incident ledger/waivers and incident-regression gate to incidents=true only", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "oc-paths-perf-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, "init", "-b", "main");
  writeRel(repo, "e2e/session-display/incident-waivers.json", '{"schema":1,"waivers":[]}\n');
  writeRel(repo, "e2e/session-display/incidents.json", '{"schema":1,"incidents":[]}\n');
  writeRel(repo, "e2e/session-display/tests/01-smoke.spec.ts", "export const x = 1\n");
  writeRel(repo, "scripts/check-v5-incident-regressions.ts", "export const y = 1\n");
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
  ]) {
    const out = evalTouch(incidentOnlyFile, "// updated\n");
    assert.equal(out.incidents, true, `${incidentOnlyFile} must trigger incidents=true`);
    for (const heavy of ["gateway", "storage", "web_react", "protocol", "client_core", "channels", "commercial_integ", "node_agent_go", "browser"]) {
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

test("v5-ops: exact ordered argv, independent failures and three required receipts", (t) => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const parts = jobs["v5-ops-parts"];
  assert.deepEqual(parts.strategy, { "fail-fast": false, matrix: { include: [{ part: 1 }, { part: 2 }, { part: 3 }] } });
  assert.equal(parts.name, "v5-ops (${{ matrix.part }}/3)");
  assert.equal(parts.services.postgres.image, "postgres:16");
  assert.match(parts.env.TEST_DATABASE_URL, /55432\/openclaude_test$/);
  const ops = parts.steps.find((s: { id?: string }) => s.id === "ops");
  assert.equal(parts.steps.find((s: { uses?: string }) => s.uses === "actions/checkout@v4").with["fetch-depth"], 0);
  assert.equal(ops.env.PART, "${{ matrix.part }}");
  assert.match(ops.run, /set -euo pipefail[\s\S]*sudo env[\s\S]*"TEST_DATABASE_URL=\$TEST_DATABASE_URL"[\s\S]*"V5_OPS_SHARD=\$PART\/3"[\s\\]+npm run test:v5:ops \| tee "\$log"\n[\s\S]*printf 'part%s=%s:%s\\n' "\$PART" "\$PART" "\$GITHUB_SHA" >> "\$GITHUB_OUTPUT"/);
  assert.deepEqual(parts.outputs, { part1: "${{ steps.ops.outputs.part1 }}", part2: "${{ steps.ops.outputs.part2 }}", part3: "${{ steps.ops.outputs.part3 }}" });
  const gate = jobs["v5-ops"];
  assert.deepEqual(gate.needs, ["same-tree", "v5-ops-parts"]);
  for (const key of ["v5-ops", "v5-ops-parts"]) assert.ok(jobs["ci-classify"].needs.includes(key));
  const check = gate.steps[0];
  assert.deepEqual(check.env, {
    RESULT: "${{ needs.v5-ops-parts.result }}",
    FIRST: "${{ needs.v5-ops-parts.outputs.part1 }}",
    SECOND: "${{ needs.v5-ops-parts.outputs.part2 }}",
    THIRD: "${{ needs.v5-ops-parts.outputs.part3 }}",
  });
  const sha = "a".repeat(40);
  const green = { RESULT: "success", GITHUB_SHA: sha, FIRST: "1:" + sha, SECOND: "2:" + sha, THIRD: "3:" + sha };
  const accepted = (env: Record<string, string>) =>
    spawnSync("bash", ["-ec", check.run], { env: { ...green, ...env } }).status === 0;
  assert.ok(accepted({}));
  for (const RESULT of ["failure", "cancelled", "skipped", ""]) assert.ok(!accepted({ RESULT }));
  for (let mask = 0; mask < 7; mask++) {
    assert.ok(!accepted({ FIRST: mask & 1 ? green.FIRST : "", SECOND: mask & 2 ? green.SECOND : "",
      THIRD: mask & 4 ? green.THIRD : "" }));
  }
  for (const key of ["FIRST", "SECOND", "THIRD"] as const) {
    for (const bad of ["ok", green[key].replaceAll("a", "b"), key === "FIRST" ? green.SECOND : green.FIRST]) {
      assert.ok(!accepted({ [key]: bad }), key + " accepted " + bad);
    }
  }
  assert.ok(!accepted({ GITHUB_SHA: "", FIRST: "1:", SECOND: "2:", THIRD: "3:" }));

  // Exercise the actual receipt step. Even exit 0 with an incomplete or
  // repeated pressure fixture log must not issue the second shard's receipt.
  const tmp = mkdtempSync(join(tmpdir(), "ops-proof-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const output = join(tmp, "output");
  const fixture = "scripts/__tests__/host-chat-pressure.test.sh";
  const markers = [...readFileSync(join(ROOT, fixture), "utf8").matchAll(/^echo '(PASS: .+)'$/gm)].map(m => m[1]);
  assert.ok(markers.length >= 8);
  assert.equal(new Set(markers).size, markers.length);
  const proof = (part: string, lines: string[], expected: boolean, code = 0) => {
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", 'sudo() { printf "%s\\n" "$LOG_LINES"; return "$CODE"; }\n' + ops.run], {
      cwd: ROOT, encoding: "utf8",
      env: { ...process.env, PART: part, RUNNER_TEMP: tmp, GITHUB_SHA: sha, GITHUB_OUTPUT: output,
        TEST_DATABASE_URL: parts.env.TEST_DATABASE_URL, CI: "true", LOG_LINES: lines.join("\n"), CODE: String(code) },
    });
    if (expected) assert.equal(result.status, 0, result.stderr);
    else assert.notEqual(result.status, 0);
    assert.equal(readFileSync(output, "utf8"), expected ? `part${part}=${part}:${sha}\n` : "");
  };
  for (const part of ["1", "2", "3"]) {
    proof(part, part === "2" ? markers : [], true);
    for (const code of [41, 143]) proof(part, markers, false, code);
  }
  for (const missing of markers) proof("2", markers.filter(line => line !== missing), false);
  proof("2", [], false);
  proof("2", markers.slice().reverse(), false);
  proof("2", [...markers, ...markers], false);

  // Execute the real npm shell body, recording argv instead of recursing.
  const dir = mkdtempSync(join(tmpdir(), "ops-argv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const exe of ["npx", "node", "python3", "bash"]) {
    const path = join(dir, exe);
    writeFileSync(path, "#!/bin/sh\nprintf '%s %s\\n' '" + exe + "' \"$*\"\ncase \"$*\" in *\"$POISON\"*) exit 41;; esac\n");
    chmodSync(path, 0o755);
  }
  const body = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts["test:v5:ops"];
  const run = (part?: string, poison = "__no_poison__") =>
    spawnSync("/bin/sh", ["-c", body], { encoding: "utf8", cwd: dir,
      env: { PATH: dir, POISON: poison, ...(part === undefined ? {} : { V5_OPS_SHARD: part }) } });
  const full = run(), a = run("1/3"), b = run("2/3"), c = run("3/3");
  for (const result of [full, a, b, c]) {
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.length);
  }
  assert.equal(a.stdout + b.stdout + c.stdout, full.stdout);
  assert.equal(full.stdout.split(/\s+/).filter(arg => arg === fixture).length, 1);
  assert.equal(b.stdout.split("\n").filter(line => line === "bash " + fixture).length, 1);
  const units = full.stdout.split(/\s+/).filter(arg => /^(?:scripts\/(?:gardening\/)?__tests__|\.github\/scripts)\//.test(arg)
    && !arg.endsWith("/ops-unit.mjs") && !arg.endsWith("/run-parallel.sh"));
  assert.equal(new Set(units).size, units.length, "duplicate file across ops shards");
  assert.match(a.stdout, /v5ReleaseSafety\.test\.ts/);
  // Run the two long, independent fixture suites as files in the same
  // node:test batch, not as side-effect imports in the release-safety process.
  const safety = "scripts/__tests__/v5ReleaseSafety.test.ts";
  const peers = ["scripts/__tests__/v5PrebuiltResume.test.ts", "scripts/__tests__/v5CommercialCutoverIdle.test.ts"];
  const prefix = "node --import tsx .github/scripts/ops-unit.mjs --test ";
  const batch = a.stdout.split("\n").find(line => line.startsWith(prefix) && line.split(" ").includes(safety));
  assert.ok(batch);
  const firstBatch = batch.slice(prefix.length).split(" ");
  // The ordered ops runner accepts TS only. Check real argv, including the separate MJS lane.
  const impact = "scripts/__tests__/impact.test.mjs";
  const turnLoader = "scripts/__tests__/turnGenerationLoader.test.mjs";
  const mjsLine = a.stdout.split("\n").find(line => line.startsWith("node --test ") && line.split(" ").includes(impact));
  assert.ok(mjsLine, `expected shard 1/3 node --test lane containing ${impact}`);
  const mjsFiles = mjsLine.slice("node --test ".length).split(" ");
  assert.ok(mjsFiles.includes(turnLoader), `expected ${turnLoader} in shard 1/3 node --test lane`);
  for (const file of mjsFiles) assert.match(file, /\.test\.mjs$/);
  assert.equal(full.stdout.split(/\s+/).filter(arg => arg === impact).length, 1);
  assert.equal(full.stdout.split(/\s+/).filter(arg => arg === turnLoader).length, 1);
  for (const line of full.stdout.split("\n").filter(line => line.startsWith(prefix))) {
    for (const file of line.slice(prefix.length).split(" ")) assert.match(file, /\.test\.ts$/);
  }
  const mutation = "scripts/__tests__/v5MutationLease.test.ts";
  const convergence = "scripts/__tests__/ocGovernorConvergence.test.ts";
  assert.deepEqual(firstBatch.slice(0, 5), [safety, convergence, mutation, ...peers]);
  for (const file of firstBatch) {
    assert.equal(full.stdout.split(/\s+/).filter(arg => arg === file).length, 1, file);
  }
  assert.doesNotMatch(readFileSync(join(ROOT, safety), "utf8"), /(?:v5PrebuiltResume|v5CommercialCutoverIdle)\.test\./);
  assert.match(b.stdout, /ci-classify\.test\.mjs/);
  assert.match(c.stdout, /v5ValidationScopeShell\.test\.mjs/);
  const longest = ["ocGovernor", "v5TrainRefereeAndDebounce", "archStewardGate"]
    .map(name => "scripts/__tests__/" + name + ".test.ts");
  const ordered = c.stdout.split("\n").find(line => line.startsWith(prefix));
  assert.ok(ordered);
  const files = ordered.slice(prefix.length).split(" ");
  assert.deepEqual(files.slice(0, 3), longest);
  for (const file of files) {
    assert.equal(full.stdout.split(/\s+/).filter(arg => arg === file).length, 1, file);
  }
  for (const invalid of ["1", "1/2", "2/2", "3/2", "4/3", "x"]) {
    const r = run(invalid);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
  }
  // These were unexecuted allowlist entries. Prove real argv and fail-on-red for
  // each shard, not just an occurrence of the file name in the npm script.
  const regressions = [
    ["1/3", "v5LeaseFailureScoping"], ["1/3", "checkArchitecture"],
    ["2/3", "v5LeasePrPreregister"],
    ["3/3", "v5WorktreeGc"], ["3/3", "check-monotonic-baselines"], ["3/3", "check-incremental-hygiene"],
  ].map(([part, name]) => [part, `scripts/__tests__/${name}.test.ts`]);
  const restored = [
    [a, "biomeChangedGate check-cross-family-audit check-feature-flags-ttl kernelReleaseClosure protocolBrowserEntry codexHttpTimingExport containerArchiveDrill incidentLineage deployV5PhaseStateMachine"],
    [b, "commercialUnitShardGate check-vlm-aesthetic-judge githubApiRetryTimeout v5ImportCrashedRollout v5Cc5BridgeArtifact systemFencingProofDiagnostics v5SelfhostG8Replay v5ProblemCardReview v5SelfhostFeedbackDaily"],
    [c, "checkContextStatic v5SelfhostWatchBackupProbe contextReleaseScorecard preparationLaneCoverage turnDispatchReceiptCoverage ocTrace ocTraceChain selfhostGateReceipt selfhostGateReceiptCli"],
  ] as const;
  const args = full.stdout.split(/\s+/);
  for (const [shard, stems] of restored) {
    for (const name of stems.split(" ")) {
      const file = `scripts/__tests__/${name}.test.ts`;
      assert.equal(args.filter(arg => arg === file).length, 1, file);
      assert.ok(shard.stdout.split(/\s+/).includes(file), file);
    }
  }
  for (const name of ["archMeasure", "selfhostSourcePin"]) {
    const file = `scripts/__tests__/${name}.node-test.mjs`;
    assert.equal(args.filter(arg => arg === file).length, 1, file);
    assert.ok(b.stdout.split("\n").some(line => line.startsWith("node --test ") && line.split(" ").includes(file)), file);
  }
  regressions.push(
    ["1/3", "scripts/agent-remote/tests"],
    ["3/3", "scripts/__tests__/checkPoolBehavior.test.ts"],
    ["3/3", "scripts/__tests__/dualPoolParityAndR8R11.test.ts"],
    ["1/3", "scripts/__tests__/kernelReleaseClosure.test.ts"],
    ["2/3", "scripts/__tests__/systemFencingProofDiagnostics.test.ts"],
    ["2/3", "scripts/__tests__/selfhostSourcePin.node-test.mjs"],
    ["3/3", "scripts/__tests__/checkContextStatic.test.ts"],
  );
  for (const [, file] of regressions) {
    assert.equal(full.stdout.split(/\s+/).filter(arg => arg === file).length, 1, file);
  }
  for (const [part, file] of [...regressions, ["2/3", fixture], ["1/3", impact], ["1/3", safety], ["1/3", convergence], ["1/3", mutation], ["1/3", peers[0]], ["1/3", peers[1]], ["2/3", "ci-classify.test.mjs"], ["3/3", longest[0]], ["3/3", "v5ValidationReceipt.test.py"]] as const) {
    for (const spec of [part, undefined]) {
      const stopped = run(spec, file);
      assert.equal(stopped.status, 41);
      assert.ok(stopped.stdout.trim().split("\n").pop()?.includes(file));
    }
  }
});

test("v5-ops: run independent tail fixtures together, fail on either lane and drain both", t => {
  const dir = mkdtempSync(join(tmpdir(), "ops-tail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = ".github/scripts/run-parallel.sh";
  writeRel(dir, runner, readFileSync(join(ROOT, runner), "utf8"));
  // Run the actual npm shell and parallel runner, replacing only the suites.
  // No clock threshold: require both child exit reports, including after failure.
  for (const exe of ["python3", "node"]) {
    const path = join(dir, exe);
    writeFileSync(path, `#!/bin/sh
printf 'executed %s %s\\n' '${exe}' "$*"
case "${exe} $*" in *"$POISON"*) exit 41;; esac
`);
    chmodSync(path, 0o755);
  }
  const body = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts["test:v5:ops"];
  const cache = "python3 scripts/__tests__/v5CommercialLocalGateCache.test.py";
  const recovery = [
    "python3 scripts/__tests__/v5CommercialEgressBoot.test.py",
    "python3 scripts/__tests__/v5CommercialEgressRecovery.test.py",
    "node --import tsx --test scripts/__tests__/v5-selfhost-chat-ingress.test.mjs",
    "node --test scripts/__tests__/v5ValidationJourney.test.mjs scripts/__tests__/v5ValidationScopeShell.test.mjs",
  ];
  for (const poison of ["__none__", cache, ...recovery]) {
    const result = spawnSync("/bin/sh", ["-c", body], {
      cwd: dir, encoding: "utf8", timeout: 10_000,
      env: { PATH: dir + ":/usr/bin:/bin", V5_OPS_SHARD: "3/3", POISON: poison },
    });
    const failed = recovery.indexOf(poison);
    assert.equal(result.status, poison === "__none__" ? 0 : 1, result.stdout + result.stderr);
    const lines = result.stdout.split("\n");
    const calls = (prefix: string) => lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
    assert.deepEqual(calls("[1] executed "), [cache]);
    assert.deepEqual(calls("[2] executed "), failed < 0 ? recovery : recovery.slice(0, failed + 1));
    for (const [lane, rc] of [[1, poison === cache ? 41 : 0], [2, failed < 0 ? 0 : 41]] as const) {
      assert.match(result.stdout, new RegExp(`group=${lane} seconds=[0-9]+ rc=${rc}$`, "m"));
    }
  }
});

test("v5-ops: selfhost runtime prunes only the CI command from a canonical staged manifest", t => {
  const stage = mkdtempSync(join(tmpdir(), "ops-runtime-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const path = join(stage, "package.json");
  const source = readFileSync(join(ROOT, "package.json"), "utf8");
  const expected = JSON.parse(source);
  assert.equal(typeof expected.scripts["test:v5:ops"], "string");
  delete expected.scripts["test:v5:ops"];
  const lib = join(ROOT, "scripts/lib/v5-selfhost-runtime-build.sh");
  const prune = () => execFileSync("bash", ["-euc",
    'source "$1"; selfhost_prune_ops_script "$2"', "--", lib, stage]);
  writeFileSync(path, source);
  prune();
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(expected, null, 2) + "\n");
  assert.equal(readFileSync(join(ROOT, "package.json"), "utf8"), source);
  // Never discard duplicate keys or rewrite unrelated bytes by normalizing JSON.
  for (const raw of [source.trim(), source.replace('"test:v5:ops":', '"test:v5:ops":"dup","test:v5:ops":')]) {
    writeFileSync(path, raw);
    prune();
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  writeFileSync(path, source);
  mkdirSync(join(stage, ".github"));
  mkdirSync(join(stage, "scripts", "__tests__"), { recursive: true });
  prune();
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(expected, null, 2) + "\n");
});

test("v5-ops: ordered TS files run in isolated children, fail closed and report TAP", t => {
  const cwd = mkdtempSync(join(tmpdir(), "ops-unit-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = join(ROOT, ".github/scripts/ops-unit.mjs");
  const { NODE_TEST_CONTEXT: _drop, ...env } = process.env;
  const invoke = (...files: string[]) => spawnSync(process.execPath,
    ["--import", import.meta.resolve("tsx"), entry, "--test", ...files],
    { cwd, env, encoding: "utf8", timeout: 30_000 });
  const first = "scripts/gardening/__tests__/z.test.ts", second = "scripts/__tests__/a.test.ts";
  const unit = (name: string) => `
    import { test } from "node:test";
    const label: string = "${name}";
    test(label, () => console.log("child-pid=" + process.pid));
  `;
  writeRel(cwd, first, unit("first"));
  writeRel(cwd, second, unit("second"));
  const result = invoke(first, second);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /TAP version 13[\s\S]*ok 1 - first[\s\S]*ok 2 - second[\s\S]*# pass 2/);
  assert.equal(new Set(result.stdout.match(/child-pid=\d+/g)).size, 2);
  writeRel(cwd, second, 'import {test} from "node:test"; test("broken", () => { throw new Error("not green") });');
  const failed = invoke(first, second);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /not ok 2 - broken/);
  writeRel(cwd, second, "// No tests registered");
  for (const args of [[], [first, first], [first, second], ["scripts/__tests__/missing.test.ts"]]) {
    assert.equal(invoke(...args).status, 1, args.join(" "));
  }
});

const browserRunner = join(ROOT, ".github/scripts/browser-parts.mjs");

test("browser: exact four-stage cover from the workspace, independent of historical weights", async () => {
  const { plan } = await import(browserRunner);
  const cmd = JSON.parse(readFileSync(join(ROOT, "packages/web-react/package.json"), "utf8")).scripts["test:browser"];
  const sample = JSON.parse(readFileSync(join(ROOT, ".github/scripts/browser-weights.json"), "utf8"));
  const [intro, primary, display, last] = cmd.split(" && ").map((s: string) => s.split(" ").slice(1));
  for (const weights of [sample, {}, { "browser-tests/stale.node-test.mjs": 999999 }]) {
    const parts: string[][][] = plan(cmd, weights);
    assert.deepEqual(parts.map(p => p.length), [2, 1, 3]);
    assert.deepEqual(parts[0]![0], intro);
    assert.deepEqual(parts[2]!.slice(1), [display, last]);
    const files = [parts[0]![1]!, parts[1]![0]!, parts[2]![0]!].flatMap(args => {
      assert.deepEqual(args.slice(0, 2), ["--test", "--test-concurrency=4"]);
      assert.ok(args.length > 2);
      return args.slice(2);
    });
    assert.deepEqual(files.sort(), primary.slice(2).sort());
  }
  for (const broken of [
    cmd.replace("--test-concurrency=4", "--test-concurrency=1"),
    cmd.replace(" --test-concurrency=4 ", " --test-concurrency=4 " + last[1] + " "),
    cmd.replace(" && ", " ; "), cmd + " && true", cmd + " --test-only",
    cmd.replace(primary.slice(2).join(" "), ""), cmd.replace(last.slice(1).join(" "), ""),
  ]) assert.throws(() => plan(broken, sample));
});

test("browser: real npm entrypoint runs all by default; receipts follow successful child exits only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "browser-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const alias = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts["test:browser"];
  writeRel(dir, "package.json", JSON.stringify({ private: true, workspaces: ["packages/*"],
    scripts: { "test:browser": alias } }));
  writeRel(dir, ".github/scripts/browser-parts.mjs", readFileSync(browserRunner, "utf8"));
  writeRel(dir, ".github/scripts/browser-weights.json", "{}");
  const web = join(dir, "packages/web-react");
  const names = ["run.mjs", "a.node-test.mjs", "b.node-test.mjs", "c.node-test.mjs",
    "session-display/run.mjs", "end.node-test.mjs"];
  const files = names.map(n => "browser-tests/" + n);
  writeRel(web, "package.json", JSON.stringify({ name: "@openclaude/web-react", version: "1.0.0",
    scripts: { "test:browser": [
      "node " + files[0], "node --test --test-concurrency=4 " + files.slice(1, 4).join(" "),
      "node " + files[4], "node --test " + files[5],
    ].join(" && ") } }));
  for (const name of names) writeRel(web, "browser-tests/" + name, [
    'import { appendFileSync } from "node:fs";',
    'const name = ' + JSON.stringify(name) + ';',
    'appendFileSync(process.env.TRACE, name + "\\n");',
    'if (process.env.FAIL === name) process.exit(31);',
  ].join("\n"));
  const output = join(dir, "receipts"), trace = join(dir, "trace"), sha = "a".repeat(40);
  const run = (part?: string, fail = "") => {
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_ACTIONS: "true", GITHUB_OUTPUT: output, GITHUB_SHA: sha, FAIL: fail, TRACE: trace };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync("npm", ["run", "test:browser", ...(part ? ["--", "--part", part] : [])],
      { cwd: dir, env, encoding: "utf8" });
  };
  writeFileSync(output, "");
  const full = run();
  assert.equal(full.status, 0, full.stdout + full.stderr);
  const executed = () => readFileSync(trace, "utf8").trim().split("\n").sort();
  assert.deepEqual(executed(), [...names].sort());
  assert.equal(readFileSync(output, "utf8"), "");
  writeFileSync(trace, "");
  for (const part of [1, 2, 3]) {
    const r = run(part + "/3");
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  assert.deepEqual(executed(), [...names].sort());
  const success = [1, 2, 3].map(i => "part" + i + "=" + i + ":" + sha + "\n").join("");
  assert.equal(readFileSync(output, "utf8"), success);
  writeFileSync(trace, "");
  assert.notEqual(run("1/2").status, 0);
  assert.equal(readFileSync(trace, "utf8"), "");
  assert.notEqual(run("1/3", "run.mjs").status, 0);
  assert.deepEqual(executed(), ["run.mjs"]);
  assert.notEqual(run("3/3", "end.node-test.mjs").status, 0);
  assert.ok(executed().includes("end.node-test.mjs"));
  assert.equal(readFileSync(output, "utf8"), success);
});

test("browser: original check refuses missing, duplicated, stale and unsuccessful shards", () => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const parts = jobs["web-react-browser"], gate = jobs["web-react-browser-result"];
  assert.deepEqual(parts.strategy, { "fail-fast": false, matrix: { include: [{ part: 1 }, { part: 2 }, { part: 3 }] } });
  assert.equal(parts.name, "web-react-browser (${{ matrix.part }}/3)");
  const run = parts.steps.find((s: { id?: string }) => s.id === "browser");
  assert.equal(run.env.PART, "${{ matrix.part }}");
  assert.equal(run.run, 'npm run test:browser -- --part "$PART/3"');
  assert.deepEqual(parts.outputs, { part1: "${{ steps.browser.outputs.part1 }}",
    part2: "${{ steps.browser.outputs.part2 }}", part3: "${{ steps.browser.outputs.part3 }}" });
  assert.equal(gate.name, "web-react-browser");
  assert.deepEqual(gate.needs, ["same-tree", "changes", "ci-queue-sentinel", "web-react-browser"]);
  for (const id of ["web-react-browser", "web-react-browser-result"]) assert.ok(jobs["ci-classify"].needs.includes(id));
  const check = gate.steps[0];
  assert.deepEqual(check.env, { SENTINEL: "${{ needs.ci-queue-sentinel.result }}", RESULT: "${{ needs.web-react-browser.result }}",
    FIRST: "${{ needs.web-react-browser.outputs.part1 }}", SECOND: "${{ needs.web-react-browser.outputs.part2 }}",
    THIRD: "${{ needs.web-react-browser.outputs.part3 }}" });
  const sha = "a".repeat(40);
  const ok = { SENTINEL: "success", RESULT: "success", GITHUB_SHA: sha, FIRST: "1:" + sha, SECOND: "2:" + sha, THIRD: "3:" + sha };
  const accept = (change: Record<string, string>) => spawnSync("bash", ["-c", check.run], { env: { ...ok, ...change } }).status === 0;
  assert.ok(accept({}));
  for (const key of Object.keys(ok)) assert.ok(!accept({ [key]: "" }));
  for (const status of ["cancelled", "skipped", "failure"]) {
    assert.ok(!accept({ RESULT: status }));
    assert.ok(!accept({ SENTINEL: status }));
  }
  assert.ok(!accept({ THIRD: ok.SECOND }));
  assert.ok(!accept({ SECOND: "2:" + "b".repeat(40) }));
});

test("CI metadata: sparse inputs and real classifier, fetch diagnostics unless definitively green", (t) => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const classify = jobs["ci-classify"];
  const budget = jobs["integ-budget"];
  assert.equal(budget.steps[1].uses, "actions/checkout@v4");
  assert.equal(budget.steps[1].with["sparse-checkout"].trim(), ".github/scripts\n.github/workflows\n.github/integ-tiers");
  assert.equal(budget.steps[2].uses, "actions/setup-node@v4");
  assert.equal(budget.steps[2].with["node-version"], "22.x");
  assert.equal(classify.steps[0].with["sparse-checkout"], ".github/scripts");
  assert.ok(classify.needs.includes("integ-budget"));
  const dir = mkdtempSync(join(tmpdir(), "ci-classify-workflow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = ".github/scripts/ci-classify.mjs";
  writeRel(dir, cli, readFileSync(join(ROOT, cli), "utf8"));
  // Supply only transport; run the actual bash step, jq decision and classifier.
  writeRel(dir, "gh", [
    "#!/bin/sh",
    'case "$1 $2" in',
    '  "api "*) printf "%s" "$JOBS" ;;',
    '  "run download") echo download >> calls ;;',
    '  "run view") echo view >> calls ;;',
    "  *) exit 9 ;;",
    "esac",
  ].join("\n"));
  chmodSync(join(dir, "gh"), 0o755);
  const body = classify.steps.find((s: { name: string }) => s.name === "Classify this run").run
    .replaceAll("/tmp/ci-classify", "./evidence")
    .replace(/\$\{\{\s*github\.[\w_]+\s*\}\}/g, "1");
  const self = { name: "ci-classify", status: "in_progress", conclusion: null };
  const job = { name: "gateway (1/5)", status: "completed", conclusion: "success" };
  function run(rows: object[], download: boolean, count = rows.length) {
    writeRel(dir, "calls", "");
    const r = spawnSync("bash", ["-ec", body], {
      cwd: dir, encoding: "utf8",
      env: { PATH: dir + ":" + process.env.PATH, GH_REPO: "test/ci", GITHUB_STEP_SUMMARY: "summary",
        JOBS: JSON.stringify({ total_count: count, jobs: rows }) },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dir, "calls"), "utf8"), download ? "download\nview\n" : "");
    const result = JSON.parse(readFileSync(join(dir, "ci-classification.json"), "utf8"));
    assert.equal(result.jobs.length, rows.filter(row => row !== self).length);
    return result.class;
  }
  assert.equal(run([self, job, { ...job, name: "same-tree-evidence", conclusion: "skipped" }], false), "passed");
  assert.equal(run([self, { ...job, conclusion: "failure" }], true), "failed");
  assert.equal(run([self, { ...job, conclusion: "timed_out" }], true), "failed");
  for (const conclusion of ["cancelled", "unknown", null]) run([self, { ...job, conclusion }], true);
  run([self, { ...job, status: "in_progress" }], true);
  run([self, job], true, 101);
  run([self], true);
  run([job], true);
});

test("CI fixtures probe the final TCP server promptly without shortening the readiness budget", () => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  for (const name of ["commercial-integ", "web-react-browser"]) {
    const { postgres, redis } = jobs[name].services;
    assert.equal(postgres.image, "postgres:16");
    assert.equal(redis.image, "redis:7");
    assert.match(postgres.options, /--health-cmd "pg_isready -h 127\.0\.0\.1 -U test -d openclaude_test"/);
    assert.match(redis.options, /--health-cmd "redis-cli ping"/);
    for (const service of [postgres, redis]) {
      assert.match(service.options, /--health-interval 2s --health-timeout 5s --health-retries 60\b/);
    }
  }
});

test("CI fixtures: only disposable integration PG uses bounded tmpfs; storage drift fails before tests", (t) => {
  const { jobs } = parseYaml(readFileSync(V5_CI_YML, "utf8"));
  const integ = jobs["commercial-integ"];
  assert.match(integ.services.postgres.options, /--tmpfs \/var\/lib\/postgresql\/data:rw,size=2g\b/);
  for (const name of ["web-react-browser", "commercial-unit", "v5-ops-parts"]) {
    assert.doesNotMatch(jobs[name].services.postgres.options, /--tmpfs/);
  }

  const indexOf = (name: string) => integ.steps.findIndex((s: { name: string }) => s.name.startsWith(name));
  const proof = indexOf("Verify disposable PG storage");
  assert.ok(proof >= 0 && proof < indexOf("Run integ shard"));
  const step = integ.steps[proof];
  for (const key of ["if", "continue-on-error"]) assert.ok(!(key in step));
  const dir = mkdtempSync(join(tmpdir(), "ci-pg-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Exercise the workflow's real decision with faults at the Docker boundary.
  writeRel(dir, "docker", [
    "#!/bin/bash",
    '[[ "$1 $2" == "exec job-pg" ]] || exit 9',
    'case "$3 ${!#}" in',
    '  "psql SHOW data_directory") echo /var/lib/postgresql/data ;;',
    '  "stat /var/lib/postgresql/data") echo "$FS" ;;',
    '  "psql SHOW fsync"|"psql SHOW synchronous_commit"|"psql SHOW full_page_writes")',
    '    if [[ "${!#}" == "SHOW $DISABLED" ]]; then echo off; else echo on; fi ;;',
    '  *) exit 9 ;;',
    'esac',
  ].join("\n"));
  chmodSync(join(dir, "docker"), 0o755);
  const probe = (fs: string, disabled = "") => spawnSync("bash", ["-c",
    step.run.replace("${{ job.services.postgres.id }}", "job-pg")], {
    env: { PATH: dir + ":" + process.env.PATH, FS: fs, DISABLED: disabled },
  }).status;
  assert.equal(probe("tmpfs"), 0);
  assert.notEqual(probe("ext2/ext3"), 0);
  for (const setting of ["fsync", "synchronous_commit", "full_page_writes"]) {
    assert.notEqual(probe("tmpfs", setting), 0, setting);
  }
});
