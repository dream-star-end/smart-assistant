import { describe, expect, it, vi } from "vitest";
import {
  IdbTransactionError,
  SessionStore,
  type IdbTransactionDiagnostics,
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
});
