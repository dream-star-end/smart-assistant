import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DEPLOY_V5 = join(ROOT, "scripts/deploy-v5.sh");

let sandbox: string;
let sandboxScript: string;
let argvLog: string;

before(() => {
  sandbox = mkdtempSync(join(tmpdir(), "oc-deploy-env-dispatch-"));
  mkdirSync(join(sandbox, "scripts"), { recursive: true });
  sandboxScript = join(sandbox, "scripts/deploy-v5.sh");
  copyFileSync(DEPLOY_V5, sandboxScript);
  chmodSync(sandboxScript, 0o755);
  argvLog = join(sandbox, "dogfood-argv.log");
  // Stub dogfood lane: records argv + whether KL_HOST leaked, never does real work.
  writeFileSync(
    join(sandbox, "scripts/deploy-v5-selfhost.sh"),
    `#!/usr/bin/env bash\nprintf 'ARGC=%s\\n' "$#" > "${argvLog}"\nfor a in "$@"; do printf 'ARG=%s\\n' "$a" >> "${argvLog}"; done\nprintf 'KL_HOST=%s\\n' "\${KL_HOST-unset}" >> "${argvLog}"\nexit 42\n`,
    { mode: 0o755 },
  );
});

after(() => rmSync(sandbox, { recursive: true, force: true }));

function run(args: string[]) {
  return spawnSync("bash", [sandboxScript, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: sandbox },
  });
}

test("--env=dogfood execs deploy-v5-selfhost.sh with remaining args and no KL_HOST", () => {
  const r = run(["--env=dogfood", "--deploy", "--with-dist"]);
  assert.equal(r.status, 42, r.stderr);
  const log = readFileSync(argvLog, "utf8");
  assert.match(log, /^ARGC=2$/m);
  assert.match(log, /^ARG=--deploy$/m);
  assert.match(log, /^ARG=--with-dist$/m);
  assert.doesNotMatch(log, /--env/);
  assert.match(log, /^KL_HOST=unset$/m);
});

test("--env=dogfood may appear after other flags", () => {
  const r = run(["--smoke", "--env=dogfood"]);
  assert.equal(r.status, 42, r.stderr);
  const log = readFileSync(argvLog, "utf8");
  assert.match(log, /^ARGC=1$/m);
  assert.match(log, /^ARG=--smoke$/m);
});

test("unknown --env value is rejected before any lane logic", () => {
  const r = run(["--env=staging", "--smoke"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /dogfood\|prod/);
});

test("duplicate --env is rejected", () => {
  const r = run(["--env=dogfood", "--env=prod"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /只能指定一次/);
});

test("--env=prod and default stay on the kl-mirror prod lane (never dispatch to dogfood)", () => {
  // Without a repo/baseline guard in the sandbox the prod lane fails fast on its own
  // preconditions; the contract here is only that the dogfood stub is never reached.
  rmSync(argvLog, { force: true });
  for (const args of [["--env=prod", "--help"], ["--help"]]) {
    const r = run(args);
    assert.notEqual(r.status, 42, `${args.join(" ")} must not dispatch to dogfood`);
    assert.doesNotMatch(r.stderr, /--env 只接受/);
  }
  assert.throws(() => readFileSync(argvLog, "utf8"), /ENOENT/);
});

test("deploy-v5.sh source: dispatch precedes KL_HOST and --env=prod is consumed (zero prod change)", () => {
  const src = readFileSync(DEPLOY_V5, "utf8");
  const dispatch = src.indexOf('exec bash "$_oc_dogfood_script"');
  const klHost = src.indexOf('KL_HOST="${KL_HOST:-kl-mirror}"');
  assert.ok(dispatch > 0 && klHost > dispatch, "dogfood exec must precede KL_HOST default");
  assert.match(src, /prod\) set -- /);
});
