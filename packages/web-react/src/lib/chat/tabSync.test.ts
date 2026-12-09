import { describe, expect, it, vi } from "vitest";
import { ChatSocket } from "./socket";
import { SessionStore, type StoredSession } from "./sessionIdbStore";
import {
  type BroadcastChannelLike,
  createSessionTabSync,
  type StorageLike,
  tabSyncChannelName,
} from "./tabSync";

/** Minimal in-memory IDBFactory supporting readwrite get+put in one transaction. */
function makeMemoryIdbFactory(): IDBFactory {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();
  const makeReq = <T,>(run: () => T): IDBRequest<T> => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === "function") (req.onerror as () => void)();
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  return {
    open(name: string) {
      const req: Record<string, unknown> = {
        result: undefined,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        let stores = dbs.get(name);
        const isNew = !stores;
        if (!stores) {
          stores = new Map();
          dbs.set(name, stores);
        }
        const db = {
          objectStoreNames: {
            contains: (s: string) => stores!.has(s),
          },
          createObjectStore: (s: string) => {
            if (!stores!.has(s)) stores!.set(s, new Map());
            return {};
          },
          transaction(storeNames: string | string[]) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            for (const n of names) {
              if (!stores!.has(n)) stores!.set(n, new Map());
            }
            let pendingOps = 0;
            let completed = false;
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() {
                if (typeof tx.onabort === "function") (tx.onabort as () => void)();
              },
              objectStore(storeName: string) {
                const map = stores!.get(storeName)!;
                const track = <T,>(fn: () => T) => {
                  pendingOps += 1;
                  const r = makeReq(fn);
                  const orig = r.onsuccess;
                  void orig;
                  const wrapped: Record<string, unknown> = r as unknown as Record<string, unknown>;
                  let userOnSuccess: (() => void) | null = null;
                  Object.defineProperty(wrapped, "onsuccess", {
                    get: () => () => {
                      userOnSuccess?.();
                      pendingOps -= 1;
                      if (pendingOps === 0 && !completed) {
                        queueMicrotask(() => {
                          if (pendingOps === 0 && !completed) {
                            completed = true;
                            if (typeof tx.oncomplete === "function") {
                              (tx.oncomplete as () => void)();
                            }
                          }
                        });
                      }
                    },
                    set: (fn: (() => void) | null) => {
                      userOnSuccess = fn;
                    },
                  });
                  return r;
                };
                return {
                  get: (k: string) => track(() => map.get(k)),
                  getAll: () => track(() => [...map.values()]),
                  put: (v: unknown, k: string) => track(() => { map.set(k, structuredClone(v)); return k; }),
                  delete: (k: string) => track(() => { map.delete(k); return undefined; }),
                  clear: () => track(() => { map.clear(); return undefined; }),
                };
              },
            };
            return tx;
          },
          close() {},
        };
        req.result = db;
        if (isNew && typeof req.onupgradeneeded === "function") {
          (req.onupgradeneeded as () => void)();
        }
        if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

function makeFakeBroadcastHub() {
  const channels = new Map<string, Set<{ listener: ((ev: { data: unknown }) => void) | null }>>();
  const createChannel = (name: string): BroadcastChannelLike => {
    if (!channels.has(name)) channels.set(name, new Set());
    const peers = channels.get(name)!;
    const entry = { listener: null as ((ev: { data: unknown }) => void) | null };
    peers.add(entry);
    return {
      onmessage: null,
      addEventListener(_type, fn) {
        entry.listener = fn;
      },
      removeEventListener() {
        entry.listener = null;
      },
      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer === entry) continue;
          peer.listener?.({ data });
        }
      },
      close() {
        peers.delete(entry);
      },
    };
  };
  return { createChannel };
}

function storedSample(id: string, title: string, writeEpoch?: number): StoredSession {
  return {
    id,
    agentId: "main",
    title,
    messages: [{ id: `m-${writeEpoch ?? 0}`, role: "user", text: title, ts: 1000 }],
    createdAt: 1000,
    lastAt: 2000,
    updatedAt: 2000 + (writeEpoch ?? 0) * 100,
    ...(writeEpoch !== undefined ? { _writeEpoch: writeEpoch } : {}),
  };
}

