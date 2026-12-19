// Scheduling hints only: the NUL-delimited find result owns membership.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const spec = process.argv[2];
if (spec !== "" && !/^(?:[12]\/2|[1-5]\/5)$/.test(spec)) {
  console.error("::error::invalid GATEWAY_UNIT_SHARD (expected K/2 or K/5)");
  process.exit(2);
}
const files = readFileSync(0, "utf8").split("\0");
assert.equal(files.pop(), "", "incomplete gateway file list");
assert.ok(files.length && files.every(f => f && !/[\r\n]/.test(f)), "invalid gateway file list");
assert.equal(new Set(files).size, files.length, "duplicate gateway test");

function partition() {
  if (!spec) return files; // Preserve the default local order.
  const part = Number(spec[0]) - 1;
  files.sort();
  if (spec.endsWith("/2")) return files.filter((_, i) => i % 2 === part);

  // Estimated median file wall times >=3s (ms) from runs 50537625495,
  // 50542578275, 50547907130, 50548582106, 50549743268, 50550368639.
  // Subtract 9s for the removed cc5SshHost teardown repeats (OCV5-1435).
  // Short/new files get the mean of the short group.
  // LPT suits the serial runner; the fifth runner also runs the CLI.
  const weights = JSON.parse(readFileSync(new URL("./gateway-unit-weights.json", import.meta.url), "utf8"));
  const cost = file => weights[file] ?? 924;
  const load = [0, 0, 0, 0, 1350];
  const groups = load.map(() => []);
  // Stable path tie-break, independent of checkout/discovery order.
  for (const file of files.sort((a, b) => cost(b) - cost(a))) {
    const ms = cost(file);
    assert.ok(Number.isSafeInteger(ms) && ms > 0, "invalid gateway timing");
    const empty = groups.findIndex(group => !group.length);
    const i = empty === -1 ? load.indexOf(Math.min(...load)) : empty;
    groups[i].push(file);
    load[i] += ms;
  }
  assert.ok(groups.every(group => group.length), "empty gateway shard");
  return groups[part].sort();
}

const selected = partition();
assert.ok(selected.length, "empty gateway shard");
process.stdout.write(selected.join("\n") + "\n");
