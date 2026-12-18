import assert from "node:assert/strict";
import { test } from "node:test";
import { samplePreflight as data } from "./hostMoveFixture.js";
import { createHostMoveInspector } from "../hostMoveInspector.js";

test("bounded fixed executable, concurrent requests coalesced, no ambient secrets or stale cache", async () => {
  let calls = 0;
  const inspect = createHostMoveInspector(async (file, args, opts) => {
    ++calls;
    assert.equal(file, "/usr/bin/timeout");
    assert.deepEqual(args, ["--kill-after=2s", "12s", "/usr/bin/python3", "-EsB",
      "scripts/host-move/source_plan.py", "--selfhost"]);
    assert.deepEqual(opts.env, { PATH: "/usr/bin:/usr/sbin:/bin", LC_ALL: "C" });
    assert.equal(opts.cwd, "/opt/openclaude/openclaude-v5-selfhost-live");
    assert.equal(opts.timeout, 15_000);
    assert.equal(opts.maxBuffer, 16_384);
    return { stdout: JSON.stringify(data), stderr: "private-marker" };
  });
  assert.deepEqual(await Promise.all([inspect(), inspect()]), [data, data]);
  await assert.rejects(inspect(), { status: 429 });
  assert.equal(calls, 1);
});

test("failed, unredacted, malformed, contradictory or promotable observations never escape", async () => {
  for (const response of [
    undefined, null, { ...data, source: "private-marker" }, { ...data, issues: [] },
    { ...data, volumes: { ...data.volumes, observed: 54 } },
    { ...data, volumes: { ...data.volumes, issues: { "private-marker": 1 } }, issues: [...data.issues, "volumes"] },
    { ...data, backup: { ...data.backup, full: { ...data.backup.full, result: "private-marker" } } },
    { ...data, canCutover: true }, { ...data, requires: [] },
  ]) {
    const inspect = createHostMoveInspector(async () => {
      if (response === undefined) throw new Error("private-marker");
      return { stdout: JSON.stringify(response), stderr: "private-marker" };
    });
    await assert.rejects(inspect(), (err: Error & { status?: number }) =>
      err.status === 503 && !err.message.includes("private-marker"));
  }
});
