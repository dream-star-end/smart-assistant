import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostMoveDrill } from "../hostMoveDrill.js";
import { sampleDrill as data } from "./hostMoveFixture.js";

const evidence = {
  profiles: 2, cases: 4, volumes: 10, missed: 3, peakMiB: 600, peakTasks: 18,
  oom: 0, servicesStable: true, cleaned: true, sha256: "a".repeat(64),
};
const finished = { ...data, state: "passed", phase: "complete", evidence };

test("fixed isolated controller: bounded calls, GET coalesced, concurrent and repeated starts denied", async () => {
  const calls: string[] = [];
  const { getHostMoveDrill, startHostMoveDrill } = createHostMoveDrill(async (file, args, opts) => {
    assert.equal(file, "/usr/bin/timeout");
    const action = calls.length === 0 ? "--status" : "--start";
    calls.push(action);
    assert.deepEqual(args, ["--kill-after=2s", "12s", "/usr/bin/python3", "-EsB",
      "scripts/host-move/rehearsal_ctl.py", action]);
    assert.deepEqual(opts, {
      cwd: "/opt/openclaude/openclaude-v5-selfhost-live",
      env: { PATH: "/usr/bin:/usr/sbin:/bin", LC_ALL: "C" },
      timeout: 15_000, maxBuffer: 16_384,
    });
    return { stdout: JSON.stringify(data), stderr: "private-marker" };
  });
  assert.deepEqual(await Promise.all([getHostMoveDrill(), getHostMoveDrill()]), [data, data]);
  await assert.rejects(getHostMoveDrill(), { status: 429 });
  const start = startHostMoveDrill();
  await assert.rejects(startHostMoveDrill(), { status: 429 });
  assert.deepEqual(await start, data);
  await assert.rejects(startHostMoveDrill(), { status: 429 });
  assert.deepEqual(calls, ["--status", "--start"]);
});

test("valid historical evidence is not attributed to a newer release; idle and negative states remain visible", async () => {
  const idle = {
    ...data, state: "idle", runId: null, runRelease: null, updatedAt: null, phase: "none", capacity: null,
  };
  for (const value of [
    idle, { ...idle, state: "unconfigured", configured: false }, { ...finished, release: "f".repeat(40) },
    { ...data, state: "running", phase: "isolation" }, { ...data, state: "failed", reason: "policy" },
    { ...data, state: "interrupted", reason: "interrupted" },
  ]) {
    const client = createHostMoveDrill(async () => ({ stdout: JSON.stringify(value), stderr: "" }));
    assert.deepEqual(await client.getHostMoveDrill(), value);
  }
});

test("no leaked command errors, false success, bad metrics, extra fields, or automatic POST retry", async () => {
  for (const value of [
    undefined, null, { ...data, target: "private-marker" }, { ...data, runId: null },
    { ...data, configured: false }, { ...data, updatedAt: "2026-12-19T02:00:00+01:00" },
    { ...data, state: "failed" }, { ...data, state: "idle" }, { ...data, reason: "private-marker" },
    { ...data, capacity: { ...data.capacity, shortfallBytes: 0 } }, { ...data, canCutover: true },
    { ...data, synthetic: false }, { ...data, evidence }, { ...finished, evidence: null },
    ...[{ oom: 1 }, { cases: 3 }, { peakTasks: 129 }, { peakMiB: 3073 },
      { cleaned: false }, { servicesStable: false }, { log: "private-marker" }]
      .map((change) => ({ ...finished, evidence: { ...evidence, ...change } })),
  ]) {
    let calls = 0;
    const client = createHostMoveDrill(async () => {
      ++calls;
      if (value === undefined) throw new Error("private-marker");
      return { stdout: JSON.stringify(value), stderr: "private-marker" };
    });
    await assert.rejects(client.startHostMoveDrill(), (err: Error & { status?: number }) =>
      err.status === 503 && !err.message.includes("private-marker"));
    assert.equal(calls, 1);
  }
});
