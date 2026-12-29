import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DISPATCH_ADMISSION_ACK_TIMEOUT_MS,
  DISPATCH_ADMISSION_PROBE_TIMEOUT_MS,
  DISPATCH_ADMISSION_SECOND_WAIT_MS,
  DISPATCH_PERSIST_TIMEOUT_MS,
  WS_CLOSE_CODE_STALLED,
} from "./pure";
import { SessionStore } from "./sessionIdbStore";
import { ChatSocket, type ChatSocketDeps } from "./socket";
import type { InboundMessage } from "./frames";

class FakeWS {
  static instances: FakeWS[] = [];
  static autoPong = true;
  readyState = 0;
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(public url: string, public protocols?: string | string[]) {
    FakeWS.instances.push(this);
  }

  open(withRelayReady = true) {
    this.readyState = 1;
    this.onopen?.();
    if (withRelayReady) {
      this.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready" }) });
    }
  }

  send(data: string) {
    this.sent.push(data);
    try {
      const f = JSON.parse(data) as { type?: string; id?: number };
      if (f.type === "ping" && FakeWS.autoPong) {
        const id = f.id;
        queueMicrotask(() => {
          if (this.readyState === 1) {
            this.onmessage?.({ data: JSON.stringify({ type: "pong", id }) });
          }
        });
      }
    } catch {
      /* ignore */
    }
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function makeSocket(overrides: Partial<ChatSocketDeps> = {}): ChatSocket {
  return new ChatSocket({
    getToken: () => "tok",
    getAuthEpoch: () => 1,
    silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
    onAuthExpired: () => {},
    ...overrides,
  });
}

function inboundMessages(ws: FakeWS): Array<Record<string, unknown>> {
  return ws.sent
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((f) => f.type === "inbound.message");
}

function samplePayload(sessId: string, msgId: string): InboundMessage {
  return {
    type: "inbound.message",
    channel: "webchat",
    peer: { id: sessId, kind: "dm" },
    agentId: "main",
    clientMessageId: msgId,
    idempotencyKey: `web:${msgId}:0`,
    content: { text: "hello" },
    ts: Date.now(),
  };
}

/** Minimal scriptable mock IDBFactory for simulating mobile open/tx hangs and db.onclose. */
function createScriptedIdbFactory(opts: {
  openBehavior: (callIndex: number, req: Record<string, unknown>) => void;
}) {
  let openCalls = 0;
  const factory = {
    open: (_name: string, _version?: number) => {
      openCalls += 1;
      const req: Record<string, unknown> = {
        result: null,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      const callIdx = openCalls;
      queueMicrotask(() => opts.openBehavior(callIdx, req));
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
  return { factory, getOpenCalls: () => openCalls };
}

function createMockDb(behavior: {
  onTransaction?: (storeNames: string | string[], mode: IDBTransactionMode) => IDBTransaction;
  hangTx?: boolean;
  throwInvalidState?: boolean;
}) {
  const data = new Map<string, Map<string, unknown>>();
  const ensureStore = (name: string) => {
    let s = data.get(name);
    if (!s) {
      s = new Map();
      data.set(name, s);
    }
    return s;
  };
  let closed = false;
  const db: Record<string, unknown> = {
    objectStoreNames: { contains: () => true },
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    close: () => {
      closed = true;
    },
    isClosed: () => closed,
    transaction: (storeNames: string | string[], mode: IDBTransactionMode) => {
      if (behavior.throwInvalidState) {
        const err = new Error("The database connection is closing.");
        err.name = "InvalidStateError";
        throw err;
      }
      if (behavior.onTransaction) return behavior.onTransaction(storeNames, mode);
      const tx: Record<string, unknown> = {
        error: null,
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        aborted: false,
        abort: () => {
          tx.aborted = true;
        },
        objectStore: (name: string) => {
          const store = ensureStore(name);
          return {
            get: (key: string) => {
              const req: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              if (!behavior.hangTx) {
                queueMicrotask(() => {
                  req.result = store.get(key);
                  (req.onsuccess as (() => void) | null)?.();
                });
              }
              return req;
            },
            put: (value: unknown, key: string) => {
              store.set(key, value);
              const req: Record<string, unknown> = {
                result: key,
                error: null,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              if (!behavior.hangTx) {
                queueMicrotask(() => {
                  (req.onsuccess as (() => void) | null)?.();
                });
              }
              return req;
            },
            delete: (key: string) => {
              store.delete(key);
              const req: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              if (!behavior.hangTx) {
                queueMicrotask(() => {
                  (req.onsuccess as (() => void) | null)?.();
                });
              }
              return req;
            },
          };
        },
      };
      if (!behavior.hangTx) {
        // Complete after chained get -> get -> put microtasks settle.
        setTimeout(() => {
          if (!tx.aborted) (tx.oncomplete as (() => void) | null)?.();
        }, 5);
      }
      return tx as unknown as IDBTransaction;
    },
  };
  return db;
}

describe("OCV5-1157: IdbKV anti-hang & db.onclose self-heal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("silently hung indexedDB.open() times out and resets dbp so a subsequent open succeeds", async () => {
    const healthyDb = createMockDb({});
    const scripted = createScriptedIdbFactory({
      openBehavior: (callIdx, req) => {
        if (callIdx === 1) {
          // Simulates mobile Safari/WebView never firing onsuccess/onerror/onblocked.
          return;
        }
        req.result = healthyDb;
        (req.onsuccess as (() => void) | null)?.();
      },
    });
    const store = new SessionStore("u-open-hang", scripted.factory, {
      openTimeoutMs: 30,
      txTimeoutMs: 30,
    });
    const payload = samplePayload("s1", "m-open-1");
    await expect(
      store.claimPendingDispatch(
        "s1",
        { msgId: "m-open-1", payload, enqueuedAt: Date.now() },
        { channel: "chat", claimToken: "chat:1" },
      ),
    ).rejects.toThrow("indexeddb unavailable");
    expect(scripted.getOpenCalls()).toBe(1);

    // Second attempt opens cleanly once IDB responds.
    const second = await store.claimPendingDispatch(
      "s1",
      { msgId: "m-open-1", payload, enqueuedAt: Date.now() },
      { channel: "chat", claimToken: "chat:1" },
    );
    expect(second.status).toBe("acquired");
    expect(scripted.getOpenCalls()).toBe(2);
    store.close();
  });

  test("hung readwrite IDBTransaction times out, invalidates wedged DB handle, and recovers on next claim", async () => {
    const hungDb = createMockDb({ hangTx: true });
    const healthyDb = createMockDb({});
    const scripted = createScriptedIdbFactory({
      openBehavior: (callIdx, req) => {
        req.result = callIdx === 1 ? hungDb : healthyDb;
        (req.onsuccess as (() => void) | null)?.();
      },
    });
    const store = new SessionStore("u-tx-hang", scripted.factory, {
      openTimeoutMs: 50,
      txTimeoutMs: 30,
    });
    const payload = samplePayload("s1", "m-tx-1");
    await expect(
      store.claimPendingDispatch(
        "s1",
        { msgId: "m-tx-1", payload, enqueuedAt: Date.now() },
        { channel: "chat", claimToken: "chat:tx1" },
      ),
    ).rejects.toThrow("indexeddb transaction timeout");
    expect((hungDb.isClosed as () => boolean)()).toBe(true);

    // Next claim reopens a fresh DB handle and succeeds.
    const next = await store.claimPendingDispatch(
      "s1",
      { msgId: "m-tx-1", payload, enqueuedAt: Date.now() },
      { channel: "chat", claimToken: "chat:tx1" },
    );
    expect(next.status).toBe("acquired");
    expect(scripted.getOpenCalls()).toBe(2);
    store.close();
  });

  test("db.onclose invalidates cached handle so next claim transparently reopens DB", async () => {
    const db1 = createMockDb({});
    const db2 = createMockDb({});
    const scripted = createScriptedIdbFactory({
      openBehavior: (callIdx, req) => {
        req.result = callIdx === 1 ? db1 : db2;
        (req.onsuccess as (() => void) | null)?.();
      },
    });
    const store = new SessionStore("u-onclose", scripted.factory, {
      openTimeoutMs: 50,
      txTimeoutMs: 50,
    });
    const p1 = samplePayload("s1", "m-c1");
    const r1 = await store.claimPendingDispatch(
      "s1",
      { msgId: "m-c1", payload: p1, enqueuedAt: Date.now() },
      { channel: "chat", claimToken: "chat:c1" },
    );
    expect(r1.status).toBe("acquired");
    expect(scripted.getOpenCalls()).toBe(1);

    // Simulate mobile browser terminating idle DB connection in background.
    (db1.onclose as (() => void) | null)?.();

    const p2 = samplePayload("s2", "m-c2");
    const r2 = await store.claimPendingDispatch(
      "s2",
      { msgId: "m-c2", payload: p2, enqueuedAt: Date.now() },
      { channel: "chat", claimToken: "chat:c2" },
    );
    expect(r2.status).toBe("acquired");
    expect(scripted.getOpenCalls()).toBe(2);
    store.close();
  });

  test("InvalidStateError on silently closed DB invalidates handle and next claim reopens cleanly", async () => {
    const closedDb = createMockDb({ throwInvalidState: true });
    const freshDb = createMockDb({});
    const scripted = createScriptedIdbFactory({
      openBehavior: (callIdx, req) => {
        req.result = callIdx === 1 ? closedDb : freshDb;
        (req.onsuccess as (() => void) | null)?.();
      },
    });
    const store = new SessionStore("u-invalidstate", scripted.factory, {
      openTimeoutMs: 50,
      txTimeoutMs: 50,
    });
    const p1 = samplePayload("s1", "m-inv-1");
    await expect(
      store.claimPendingDispatch(
        "s1",
        { msgId: "m-inv-1", payload: p1, enqueuedAt: Date.now() },
        { channel: "chat", claimToken: "chat:inv1" },
      ),
    ).rejects.toThrow("closing");

    const r2 = await store.claimPendingDispatch(
      "s1",
      { msgId: "m-inv-1", payload: p1, enqueuedAt: Date.now() },
      { channel: "chat", claimToken: "chat:inv1" },
    );
    expect(r2.status).toBe("acquired");
    expect(scripted.getOpenCalls()).toBe(2);
    store.close();
  });
});

describe("OCV5-1157: persisting timeout, epoch fence, and stale reconnect recovery", () => {
  afterEach(() => {
    FakeWS.instances = [];
    FakeWS.autoPong = true;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("local-tab send with hung claimPendingDispatch degrades online after timeout and ignores stale resolution", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let resolveStaleClaim!: (v: { status: "acquired" }) => void;
    const claimPendingDispatch = vi.fn(
      () =>
        new Promise<{ status: "acquired" }>((resolve) => {
          resolveStaleClaim = resolve;
        }),
    );
    const sock = makeSocket({ claimPendingDispatch });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "不卡死发送" });
    expect(sock.offlineQueue[0]?.state).toBe("persisting");
    expect(inboundMessages(ws)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(DISPATCH_PERSIST_TIMEOUT_MS);
    expect(inboundMessages(ws)).toHaveLength(1);
    expect(sock.offlineQueue[0]?.state).toBe("awaiting_admission");

    // Late resolution of hung claim must be ignored (no duplicate WS send).
    resolveStaleClaim({ status: "acquired" });
    await vi.advanceTimersByTimeAsync(0);
    expect(inboundMessages(ws)).toHaveLength(1);

    const cmid = sock.offlineQueue[0]!.msgId;
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        peer: { id: "s1", kind: "dm" },
        clientMessageId: cmid,
      }),
    });
    expect(sock.offlineQueue).toHaveLength(0);
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });

