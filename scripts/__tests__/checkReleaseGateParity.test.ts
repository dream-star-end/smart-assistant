// OCV5-582: release gate parity (train ↔ manifest ↔ CI). Each red case is the minimal drift the
// check exists for; the real repository must be green.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Manifest, check, functionCommands, runsIn, shellCommands, stripShell, workflowRuns } from "../check-release-gate-parity.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
// OCV5-1165: the v5-selfhost-*.yml workflows were retired (single trunk) and every manifest gate now
// carries a written `ciExempt`. The checker's CI leg stays covered against frozen copies of the two
// retired workflows (+ the id→workflow map the manifest used), so a CI-parity regression is still caught.
const FIXTURES = join(ROOT, "scripts/__tests__/fixtures/release-gate-parity");
const frozenWorkflows = (): Record<string, string> => ({
  "v5-selfhost-release-gates.yml": readFileSync(join(FIXTURES, "v5-selfhost-release-gates.yml.txt"), "utf8"),
  "v5-selfhost-gates.yml": readFileSync(join(FIXTURES, "v5-selfhost-gates.yml.txt"), "utf8"),
});
const frozenCiMap = (): Record<string, string> =>
  (JSON.parse(readFileSync(join(FIXTURES, "gate-ci-map.json"), "utf8")) as { map: Record<string, string> }).map;