describe("tabSync BroadcastChannel + storage fallback + privacy-mode no-op (OCV5-1150)", () => {
  it("broadcasts session_persisted & session_deleted across tabs and ignores own tabId", () => {
    const hub = makeFakeBroadcastHub();
    const tabA = createSessionTabSync("user-1", {
      tabId: "tab-a",
      createChannel: hub.createChannel,
    });
    const tabB = createSessionTabSync("user-1", {
      tabId: "tab-b",
      createChannel: hub.createChannel,
    });
    expect(tabA.mode).toBe("broadcast");
    expect(tabA.channelName).toBe(tabSyncChannelName("user-1"));

    const seenA = vi.fn();
    const seenB = vi.fn();
    tabA.subscribe(seenA);
    tabB.subscribe(seenB);

    tabA.broadcastPersisted("s-1", 4, 123456);
    expect(seenA).not.toHaveBeenCalled();
    expect(seenB).toHaveBeenCalledWith({
      type: "session_persisted",
      sessionId: "s-1",
      writeEpoch: 4,
      updatedAt: 123456,
      senderTabId: "tab-a",
    });

    tabB.broadcastDeleted("s-1");
    expect(seenA).toHaveBeenCalledWith({
      type: "session_deleted",
      sessionId: "s-1",
      senderTabId: "tab-b",
    });

    tabA.close();
    tabB.close();
  });

  it("falls back to storage event when BroadcastChannel is unavailable or throws", () => {
    const storageListeners = new Set<(ev: { key: string | null; newValue: string | null }) => void>();
    const storage: StorageLike = {
      setItem(key, value) {
        for (const fn of storageListeners) fn({ key, newValue: value });
      },
      removeItem() {},
    };
    const addStorageListener = (fn: (ev: { key: string | null; newValue: string | null }) => void) => {
      storageListeners.add(fn);
      return () => storageListeners.delete(fn);
    };

    const tabA = createSessionTabSync("user-2", {
      tabId: "tab-a",
      createChannel: () => {
        throw new Error("SecurityError: private mode");
      },
      storage,
      addStorageListener,
    });
    const tabB = createSessionTabSync("user-2", {
      tabId: "tab-b",
      createChannel: () => null,
      storage,
      addStorageListener,
    });
    expect(tabA.mode).toBe("storage");
    expect(tabB.mode).toBe("storage");

    const seenB = vi.fn();
    tabB.subscribe(seenB);
    tabA.broadcastPersisted("s-9", 7, 999);
    expect(seenB).toHaveBeenCalledWith({
      type: "session_persisted",
      sessionId: "s-9",
      writeEpoch: 7,
      updatedAt: 999,
      senderTabId: "tab-a",
    });

    tabA.close();
    tabB.close();
  });

  it("degrades safely to no-op when neither BroadcastChannel nor localStorage is available", () => {
    const sync = createSessionTabSync("user-3", {
      createChannel: () => null,
      storage: null,
    });
    expect(sync.mode).toBe("noop");
    expect(() => sync.broadcastPersisted("s-x", 1, 100)).not.toThrow();
    expect(() => sync.broadcastDeleted("s-x")).not.toThrow();
    expect(() => sync.close()).not.toThrow();
  });
});