  test("cross-tab hydrated item with hung claimPendingDispatch reverts to queued without blind WS send", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const claimPendingDispatch = vi.fn(() => new Promise<never>(() => {}));
    const sock = makeSocket({ claimPendingDispatch });
    const msgId = "m-cross-1";
    const payload = samplePayload("s-cross", msgId);
    sock.loadStored({
      id: "s-cross",
      agentId: "main",
      title: "跨标签会话",
      messages: [
        {
          id: msgId,
          role: "user",
          text: "hello",
          status: "queued",
          ts: payload.ts,
        },
      ],
      createdAt: payload.ts,
      lastAt: payload.ts,
      _pendingDispatches: [{ msgId, payload, enqueuedAt: payload.ts }],
    });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    expect(sock.offlineQueue[0]?.state).toBe("persisting");

    await vi.advanceTimersByTimeAsync(DISPATCH_PERSIST_TIMEOUT_MS);
    expect(inboundMessages(ws)).toHaveLength(0);
    expect(sock.offlineQueue[0]?.state).toBe("queued");
    expect(sock.dispatchSlots.has("s-cross")).toBe(false);
    expect(sock.sessions.get("s-cross")?.messages[0]?.status).toBe("queued");
    sock.stop();
  });

  test("hung authorizeSwitch fails closed back to queued and never bypasses cost confirmation", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let calls = 0;
    const authorizeSwitch = vi.fn((input: { requestId?: string }) => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ requestId: input.requestId ?? "r1", choice: true as const });
      return new Promise<null>(() => {});
    });
    const sock = makeSocket({ authorizeSwitch });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    await sock.sendMessage({ sessId: "s-auth", agentId: "main", text: "切模", model: "gpt-6.2-astra" });
    expect(sock.offlineQueue[0]?.state).toBe("persisting");
    expect(inboundMessages(ws)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(DISPATCH_PERSIST_TIMEOUT_MS);
    expect(inboundMessages(ws)).toHaveLength(0);
    expect(sock.offlineQueue[0]?.state).toBe("queued");
    expect(sock.dispatchSlots.has("s-auth")).toBe(false);
    expect(sock.sessions.get("s-auth")?.messages[0]?.status).toBe("queued");
    expect(sock.getTransientNotice("s-auth")?.text).toContain("费用信息暂不可用");
    sock.stop();
  });

  test("stale persisting items across 3 sessions recover cleanly after reconnect instead of stranding 补发离线消息… (3)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let idbHealthy = false;
    const claimPendingDispatch = vi.fn(() => {
      if (!idbHealthy) return new Promise<{ status: "acquired" }>(() => {});
      return Promise.resolve({ status: "acquired" as const });
    });
    const sock = makeSocket({ claimPendingDispatch });
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "msg 1" });
    await sock.sendMessage({ sessId: "s2", agentId: "main", text: "msg 2" });
    await sock.sendMessage({ sessId: "s3", agentId: "main", text: "msg 3" });
    expect(sock.offlineQueue.every((i) => i.state === "persisting")).toBe(true);

    // Advance past persist budget while offline/disconnected, then reconnect with recovered IDB.
    ws1.close(1006, "mobile drop");
    await vi.advanceTimersByTimeAsync(DISPATCH_PERSIST_TIMEOUT_MS + 100);
    idbHealthy = true;

    const ws2 = FakeWS.instances.at(-1)!;
    expect(ws2).not.toBe(ws1);
    ws2.open(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(sock.getSnapshot().status).toEqual({ label: "补发离线消息… (3)", cls: "connecting" });

    ws2.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready" }) });
    await vi.advanceTimersByTimeAsync(50);
    const resent = inboundMessages(ws2);
    expect(resent).toHaveLength(3);

    for (const frame of resent) {
      ws2.onmessage?.({
        data: JSON.stringify({
          type: "outbound.ack",
          admitted: true,
          peer: frame.peer,
          clientMessageId: frame.clientMessageId,
        }),
      });
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(sock.offlineQueue).toHaveLength(0);
    expect(sock.getSnapshot().status).toEqual({ label: "已连接", cls: "connected" });
    sock.stop();
  });
});

