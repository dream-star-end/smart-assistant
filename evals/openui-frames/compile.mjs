// Usage: node --import tsx evals/openui-frames/compile.mjs [worktree]
// Process CPU (not wall clock) for the untrusted-source → checked-program stage.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const root = resolve(process.argv[2] ?? ".");
const mod = await import(pathToFileURL(resolve(root, "packages/web-react/src/components/iui/openui/program.ts")));
const guide = readFileSync(new URL("../../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/ui.md", import.meta.url), "utf8");
const fixtures = Array.from(guide.matchAll(/^```openui\n([\s\S]*?)\n```$/gm), m => m[1]);
assert.equal(fixtures.length, 2);
// This is only the component name lookup used by the compiler; no UI bundle or DOM.
const names = ["Col", "Title", "Slider", "Metric", "Bars", "Segments", "Checkbox", "Trend", "ResetButton"];
const components = Object.fromEntries(names.map(name => [name, true]));

function run() {
  let updates = 0, fragments = 0;
  for (const input of fixtures) {
    const compile = mod.createLocalCompiler?.(components) ??
      ((text, live) => mod.localProgram(text, live, components));
    let previous = "";
    for (let n = 1; n < input.length; n += 3) {
      const result = compile(input.slice(0, n), true);
      if (result.kind === "ready" && previous !== result.source) {
        previous = result.source;
        updates++;
      }
      fragments++;
    }
    const final = compile(input, false);
    assert.equal(final.kind, "ready");
    assert.equal(final.source, input);
  }
  return { updates, fragments };
}
const sample = run();
for (let i = 0; i < 5; i++) run();
const times = [];
for (let i = 0; i < 30; i++) {
  const start = process.cpuUsage();
  run();
  const used = process.cpuUsage(start);
  times.push((used.user + used.system) / 1000);
}
times.sort((a, b) => a - b);
console.log(JSON.stringify({ node: process.version, fixtures: fixtures.length, ...sample, samples: times.length,
  cpuMs: { p50: times[14], p95: times[28] }, times }));
