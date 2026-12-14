// OCV5-1263. The workspace command, not the timing sample, owns membership.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const root = join(dirname(script), "../..");
const web = join(root, "packages/web-react");
const mainArgs = ["--test", "--test-concurrency=4"];
const nodeTest = /^browser-tests\/[\w.-]+\.node-test\.mjs$/;

// Mean top-level TAP ms/file from jobs 151397627536 and 152045063928.
// Simulate Node 20 discovery order, not argv order: a long file starting
// late can dominate a shard even when the three totals are identical.
function balance(files, weights) {
  const cost = (file) => weights[file] ?? 25000;
  const groups = [[], [], []];
  const estimate = (i, file) => {
    // run.mjs on 1; session-display and the final pair on 3.
    const workers = Array(4).fill([72000, 0, 57000][i]);
    for (const name of [...groups[i], file].sort()) {
      workers[workers.indexOf(Math.min(...workers))] += cost(name);
    }
    return Math.max(...workers);
  };
  // Seed each runner with one large test, then minimize predicted finish.
  for (const file of [...files].sort((a, b) => cost(b) - cost(a))) {
    const seed = groups.some((g) => !g.length);
    const scores = groups.map((g, i) => seed && g.length ? Infinity : estimate(i, file));
    groups[scores.indexOf(Math.min(...scores))].push(file);
  }
  return groups;
}

export function plan(command, weights) {
  const stages = command.split(/\s*&&\s*/).map((s) => s.trim().split(/\s+/));
  assert.equal(stages.length, 4, "unexpected browser stages");
  const [first, main, display, last] = stages;
  assert.deepEqual(first, ["node", "browser-tests/run.mjs"]);
  assert.deepEqual(main.slice(0, 3), ["node", ...mainArgs]);
  assert.deepEqual(display, ["node", "browser-tests/session-display/run.mjs"]);
  assert.deepEqual(last.slice(0, 2), ["node", "--test"]);
  const files = main.slice(3), end = last.slice(2);
  assert.ok(files.length >= 3 && end.length > 0, "empty browser group");
  const tests = [...files, ...end];
  assert.ok(tests.every((f) => nodeTest.test(f)), "only explicit browser test paths supported");
  assert.equal(new Set(tests).size, tests.length, "duplicate browser test");
  const groups = balance(files, weights);
  assert.deepEqual(groups.flat().sort(), [...files].sort());
  const parts = groups.map((g) => [[...mainArgs, ...g]]);
  parts[0].unshift(first.slice(1));
  parts[2].push(display.slice(1), last.slice(1));
  return parts;
}

function run(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main(args) {
  if (!args.length) {
    // Preserve local check:v5 and the complete, unsplit workspace lifecycle.
    assert.ok(process.env.npm_execpath, "run via npm run test:browser");
    return run([process.env.npm_execpath, "run", "--workspace", "@openclaude/web-react", "test:browser"], root);
  }
  assert.ok(args.length === 2 && args[0] === "--part" && /^[123]\/3$/.test(args[1]),
    "usage: npm run test:browser -- --part K/3");
  const part = Number(args[1][0]);
  const pkg = JSON.parse(readFileSync(join(web, "package.json"), "utf8"));
  const weights = JSON.parse(readFileSync(new URL("browser-weights.json", import.meta.url), "utf8"));
  const parts = plan(pkg.scripts["test:browser"], weights);
  for (const argv of parts[part - 1]) {
    console.log("[browser %s] node %s", args[1], argv.join(" "));
    run(argv, web);
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    const { GITHUB_SHA, GITHUB_OUTPUT } = process.env;
    assert.match(GITHUB_SHA, /^[0-9a-f]{40}$/);
    appendFileSync(GITHUB_OUTPUT, "part" + part + "=" + part + ":" + GITHUB_SHA + "\n");
  }
}

if (process.argv[1] && process.argv[1] !== "-" && realpathSync(process.argv[1]) === script) main(process.argv.slice(2));
