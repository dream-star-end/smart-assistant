import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Job } from "./contract.js";
import { deliverNotice, validateOrigin } from "./notice.js";

type Deps = NonNullable<Parameters<typeof deliverNotice>[2]>;
const id = randomUUID();
const job: Job = {
  id, userId: 3, sessionKey: "agent:main:webchat:dm:origin", status: "completed",
  spec: { engine: "octave", script: "private-code", params: { x: 1 }, title: "untrusted-title" },
  createdAt: new Date(1000).toISOString(), startedAt: new Date(2000).toISOString(),
  finishedAt: new Date(3000).toISOString(), progress: 100, cancelRequested: false,
  error: "untrusted-error", resultCsv: "private-data", position: null, parentId: null,
};

function fixture() {
  const messages = new Map<string, Parameters<Deps["append"]>[2]>();
  const hints: Record<string, unknown>[] = [];
  const deps: Deps = {
    classify: async refs => refs.map(ref => ({
      ...ref, state: ref.userId === "c:3" && ref.sessionId === "origin" ? "active" : "missing",
    })),
    append: async (session, owner, message) => {
      if (session !== "origin" || owner !== "c:3") return { applied: false, reason: "session_not_found" };
      if (messages.has(message.id)) return { applied: false, reason: "already_exists" };
      messages.set(message.id, message);
      return { applied: true };
    },
  };
  const send = (uid: bigint, frame: Record<string, unknown>) => {
    assert.equal(uid, 3n);
    assert.ok(messages.size, "append before broadcast");
    hints.push(frame);
  };
  return { messages, deps, hints, send };
}

test("only existing web DM origins in the authenticated namespace are accepted", async () => {
  const { deps } = fixture();
  assert.equal(await validateOrigin(3, "agent:main:webchat:dm:origin", deps), true);
  assert.equal(await validateOrigin(3, "origin", deps), true);
  assert.equal(await validateOrigin(4, "origin", deps), false);
  for (const key of ["", "agent:main:webchat:group:origin", "agent:main:im:dm:origin",
    "agent:main:main", "agent::webchat:dm:origin", "agent:main:webchat:dm:origin:extra", "../origin"]) {
    assert.equal(await validateOrigin(3, key, deps), false);
  }
});

test("lost ACK reuses one immutable result id; no source, result or errors reach the message or frame", async () => {
  const { messages, hints, deps, send } = fixture();
  assert.equal(await deliverNotice(job, send, deps), true);
  assert.equal(await deliverNotice({ ...job, sessionKey: "origin" }, send, deps), true);
  assert.equal(messages.size, 1);
  const msg = messages.get("science-result:" + id)!;
  assert.equal(msg.role, "assistant");
  assert.equal(msg.ts, 3000);
  assert.ok(msg.text?.includes(`ScienceBoard("计算结果","linked",[],[],[],"","","","","${id}")`));
  assert.doesNotMatch(msg.text!, /private-|untrusted-/);
  assert.deepEqual(hints[0], { type: "sys.science_result", sessionId: "origin", jobId: id, ts: 3000 });
});

test("foreign, invalid, cancelled, timed-out and deleted jobs cannot advertise a result", async () => {
  const { messages, hints, deps, send } = fixture();
  for (const patch of [{ userId: 4 }, { sessionKey: null }, { finishedAt: null },
    { id: id + '")' }, { status: "running" as const }]) {
    assert.equal(await deliverNotice({ ...job, ...patch }, send, deps), false);
  }
  assert.equal(await deliverNotice(job, send, {
    ...deps, append: async () => ({ applied: false, reason: "session_deleted" }),
  }), true);
  assert.equal(hints.length, 0);
  for (const status of ["cancelled", "timed_out", "failed"] as const) {
    await deliverNotice({ ...job, status, id: randomUUID() }, send, deps);
  }
  assert.equal(messages.size, 3);
  for (const m of messages.values()) {
    assert.doesNotMatch(m.text!, /private-|untrusted-|ScienceBoard|计算池|工作台/);
    assert.match(m.text!, /在这里/);
  }
});