const realBase = () => ({
  manifest: JSON.parse(read("deploy/v5/selfhost-release-gates.json")) as Manifest,
  masterLib: read("scripts/v5-selfhost-master-release-lib.sh"),
  deployScript: read("scripts/deploy-v5-selfhost.sh"),
  governanceLib: read("scripts/lib/v5-selfhost-governance-gates.sh"),
  pkgScripts: (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts,
});
/** Real train + real manifest, with the frozen CI leg re-attached for gates that used to name a workflow. */
const real = () => {
  const base = realBase();
  const ciMap = frozenCiMap();
  base.manifest.gates = base.manifest.gates.map((g) => (ciMap[g.id] ? { ...g, ci: ciMap[g.id]! } : g));
  return { ...base, workflows: frozenWorkflows() };
};
const kinds = (p: { kind: string }[]) => p.map((x) => x.kind);

test("the repository is green: every train gate is in the manifest and carries a written ciExempt (no v5-selfhost workflows)", () => {
  const live = { ...realBase(), workflows: {} as Record<string, string> };
  assert.deepEqual(check(live), []);
  assert.ok(live.manifest.gates.every((g) => !g.ci && (g.ciExempt ?? "").trim().length >= 20));
});

test("the frozen CI leg is green against the frozen workflows (checker CI-leg regression anchor)", () => {
  assert.deepEqual(check(real()), []);
});

test("red: a new train gate not in the manifest", () => {
  const input = real();
  input.masterLib = input.masterLib.replace(/^build_master_release\(\) \{\n/m,
    'build_master_release() {\n  ( cd "$staging" && npx --no-install tsx scripts/check-v5-new-gate.ts ) || die x\n');
  const p = check(input);
  assert.deepEqual(kinds(p), ["train-not-in-manifest"]);
  assert.match(p[0]!.message, /check-v5-new-gate\.ts/);
});

test("red: a manifest core gate whose CI workflow step was removed", () => {
  const input = real();
  const wf = "v5-selfhost-release-gates.yml";
  input.workflows[wf] = input.workflows[wf]!.replace(
    /\n\s+- name: oc-memory MCP bundle build\n(?:\s+env:\n\s+BUN_BIN:[^\n]+\n)?\s+run: bash packages\/mcp-memory\/scripts\/build-oc-memory-mcp\.sh/,
    "",
  );
  const p = check(input);
  assert.deepEqual(kinds(p), ["ci-missing"]);
  assert.match(p[0]!.message, /oc-memory-mcp-build/);
});

test("red: a core gate named only in a workflow comment or step name is not run", () => {
  const input = real();
  const wf = "v5-selfhost-release-gates.yml";
  input.workflows[wf] = input.workflows[wf]!
    .replace(
      "run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
      "run: echo skipped # bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    );
  assert.ok(workflowRuns(input.workflows[wf]!).includes("echo skipped"));
  assert.deepEqual(kinds(check(input)), ["ci-missing"]);
});

test("red: a CI step that only prints, quotes or comments a core gate does not run it (Codex r1)", () => {
  const wf = "v5-selfhost-release-gates.yml";
  for (const fake of [
    "run: echo bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    "run: echo \"bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\"",
    "run: true # bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    "run: printf '%s' 'bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh'",
  ]) {
    const input = real();
    input.workflows[wf] = input.workflows[wf]!.replace("run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh", fake);
    const p = check(input);
    assert.deepEqual(kinds(p), ["ci-missing"], fake);
  }
  const web = real();
  web.workflows[wf] = web.workflows[wf]!.replace("run: npm run build --workspace packages/web-react", "run: echo npm run build --workspace packages/web-react");
  assert.deepEqual(kinds(check(web)), ["ci-missing"]);
});

test("red: the Codex final r3 backtick case in a CI step", () => {
  const wf = "v5-selfhost-release-gates.yml";
  const input = real();
  input.workflows[wf] = input.workflows[wf]!.replace("run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    "run: |\n          out=`printf '%s' '\\` ; bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh'` # '");
  assert.deepEqual(kinds(check(input)), ["ci-missing"]);
});

test("red: the Codex fresh r1 quoted command word in a CI step", () => {
  const wf = "v5-selfhost-release-gates.yml";
  const input = real();
  input.workflows[wf] = input.workflows[wf]!.replace("run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    "run: |\n          \"echo\" bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh");
  assert.deepEqual(kinds(check(input)), ["ci-missing"]);
});

test("red: a quote or heredoc spanning lines that only prints the gate does not run it (Codex r2)", () => {
  const wf = "v5-selfhost-release-gates.yml";
  const step = "run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh";
  for (const fake of [
    "run: |\n          echo '\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          '",
    "run: |\n          echo \"\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          \"",
    "run: |\n          cat <<'EOF'\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          EOF",
    // Codex r3: any bash word is a delimiter
    "run: |\n          cat <<'END-OF-TEXT'\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          END-OF-TEXT",
    "run: |\n          cat <<42\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          42",
    "run: |\n          cat <<\"two words\"\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          two words",
    // Codex fresh r3 r2: a `<<` inside a comment opens no heredoc
    "run: |\n          cat <<'A' # <<'B'\n          A\n          echo '\n          B\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          ' # '",
    // Codex fresh r3: two heredocs on one line, the gate in the second body
    "run: |\n          cat <<'A' <<'B'\n          A\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          B",
    // Codex final4 r1: a delimiter word mixing quoted and unquoted parts (bash: EOF, not E)
    "run: |\n          cat <<E\"OF\"\n          E\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          EOF",
    "run: |\n          cat <<'E'OF\n          E\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          EOF",
    "run: |\n          cat <<E\\OF\n          E\n          bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh\n          EOF",
    // Codex item8 final: a newline inside a quote does not end the command around it
    "run: |\n          echo '\n          ' bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    "run: |\n          echo \"\n          \" bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    "run: |\n          echo `\n          ` bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
  ]) {
    const input = real();
    input.workflows[wf] = input.workflows[wf]!.replace(step, fake);
    assert.ok(!input.workflows[wf]!.includes(step), fake);
    assert.deepEqual(kinds(check(input)), ["ci-missing"], fake);
  }
});

test("a here-string is not a heredoc: the next line still runs", () => {
  const runs = runsIn(shellCommands("grep -q x <<< \"$v\"\nnode scripts/a.mjs"));
  assert.deepEqual([...runs.scripts], ["scripts/a.mjs"]);
});

test("the scanner keeps only what bash executes inside quotes", () => {
  const runs = (t: string) => [...runsIn(shellCommands(t)).scripts];
  assert.deepEqual(runs(`log "run; node scripts/a.mjs"`), []);
  assert.deepEqual(runs(`x='$(node scripts/a.mjs)'`), []);
  assert.deepEqual(runs(`out="$(node scripts/a.mjs --x "$Y")"`), ["scripts/a.mjs"]);
  assert.deepEqual(runs("out=`node scripts/a.mjs`"), ["scripts/a.mjs"]);
  assert.deepEqual(runs(`echo "$(echo 'node scripts/a.mjs')"`), []);
  assert.deepEqual(runs(`v="$(( 1 + 2 ))"; node scripts/b.mjs`), ["scripts/b.mjs"]);
  // Codex fresh r1: a quoted word at command position is the command, not a prefix
  assert.deepEqual(runs(`"echo" node scripts/a.mjs`), []);
  assert.deepEqual(runs(`'echo' node scripts/a.mjs`), []);
  assert.deepEqual(runs(`env "echo" node scripts/a.mjs`), []);
  assert.deepEqual(runs(`env 'X=1' "Y=$Z" node scripts/a.mjs`), ["scripts/a.mjs"]);
  // Codex fresh r2: a standalone quoted assignment is a command name; NAME="v" is an assignment
  assert.deepEqual(runs(`"X=1" node scripts/a.mjs || true`), []);
  assert.deepEqual(runs(`'X=1' node scripts/a.mjs`), []);
  assert.deepEqual(runs(`X="1" Y='2' node scripts/a.mjs`), ["scripts/a.mjs"]);
  // Codex final r3: an escaped backtick does not close the substitution
  assert.deepEqual(runs("out=`printf '%s' '\\` ; node scripts/a.mjs'` # '"), []);
  assert.deepEqual(runs("out=`echo \\` x`; node scripts/b.mjs"), ["scripts/b.mjs"]);
});

test("the scanner keeps line k of the input at line k of the output", () => {
  const text = "a 'x\ny'\nb \"p\nq\"\ncat <<E\nbody1\nbody2\nE\nnode scripts/z.mjs # c <<F\nlast";
  const out = stripShell(text).split("\n");
  assert.equal(out.length, text.split("\n").length);
  assert.equal(out[8], "node scripts/z.mjs ");
  assert.deepEqual([out[5], out[6], out[7]], ["", "", ""]);
  assert.equal(out[9], "last", "a << inside a comment opens no heredoc");
});

test("a comment with an apostrophe does not swallow the next command", () => {
  const runs = runsIn(shellCommands("# don't run twice\nnode scripts/a.mjs\necho \"it's # not a comment\"\nbash scripts/b.sh # done"));
  assert.deepEqual([...runs.scripts], ["scripts/a.mjs", "scripts/b.sh"]);
});

test("sudo/env prefixes at command position still count as a run", () => {
  const runs = runsIn(shellCommands([
    'sudo env "PATH=$PATH" "HOME=$HOME" npx --no-install tsx scripts/a.ts',
    "env -u DATABASE_URL -u TEST_DATABASE_URL npx --no-install tsx scripts/b.ts --expect-sha x",
    "cd x && NODE_OPTIONS='--max' npm run build --workspace packages/web-react",
    "tsx scripts/c.ts && tsx scripts/d.ts",
  ].join("\n")));
  assert.deepEqual([...runs.scripts], ["scripts/a.ts", "scripts/b.ts", "scripts/c.ts", "scripts/d.ts"]);
  assert.deepEqual([...runs.npm], ["npm run build --workspace packages/web-react"]);
});

test("red: the train stopped running a manifest gate", () => {
  const input = real();
  input.masterLib = input.masterLib.replace(/npx --no-install tsx scripts\/check-v5-cron-submit-boundary\.ts/, "true");
  assert.deepEqual(kinds(check(input)), ["manifest-not-in-train"]);
});

test("red: the production web build left the train or CI", () => {
  const input = real();
  input.masterLib = input.masterLib.replace("npm run build --workspace packages/web-react", "true");
  assert.deepEqual(kinds(check(input)), ["manifest-not-in-train"]);
  const ci = real();
  const wf = "v5-selfhost-release-gates.yml";
  ci.workflows[wf] = ci.workflows[wf]!.replace("run: npm run build --workspace packages/web-react", "run: npm run typecheck");
  assert.deepEqual(kinds(check(ci)), ["ci-missing"]);
});

/** Apply a change to cmd_deploy's body only (the call's line layout is not pinned). */
function inCmdDeploy(deploy: string, change: (body: string) => string): string {
  const start = deploy.indexOf("\ncmd_deploy() {\n");
  const end = deploy.indexOf("\n}\n", start);
  return deploy.slice(0, start) + change(deploy.slice(start, end)) + deploy.slice(end);
}

// P4 has cold-prepare and locked/legacy calls: mutate every call to test genuine absence.
test("red: the deploy-stage trailer gate is no longer really called (Codex final r1)", () => {
  const cases: [string, (d: string) => string][] = [
    ["call removed, mentions kept", (d) => inCmdDeploy(d, (b) => b.replaceAll('assert_fix_trailers "$sha"', "true"))],
    ["call only in a comment", (d) => inCmdDeploy(d, (b) => b.replaceAll('assert_fix_trailers "$sha"', 'true # assert_fix_trailers "$sha"'))],
    ["call only echoed", (d) => inCmdDeploy(d, (b) => b.replaceAll('assert_fix_trailers "$sha"', 'echo assert_fix_trailers "$sha"'))],
    ["function no longer runs the gate", (d) => d.replace(/"\$FIX_TRAILER_GATE" --repo/, "true --repo")],
    ["variable points elsewhere", (d) => d.replace(/^FIX_TRAILER_GATE=.*$/m, 'FIX_TRAILER_GATE="$SCRIPT_DIR/other.sh"')],
    // Codex fresh r3: a decoy assignment in a heredoc, and a later reassignment
    ["real assignment replaced, decoy in a heredoc", (d) => d.replace(/^FIX_TRAILER_GATE=.*$/m,
      "FIX_TRAILER_GATE=/bin/true\n: <<'DOC'\nFIX_TRAILER_GATE=\"$SCRIPT_DIR/check-v5-fix-trailers.sh\"\nDOC")],
    ["reassigned later", (d) => d.replace(/^FIX_TRAILER_GATE=.*$/m, (m) => `${m}\nFIX_TRAILER_GATE=/bin/true`)],
    // Codex final4 r1: an indented reassignment is still executed
    ["reassigned later, indented", (d) => d.replace(/^FIX_TRAILER_GATE=.*$/m, (m) => `${m}\n  FIX_TRAILER_GATE=/bin/true`)],
    ["reassigned later, tab-indented", (d) => d.replace(/^FIX_TRAILER_GATE=.*$/m, (m) => `${m}\n\tFIX_TRAILER_GATE=/bin/true`)],
    // Codex final r2: a single-quoted $( … ) is a literal, not a run
    ["runner single-quoted", (d) => d.replace(/out="\$\("\$FIX_TRAILER_GATE" (.*?)\)"/, "out='$(\"$FIX_TRAILER_GATE\" $1)'")],
    ["runner only named in a double-quoted message", (d) => d.replace(/out="\$\("\$FIX_TRAILER_GATE" (.*?)\)"/, 'out="later; $FIX_TRAILER_GATE $1"')],
  ];
  for (const [name, mutate] of cases) {
    const input = real();
    const before = input.deployScript;
    input.deployScript = mutate(before);
    assert.notEqual(input.deployScript, before, `${name}: mutation applied`);
    assert.deepEqual(kinds(check(input)), ["manifest-not-in-train"], name);
  }
});

test("red: an escaped separator does not start a command (Codex final r1)", () => {
  const wf = "v5-selfhost-release-gates.yml";
  const input = real();
  input.workflows[wf] = input.workflows[wf]!.replace("run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh",
    "run: echo \\; bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh");
  assert.deepEqual(kinds(check(input)), ["ci-missing"]);
  assert.deepEqual([...runsIn(shellCommands("a \\\nnode scripts/x.mjs")).scripts], [], "continuation joins into a's arguments");
  assert.deepEqual([...runsIn(shellCommands("a;\\\nnode scripts/x.mjs")).scripts], ["scripts/x.mjs"]);
});

test("exempt needs a written reason; a real reason is accepted", () => {
  const input = real();
  const gate = input.manifest.gates.find((g) => g.id === "oc-memory-mcp-build")!;
  gate.ci = undefined;
  gate.ciExempt = "n/a";
  assert.deepEqual(kinds(check(input)), ["ci-missing"]);
  gate.ciExempt = "needs the host's commercial test mutex and a live loopback WS listener";
  assert.deepEqual(check(input), []);
});

test("npm run in CI counts through package.json", () => {
  const input = real();
  const wf = "v5-selfhost-release-gates.yml";
  input.workflows[wf] = input.workflows[wf]!.replace("run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh", "run: npm run proof:mcp-bundle");
  input.pkgScripts = { ...input.pkgScripts, "proof:mcp-bundle": "bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh" };
  assert.deepEqual(check(input), []);
});

test("messages, file-presence tests and comments in build_master_release are not runs", () => {
  const lib = [
    "build_master_release() {",
    '  mlog "  run npx --no-install tsx scripts/check-v5-a.ts later"',
    '  [[ -f "$staging/scripts/check-v5-b.ts" ]] || die "missing scripts/check-v5-b.ts"',
    "  # npx --no-install tsx scripts/check-v5-c.ts",
    "  ( cd \"$staging\" && TMPDIR=\"$T\" npx --no-install tsx scripts/check-v5-d.ts \\",
    "      --flag ) || die x",
    "  ( cd \"$staging\" && NODE_OPTIONS='--max-old-space-size=4096' npm run build --workspace packages/web-react )",
    "}",
  ].join("\n");
  const r = runsIn(functionCommands(lib, "build_master_release"));
  assert.deepEqual([...r.scripts], ["scripts/check-v5-d.ts"]);
  assert.deepEqual([...r.npm], ["npm run build --workspace packages/web-react"]);
});

test("red: a CI step that a PR may skip, or whose failure CI ignores, is not a run for core gates (Codex final4 r2 item 8)", () => {
  const wf = "v5-selfhost-release-gates.yml";
  const step = "      - name: oc-memory MCP bundle build\n        env:\n          BUN_BIN: ${{ steps.bun.outputs.bun-path }}\n        run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh";
  const job = "  offline-gates:\n    name: release-gates-offline\n    runs-on: ubuntu-latest\n";
  const onPr = "on:\n  pull_request:\n    branches: [feat/v5-selfhost]\n  push:\n    branches: [feat/v5-selfhost]\n  workflow_dispatch:\n";
  const stepWith = (extra: string) => (y: string) => y.replace(step, `${step}\n        ${extra}`);
  const jobWith = (extra: string) => (y: string) => y.replace(job, `${job}    ${extra}\n`);
  const onWith = (extra: string) => (y: string) => y.replace(onPr, extra);
  const cases: [string, (y: string) => string][] = [
    ["step if: false", stepWith("if: false")],
    ["step if: ${{ false }}", stepWith("if: ${{ false }}")],
    ["step if: push only", stepWith("if: github.event_name == 'push'")],
    ["step if: failure()", stepWith("if: failure()")],
    ["step if: always() && false", stepWith("if: always() && false")],
    ["step continue-on-error: true", stepWith("continue-on-error: true")],
    ["step continue-on-error: expression", stepWith("continue-on-error: ${{ true }}")],
    ["step shell: python", stepWith("shell: python")],
    ["step shell: bash {0} (no -e)", stepWith("shell: bash {0}")],
    ["job if: false", jobWith("if: ${{ false }}")],
    ["job continue-on-error", jobWith("continue-on-error: true")],
    ["job defaults shell", jobWith("defaults:\n      run:\n        shell: sh {0}")],
    ["job needs a skipped job", (y) => jobWith("needs: [never]")(y).replace("\njobs:\n", "\njobs:\n  never:\n    if: false\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n")],
    ["job needs an unknown job", jobWith("needs: nosuch")],
    ["job runs-on windows", (y) => y.replace(job, job.replace("ubuntu-latest", "windows-latest"))],
    ["workflow defaults shell", (y) => y.replace("\npermissions:\n", "\ndefaults:\n  run:\n    shell: pwsh\npermissions:\n")],
    ["no pull_request trigger", onWith("on:\n  push:\n    branches: [feat/v5-selfhost]\n")],
    ["pull_request into another branch", onWith("on:\n  pull_request:\n    branches: [main]\n")],
    ["pull_request paths filter", onWith("on:\n  pull_request:\n    branches: [feat/v5-selfhost]\n    paths: [docs/**]\n")],
    ["pull_request paths-ignore", onWith("on:\n  pull_request:\n    paths-ignore: ['scripts/**']\n")],
    ["pull_request types filter", onWith("on:\n  pull_request:\n    types: [closed]\n")],
    // Codex item8 r1: patterns apply in order, a later negation excludes the base again
    ["pull_request branches negated later", onWith("on:\n  pull_request:\n    branches: [feat/v5-selfhost, '!feat/v5-selfhost']\n")],
    ["pull_request branches negated by glob", onWith("on:\n  pull_request:\n    branches: [feat/v5-selfhost, '!feat/**']\n")],
    ["if: false through a YAML merge key", (y) => y.replace(job, `${job}    <<: {if: false}\n`)],
  ];
  const counted: string[] = [];
  for (const [name, mutate] of cases) {
    const input = real();
    const before = input.workflows[wf]!;
    input.workflows[wf] = mutate(before);
    assert.notEqual(input.workflows[wf], before, `${name}: mutation applied`);
    const p = check(input);
    // other core gates in the same job/workflow go uncounted too; every problem must be ci-missing
    const ok = p.length > 0 && p.every((x) => x.kind === "ci-missing")
      && p.some((x) => /oc-memory-mcp-build.*not counted: /.test(x.message));
    if (!ok) counted.push(name);
  }
  assert.deepEqual(counted, [], "cases still counted as a CI run");
});

test("a CI step that always runs and fails CI on error still counts", () => {
  const wf = "v5-selfhost-release-gates.yml";
  const step = "      - name: oc-memory MCP bundle build\n        env:\n          BUN_BIN: ${{ steps.bun.outputs.bun-path }}\n        run: bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh";
  for (const extra of ["if: always()", "if: ${{ success() }}", "if: '!cancelled()'", "continue-on-error: false", "shell: bash"]) {
    const input = real();
    input.workflows[wf] = input.workflows[wf]!.replace(step, `${step}\n        ${extra}`);
    assert.deepEqual(check(input), [], extra);
  }
  const bare = real();
  const before = bare.workflows[wf]!;
  bare.workflows[wf] = before.replace("on:\n  pull_request:\n    branches: [feat/v5-selfhost]\n  push:\n    branches: [feat/v5-selfhost]\n  workflow_dispatch:\n", "on: [pull_request, push]\n");
  assert.notEqual(bare.workflows[wf], before);
  assert.deepEqual(check(bare), []);
});

test("OCV5-955: full-tier opt-in gates allow advisory continue-on-error in CI while core gates fail closed", () => {
  const advisoryFull = real();
  advisoryFull.workflows["v5-selfhost-gates.yml"] = advisoryFull.workflows["v5-selfhost-gates.yml"]!.replace(
    "npx tsx scripts/check-debt-ttl.ts",
    "echo advisory-full-gate",
  );
  assert.deepEqual(check(advisoryFull), [], "tier='full' gate may be advisory in CI");

  const missingCore = real();
  missingCore.workflows["v5-selfhost-gates.yml"] = missingCore.workflows["v5-selfhost-gates.yml"]!.replace(
    "scripts/check-security-sast.ts",
    "scripts/nonexistent-sast.ts",
  );
  assert.deepEqual(kinds(check(missingCore)), ["ci-missing"], "tier='core' gate MUST still fail closed when missing from CI");
});

test("red: governance fast-gate parity catches missing manifest or CI wiring", () => {
  const missingInManifest = real();
  missingInManifest.governanceLib = missingInManifest.governanceLib.replace(
    'scripts/check-debt-ttl.ts tsx',
    'scripts/check-debt-ttl.ts tsx "$staging" "$pinned_gitdir" "$staging" "" 1 -- --enforce || return 1\n  _master_governance_run_gate "$ref_root" "$ref_view" "$staging" scripts/check-new-gov-only.ts tsx',
  );
  assert.deepEqual(kinds(check(missingInManifest)), ["train-not-in-manifest"]);

  const removedFromTrain = real();
  removedFromTrain.governanceLib = removedFromTrain.governanceLib.replace(
    /^\s*_master_governance_run_gate .*scripts\/check-debt-ttl\.ts.*$/m,
    "",
  );
  assert.deepEqual(kinds(check(removedFromTrain)), ["manifest-not-in-train"]);

  const removedFromCi = real();
  removedFromCi.workflows["v5-selfhost-gates.yml"] = removedFromCi.workflows["v5-selfhost-gates.yml"]!.replaceAll(
    "scripts/check-pg-migration-safety.ts",
    "scripts/removed-pg-migration-safety.ts",
  );
  assert.deepEqual(kinds(check(removedFromCi)), ["ci-missing"]);
});
