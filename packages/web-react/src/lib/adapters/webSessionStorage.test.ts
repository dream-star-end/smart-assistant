import { describe, expect, it, vi } from "vitest";
import {
  IdbTransactionError,
  SessionStore,
  type IdbTransactionDiagnostics,
  type StoredPendingControl,
  type StoredPendingDispatch,
  type StoredSession,
} from "./webSessionStorage";

function makeSession(id: string, writeEpoch = 1, title = "Session"): StoredSession {
  return {
    id,
    agentId: "main",
    title,
    messages: [],
    createdAt: 1_000,
    updatedAt: 1_000 + writeEpoch,
    lastAt: 1_000 + writeEpoch,
    _writeEpoch: writeEpoch,
  };
}

function makePending(sessId: string, msgId: string): StoredPendingDispatch {
  return {
    msgId,
    enqueuedAt: 1_000,
    payload: {
      type: "inbound.message",
      idempotencyKey: `web:${msgId}:0`,
      channel: "webchat",
      peer: { id: sessId, kind: "dm" },
      agentId: "main",
      clientMessageId: msgId,
      content: { text: "hello" },
      ts: 1_000,
    },
  };
}

interface DeferredRequest {
  result: unknown;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}

interface ScriptedTxHandle {
  readonly tx: IDBTransaction;
  readonly requests: Array<{ storeName: string; op: string; req: DeferredRequest }>;
  readonly postInactiveOps: string[];
  markInactive(): void;
  fireAbort(error?: unknown): void;
  fireComplete(): void;
}

/**
 * Minimal IDBFactory mock that strictly simulates iOS WebKit/Chrome IndexedDB
 * transaction lifecycle: once a transaction is aborted/inactive, any subsequent
 * `objectStore()` or `store.get/put/delete` throws `TransactionInactiveError`,
 * and any late `req.onsuccess` can be triggered explicitly after timeout/abort.
 */
