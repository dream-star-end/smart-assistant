/**
 * imageDiskCache 单测 —— IndexedDB 建库/索引/游标 LRU 淘汰（总字节 + 条数）、60s 读命中 touch 节流、
 * diskEpoch 登出清除代次守卫、以及无 indexedDB / QuotaExceededError / open 异常优雅降级。
 */
import { describe, expect, test } from "vitest";
import {
  IMAGE_DISK_CACHE_DB_NAME,
  IMAGE_DISK_CACHE_INDEX_LAST_ACCESS,
  IMAGE_DISK_CACHE_STORE_NAME,
  ImageDiskCache,
  createIndexedDbImageDiskBackend,
  createMemoryImageDiskBackend,
  selectEvictionKeys,
  type ImageDiskRecord,
} from "./imageDiskCache";

function blobOf(n: number, fill = "a"): Blob {
  return new Blob([fill.repeat(n)], { type: "image/png" });
}

interface FakeIdbOptions {
  failOpen?: Error;
  failPutWith?: () => Error | null;
}

/**
 * 覆盖 imageDiskCache 用到的完整 IDB API（open / onupgradeneeded / createObjectStore / createIndex /
 * transaction / get / put / delete / clear / index.openCursor）的轻量内存 IDBFactory 桩。
 */
function createFakeIdbFactory(opts: FakeIdbOptions = {}): {
  factory: IDBFactory;
  stores: Map<string, Map<string, ImageDiskRecord>>;
  createdStores: string[];
  createdIndexes: string[];
} {
  const stores = new Map<string, Map<string, ImageDiskRecord>>();
  const createdStores: string[] = [];
  const createdIndexes: string[] = [];
  const indexNamesByStore = new Map<string, Set<string>>();

  const makeDomStringList = (items: () => Iterable<string>) =>
    ({
      contains: (name: string) => [...items()].includes(name),
    }) as unknown as DOMStringList;

  const factory = {
    open(name: string, _version?: number) {
      if (opts.failOpen) {
        throw opts.failOpen;
      }
      const req: Record<string, unknown> = {
        result: null,
        error: null,
        transaction: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      const makeStoreHandle = (storeName: string, tx: Record<string, unknown>) => {
        const map = stores.get(storeName)!;
        const idxSet = indexNamesByStore.get(storeName)!;
        const scheduleTxDone = () => {
          queueMicrotask(() => {
            if (tx._settled) return;
            tx._settled = true;
            if (tx._error) {
              tx.error = tx._error;
              if (typeof tx.onerror === "function") (tx.onerror as () => void)();
            } else if (typeof tx.oncomplete === "function") {
              (tx.oncomplete as () => void)();
            }
          });
        };

        return {
          indexNames: makeDomStringList(() => idxSet),
          createIndex(indexName: string) {
            idxSet.add(indexName);
            createdIndexes.push(`${name}.${storeName}.${indexName}`);
          },
          get(key: string) {
            const getReq: Record<string, unknown> = {
              result: undefined,
              error: null,
              onsuccess: null,
              onerror: null,
            };
            queueMicrotask(() => {
              const rec = map.get(key);
              getReq.result = rec ? { ...rec } : undefined;
              if (typeof getReq.onsuccess === "function") (getReq.onsuccess as () => void)();
            });
            return getReq;
          },
          put(record: ImageDiskRecord) {
            const putErr = opts.failPutWith?.() ?? null;
            const putReq: Record<string, unknown> = {
              result: undefined,
              error: putErr,
              onsuccess: null,
              onerror: null,
            };
            if (putErr) {
              tx._error = putErr;
              queueMicrotask(() => {
                if (typeof putReq.onerror === "function") (putReq.onerror as () => void)();
                scheduleTxDone();
              });
              return putReq;
            }
            map.set(record.key, { ...record });
            queueMicrotask(() => {
              if (typeof putReq.onsuccess === "function") (putReq.onsuccess as () => void)();
            });
            return putReq;
          },
          delete(key: string) {
            map.delete(key);
            return {};
          },
          clear() {
            map.clear();
            return {};
          },
          index(indexName: string) {
            if (!idxSet.has(indexName)) {
              throw new Error(`Missing index ${indexName}`);
            }
            return {
              openCursor() {
                const cursorReq: Record<string, unknown> = {
                  result: null,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                const sorted = [...map.values()].sort((a, b) => a.lastAccessAt - b.lastAccessAt);
                let pos = 0;
                const advance = () => {
                  queueMicrotask(() => {
                    if (tx._error) {
                      cursorReq.error = tx._error;
                      if (typeof cursorReq.onerror === "function") {
                        (cursorReq.onerror as () => void)();
                      }
                      scheduleTxDone();
                      return;
                    }
                    if (pos < sorted.length) {
                      const current = sorted[pos++];
                      cursorReq.result = {
                        value: current,
                        continue: advance,
                      };
                    } else {
                      cursorReq.result = null;
                    }
                    if (typeof cursorReq.onsuccess === "function") {
                      (cursorReq.onsuccess as () => void)();
                    }
                    if (cursorReq.result === null) {
                      scheduleTxDone();
                    }
                  });
                };
                advance();
                return cursorReq;
              },
            };
          },
        };
      };

      const db: Record<string, unknown> = {
        objectStoreNames: makeDomStringList(() => stores.keys()),
        onversionchange: null,
        onclose: null,
        close() {},
        createObjectStore(storeName: string) {
          if (!stores.has(storeName)) {
            stores.set(storeName, new Map());
            indexNamesByStore.set(storeName, new Set());
            createdStores.push(`${name}.${storeName}`);
          }
          return makeStoreHandle(storeName, { _settled: true });
        },
        transaction(storeName: string, mode: IDBTransactionMode) {
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            _settled: false,
            _error: null,
            objectStore(sName: string) {
              const handle = makeStoreHandle(sName, tx);
              if (mode === "readwrite") {
                const origClear = handle.clear;
                handle.clear = () => {
                  origClear();
                  queueMicrotask(() => {
                    if (tx._settled) return;
                    tx._settled = true;
                    if (typeof tx.oncomplete === "function") (tx.oncomplete as () => void)();
                  });
                  return {};
                };
                const origDelete = handle.delete;
                handle.delete = (k: string) => {
                  origDelete(k);
                  queueMicrotask(() => {
                    if (tx._settled) return;
                    tx._settled = true;
                    if (typeof tx.oncomplete === "function") (tx.oncomplete as () => void)();
                  });
                  return {};
                };
                const origGet = handle.get;
                handle.get = (k: string) => {
                  const r = origGet(k);
                  const origOnSuccessSet = Object.getOwnPropertyDescriptor(r, "onsuccess");
                  void origOnSuccessSet;
                  queueMicrotask(() => {
                    queueMicrotask(() => {
                      if (tx._settled) return;
                      tx._settled = true;
                      if (tx._error) {
                        tx.error = tx._error;
                        if (typeof tx.onerror === "function") (tx.onerror as () => void)();
                      } else if (typeof tx.oncomplete === "function") {
                        (tx.oncomplete as () => void)();
                      }
                    });
                  });
                  return r;
                };
              }
              return handle;
            },
          };
          void storeName;
          return tx;
        },
      };

      queueMicrotask(() => {
        req.result = db;
        if (stores.size === 0 && typeof req.onupgradeneeded === "function") {
          (req.onupgradeneeded as () => void)();
        }
        if (typeof req.onsuccess === "function") {
          (req.onsuccess as () => void)();
        }
      });

      return req;
    },
  } as unknown as IDBFactory;

  return { factory, stores, createdStores, createdIndexes };
}

describe("selectEvictionKeys", () => {
  test("按 lastAccessAt 升序批量淘汰并始终保留 keepKey", () => {
    const victims = selectEvictionKeys(
      [
        { key: "k-new", size: 5, lastAccessAt: 10 },
        { key: "k-old-1", size: 6, lastAccessAt: 10 },
        { key: "k-old-2", size: 6, lastAccessAt: 20 },
      ],
      "k-new",
      { maxEntries: 2, maxTotalBytes: 12 },
    );
    expect(victims).toEqual(["k-old-1"]);
  });
});

describe("ImageDiskCache — IndexedDB 后端", () => {
  test("创建 openclaude-image-cache-v1 / images / lastAccessAt 索引，支持存取与按总字节/条数 LRU 淘汰", async () => {
    let clock = 1_000;
    const fake = createFakeIdbFactory();
    const cache = new ImageDiskCache({
      idbFactory: fake.factory,
      maxEntries: 3,
      maxEntryBytes: 20,
      maxTotalBytes: 25,
      touchThrottleMs: 60_000,
      now: () => clock,
    });

    expect(cache.isAvailable()).toBe(true);
    expect(await cache.put("a", blobOf(10))).toBe(true);
    clock += 1_000;
    expect(await cache.put("b", blobOf(10))).toBe(true);

    expect(fake.createdStores).toEqual([
      `${IMAGE_DISK_CACHE_DB_NAME}.${IMAGE_DISK_CACHE_STORE_NAME}`,
    ]);
    expect(fake.createdIndexes).toEqual([
      `${IMAGE_DISK_CACHE_DB_NAME}.${IMAGE_DISK_CACHE_STORE_NAME}.${IMAGE_DISK_CACHE_INDEX_LAST_ACCESS}`,
    ]);

    // 推进超过 60s 读命中 a → 刷新 a 的 lastAccessAt，使 b 成为最旧条目
    clock += 61_000;
    const hitA = await cache.get("a");
    expect(hitA?.size).toBe(10);
    await cache.flush();

    // 写入 c(10B):总字节 30 > 25 → 按 lastAccessAt 升序淘汰 b，保留 a 和 c
    clock += 1_000;
    expect(await cache.put("c", blobOf(10))).toBe(true);
    expect(await cache.get("b")).toBeNull();
    expect((await cache.get("a"))?.size).toBe(10);
    expect((await cache.get("c"))?.size).toBe(10);

    // 触发条数上限(maxEntries=3): 写入 d(2B) 与 e(2B)，总共 4 条 → 淘汰最旧的 a
    clock += 1_000;
    expect(await cache.put("d", blobOf(2))).toBe(true);
    clock += 1_000;
    expect(await cache.put("e", blobOf(2))).toBe(true);
    expect(await cache.get("a")).toBeNull();
    expect((await cache.get("c"))?.size).toBe(10);
    expect((await cache.get("d"))?.size).toBe(2);
    expect((await cache.get("e"))?.size).toBe(2);
  });

  test("超单条上限不落盘；null key 返回 false/null", async () => {
    const backend = createMemoryImageDiskBackend();
    const cache = new ImageDiskCache({ backend, maxEntryBytes: 8, maxTotalBytes: 64 });
    expect(await cache.put("huge", blobOf(16))).toBe(false);
    expect(await cache.put(null, blobOf(4))).toBe(false);
    expect(await cache.get(null)).toBeNull();
    expect(backend.size()).toBe(0);
  });

  test("读命中 60s 内不重复写盘，超过 60s 才节流刷新 lastAccessAt", async () => {
    let clock = 10_000;
    const backend = createMemoryImageDiskBackend();
    const cache = new ImageDiskCache({
      backend,
      touchThrottleMs: 60_000,
      now: () => clock,
    });

    await cache.put("k1", blobOf(5));
    expect(backend.getTouchCount()).toBe(0);

    // 30s 后读取 → 未超 60s 节流阈值，不触发 touch 写盘
    clock += 30_000;
    expect((await cache.get("k1"))?.size).toBe(5);
    await cache.flush();
    expect(backend.getTouchCount()).toBe(0);

    // 60s 边界（正好等于 60s）→ 仍不触发
    clock += 30_000;
    expect((await cache.get("k1"))?.size).toBe(5);
    await cache.flush();
    expect(backend.getTouchCount()).toBe(0);

    // 60s + 1ms → 触发一次 touch 写盘
    clock += 1;
    expect((await cache.get("k1"))?.size).toBe(5);
    await cache.flush();
    expect(backend.getTouchCount()).toBe(1);
  });

  test("diskEpoch 守卫：clear() 同步推进代次，拒绝旧代次迟到写盘并清除在途写入", async () => {
    let releaseSlowPut: () => void = () => {};
    let putEntered = false;
    const backend = createMemoryImageDiskBackend({
      onPut: async (record) => {
        if (record.key === "inflight-old") {
          putEntered = true;
          await new Promise<void>((res) => {
            releaseSlowPut = res;
          });
        }
      },
    });
    const cache = new ImageDiskCache({ backend });

    const oldEpoch = cache.captureDiskEpoch();
    // 发起一条在途慢写盘
    const slowPutPromise = cache.putIfCurrentEpoch("inflight-old", blobOf(6), oldEpoch);
    for (let i = 0; i < 8 && !putEntered; i++) {
      await Promise.resolve();
    }
    expect(putEntered).toBe(true);

    // 登出触发 clear()：同步推进 diskEpoch，并将清空动作排在在途写入之后
    const clearPromise = cache.clear();
    expect(cache.captureDiskEpoch()).toBe(oldEpoch + 1);

    // 另一条旧代次的迟到写盘被立即拒绝，完全不落盘
    expect(await cache.putIfCurrentEpoch("late-old", blobOf(4), oldEpoch)).toBe(false);

    // 放行在途慢写盘 → 其写完后紧接着被排队的 clear() 清空
    releaseSlowPut();
    expect(await slowPutPromise).toBe(false);
    await clearPromise;

    expect(await cache.get("inflight-old")).toBeNull();
    expect(await cache.get("late-old")).toBeNull();
    expect(backend.size()).toBe(0);

    // 新代次写入正常生效
    const newEpoch = cache.captureDiskEpoch();
    expect(await cache.putIfCurrentEpoch("new-account", blobOf(7), newEpoch)).toBe(true);
    expect((await cache.get("new-account"))?.size).toBe(7);
  });

  test("优雅降级：无 indexedDB / open 抛 SecurityError / QuotaExceededError 均静默返回 null/false", async () => {
    // 1. 无 indexedDB（SSR / jsdom）
    const noIdb = new ImageDiskCache({ idbFactory: null });
    expect(noIdb.isAvailable()).toBe(false);
    expect(await noIdb.put("k", blobOf(4))).toBe(false);
    expect(await noIdb.get("k")).toBeNull();
    await expect(noIdb.clear()).resolves.toBeUndefined();

    // 2. Safari 隐私模式 open 抛 SecurityError
    const blocked = createFakeIdbFactory({
      failOpen: new DOMException("blocked", "SecurityError"),
    });
    const blockedCache = new ImageDiskCache({ idbFactory: blocked.factory });
    expect(await blockedCache.put("k", blobOf(4))).toBe(false);
    expect(await blockedCache.get("k")).toBeNull();
    await expect(blockedCache.clear()).resolves.toBeUndefined();

    // 3. QuotaExceededError 静默降级不抛异常
    const quotaFake = createFakeIdbFactory({
      failPutWith: () => new DOMException("quota exceeded", "QuotaExceededError"),
    });
    const quotaCache = new ImageDiskCache({
      backend: createIndexedDbImageDiskBackend({ idbFactory: quotaFake.factory }),
    });
    expect(await quotaCache.put("k", blobOf(4))).toBe(false);
    expect(await quotaCache.get("k")).toBeNull();
  });

  test("落盘持久化纯字节 ArrayBuffer + mimeType（不存 File/Blob 句柄），并支持单键 delete", async () => {
    const fake = createFakeIdbFactory();
    const cache = new ImageDiskCache({ idbFactory: fake.factory });

    const file = new File(["png-binary-payload"], "IMG_5707.png", { type: "image/png" });
    expect(await cache.put("u1\0/api/media/ios.png\0orig", file)).toBe(true);
    expect(await cache.put("u1\0/api/media/keep.png\0w640", blobOf(8))).toBe(true);

    const raw = fake.stores.get(IMAGE_DISK_CACHE_STORE_NAME)?.get("u1\0/api/media/ios.png\0orig");
    expect(raw).toBeDefined();
    expect(raw?.blob).toBeUndefined();
    expect(raw?.buffer).toBeInstanceOf(ArrayBuffer);
    expect(raw?.buffer?.byteLength).toBe("png-binary-payload".length);
    expect(raw?.mimeType).toBe("image/png");

    const restored = await cache.get("u1\0/api/media/ios.png\0orig");
    expect(restored).not.toBeNull();
    expect(restored?.type).toBe("image/png");
    expect(restored?.size).toBe("png-binary-payload".length);

    // 单键 delete 仅删除指定键
    await cache.delete("u1\0/api/media/ios.png\0orig");
    expect(await cache.get("u1\0/api/media/ios.png\0orig")).toBeNull();
    expect((await cache.get("u1\0/api/media/keep.png\0w640"))?.size).toBe(8);
  });

  test("兼容旧版 Blob 记录：有效旧记录自动物化返回，iOS 失效临时 File 句柄自动返回 null 并从 IDB 自愈删除", async () => {
    const fake = createFakeIdbFactory();
    const cache = new ImageDiskCache({ idbFactory: fake.factory });

    // 先触发建表
    expect(await cache.put("seed", blobOf(4))).toBe(true);
    const imgStore = fake.stores.get(IMAGE_DISK_CACHE_STORE_NAME)!;

    // 1. 有效旧版 Blob 记录（无 buffer 字段）
    imgStore.set("legacy-good", {
      key: "legacy-good",
      blob: new Blob(["legacy-ok"], { type: "image/webp" }),
      size: 9,
      lastAccessAt: Date.now(),
    });
    const good = await cache.get("legacy-good");
    expect(good).not.toBeNull();
    expect(good?.size).toBe(9);
    expect(good?.type).toBe("image/webp");

    // 2. 模拟 iOS Safari 后台回收后的失效 File 句柄（size>0，但 arrayBuffer() 抛 NotReadableError）
    const deadIosFile = {
      size: 827000,
      type: "image/png",
      arrayBuffer: async () => {
        throw new DOMException("The requested file could not be read", "NotReadableError");
      },
    } as unknown as Blob;
    imgStore.set("legacy-dead-ios", {
      key: "legacy-dead-ios",
      blob: deadIosFile,
      size: 827000,
      lastAccessAt: Date.now(),
    });
    expect(await cache.get("legacy-dead-ios")).toBeNull();
    await cache.flush();
    expect(imgStore.has("legacy-dead-ios")).toBe(false);
  });
});