describe("OCV5-1157: awaiting_admission ACK watchdog", () => {
  function heldBridge(overrides: Partial<ChatSocketDeps> = {}) {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket(overrides);
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open(false);
    const frame = (f: object) => ws.onmessage?.({ data: JSON.stringify(f) });
    const ready = (id: number) => frame({ type: "sys.relay_ready", containerId: id });
    const hold = (ms = 45000, id = 8) =>
      frame({ type: "sys.runtime_yield", containerId: id, waitMs: 8000, holdMs: ms });
    const send = (sessId: string) => sock.sendMessage({ sessId, agentId: "main", text: sessId });
    ready(8);
    return { sock, ws, frame, ready, hold, send };
  }

  test("OCV5-1393: a 30s writer transfer neither resends a crossed frame nor admits queued work", async () => {
    const { sock, ws, frame, ready, hold, send } = heldBridge();
    await send("crossed");
    const first = inboundMessages(ws)[0]!;
    frame({ type: "sys.runtime_yield", containerId: 8, waitMs: 8000 });
    hold();
    await send("queued");
    await vi.advanceTimersByTimeAsync(12050);
    ready(8); // not a replacement
    frame({ type: "sys.runtime_yield", containerId: 7, waitMs: 0 });
    await vi.advanceTimersByTimeAsync(18000);
    expect(ws.closedWith).toBeNull();
    expect(inboundMessages(ws)).toEqual([first]);
    expect(sock.offlineQueue.map(i => i.state)).toEqual(["awaiting_admission", "queued"]);
    ready(9);
    await vi.advanceTimersByTimeAsync(10);
    expect(inboundMessages(ws)).toHaveLength(2);
    expect(sock.offlineQueue).toHaveLength(2);
    for (const { peer, clientMessageId } of inboundMessages(ws)) {
      frame({ type: "outbound.ack", peer, clientMessageId, admitted: true });
    }
    await vi.advanceTimersByTimeAsync(30000);
    expect(sock.offlineQueue).toHaveLength(0);
    expect(inboundMessages(ws)).toHaveLength(2);
    expect(ws.closedWith).toBeNull();
    sock.stop();
  });

  test("OCV5-1393: rollback restores real watchdog; ACK during hold stays settled", async () => {
    const { sock, ws, frame, hold, send } = heldBridge();
    await send("acked");
    await send("pending");
    const [a, b] = inboundMessages(ws);
    hold();
    frame({ type: "outbound.ack", peer: a!.peer, clientMessageId: a!.clientMessageId, admitted: true });
    await vi.advanceTimersByTimeAsync(15000);
    frame({ type: "sys.runtime_yield", containerId: 8, waitMs: 0 });
    expect(inboundMessages(ws)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(12051);
    expect(inboundMessages(ws)).toEqual([a, b, b]);
    await vi.advanceTimersByTimeAsync(15001);
    expect(ws.closedWith?.reason).toBe("admission ack timeout");
    sock.stop();
  });

  test("OCV5-1393: a late IDB flush cannot escape the hold and repeated holds do not extend it", async () => {
    let flush!: () => void;
    const pending = new Promise<void>(resolve => { flush = resolve; });
    const { sock, ws, hold, send } = heldBridge({ persistPendingDispatch: () => pending });
    void send("writing");
    await vi.advanceTimersByTimeAsync(1);
    expect(sock.offlineQueue[0]?.state).toBe("persisting");
    hold();
    flush();
    await vi.advanceTimersByTimeAsync(20000);
    hold();
    await vi.advanceTimersByTimeAsync(24999);
    expect(inboundMessages(ws)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(inboundMessages(ws)).toHaveLength(1);
    sock.stop();
  });

  test("OCV5-1393: stale, over-budget and ordinary hints cannot suspend admission", async () => {
    const { sock, ws, hold, send, frame } = heldBridge();
    await send("pending");
    hold(45000, 7);
    hold(45001);
    frame({ type: "sys.runtime_yield", containerId: 8, waitMs: 8000 });
    await vi.advanceTimersByTimeAsync(12051);
    expect(inboundMessages(ws)).toHaveLength(2);
    sock.stop();
  });
  afterEach(() => {
    FakeWS.instances = [];
    FakeWS.autoPong = true;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("dead half-open WS waiting for admission ACK fails ping probe at 12s and replays idempotently on reconnect", async () => {
    vi.useFakeTimers();
    FakeWS.autoPong = false;
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();

    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "半开重放" });
    const firstFrame = inboundMessages(ws1)[0]!;
    expect(sock.offlineQueue[0]?.state).toBe("awaiting_admission");

    await vi.advanceTimersByTimeAsync(
      DISPATCH_ADMISSION_ACK_TIMEOUT_MS + DISPATCH_ADMISSION_PROBE_TIMEOUT_MS + 50,
    );
    expect(ws1.closedWith?.code).toBe(WS_CLOSE_CODE_STALLED);
    expect(sock.offlineQueue[0]?.state).toBe("queued");

    // Reconnect and verify exact idempotent replay.
    FakeWS.autoPong = true;
    await vi.advanceTimersByTimeAsync(5_000);
    const ws2 = FakeWS.instances.at(-1)!;
    expect(ws2).not.toBe(ws1);
    ws2.open();
    const replay = inboundMessages(ws2)[0]!;
    expect(replay.clientMessageId).toBe(firstFrame.clientMessageId);
    expect(replay.idempotencyKey).toBe(firstFrame.idempotencyKey);
    sock.stop();
  });

  test("live WS with lost ACK probes alive, idempotently resends + fetches snapshot, and heals on ACK", async () => {
    vi.useFakeTimers();
    FakeWS.autoPong = true;
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const readSessionSnapshot = vi.fn(async () => null);
    const sock = makeSocket({ readSessionSnapshot });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "丢帧补发" });
    expect(inboundMessages(ws)).toHaveLength(1);
    const first = inboundMessages(ws)[0]!;

    await vi.advanceTimersByTimeAsync(
      DISPATCH_ADMISSION_ACK_TIMEOUT_MS + DISPATCH_ADMISSION_PROBE_TIMEOUT_MS + 100,
    );
    expect(ws.readyState).toBe(1);
    const frames = inboundMessages(ws);
    expect(frames).toHaveLength(2);
    expect(frames[1]!.clientMessageId).toBe(first.clientMessageId);
    expect(frames[1]!.idempotencyKey).toBe(first.idempotencyKey);
    expect(readSessionSnapshot).toHaveBeenCalledWith("s1", expect.any(Object));

    // ACK arrives after idempotent resend -> clears queue and prevents second-wait force close.
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        peer: { id: "s1", kind: "dm" },
        clientMessageId: first.clientMessageId,
      }),
    });
    expect(sock.offlineQueue).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(DISPATCH_ADMISSION_SECOND_WAIT_MS + 1_000);
    expect(ws.closedWith).toBeNull();
    sock.stop();
  });

  test.each([1, 3])("close throwing at readyState %s only warns for a still-open stalled socket", async (state) => {
    vi.useFakeTimers();
    FakeWS.autoPong = true;
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await sock.sendMessage({ sessId: "s1", agentId: "main", text: "stall" });
      vi.spyOn(ws, "close").mockImplementationOnce(() => {
        ws.readyState = state;
        throw new Error("private cause");
      });
      await vi.advanceTimersByTimeAsync(
        DISPATCH_ADMISSION_ACK_TIMEOUT_MS + DISPATCH_ADMISSION_PROBE_TIMEOUT_MS + DISPATCH_ADMISSION_SECOND_WAIT_MS + 100,
      );
      expect(inboundMessages(ws)).toHaveLength(2);
      expect(warn.mock.calls).toEqual(state === 1 ? [["[socketCore] admission timeout: socket close failed"]] : []);
    } finally {
      warn.mockRestore();
      sock.stop();
    }
  });

  test("live WS with wedged bridge (still zero ACK after resend + second wait) force-closes to rebind fresh bridge", async () => {
    vi.useFakeTimers();
    FakeWS.autoPong = true;
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "卡桥换连" });
    await vi.advanceTimersByTimeAsync(
      DISPATCH_ADMISSION_ACK_TIMEOUT_MS + DISPATCH_ADMISSION_PROBE_TIMEOUT_MS + 100,
    );
    expect(ws.closedWith).toBeNull();
    expect(inboundMessages(ws)).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(DISPATCH_ADMISSION_SECOND_WAIT_MS + 100);
    expect(ws.closedWith).toEqual({
      code: WS_CLOSE_CODE_STALLED,
      reason: "admission ack timeout",
    });
    expect(sock.offlineQueue[0]?.state).toBe("queued");
    sock.stop();
  });

  test("prompt admission ACK cancels watchdog cleanly with zero spurious probes or resends", async () => {
    vi.useFakeTimers();
    FakeWS.autoPong = true;
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "正常秒回ACK" });
    const first = inboundMessages(ws)[0]!;
    ws.onmessage?.({
      data: JSON.stringify({
        type: "outbound.ack",
        admitted: true,
        peer: { id: "s1", kind: "dm" },
        clientMessageId: first.clientMessageId,
      }),
    });
    expect(sock.dispatchAdmissionTimers.size).toBe(0);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(inboundMessages(ws)).toHaveLength(1);
    expect(ws.sent.some((raw) => JSON.parse(raw).type === "ping")).toBe(false);
    expect(ws.closedWith).toBeNull();
    sock.stop();
  });
});
