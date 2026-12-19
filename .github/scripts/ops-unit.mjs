// The Node 20 CLI alphabetizes even explicit files. Use its public runner
// with the npm argv as the single source of membership AND launch order.
import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { run } from "node:test";
import { tap } from "node:test/reporters";

const [mode, ...files] = process.argv.slice(2);
assert.equal(mode, "--test");
assert.ok(files.length, "empty ops test batch");
const pending = new Set(files.map(file => resolve(file)));
assert.equal(pending.size, files.length, "duplicate ops test file");
for (const file of files) {
  assert.match(file, /^scripts\/(?:gardening\/)?__tests__\/[\w-]+\.test\.ts$/);
  assert.ok(lstatSync(file).isFile(), `invalid ops test file: ${file}`);
}

// Same per-file process isolation and concurrency as node --test. Child
// processes inherit --import tsx. Do not let an empty file's synthetic
// file-level pass count as a test, even if other files ran successfully.
const stream = run({ files, concurrency: true });
stream.on("test:fail", event => {
  if (!event.todo) process.exitCode = 1;
});
stream.on("test:pass", event => {
  if (!event.file || event.skip || event.todo || event.details.type === "suite") return;
  const file = resolve(event.file);
  if (event.name !== file && !files.includes(event.name)) pending.delete(file);
});
await pipeline(stream, tap, process.stdout);
if (pending.size) {
  console.error("Ops files without a passing test:", [...pending].join(", "));
  process.exitCode = 1;
}
