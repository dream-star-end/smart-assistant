import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StoredSessionRecord } from "../adapters";
import { createMemorySessionBacking, createMemorySessionStorage } from "../hosts/memorySessionStorage";

function session(id: string, epoch: number | undefined, extra: Partial<StoredSessionRecord> = {}): StoredSessionRecord {
  return {
    id,
    agentId: "a",
    title: `t${epoch ?? 0}`,
    messages: [],
    createdAt: 1,
    lastAt: 1,
    ...(epoch === undefined ? {} : { _writeEpoch: epoch }),
    ...extra,
  };
}

const payload = (id: string) =>
  ({
    type: "message",
    sessionId: "s",
    agentId: "a",
    idempotencyKey: `${id}:0`,
    ts: 1,
    content: { text: "hi" },
  }) as never;

describe("SessionStorageAdapter (memory reference) — _writeEpoch guard", () => {
  it("a stale debounce write from tab A cannot overwrite tab B's newer snapshot", async () => {
    const backing = createMemorySessionBacking();
    const newerSeen: StoredSessionRecord[] = [];
    const tabA = createMemorySessionStorage("u1", { backing, onRemoteNewerSession: (s) => newerSeen.push(s) });
    const tabB = createMemorySessionStorage("u1", { backing });

    assert.deepEqual(await tabB.putSessionWithResult(session("s", 5)), { written: true, writeEpoch: 5 });
    const res = await tabA.putSessionWithResult(session("s", 4));
    assert.equal(res.written, false);
    assert.equal(res.writeEpoch, 5);
    assert.equal(res.newerRemote?.title, "t5");
    assert.equal(newerSeen.length, 1);
    assert.equal((await tabA.getSession("s"))?._writeEpoch, 5);

    assert.equal((await tabA.putSessionWithResult(session("s", 6))).written, true);
    assert.equal((await tabB.getSession("s"))?.title, "t6");
    // durable path runs the very same guard
    await tabA.putSessionDurably(session("s", 3));
    assert.equal((await tabA.getSession("s"))?._writeEpoch, 6);
    assert.equal(newerSeen.length, 2);
  });

  it("never leaks journal-only fields into the session row and does not alias caller objects", async () => {
    const store = createMemorySessionStorage("u1");
    const input = session("s", 1, { _pendingDispatches: [{ msgId: "m", payload: payload("m"), enqueuedAt: 1 }] });
    await store.putSession(input);
    input.title = "mutated-after-write";
    const row = await store.getSession("s");
    assert.equal(row?.title, "t1");
    assert.equal(row?._pendingDispatches, undefined);
  });

  it("rejects unusable identities with the same contract as the IndexedDB store", async () => {
    const store = createMemorySessionStorage("u1");
    assert.deepEqual(await store.putSessionWithResult({ ...session("", 2) }), { written: false, writeEpoch: 2 });
    await assert.rejects(store.putSessionDurably(session("", 1)), /session id is required/);
    await assert.rejects(store.putPendingDispatch("", { msgId: "m", payload: payload("m"), enqueuedAt: 1 }), /identity/);
    await assert.rejects(store.putPendingControl({ kind: "control" } as never), /identity/);
  });
});

describe("SessionStorageAdapter (memory reference) — durable journals", () => {
  it("hydrates pending dispatches / controls into sessions and honours settlement", async () => {
    const store = createMemorySessionStorage("u1");
    await store.putSession(session("s", 1));
    await store.putPendingDispatch("s", { msgId: "m1", payload: payload("m1"), enqueuedAt: 10 });
    await store.putPendingDispatch("orphan", { msgId: "m2", payload: payload("m2"), enqueuedAt: 5 });
    await store.putPendingControl({
      kind: "control",
      sessId: "s",
      controlId: "c1",
      controlKind: "stop",
      agentId: "a",
      payload: { type: "control.stop", controlId: "c1" } as never,
      enqueuedAt: 20,
      attempt: 0,
    });
    const all = await store.getAllForHydration();
    const s = all.find((x) => x.id === "s");
    assert.deepEqual(s?._pendingDispatches?.map((p) => p.msgId), ["m1"]);
    assert.deepEqual(s?._pendingControls?.map((c) => c.controlId), ["c1"]);
    assert.ok(all.some((x) => x.id === "orphan"));
    assert.deepEqual((await store.getPendingDispatches()).map((p) => p.msgId), ["m2", "m1"]);

    await store.deletePendingDispatch("s", "m1", { terminal: true });
    await store.deletePendingControl("s", "c1");
    const after = (await store.getAllForHydration()).find((x) => x.id === "s");
    assert.equal(after?._pendingDispatches, undefined);
    assert.equal(after?._pendingControls, undefined);
    assert.deepEqual(after?._settledDispatchMsgIds, ["m1"]);
  });

  it("two tabs cannot both claim the same dispatch for the chat channel", async () => {
    const backing = createMemorySessionBacking();
    const a = createMemorySessionStorage("u1", { backing, ownerId: "tabA" });
    const b = createMemorySessionStorage("u1", { backing, ownerId: "tabB" });
    const item = { msgId: "m", payload: payload("m"), enqueuedAt: 1 };
    await a.putPendingDispatch("s", item);
    const first = await a.claimPendingDispatch("s", item, { channel: "chat", claimToken: "tokA" });
    assert.equal(first.status, "acquired");
    const second = await b.claimPendingDispatch("s", item, { channel: "chat", claimToken: "tokB" });
    assert.equal(second.status, "conflict_other_channel");
    await a.deletePendingDispatch("s", "m", { terminal: true });
    const third = await b.claimPendingDispatch("s", item, { channel: "chat", claimToken: "tokB" });
    assert.equal(third.status, "conflict_settled");
  });

  it("deleteSession removes the session and its journals; wipe kills the store (privacy)", async () => {
    const store = createMemorySessionStorage("u1");
    await store.putSession(session("s", 1));
    await store.putPendingDispatch("s", { msgId: "m", payload: payload("m"), enqueuedAt: 1 });
    await store.deleteSession("s");
    assert.equal(await store.getSession("s"), undefined);
    assert.deepEqual(await store.getPendingDispatches(), []);

    await store.putSession(session("t", 1));
    await store.wipe();
    // wipe 之后 final flush 不能把会话写回刚清空的命名空间
    assert.deepEqual(await store.putSessionWithResult(session("t", 9)), { written: false, writeEpoch: 9 });
    assert.deepEqual(await store.getAll(), []);
    await assert.rejects(store.putPendingControl({} as never), /closed/);
    store.close();
  });
});
