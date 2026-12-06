/**
 * 图片字节的跨重载 IndexedDB 持久化缓存（OCV5-1084）。
 *
 * 与 `imageBytes.ts`（进程内 LRU）配合构成两级缓存：
 *   - 键复用 `byteCacheKey(authScopedImageIdentity(authKey, path), width)`，天然带租户隔离且脱离动态签名 token；
 *   - 容量护栏：单条 ≤ 15MB、总字节 ≤ 80MB、最大条目数 200；写入超限时按 `lastAccessAt` 升序 LRU 批量淘汰；
 *   - 读命中节流刷新 `lastAccessAt`（默认 60s 内不重复写盘，避免 IDB 写放大）；
 *   - 鉴权/清除代次守卫（`diskEpoch`）+ 写/清串行队列：防止登出或换号后迟到的异步写盘将旧账号图片重新写回磁盘；
 *   - 优雅降级：无 `indexedDB`（SSR / jsdom / Safari 隐私模式）、`QuotaExceededError` 或任意 IDB 异常均静默降级为 null/no-op，绝不抛未捕获错误。
 */

import { registerImageDiskCache } from "./imageDiskCacheLoader";

export const IMAGE_DISK_CACHE_DB_NAME = "openclaude-image-cache-v1";
export const IMAGE_DISK_CACHE_DB_VERSION = 1;
export const IMAGE_DISK_CACHE_STORE_NAME = "images";
export const IMAGE_DISK_CACHE_INDEX_LAST_ACCESS = "lastAccessAt";

/** 单条上限（与 IMAGE_BYTE_CACHE_MAX_ENTRY_BYTES 对齐）。 */
export const IMAGE_DISK_CACHE_MAX_ENTRY_BYTES = 15 * 1024 * 1024;
/** 持久化总容量上限（80MB）。 */
export const IMAGE_DISK_CACHE_MAX_TOTAL_BYTES = 80 * 1024 * 1024;
/** 持久化最大条目数。 */
export const IMAGE_DISK_CACHE_MAX_ENTRIES = 200;
/** 读命中刷新 lastAccessAt 的最小间隔（60s）。 */
export const IMAGE_DISK_CACHE_TOUCH_THROTTLE_MS = 60 * 1000;

export interface ImageDiskRecord {
  key: string;
  blob: Blob;
  size: number;
  lastAccessAt: number;
}

export interface ImageDiskEvictionLimits {
  maxEntries: number;
  maxTotalBytes: number;
}

export interface DiskEntryMeta {
  key: string;
  size: number;
  lastAccessAt: number;
}

export interface ImageDiskBackend {
  isAvailable(): boolean;
  get(key: string): Promise<ImageDiskRecord | null>;
  put(record: ImageDiskRecord, limits: ImageDiskEvictionLimits): Promise<boolean>;
  touch(key: string, lastAccessAt: number): Promise<void>;
  clear(): Promise<void>;
  close?(): void;
}

/**
 * 给定按 `lastAccessAt` 升序排列的条目元信息，选出超出条数或总字节上限需要淘汰的最旧键列表。
 * 始终保护刚写入的 `keepKey` 不被自淘汰。
 */
export function selectEvictionKeys(
  entriesAsc: readonly DiskEntryMeta[],
  keepKey: string,
  limits: ImageDiskEvictionLimits,
): string[] {
  let count = entriesAsc.length;
  let totalBytes = 0;
  for (const entry of entriesAsc) {
    totalBytes += entry.size;
  }
  if (count <= limits.maxEntries && totalBytes <= limits.maxTotalBytes) {
    return [];
  }
  const victims: string[] = [];
  for (const entry of entriesAsc) {
    if (count <= limits.maxEntries && totalBytes <= limits.maxTotalBytes) {
      break;
    }
    if (entry.key === keepKey) continue;
    victims.push(entry.key);
    count -= 1;
    totalBytes -= entry.size;
  }
  return victims;
}

function isValidBlobLike(value: unknown): value is Blob {
  if (!value || typeof value !== "object") return false;
  if (typeof Blob !== "undefined" && value instanceof Blob) return true;
  return typeof (value as Blob).size === "number" && typeof (value as Blob).type === "string";
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IDB transaction error"));
    tx.onabort = () => reject(tx.error ?? new Error("IDB transaction aborted"));
  });
}

/**
 * 浏览器 IndexedDB 后端实现。支持注入 `idbFactory` 以便在无真实 IDB 的单测中完整覆盖建表、游标淘汰与异常处理。
 */
