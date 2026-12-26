import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CrossTabSyncEvent } from "../adapters";
import {
  createCrossTabSyncCore,
  createInProcessCrossTabHub,
  createNoopCrossTabSync,
  parseCrossTabEvent,
} from "../chat/crossTabCore";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("parseCrossTabEvent", () => {
  it("accepts the three event kinds and drops anything else", () => {
    assert.deepEqual(
      parseCrossTabEvent({ type: "session_persisted", sessionId: "s", writeEpoch: 2, updatedAt: 9, senderTabId: "t", extra: 1 }),
      { type: "session_persisted", sessionId: "s", writeEpoch: 2, updatedAt: 9, senderTabId: "t" },
    );
    assert.deepEqual(parseCrossTabEvent({ type: "session_deleted", sessionId: "s", senderTabId: "t" }), {
      type: "session_deleted",
      sessionId: "s",
      senderTabId: "t",
    });
    assert.deepEqual(parseCrossTabEvent({ type: "auth_logout", senderTabId: "t" }), { type: "auth_logout", senderTabId: "t" });
    for (const bad of [
      null,
      undefined,
      "x",
      42,
      {},
      { type: "session_persisted" },
      { type: "session_persisted", sessionId: "", writeEpoch: 1, updatedAt: 1, senderTabId: "t" },
      { type: "session_persisted", sessionId: "s", writeEpoch: -1, updatedAt: 1, senderTabId: "t" },
      { type: "session_persisted", sessionId: "s", writeEpoch: NaN, updatedAt: 1, senderTabId: "t" },
      { type: "session_persisted", sessionId: "s", writeEpoch: 1, updatedAt: Infinity, senderTabId: "t" },
      { type: "session_deleted", sessionId: "s" },
      { type: "auth_logout" },
      { type: "evil", sessionId: "s", senderTabId: "t" },
    ]) {
      assert.equal(parseCrossTabEvent(bad), null, JSON.stringify(bad));
    }
  });
});

describe("in-process cross-tab hub (memory transport)", () => {
  it("broadcasts to peers, never to self, and isolates channels", async () => {
    const hub = createInProcessCrossTabHub();
    const a = hub.connect("c1", "tabA");
    const b = hub.connect("c1", "tabB");
    const other = hub.connect("c2", "tabC");
    const gotA: CrossTabSyncEvent[] = [];
    const gotB: CrossTabSyncEvent[] = [];
    const gotC: CrossTabSyncEvent[] = [];
    a.subscribe((e) => gotA.push(e));
    b.subscribe((e) => gotB.push(e));
    other.subscribe((e) => gotC.push(e));
    assert.equal(a.mode, "memory");

    a.publishSessionPersisted({ sessionId: "s1", writeEpoch: 3, updatedAt: 100 });
    a.publishSessionDeleted({ sessionId: "s2" });
    b.publishAuthLogout();
    await tick();

    assert.deepEqual(gotB, [
      { type: "session_persisted", sessionId: "s1", writeEpoch: 3, updatedAt: 100, senderTabId: "tabA" },
      { type: "session_deleted", sessionId: "s2", senderTabId: "tabA" },
    ]);
    assert.deepEqual(gotA, [{ type: "auth_logout", senderTabId: "tabB" }]);
    assert.deepEqual(gotC, []);
  });

  it("isolates a throwing listener and goes quiet after close()", async () => {
    const hub = createInProcessCrossTabHub();
    const a = hub.connect("c", "A");
    const b = hub.connect("c", "B");
    const seen: string[] = [];
    b.subscribe(() => {
      throw new Error("boom");
    });
    const off = b.subscribe((e) => seen.push(e.type));
    a.publishSessionDeleted({ sessionId: "s" });
    await tick();
    assert.deepEqual(seen, ["session_deleted"]);
    off();
    a.publishSessionDeleted({ sessionId: "s" });
    await tick();
    assert.deepEqual(seen, ["session_deleted"]);
    b.close();
    a.publishSessionDeleted({ sessionId: "s" });
    await tick();
    assert.deepEqual(seen, ["session_deleted"]);
    // close 之后 subscribe 返回 noop，publish 静默
    b.subscribe(() => seen.push("late"))();
    b.publishSessionDeleted({ sessionId: "s" });
    a.close();
    a.publishSessionDeleted({ sessionId: "s" });
  });

  it("ignores empty session ids on publish", async () => {
    const hub = createInProcessCrossTabHub();
    const a = hub.connect("c", "A");
    const b = hub.connect("c", "B");
    const seen: unknown[] = [];
    b.subscribe((e) => seen.push(e));
    a.publishSessionPersisted({ sessionId: "", writeEpoch: 1, updatedAt: 1 });
    a.publishSessionDeleted({ sessionId: "" });
    await tick();
    assert.deepEqual(seen, []);
  });
});

describe("core with raw transports", () => {
  it("drops forged/invalid inbound payloads and own-tab echoes", () => {
    let push: (raw: unknown) => void = () => {};
    const posted: unknown[] = [];
    const sync = createCrossTabSyncCore({
      channelName: "x",
      tabId: "me",
      transport: {
        mode: "broadcast",
        post: (p) => posted.push(p),
        listen: (h) => {
          push = h;
          return () => {};
        },
        close: () => {},
      },
    });
    const seen: CrossTabSyncEvent[] = [];
    sync.subscribe((e) => seen.push(e));
    push({ type: "session_deleted", sessionId: "s", senderTabId: "me" });
    push({ type: "session_deleted", sessionId: "s" });
    push("garbage");
    push({ type: "session_deleted", sessionId: "s", senderTabId: "other" });
    assert.equal(seen.length, 1);
    sync.publishSessionDeleted({ sessionId: "s" });
    assert.deepEqual(posted, [{ type: "session_deleted", sessionId: "s", senderTabId: "me" }]);
  });

  it("a transport whose post() throws never breaks the caller", () => {
    const events: string[] = [];
    const sync = createCrossTabSyncCore({
      channelName: "x",
      transport: {
        mode: "storage",
        post: (event) => {
          events.push(event.type);
          throw new Error("quota");
        },
        listen: () => () => { events.push("unlisten"); },
        close: () => {
          events.push("close");
          throw new Error("closing");
        },
      },
    });
    sync.publishSessionPersisted({ sessionId: "s", writeEpoch: 1, updatedAt: 1 });
    sync.close();
    sync.close();
    sync.publishAuthLogout();
    assert.deepEqual(events, ["session_persisted", "unlisten", "close"]);
  });

  it("noop adapter degrades silently", () => {
    const sync = createNoopCrossTabSync("n", "t1");
    assert.equal(sync.mode, "noop");
    assert.equal(sync.tabId, "t1");
    sync.publishAuthLogout();
    sync.subscribe(() => assert.fail("never"))();
    sync.close();
  });
});