describe("SessionStore _writeEpoch IDB transaction guard & ChatSocket remote merge", () => {
  it("rejects stale writeEpoch writes and notifies onRemoteNewerSession without clobbering IDB", async () => {
    const factory = makeMemoryIdbFactory();
    const onRemoteNewerSession = vi.fn();
    const storeA = new SessionStore("u-sync", factory);
    const storeB = new SessionStore("u-sync", factory, { onRemoteNewerSession });

    const r1 = await storeA.putSessionWithResult(storedSample("s1", "epoch-2-title", 2));
    expect(r1.written).toBe(true);
    expect(r1.writeEpoch).toBe(2);

    // Tab B has a stale debounced snapshot at epoch 1 -> must be rejected!
    const rStale = await storeB.putSessionWithResult(storedSample("s1", "stale-epoch-1", 1));
    expect(rStale.written).toBe(false);
    expect(rStale.writeEpoch).toBe(2);
    expect(rStale.newerRemote?.title).toBe("epoch-2-title");
    expect(onRemoteNewerSession).toHaveBeenCalledTimes(1);
    expect(onRemoteNewerSession.mock.calls[0]![0].title).toBe("epoch-2-title");

    // IDB still contains epoch 2 data intact
    const saved = await storeA.getSession("s1");
    expect(saved?.title).toBe("epoch-2-title");
    expect(saved?._writeEpoch).toBe(2);

    // Newer epoch 3 succeeds
    const rNewer = await storeB.putSessionWithResult(storedSample("s1", "epoch-3-title", 3));
    expect(rNewer.written).toBe(true);
    expect(rNewer.writeEpoch).toBe(3);
    const updated = await storeA.getSession("s1");
    expect(updated?.title).toBe("epoch-3-title");

    storeA.close();
    storeB.close();
  });

  it("ChatSocket.applyRemotePersistedSession reloads idle sessions and preserves active streaming turns", () => {
    const sock = new ChatSocket({
      getToken: () => "tok",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
    });
    const idleSess = sock.ensureSession("s-idle", "main", "old-title");
    idleSess._writeEpoch = 1;
    expect(sock.applyRemotePersistedSession(storedSample("s-idle", "remote-title", 3))).toBe(true);
    expect(sock.sessions.get("s-idle")?.title).toBe("remote-title");
    expect(sock.sessions.get("s-idle")?._writeEpoch).toBe(3);
    expect(sock.sessions.get("s-idle")?.messages[0]?.text).toBe("remote-title");

    // Stale remote epoch ignored
    expect(sock.applyRemotePersistedSession(storedSample("s-idle", "stale-title", 2))).toBe(false);
    expect(sock.sessions.get("s-idle")?.title).toBe("remote-title");

    // Streaming session: only updates metadata without clobbering active stream messages
    const streamSess = sock.ensureSession("s-stream", "main", "before-title");
    streamSess._writeEpoch = 1;
    sock.beginTurn(streamSess, "u-live", "main");
    streamSess.messages = [{ id: "u-live", role: "user", text: "local live prompt", ts: 1000 }];
    expect(sock.applyRemotePersistedSession(storedSample("s-stream", "renamed-in-tab-b", 4))).toBe(true);
    expect(sock.sessions.get("s-stream")?.title).toBe("renamed-in-tab-b");
    expect(sock.sessions.get("s-stream")?._writeEpoch).toBe(4);
    expect(sock.sessions.get("s-stream")?.messages[0]?.text).toBe("local live prompt");

    // Server-hydrated session: loadStored adopts _writeEpoch and remote IDB snapshot never clobbers canonical messages
    const serverSess = sock.ensureSession("s-srv", "main", "server-title");
    serverSess.messages = [
      { id: "u-1", role: "user", text: "server prompt", ts: 1000, _source: "server", _timelineRecord: true },
      { id: "a-1", role: "assistant", text: "server answer", ts: 1001, _source: "server", _timelineRecord: true },
    ];
    sock.loadStored({ ...storedSample("s-srv", "idb-title", 5), messages: [] });
    expect(sock.sessions.get("s-srv")?._writeEpoch).toBe(5);
    expect(sock.applyRemotePersistedSession({ ...storedSample("s-srv", "remote-title", 6), messages: [] })).toBe(true);
    expect(sock.sessions.get("s-srv")?._writeEpoch).toBe(6);
    expect(sock.sessions.get("s-srv")?.messages.map((m) => m.id)).toEqual(["u-1", "a-1"]);
  });
});
