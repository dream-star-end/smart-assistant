import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Job } from "./contract.js";
import { readResult } from "./service.js";

const id = randomUUID();
const job: Job = {
  id, userId: 3, sessionKey: "agent:main:webchat:dm:origin", status: "completed",
  spec: { title: "轨迹", engine: "python", script: "private-code", inputCsv: "raw,data\n1,2", params: { x: 3 } },
  createdAt: new Date(1000).toISOString(), startedAt: null, finishedAt: new Date(2000).toISOString(),
  progress: 100, cancelRequested: false, resultCsv: "x,y\n3,4", error: "private-error",
  parentId: randomUUID(), position: null,
};
const fields = { id, title: "轨迹", engine: "python", progress: 100 };

function deps(row: Job) {
  return {
    get: async (uid: number, requested: string) => uid === 3 && requested === id ? row : null,
    validateOrigin: async (uid: number, peer: string) => uid === 3 && peer === "origin",
  };
}

test("auto-render returns only the card fields and the completed table", async () => {
  for (const sessionKey of [job.sessionKey, "origin", null]) {
    const result = await readResult(3, id, "origin", deps({ ...job, sessionKey }));
    assert.deepEqual(result, { status: 200, body: { job: {
      ...fields, status: "completed", resultCsv: "x,y\n3,4",
    } } });
  }
  for (const status of ["queued", "running", "failed", "cancelled", "timed_out"] as const) {
    const result = await readResult(3, id, "origin", deps({ ...job, status }));
    assert.deepEqual(result, { status: 200, body: { job: { ...fields, status } } });
  }
});

test("result reads bind an exact private receipt to its active web DM, never to the latest session", async () => {
  const missing = await readResult(3, randomUUID(), "origin", deps(job));
  assert.equal(missing.status, 404);
  for (const peer of ["other", "agent:main:webchat:dm:origin", "../origin", "", null]) {
    assert.deepEqual(await readResult(3, id, peer, deps(job)), missing);
  }
  for (const sessionKey of ["other", "agent:main:webchat:group:origin", "agent:main:im:dm:origin", ""]) {
    assert.deepEqual(await readResult(3, id, "origin", deps({ ...job, sessionKey })), missing);
  }
  assert.deepEqual(await readResult(3, id, "origin", { ...deps(job), validateOrigin: async () => false }), missing);
  const silent = deps({ ...job, sessionKey: null });
  assert.deepEqual(await readResult(4, id, "origin", silent), missing);
  assert.deepEqual(await readResult(3, randomUUID(), "origin", silent), missing);
  assert.equal((await readResult(3, id, "other", silent)).status, 200);
});