function createLifecycleIdbFactory(opts: {
  onTxCreated?: (handle: ScriptedTxHandle) => void;
  inactiveOnSecondOp?: boolean;
}) {
  const stores = new Map<string, Map<string, unknown>>();
  const ensureStore = (name: string) => {
    let s = stores.get(name);
    if (!s) {
      s = new Map();
      stores.set(name, s);
    }
    return s;
  };
  const makeInactiveErr = (op: string) =>
    new DOMException(
      `Failed to execute '${op}' on 'IDBObjectStore': The transaction has finished.`,
      "TransactionInactiveError",
    );

  const txHandles: ScriptedTxHandle[] = [];

  const factory = {
    open: (_name: string) => {
      const openReq: Record<string, unknown> = {
        result: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      const db = {
        objectStoreNames: { contains: () => true },
        onversionchange: null as (() => void) | null,
        onclose: null as (() => void) | null,
        close: () => {},
        transaction: () => {
          let inactive = false;
          let opCount = 0;
          const requests: ScriptedTxHandle["requests"] = [];
          const postInactiveOps: string[] = [];

          const txObj: Record<string, unknown> = {
            error: null,
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            abort: () => {
              inactive = true;
            },
            objectStore: (storeName: string) => {
              if (inactive) {
                postInactiveOps.push(`objectStore:${storeName}`);
                throw makeInactiveErr("objectStore");
              }
              const map = ensureStore(storeName);
              const makeDeferred = (op: string, result: unknown): DeferredRequest => {
                opCount += 1;
                if (opts.inactiveOnSecondOp && opCount >= 2) {
                  inactive = true;
                }
                if (inactive) {
                  postInactiveOps.push(`${storeName}.${op}`);
                  throw makeInactiveErr(op);
                }
                const req: DeferredRequest = {
                  result,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                requests.push({ storeName, op, req });
                return req;
              };
              return {
                get: (key: string) => makeDeferred("get", map.get(key)),
                getAll: () => makeDeferred("getAll", [...map.values()]),
                put: (value: unknown, key: string) => {
                  const req = makeDeferred("put", key);
                  map.set(key, value);
                  return req;
                },
                delete: (key: string) => {
                  const req = makeDeferred("delete", undefined);
                  map.delete(key);
                  return req;
                },
              };
            },
          };

          const handle: ScriptedTxHandle = {
            tx: txObj as unknown as IDBTransaction,
            requests,
            postInactiveOps,
            markInactive: () => {
              inactive = true;
            },
            fireAbort: (error?: unknown) => {
              inactive = true;
              txObj.error = error ?? new DOMException("aborted", "AbortError");
              (txObj.onabort as (() => void) | null)?.();
            },
            fireComplete: () => {
              inactive = true;
              (txObj.oncomplete as (() => void) | null)?.();
            },
          };
          txHandles.push(handle);
          opts.onTxCreated?.(handle);
          return handle.tx;
        },
      };
      queueMicrotask(() => {
        openReq.result = db;
        (openReq.onsuccess as (() => void) | null)?.();
      });
      return openReq;
    },
  } as unknown as IDBFactory;

  return { factory, txHandles, stores };
}

describe("durable stop retirement", () => {
  const control = (id: string): StoredPendingControl => ({
    kind: "control", controlKind: "stop", controlId: id, sessId: "s1", agentId: "main",
    clientMessageId: "m", enqueuedAt: 1, attempt: 0,
    payload: {
      type: "inbound.control.stop", controlId: id, channel: "webchat",
      agentId: "main", peer: { id: "s1", kind: "dm" }, clientMessageId: "m",
    },
  });

  it("retires the exact control after an aborted settlement, including a late write from another tab", async () => {
    let abortSettlement = true;
    const { factory, stores } = createLifecycleIdbFactory({
      onTxCreated: (tx) => queueMicrotask(() => {
        if (abortSettlement && tx.requests[0]?.storeName === "settled_dispatches" &&
          tx.requests[1]?.storeName === "pending_dispatches" && tx.requests[1]?.op === "get") {
          abortSettlement = false;
          tx.fireAbort();
          return;
        }
        for (const { req } of tx.requests) req.onsuccess?.();
        tx.fireComplete();
      }),
    });
    const first = new SessionStore("user", factory);
    const other = new SessionStore("user", factory);
    const item = control("control:stop:m");
    await first.putPendingControl(item);
    await first.deletePendingControl("s1", item.controlId);
    expect(abortSettlement).toBe(false);
    await other.putPendingControl(item);
    const retry = control("control:stop:m:attempt:2");
    await other.putPendingControl(retry);
    const key = `control\0s1\0${item.controlId}`;
    expect(stores.get("pending_dispatches")?.has(key)).toBe(false);
    expect(stores.get("settled_dispatches")?.get(key)).toMatchObject({ terminal: true });
    expect(await other.getPendingControls()).toEqual([retry]);
    expect((await other.getAllForHydration())[0]?._pendingControls).toEqual([retry]);
    first.close();
    other.close();
  });

  it("does not report successful retirement if both durable transactions abort", async () => {
    const { factory, txHandles } = createLifecycleIdbFactory({
      onTxCreated: (tx) => queueMicrotask(() => tx.fireAbort()),
    });
    const store = new SessionStore("user", factory);
    await expect(store.deletePendingControl("s1", "control:stop:m")).rejects.toMatchObject({
      diagnostics: { stage: "retireControl:abort" },
    });
    expect(txHandles).toHaveLength(2);
    store.close();
  });
});

describe("dispatch acknowledgement request budget", () => {
  it("queues both reads up front, preserves newer attempts and skips only absent deletes", async () => {
    const batches: string[][] = [];
    const { factory, stores, txHandles } = createLifecycleIdbFactory({
      onTxCreated: (tx) => queueMicrotask(() => {
        const { requests } = tx;
        if (requests[0]?.storeName === "settled_dispatches") {
          batches.push(requests.map(({ storeName, op }) => `${storeName}.${op}`));
        }
        for (const { req } of requests) req.onsuccess?.();
        tx.fireComplete();
      }),
    });
    const store = new SessionStore("ack-budget", factory);
    const key = "s1\0m1";
    const newer = makePending("s1", "m1");
    newer.payload.idempotencyKey = "web:m1:2";
    stores.set("pending_dispatches", new Map([[key, { ...newer, sessId: "s1" }]]));
    await store.deletePendingDispatch("s1", "m1", { attempt: 1 });
    expect(stores.get("pending_dispatches")?.has(key)).toBe(true);
    await store.deletePendingDispatch("s1", "m1", { attempt: 2 });
    expect(stores.get("pending_dispatches")?.has(key)).toBe(false);
    await store.deletePendingDispatch("s1", "m1", { terminal: true });
    const reads = ["settled_dispatches.get", "pending_dispatches.get"];
    expect(batches).toEqual([reads, reads, reads]);
    const settlements = txHandles.filter((tx) => tx.requests[0]?.storeName === "settled_dispatches");
    expect(settlements.map((tx) => tx.requests.map(({ op }) => op))).toEqual([
      ["get", "get", "put"], ["get", "get", "put", "delete"], ["get", "get", "put"],
    ]);
    expect(stores.get("settled_dispatches")?.get(key)).toMatchObject({ settledAttempt: 2, terminal: true });

    // OCV5-1729: redundant acknowledgements after settlement skip both settled_dispatches.put
    // and full-session sessions.get deserialization.
    const sessionsGetsBefore = txHandles.filter((tx) =>
      tx.requests.some((r) => r.storeName === "sessions" && r.op === "get"),
    ).length;
    await store.deletePendingDispatch("s1", "m1", { attempt: 2 });
    await store.deletePendingDispatch("s1", "m1", { terminal: true });
    const settlementsAfter = txHandles.filter((tx) => tx.requests[0]?.storeName === "settled_dispatches");
    expect(settlementsAfter.slice(3).map((tx) => tx.requests.map(({ op }) => op))).toEqual([
      ["get", "get"],
      ["get", "get"],
    ]);
    const sessionsGetsAfter = txHandles.filter((tx) =>
      tx.requests.some((r) => r.storeName === "sessions" && r.op === "get"),
    ).length;
    expect(sessionsGetsAfter).toBe(sessionsGetsBefore);
    store.close();
  });

  it("OCV5-1729: legacy inline _pendingDispatches cleanup runs in a single readwrite tx, never rolls back newer _writeEpoch, and never resurrects concurrently deleted siblings", async () => {
    // (a) Newer streaming frame commits epoch 5 before legacy cleanup tx runs -> epoch 5 preserved
    {
      const { factory, stores } = createLifecycleIdbFactory({
        onTxCreated: (tx) => {
          const drain = () => {
            let idx = 0;
            const step = () => {
              if (idx < tx.requests.length) {
                const next = tx.requests[idx++]!;
                next.req.onsuccess?.();
                queueMicrotask(step);
              } else {
                tx.fireComplete();
              }
            };
            queueMicrotask(step);
          };
          queueMicrotask(drain);
        },
      });
      const store = new SessionStore("legacy-inline-guard", factory);
      const staleLegacy = {
        ...makeSession("s-race", 2, "Old"),
        _pendingDispatches: [makePending("s-race", "m1")],
      };
      stores.set("sessions", new Map([["s-race", staleLegacy]]));

      // Concurrent newer streaming frame persists epoch 5 (which strips _pendingDispatches)
      const p1 = store.deletePendingDispatch("s-race", "m1", { attempt: 1 });
      const p2 = store.putSession(makeSession("s-race", 5, "Newer streaming frame"));
      await Promise.all([p1, p2]);

      const finalStored = stores.get("sessions")?.get("s-race") as StoredSession | undefined;
      expect(finalStored?._writeEpoch).toBe(5);
      expect(finalStored?.title).toBe("Newer streaming frame");
      expect(finalStored?._pendingDispatches).toBeUndefined();
      store.close();
    }

    // (b) Two concurrent cleanups of m1 and m2 at the same _writeEpoch=2 remove BOTH without resurrection
    {
      // Serialize sessions readwrite transactions like real IndexedDB
      let sessionsTail = Promise.resolve();
      const { factory, stores } = createLifecycleIdbFactory({
        onTxCreated: (tx) => {
          const drain = () =>
            new Promise<void>((resolve) => {
              let idx = 0;
              const step = () => {
                if (idx < tx.requests.length) {
                  const next = tx.requests[idx++]!;
                  next.req.onsuccess?.();
                  queueMicrotask(step);
                } else {
                  tx.fireComplete();
                  resolve();
                }
              };
              queueMicrotask(step);
            });
          queueMicrotask(() => {
            if (tx.requests[0]?.storeName === "sessions") {
              // Refresh the get result right when this serialized tx actually runs (matching IDB isolation)
              sessionsTail = sessionsTail.then(() => {
                const first = tx.requests[0];
                if (first?.op === "get") {
                  first.req.result = stores.get("sessions")?.get("s-concurrent");
                }
                return drain();
              });
            } else {
              void drain();
            }
          });
        },
      });
      const store = new SessionStore("legacy-inline-concurrent", factory);
      stores.set(
        "sessions",
        new Map([
          [
            "s-concurrent",
            {
              ...makeSession("s-concurrent", 2, "Legacy two pending"),
              _pendingDispatches: [makePending("s-concurrent", "m1"), makePending("s-concurrent", "m2")],
            },
          ],
        ]),
      );

      await Promise.all([
        store.deletePendingDispatch("s-concurrent", "m1", { attempt: 1 }),
        store.deletePendingDispatch("s-concurrent", "m2", { attempt: 1 }),
      ]);

      const finalStored = stores.get("sessions")?.get("s-concurrent") as StoredSession | undefined;
      expect(finalStored?._pendingDispatches).toBeUndefined();
      store.close();
    }
  });

  it("does not settle if a queued read fails or a result arrives after abort", async () => {
    for (const failed of [0, 1]) {
      const { factory, txHandles } = createLifecycleIdbFactory({
        onTxCreated: (tx) => queueMicrotask(() => {
          const req = tx.requests[failed]?.req;
          if (req) {
            req.error = new DOMException("read failed", "UnknownError");
            req.onerror?.();
          }
          tx.fireAbort();
          tx.requests[1 - failed]?.req.onsuccess?.();
        }),
      });
      const store = new SessionStore("ack-errors", factory);
      await expect(store.deletePendingDispatch("s1", "m1")).rejects.toMatchObject({
        diagnostics: { stage: failed === 0 ? "settleDispatchDurably:read_settled" : "settleDispatchDurably:read_pending" },
      });
      expect(txHandles[0]?.requests.map(({ op }) => op)).toEqual(["get", "get"]);
      expect(txHandles[0]?.postInactiveOps).toEqual([]);
      store.close();
    }
  });
});

describe("OCV5-1365: webSessionStorage IndexedDB transaction lifecycle hardening", () => {
  it("short-circuits late onsuccess after tx timeout without throwing uncaught TransactionInactiveError (putSessionGuarded, settleDispatchDurably, claimDispatchExclusively, run)", async () => {
    const diagnostics: IdbTransactionDiagnostics[] = [];
    const { factory, txHandles } = createLifecycleIdbFactory({});
    const store = new SessionStore("u-timeout-late", factory, {
      openTimeoutMs: 50,
      txTimeoutMs: 25,
      onTransactionDiagnostic: (d) => diagnostics.push(d),
    });

    // 1. putSessionGuarded (durable) times out, then late getReq.onsuccess arrives
    const putErr = await store.putSessionDurably(makeSession("s1", 2)).catch((e) => e);
    expect(putErr).toBeInstanceOf(IdbTransactionError);
    expect(putErr.message).toBe("indexeddb transaction timeout");
    expect((putErr as IdbTransactionError).diagnostics).toMatchObject({
      stage: "putSessionGuarded:timeout",
      timedOut: true,
      aborted: false,
      lateCallback: false,
    });
    const putHandle = txHandles[0]!;
    expect(putHandle.requests).toHaveLength(1);
    expect(() => putHandle.requests[0]!.req.onsuccess?.()).not.toThrow();
    expect(putHandle.postInactiveOps).toEqual([]);
    expect(
      diagnostics.some((d) => d.stage === "putSessionGuarded:read_existing" && d.lateCallback && d.timedOut),
    ).toBe(true);

    // 2. settleDispatchDurably times out, then late prevReq.onsuccess arrives
    const settleErr = await store.deletePendingDispatch("s1", "m1").catch((e) => e);
    expect(settleErr).toBeInstanceOf(IdbTransactionError);
    expect((settleErr as IdbTransactionError).diagnostics).toMatchObject({
      stage: "settleDispatchDurably:timeout",
      timedOut: true,
    });
    const settleHandle = txHandles[1]!;
    expect(() => settleHandle.requests[0]!.req.onsuccess?.()).not.toThrow();
    expect(settleHandle.postInactiveOps).toEqual([]);

    // 3. claimDispatchExclusively times out, then late settledReq.onsuccess arrives
    const claimErr = await store
      .claimPendingDispatch("s1", makePending("s1", "m2"), { channel: "chat", claimToken: "chat:1" })
      .catch((e) => e);
    expect(claimErr).toBeInstanceOf(IdbTransactionError);
    expect((claimErr as IdbTransactionError).diagnostics).toMatchObject({
      stage: "claimDispatchExclusively:timeout",
      timedOut: true,
    });
    const claimHandle = txHandles[2]!;
    expect(() => claimHandle.requests[0]!.req.onsuccess?.()).not.toThrow();
    expect(claimHandle.postInactiveOps).toEqual([]);

    // 4. run() (getSession) times out, then late req.onsuccess arrives
    const getVal = await store.getSession("s1");
    expect(getVal).toBeUndefined();
    const getHandle = txHandles[3]!;
    expect(() => getHandle.requests[0]!.req.onsuccess?.()).not.toThrow();
    expect(
      diagnostics.some((d) => d.stage === "get:onsuccess" && d.lateCallback && d.timedOut),
    ).toBe(true);

    store.close();
  });

  it("settles cleanly on tx.onabort and ignores late onsuccess callbacks without throwing", async () => {
    const diagnostics: IdbTransactionDiagnostics[] = [];
    const { factory, txHandles } = createLifecycleIdbFactory({
      onTxCreated: (handle) => {
        queueMicrotask(() => {
          handle.fireAbort(new DOMException("background abort", "AbortError"));
        });
      },
    });
    const store = new SessionStore("u-abort-late", factory, {
      openTimeoutMs: 50,
      txTimeoutMs: 200,
      onTransactionDiagnostic: (d) => diagnostics.push(d),
    });

    const err = await store
      .claimPendingDispatch("s1", makePending("s1", "m-abort"), {
        channel: "chat",
        claimToken: "chat:abort",
      })
      .catch((e) => e);

    expect(err).toBeInstanceOf(IdbTransactionError);
    expect((err as IdbTransactionError).diagnostics).toMatchObject({
      stage: "claimDispatchExclusively:abort",
      aborted: true,
      timedOut: false,
      errorName: "AbortError",
    });

    // Late onsuccess after abort must short-circuit and never touch store/tx
    const handle = txHandles[0]!;
    expect(() => handle.requests[0]!.req.onsuccess?.()).not.toThrow();
    expect(handle.postInactiveOps).toEqual([]);
    expect(
      diagnostics.some(
        (d) => d.stage === "claimDispatchExclusively:read_settled" && d.lateCallback && d.aborted,
      ),
    ).toBe(true);

    store.close();
  });

  it("converts mid-callback TransactionInactiveError into structured rejection (and safe fallback for non-durable putSession)", async () => {
    const diagnostics: IdbTransactionDiagnostics[] = [];
    const { factory } = createLifecycleIdbFactory({
      inactiveOnSecondOp: true,
      onTxCreated: (handle) => {
        queueMicrotask(() => {
          handle.requests[0]?.req.onsuccess?.();
        });
      },
    });
    const store = new SessionStore("u-mid-inactive", factory, {
      openTimeoutMs: 50,
      txTimeoutMs: 200,
      onTransactionDiagnostic: (d) => diagnostics.push(d),
    });

    // Durable write catches TransactionInactiveError inside onsuccess and rejects with structured diagnostics
    const durableErr = await store.putSessionDurably(makeSession("s-mid", 3)).catch((e) => e);
    expect(durableErr).toBeInstanceOf(IdbTransactionError);
    expect(durableErr.name).toBe("TransactionInactiveError");
    expect((durableErr as IdbTransactionError).diagnostics).toMatchObject({
      stage: "putSessionGuarded:read_existing",
      timedOut: false,
      aborted: false,
      lateCallback: false,
      errorName: "TransactionInactiveError",
    });
    expect(typeof (durableErr as IdbTransactionError).diagnostics.errorStack).toBe("string");

    // Non-durable putSessionWithResult degrades gracefully without throwing uncaught error
    const nonDurable = await store.putSessionWithResult(makeSession("s-mid-2", 4));
    expect(nonDurable).toEqual({ written: false, writeEpoch: 4 });
    expect(
      diagnostics.filter((d) => d.errorName === "TransactionInactiveError").length,
    ).toBeGreaterThanOrEqual(2);

    store.close();
  });

  it("preserves _writeEpoch monotonic guard and normal durable persistence when transaction is healthy", async () => {
    const { factory, stores } = createLifecycleIdbFactory({
      onTxCreated: (handle) => {
        const drain = () => {
          let idx = 0;
          const step = () => {
            if (idx < handle.requests.length) {
              const next = handle.requests[idx++]!;
              next.req.onsuccess?.();
              queueMicrotask(step);
            } else {
              handle.fireComplete();
            }
          };
          queueMicrotask(step);
        };
        drain();
      },
    });

    const onRemoteNewer = vi.fn();
    const store = new SessionStore("u-epoch-ok", factory, {
      onRemoteNewerSession: onRemoteNewer,
    });

    const first = await store.putSessionWithResult(makeSession("s-ep", 5, "v5"));
    expect(first).toEqual({ written: true, writeEpoch: 5 });

    // Stale writeEpoch=3 must be blocked and invoke onRemoteNewerSession with epoch 5
    const stale = await store.putSessionWithResult(makeSession("s-ep", 3, "v3-stale"));
    expect(stale.written).toBe(false);
    expect(stale.writeEpoch).toBe(5);
    expect(onRemoteNewer).toHaveBeenCalledTimes(1);
    expect((stores.get("sessions")?.get("s-ep") as StoredSession | undefined)?.title).toBe("v5");

    // Newer writeEpoch=6 persists cleanly
    await store.putSessionDurably(makeSession("s-ep", 6, "v6"));
    expect((stores.get("sessions")?.get("s-ep") as StoredSession | undefined)?.title).toBe("v6");

    store.close();
  });

  it("staged cold-start hydration loads only priority sessions without sessions.getAll() and restores others on demand", async () => {
    let sessionsGetAllCalls = 0;
    const { factory } = createLifecycleIdbFactory({
      onTxCreated: (handle) => {
        const drain = () => {
          let idx = 0;
          const step = () => {
            if (idx < handle.requests.length) {
              const next = handle.requests[idx++]!;
              if (next.storeName === "sessions" && next.op === "getAll") {
                sessionsGetAllCalls += 1;
              }
              next.req.onsuccess?.();
              queueMicrotask(step);
            } else {
              handle.fireComplete();
            }
          };
          queueMicrotask(step);
        };
        drain();
      },
    });

    const writer = new SessionStore("u-staged-100", factory);
    for (let i = 0; i < 100; i += 1) {
      const id = `s-${String(i).padStart(3, "0")}`;
      await writer.putSessionWithResult({
        ...makeSession(id, 1, `Title ${i}`),
        updatedAt: 10_000 + i,
        lastAt: 10_000 + i,
        messages: [{ id: `m-${i}`, role: "user", text: `msg ${i}`, ts: 10_000 + i }],
      });
    }
    await writer.putPendingDispatch("s-090", makePending("s-090", "m-pend-90"));
    await writer.putPendingControl({
      kind: "control",
      sessId: "s-085",
      controlId: "ctrl-85",
      controlKind: "stop",
      agentId: "main",
      enqueuedAt: 20_000,
      attempt: 0,
      payload: {
        type: "inbound.control.stop",
        controlId: "ctrl-85",
        channel: "webchat",
        peer: { id: "s-085", kind: "dm" },
        agentId: "main",
      },
    });
    writer.close();

    sessionsGetAllCalls = 0;
    const reader = new SessionStore("u-staged-100", factory);
    const startup = await reader.getStartupHydration({
      activeSessionId: "s-050",
      recentLimit: 5,
    });

    expect(startup.staged).toBe(true);
    expect(sessionsGetAllCalls).toBe(0);
    const loadedIds = new Set(startup.sessions.map((s) => s.id));
    expect(loadedIds.has("s-050")).toBe(true);
    expect(loadedIds.has("s-090")).toBe(true);
    expect(loadedIds.has("s-085")).toBe(true);
    for (const recentId of ["s-099", "s-098", "s-097", "s-096", "s-095"]) {
      expect(loadedIds.has(recentId)).toBe(true);
    }
    // Total hydrated is strictly bounded to priority set (active + 2 pending + top 5 = 8 << 100)
    expect(startup.sessions.length).toBe(8);
    expect(startup.sessions.find((s) => s.id === "s-090")?._pendingDispatches?.map((d) => d.msgId)).toEqual(["m-pend-90"]);
    expect(startup.sessions.find((s) => s.id === "s-085")?._pendingControls?.map((c) => c.controlId)).toEqual(["ctrl-85"]);
    // Pending journals never leak the internal recent_sessions_index metadata record
    expect(startup.sessions.some((s) => s.id.includes("recent_sessions_index"))).toBe(false);

    // Non-priority historical session restores cleanly on demand via getSession(id)
    expect(loadedIds.has("s-030")).toBe(false);
    const onDemand = await reader.getSession("s-030");
    expect(onDemand?.id).toBe("s-030");
    expect(onDemand?.title).toBe("Title 30");
    expect(onDemand?.messages[0]?.text).toBe("msg 30");

    reader.close();
  });

  it("populates recent_sessions_index on first legacy upgrade cold start so subsequent startups avoid sessions.getAll()", async () => {
    let sessionsGetAllCalls = 0;
    const { factory, stores } = createLifecycleIdbFactory({
      onTxCreated: (handle) => {
        const drain = () => {
          let idx = 0;
          const step = () => {
            if (idx < handle.requests.length) {
              const next = handle.requests[idx++]!;
              if (next.storeName === "sessions" && next.op === "getAll") {
                sessionsGetAllCalls += 1;
              }
              next.req.onsuccess?.();
              queueMicrotask(step);
            } else {
              handle.fireComplete();
            }
          };
          queueMicrotask(step);
        };
        drain();
      },
    });

    // Seed legacy sessions directly without recent_sessions_index
    const sessionsMap = new Map<string, unknown>();
    for (let i = 0; i < 12; i += 1) {
      const id = `legacy-${i}`;
      sessionsMap.set(id, { ...makeSession(id, 1, `Legacy ${i}`), updatedAt: 1_000 + i, lastAt: 1_000 + i });
    }
    stores.set("sessions", sessionsMap);

    const store1 = new SessionStore("u-legacy-upgrade", factory);
    const firstBoot = await store1.getStartupHydration({ activeSessionId: "legacy-2", recentLimit: 5 });
    expect(firstBoot.staged).toBe(false);
    expect(sessionsGetAllCalls).toBe(1);
    expect(firstBoot.sessions).toHaveLength(6);
    store1.close();

    // Wait a tick for best-effort index write, then verify second cold start uses staged path with 0 getAll()
    await Promise.resolve();
    sessionsGetAllCalls = 0;
    const store2 = new SessionStore("u-legacy-upgrade", factory);
    const secondBoot = await store2.getStartupHydration({ activeSessionId: "legacy-2", recentLimit: 5 });
    expect(secondBoot.staged).toBe(true);
    expect(sessionsGetAllCalls).toBe(0);
    expect(secondBoot.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(["legacy-2", "legacy-11", "legacy-10", "legacy-9", "legacy-8", "legacy-7"]),
    );
    expect(secondBoot.sessions.length).toBe(6);
    store2.close();
  });
});