export function createIndexedDbImageDiskBackend(opts?: {
  dbName?: string;
  idbFactory?: IDBFactory | null;
}): ImageDiskBackend {
  const dbName = opts?.dbName ?? IMAGE_DISK_CACHE_DB_NAME;
  const resolveFactory = (): IDBFactory | null => {
    if (opts?.idbFactory !== undefined) return opts.idbFactory;
    return typeof indexedDB !== "undefined" && indexedDB ? indexedDB : null;
  };

  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let openedDb: IDBDatabase | null = null;

  const openDb = (): Promise<IDBDatabase | null> => {
    if (dbPromise) return dbPromise;
    const factory = resolveFactory();
    if (!factory) return Promise.resolve(null);

    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = factory.open(dbName, IMAGE_DISK_CACHE_DB_VERSION);
        req.onupgradeneeded = () => {
          try {
            const db = req.result;
            let store: IDBObjectStore;
            if (db.objectStoreNames.contains(IMAGE_DISK_CACHE_STORE_NAME)) {
              store = req.transaction!.objectStore(IMAGE_DISK_CACHE_STORE_NAME);
            } else {
              store = db.createObjectStore(IMAGE_DISK_CACHE_STORE_NAME, { keyPath: "key" });
            }
            if (!store.indexNames.contains(IMAGE_DISK_CACHE_INDEX_LAST_ACCESS)) {
              store.createIndex(
                IMAGE_DISK_CACHE_INDEX_LAST_ACCESS,
                IMAGE_DISK_CACHE_INDEX_LAST_ACCESS,
                { unique: false },
              );
            }
          } catch {
            /* onerror/onabort will resolve null */
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          openedDb = db;
          db.onversionchange = () => {
            try {
              db.close();
            } catch {
              /* ignore */
            }
            if (openedDb === db) openedDb = null;
            dbPromise = null;
          };
          db.onclose = () => {
            if (openedDb === db) openedDb = null;
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          dbPromise = null;
          resolve(null);
        };
      } catch {
        dbPromise = null;
        resolve(null);
      }
    });

    return dbPromise;
  };

  return {
    isAvailable(): boolean {
      return resolveFactory() !== null;
    },

    async get(key: string): Promise<ImageDiskRecord | null> {
      const db = await openDb();
      if (!db) return null;
      return new Promise<ImageDiskRecord | null>((resolve) => {
        try {
          const tx = db.transaction(IMAGE_DISK_CACHE_STORE_NAME, "readonly");
          const store = tx.objectStore(IMAGE_DISK_CACHE_STORE_NAME);
          const req = store.get(key);
          req.onsuccess = () => {
            const raw = req.result as Partial<ImageDiskRecord> | undefined;
            if (
              raw &&
              typeof raw.key === "string" &&
              isValidBlobLike(raw.blob) &&
              typeof raw.lastAccessAt === "number"
            ) {
              resolve({
                key: raw.key,
                blob: raw.blob,
                size: typeof raw.size === "number" ? raw.size : raw.blob.size,
                lastAccessAt: raw.lastAccessAt,
              });
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    },

    async put(record: ImageDiskRecord, limits: ImageDiskEvictionLimits): Promise<boolean> {
      const db = await openDb();
      if (!db) return false;
      const tx = db.transaction(IMAGE_DISK_CACHE_STORE_NAME, "readwrite");
      const done = txDone(tx);
      // 提前挂载 noop catch，防止内层 cursorReq 先 reject 时 tx.onerror 触发未捕获 rejection。
      done.catch(() => {});
      const store = tx.objectStore(IMAGE_DISK_CACHE_STORE_NAME);
      store.put(record);

      await new Promise<void>((resolve, reject) => {
        try {
          const index = store.index(IMAGE_DISK_CACHE_INDEX_LAST_ACCESS);
          const cursorReq = index.openCursor();
          const entriesAsc: DiskEntryMeta[] = [];
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (cursor) {
              const val = cursor.value as Partial<ImageDiskRecord> | undefined;
              if (val && typeof val.key === "string") {
                entriesAsc.push({
                  key: val.key,
                  size: typeof val.size === "number" ? val.size : (val.blob?.size ?? 0),
                  lastAccessAt: typeof val.lastAccessAt === "number" ? val.lastAccessAt : 0,
                });
              }
              cursor.continue();
              return;
            }
            const victims = selectEvictionKeys(entriesAsc, record.key, limits);
            for (const victimKey of victims) {
              store.delete(victimKey);
            }
            resolve();
          };
          cursorReq.onerror = () => reject(cursorReq.error ?? new Error("IDB cursor error"));
        } catch (err) {
          reject(err);
        }
      });

      await done;
      return true;
    },

    async touch(key: string, lastAccessAt: number): Promise<void> {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction(IMAGE_DISK_CACHE_STORE_NAME, "readwrite");
      const done = txDone(tx);
      done.catch(() => {});
      const store = tx.objectStore(IMAGE_DISK_CACHE_STORE_NAME);
      await new Promise<void>((resolve, reject) => {
        try {
          const req = store.get(key);
          req.onsuccess = () => {
            const raw = req.result as Partial<ImageDiskRecord> | undefined;
            if (
              raw &&
              typeof raw.key === "string" &&
              isValidBlobLike(raw.blob) &&
              (typeof raw.lastAccessAt !== "number" || raw.lastAccessAt < lastAccessAt)
            ) {
              store.put({
                key: raw.key,
                blob: raw.blob,
                size: typeof raw.size === "number" ? raw.size : raw.blob.size,
                lastAccessAt,
              });
            }
            resolve();
          };
          req.onerror = () => reject(req.error ?? new Error("IDB touch get error"));
        } catch (err) {
          reject(err);
        }
      });
      await done;
    },

    async clear(): Promise<void> {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction(IMAGE_DISK_CACHE_STORE_NAME, "readwrite");
      const done = txDone(tx);
      tx.objectStore(IMAGE_DISK_CACHE_STORE_NAME).clear();
      await done;
    },

    close(): void {
      if (openedDb) {
        try {
          openedDb.close();
        } catch {
          /* ignore */
        }
        openedDb = null;
      }
      dbPromise = null;
    },
  };
}

export interface MemoryImageDiskBackend extends ImageDiskBackend {
  snapshot(): ImageDiskRecord[];
  size(): number;
  totalBytes(): number;
  getTouchCount(): number;
  getPutCount(): number;
}

/**
 * 内存后端（测试用）：与 IDB 后端共享同一 `selectEvictionKeys` LRU 策略，便于在 vitest/jsdom 下
 * 稳定覆盖跨重载命中、LRU 淘汰、touch 节流与异步竞态。
 */
export function createMemoryImageDiskBackend(hooks?: {
  onGet?: (key: string) => Promise<void> | void;
  onPut?: (record: ImageDiskRecord) => Promise<void> | void;
  onTouch?: (key: string, lastAccessAt: number) => Promise<void> | void;
  onClear?: () => Promise<void> | void;
}): MemoryImageDiskBackend {
  const store = new Map<string, ImageDiskRecord>();
  let touchCount = 0;
  let putCount = 0;

  return {
    isAvailable(): boolean {
      return true;
    },

    async get(key: string): Promise<ImageDiskRecord | null> {
      await hooks?.onGet?.(key);
      const rec = store.get(key);
      return rec ? { ...rec } : null;
    },

    async put(record: ImageDiskRecord, limits: ImageDiskEvictionLimits): Promise<boolean> {
      await hooks?.onPut?.(record);
      putCount += 1;
      store.set(record.key, { ...record });
      const entriesAsc = [...store.values()]
        .map((r) => ({ key: r.key, size: r.size, lastAccessAt: r.lastAccessAt }))
        .sort((a, b) => a.lastAccessAt - b.lastAccessAt);
      const victims = selectEvictionKeys(entriesAsc, record.key, limits);
      for (const victimKey of victims) {
        store.delete(victimKey);
      }
      return true;
    },

    async touch(key: string, lastAccessAt: number): Promise<void> {
      await hooks?.onTouch?.(key, lastAccessAt);
      const existing = store.get(key);
      if (existing && existing.lastAccessAt < lastAccessAt) {
        touchCount += 1;
        store.set(key, { ...existing, lastAccessAt });
      }
    },

    async clear(): Promise<void> {
      await hooks?.onClear?.();
      store.clear();
    },

    snapshot(): ImageDiskRecord[] {
      return [...store.values()].map((r) => ({ ...r }));
    },

    size(): number {
      return store.size;
    },

    totalBytes(): number {
      let sum = 0;
      for (const rec of store.values()) sum += rec.size;
      return sum;
    },

    getTouchCount(): number {
      return touchCount;
    },

    getPutCount(): number {
      return putCount;
    },
  };
}

export interface ImageDiskCacheOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  touchThrottleMs?: number;
  now?: () => number;
  backend?: ImageDiskBackend;
  idbFactory?: IDBFactory | null;
  dbName?: string;
}

export class ImageDiskCache {
  private diskEpoch = 0;
  private mutationQueue: Promise<void> = Promise.resolve();
  private pendingClear: Promise<void> | null = null;
  private defaultBackend: ImageDiskBackend;
  private overrideBackend: ImageDiskBackend | null = null;

  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private readonly touchThrottleMs: number;
  private readonly now: () => number;

  constructor(opts: ImageDiskCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? IMAGE_DISK_CACHE_MAX_ENTRIES;
    this.maxEntryBytes = opts.maxEntryBytes ?? IMAGE_DISK_CACHE_MAX_ENTRY_BYTES;
    this.maxTotalBytes = opts.maxTotalBytes ?? IMAGE_DISK_CACHE_MAX_TOTAL_BYTES;
    this.touchThrottleMs = opts.touchThrottleMs ?? IMAGE_DISK_CACHE_TOUCH_THROTTLE_MS;
    this.now = opts.now ?? (() => Date.now());
    this.defaultBackend =
      opts.backend ??
      createIndexedDbImageDiskBackend({
        dbName: opts.dbName,
        idbFactory: opts.idbFactory,
      });
  }

  private activeBackend(): ImageDiskBackend {
    return this.overrideBackend ?? this.defaultBackend;
  }

  private enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(task, task);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 当前持久化后端是否可用（如 jsdom/SSR 无 indexedDB 时返回 false）。 */
  isAvailable(): boolean {
    try {
      return this.activeBackend().isAvailable();
    } catch {
      return false;
    }
  }

  /** 捕获当前磁盘鉴权/清除代次；写盘前调用，登出 clear 后旧代次写盘会被拒绝。 */
  captureDiskEpoch(): number {
    return this.diskEpoch;
  }

  /** 按键读取持久化 Blob；命中时按 60s 节流异步刷新 lastAccessAt。任何异常静默返回 null。 */
  async get(key: string | null | undefined): Promise<Blob | null> {
    if (!key || !this.isAvailable()) return null;
    const readEpoch = this.diskEpoch;
    try {
      if (this.pendingClear) {
        await this.pendingClear;
        if (this.diskEpoch !== readEpoch) return null;
      }
      const record = await this.activeBackend().get(key);
      if (!record || this.diskEpoch !== readEpoch) return null;

      const currentNow = this.now();
      if (currentNow - record.lastAccessAt > this.touchThrottleMs) {
        void this.enqueueMutation(async () => {
          if (this.diskEpoch !== readEpoch) return;
          try {
            await this.activeBackend().touch(key, currentNow);
          } catch {
            /* graceful degradation */
          }
        });
      }
      return record.blob;
    } catch {
      return null;
    }
  }

  /**
   * 仅当 `epoch` 仍为当前 `diskEpoch` 且大小满足单条/总预算时写入磁盘，超限时按 LRU 淘汰最旧条目。
   * 任何 IDB / QuotaExceededError 均静默降级返回 false。
   */
  putIfCurrentEpoch(
    key: string | null | undefined,
    blob: Blob,
    epoch: number,
  ): Promise<boolean> {
    if (!key || epoch !== this.diskEpoch || !this.isAvailable()) {
      return Promise.resolve(false);
    }
    const size = blob.size;
    if (size > this.maxEntryBytes || size > this.maxTotalBytes) {
      return Promise.resolve(false);
    }
    return this.enqueueMutation(async () => {
      if (epoch !== this.diskEpoch) return false;
      try {
        const wrote = await this.activeBackend().put(
          {
            key,
            blob,
            size,
            lastAccessAt: this.now(),
          },
          {
            maxEntries: this.maxEntries,
            maxTotalBytes: this.maxTotalBytes,
          },
        );
        return wrote && epoch === this.diskEpoch;
      } catch {
        return false;
      }
    });
  }

  /** 使用当前代次写入磁盘缓存。 */
  put(key: string | null | undefined, blob: Blob): Promise<boolean> {
    return this.putIfCurrentEpoch(key, blob, this.diskEpoch);
  }

  /** 同步推进 `diskEpoch` 并异步清空磁盘存储（串行排在所有在途写入之后，杜绝旧账号残留）。 */
  clear(): Promise<void> {
    this.diskEpoch += 1;
    if (!this.isAvailable()) return Promise.resolve();
    const p = this.enqueueMutation(async () => {
      try {
        await this.activeBackend().clear();
      } catch {
        /* graceful degradation */
      }
    });
    this.pendingClear = p;
    void p.finally(() => {
      if (this.pendingClear === p) this.pendingClear = null;
    });
    return p;
  }

  /** 等待当前串行队列中的异步写/清/touch 全部落定（测试辅助）。 */
  flush(): Promise<void> {
    return this.mutationQueue;
  }

  /** 测试辅助：替换/还原单例后端（传 null 恢复默认 IndexedDB 后端）。 */
  setBackendForTest(backend: ImageDiskBackend | null): void {
    this.overrideBackend?.close?.();
    this.overrideBackend = backend;
    this.pendingClear = null;
  }
}

/** 浏览器级共享持久化图片字节缓存单例。 */
export const imageDiskCache = new ImageDiskCache();
registerImageDiskCache(imageDiskCache);
