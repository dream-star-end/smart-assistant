/**
 * v5 会话本地 IndexedDB 持久存储（`SessionStore` + 双库事务队列 `IdbKV`）——
 * client-core `SessionStorageAdapter` 的 **Web 宿主实现**（OCV5-1167；原 `chat/sessionIdbStore.ts`）。
 *
 * 从 `lib/persist.ts` 抽离的纯浏览器存储层（OCV5-490 / OCV5-928）：
 *  - 按 user 命名空间隔离（`ocv5_sessions__<safeUser>` + `ocv5_dispatches__<safeUser>`）；
 *  - 传入 `profileId` 时改用 (profileId × userId) 双维隔离名（`ocv5_sessions__<profileId>__<safeUser>`）；
 *  - `_writeEpoch` 单调守卫由 client-core `sessionPersistencePolicy.decideSessionPut` 在事务内裁决；
 *  - 会话缓存库保持无显式版本号（防跨版本降级报错），精确出站/控制日志独立使用 v1 库；
 *  - 无 IndexedDB 环境（SSR / jsdom / 隐私模式禁用）自动降级为安全 no-op / 显式事务拒绝。
 */
import type {
  SessionPutResult,
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSession,
} from "@openclaude/client-core/chat/sessionStoreTypes";
import type { SessionStorageAdapter } from "@openclaude/client-core/adapters";
import {
  decideSessionPut,
  normalizeWriteEpoch,
} from "@openclaude/client-core/chat/sessionPersistencePolicy";
import {
  buildProfileDispatchStoreName,
  buildProfileSessionStoreName,
} from "@openclaude/client-core/profile";
import {
  DEFAULT_DISPATCH_LEASE_TTL_MS,
  decideDispatchChannelClaim,
  decideDispatchSettlement,
  groupPendingJournalsBySession,
  hydrateSessionWithJournals,
  isDispatchItemAlreadySettled,
  reconstructControlOnlySession,
  reconstructDispatchOnlySession,
  stripSessionJournalFields,
  tabLeaseStorageKey,
  type DeletePendingDispatchOptions,
  type DispatchClaimChannel,
  type DispatchClaimResult,
  type DispatchOwnerLeaseRecord,
  type SettledDispatchRecord,
} from "@openclaude/client-core/chat/dispatchClaimPolicy";

export type { DeletePendingDispatchOptions, DispatchClaimChannel, DispatchClaimResult };
export type {
  SessionPutResult,
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSession,
};

export interface IdbTransactionDiagnostics {
  readonly stage: string;
  readonly storeNames: readonly string[];
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly settled: boolean;
  readonly lateCallback: boolean;
  readonly errorName: string;
  readonly errorStack?: string;
}

export class IdbTransactionError extends Error {
  readonly diagnostics: IdbTransactionDiagnostics;
  readonly originalError?: unknown;

  constructor(message: string, diagnostics: IdbTransactionDiagnostics, originalError?: unknown) {
    super(message);
    this.name = diagnostics.errorName || "IdbTransactionError";
    this.diagnostics = diagnostics;
    this.originalError = originalError;
    if (originalError instanceof Error && typeof originalError.stack === "string" && !this.stack) {
      this.stack = originalError.stack;
    }
  }
}

function extractErrorName(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && name.length > 0 ? name : "";
}

function extractErrorMessage(error: unknown): string {
  const msg = (error as { message?: unknown } | null)?.message;
  return typeof msg === "string" && msg.length > 0 ? msg : "";
}

function extractErrorStack(error: unknown): string | undefined {
  const stack = (error as { stack?: unknown } | null)?.stack;
  return typeof stack === "string" && stack.length > 0 ? stack : undefined;
}

function isInactiveTransactionError(error: unknown): boolean {
  const name = extractErrorName(error);
  return (
    name === "TransactionInactiveError" ||
    name === "InvalidStateError" ||
    name === "AbortError"
  );
}

interface DurableTxContext {
  readonly isActive: () => boolean;
  readonly fail: (reason: unknown, stepName?: string) => void;
  readonly guardRequest: <R>(
    req: IDBRequest<R>,
    stepName: string,
    onSuccess: (result: R) => void,
  ) => IDBRequest<R>;
}

export interface SessionStoreOptions {
  /** 多实例 profile 隔离（§2.3）；缺省 = 历史单实例命名，保证既有 IndexedDB 数据连续。 */
  readonly profileId?: string;
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  /** OCV5-1157: IndexedDB open 总超时（默认 4000ms），防移动端多标签/切后台后 open 静默挂起。 */
  readonly openTimeoutMs?: number;
  /** OCV5-1157: IndexedDB 单次事务硬超时（默认 4000ms），防 readwrite/readonly 事务永不回调。 */
  readonly txTimeoutMs?: number;
  /** OCV5-1150: IDB `writeEpoch` 守卫拦截到旧写时回调最新远端快照，供当前标签页拉取合并。 */
  readonly onRemoteNewerSession?: (newer: StoredSession) => void;
  /** OCV5-1365: L1 结构化事务诊断回调（事务阶段、timeout/abort/迟到回调态与错误栈）。 */
  readonly onTransactionDiagnostic?: (diagnostics: IdbTransactionDiagnostics) => void;
}

const DISPATCH_DB_VERSION = 1;
const SESSION_STORE = "sessions";
const PENDING_DISPATCH_STORE = "pending_dispatches";
const SETTLED_DISPATCH_STORE = "settled_dispatches";
const SETTLED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_IDB_OPEN_TIMEOUT_MS = 4_000;
export const DEFAULT_IDB_TX_TIMEOUT_MS = 4_000;

function pendingDispatchKey(sessId: string, msgId: string): string {
  return `${sessId}\0${msgId}`;
}

function pendingControlKey(sessId: string, controlId: string): string {
  return `control\0${sessId}\0${controlId}`;
}

const RECENT_SESSIONS_INDEX_KEY = "__meta__:recent_sessions";
/** Default number of most-recent historical sessions read during staged cold-start hydration. */
// limit-registered: web.session_storage.startup_recent_hydration_max
export const STARTUP_RECENT_HYDRATION_MAX = 5;
/** Maximum session IDs tracked in the lightweight startup recency index. */
// limit-registered: web.session_storage.recent_index_max
const RECENT_SESSION_INDEX_MAX = 20;

interface RecentSessionsIndexRecord {
  kind: "recent_sessions_index";
  ids: string[];
  updatedAt: number;
}

export interface StartupHydrationOptions {
  activeSessionId?: string | null;
  recentLimit?: number;
}

export interface StartupHydrationResult {
  sessions: StoredSession[];
  staged: boolean;
}

export interface WebSessionStorageAdapter extends SessionStorageAdapter {
  getStartupHydration?: (opts?: StartupHydrationOptions) => Promise<StartupHydrationResult>;
}

function isRecentSessionsIndexRecord(value: unknown): value is RecentSessionsIndexRecord {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return rec.kind === "recent_sessions_index" && Array.isArray(rec.ids);
}

/** 解析可用的 IDBFactory；不可用（SSR/jsdom/禁用）返回 null。*/
function resolveFactory(explicit?: IDBFactory): IDBFactory | null {
  if (explicit) return explicit;
  try {
    return typeof indexedDB !== "undefined" ? indexedDB : null;
  } catch {
    return null;
  }
}

/**
 * 当前 user 的会话存储 DB 名（按 user 命名空间，隐私隔离的权威源）。
 * userId 经白名单 sanitize（DB 名只允许有限字符集，越界字符归一为 `_`）。
 */
export function dbNameForUser(userId: string | null | undefined): string {
  const safe = String(userId || "anon")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 80);
  return `ocv5_sessions__${safe}`;
}

export function dispatchDbNameForUser(userId: string | null | undefined): string {
  return dbNameForUser(userId).replace("ocv5_sessions__", "ocv5_dispatches__");
}

/** Thin multi-store IndexedDB adapter. Session-cache methods remain
 * best-effort; exact journal mutations reject unless their transaction
 * commits, which is the physical-send fence. */
class IdbKV {
  private readonly dbName: string;
  private readonly factory: IDBFactory | null;
  private readonly version: number | undefined;
  private readonly storesToCreate: readonly string[];
  private readonly openTimeoutMs: number;
  private readonly txTimeoutMs: number;
  private readonly onTransactionDiagnostic?: (diagnostics: IdbTransactionDiagnostics) => void;
  private dbp: Promise<IDBDatabase | null> | null = null;
  private currentDb: IDBDatabase | null = null;

  constructor(
    dbName: string,
    storesToCreate: readonly string[],
    factory?: IDBFactory,
    version?: number,
    opts?: {
      openTimeoutMs?: number;
      txTimeoutMs?: number;
      onTransactionDiagnostic?: (diagnostics: IdbTransactionDiagnostics) => void;
    },
  ) {
    this.dbName = dbName;
    this.factory = resolveFactory(factory);
    this.version = version;
    this.storesToCreate = storesToCreate;
    this.openTimeoutMs = Math.max(20, opts?.openTimeoutMs ?? DEFAULT_IDB_OPEN_TIMEOUT_MS);
    this.txTimeoutMs = Math.max(20, opts?.txTimeoutMs ?? DEFAULT_IDB_TX_TIMEOUT_MS);
    this.onTransactionDiagnostic = opts?.onTransactionDiagnostic;
  }

  private emitDiagnostic(diagnostics: IdbTransactionDiagnostics): void {
    if (!this.onTransactionDiagnostic) return;
    try {
      this.onTransactionDiagnostic(diagnostics);
    } catch {
      /* never let diagnostic observer break storage lifecycle */
    }
  }

  private invalidateDb(db: IDBDatabase | null): void {
    if (db && this.currentDb === db) {
      this.currentDb = null;
      this.dbp = null;
    }
    if (db) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbp) return this.dbp;
    const f = this.factory;
    if (!f) return Promise.resolve(null);

    const opening: Promise<IDBDatabase | null> = new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      let blockedTimer: ReturnType<typeof setTimeout> | null = null;
      let openTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (db: IDBDatabase | null) => {
        if (blockedTimer) {
          clearTimeout(blockedTimer);
          blockedTimer = null;
        }
        if (openTimer) {
          clearTimeout(openTimer);
          openTimer = null;
        }
        if (settled) {
          try {
            db?.close();
          } catch {
            /* ignore */
          }
          return;
        }
        settled = true;
        if (db && this.dbp === opening) this.currentDb = db;
        resolve(db);
      };
      openTimer = setTimeout(() => finish(null), this.openTimeoutMs);
      let req: IDBOpenDBRequest;
      try {
        req = this.version === undefined ? f.open(this.dbName) : f.open(this.dbName, this.version);
      } catch {
        finish(null);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const storeName of this.storesToCreate) {
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          this.invalidateDb(db);
        };
        db.onclose = () => {
          if (this.currentDb === db) this.currentDb = null;
          if (this.dbp === opening) this.dbp = null;
        };
        finish(db);
      };
      req.onerror = () => finish(null);
      req.onblocked = () => {
        if (!blockedTimer) {
          blockedTimer = setTimeout(() => finish(null), Math.min(3_000, this.openTimeoutMs));
        }
      };
    });
    this.dbp = opening;
    void opening.then((db) => {
      if (!db && this.dbp === opening) this.dbp = null;
    });
    return opening;
  }

  private run<T>(
    stage: string,
    storeName: string,
    mode: IDBTransactionMode,
    make: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T | undefined> {
    return this.openDb().then(
      (db) =>
        new Promise<T | undefined>((resolve) => {
          if (!db) {
            resolve(undefined);
            return;
          }
          let settled = false;
          let timedOut = false;
          let aborted = false;
          let tx: IDBTransaction | null = null;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const finish = (value: T | undefined) => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            resolve(value);
          };
          timer = setTimeout(() => {
            timedOut = true;
            try {
              tx?.abort();
            } catch {
              /* ignore */
            }
            this.invalidateDb(db);
            this.emitDiagnostic({
              stage: `${stage}:timeout`,
              storeNames: [storeName],
              timedOut: true,
              aborted,
              settled,
              lateCallback: false,
              errorName: "TimeoutError",
            });
            finish(undefined);
          }, this.txTimeoutMs);
          let req: IDBRequest<T>;
          try {
            tx = db.transaction(storeName, mode);
            req = make(tx.objectStore(storeName));
          } catch (error) {
            const errName = extractErrorName(error);
            if (errName === "InvalidStateError") {
              this.invalidateDb(db);
            }
            this.emitDiagnostic({
              stage: `${stage}:init`,
              storeNames: [storeName],
              timedOut,
              aborted,
              settled,
              lateCallback: false,
              errorName: errName || "Error",
              errorStack: extractErrorStack(error),
            });
            finish(undefined);
            return;
          }
          req.onsuccess = () => {
            if (settled || timedOut || aborted) {
              this.emitDiagnostic({
                stage: `${stage}:onsuccess`,
                storeNames: [storeName],
                timedOut,
                aborted,
                settled,
                lateCallback: true,
                errorName: timedOut ? "TimeoutError" : aborted ? "AbortError" : "TransactionInactiveError",
              });
              return;
            }
            try {
              finish(req.result);
            } catch (error) {
              const errName = extractErrorName(error);
              if (errName === "InvalidStateError") {
                this.invalidateDb(db);
              }
              this.emitDiagnostic({
                stage: `${stage}:onsuccess`,
                storeNames: [storeName],
                timedOut,
                aborted,
                settled,
                lateCallback: false,
                errorName: errName || "Error",
                errorStack: extractErrorStack(error),
              });
              finish(undefined);
            }
          };
          req.onerror = () => {
            if (settled || timedOut || aborted) return;
            finish(undefined);
          };
          tx.onerror = () => {
            if (settled || timedOut || aborted) return;
            finish(undefined);
          };
          tx.onabort = () => {
            aborted = true;
            if (settled) return;
            finish(undefined);
          };
        }),
    );
  }

  private executeDurableTransaction<T = void>(
    stage: string,
    storeNames: string | readonly string[],
    work: (tx: IDBTransaction, ctx: DurableTxContext) => IDBRequest<T> | undefined,
  ): Promise<void> {
    const stores: readonly string[] = typeof storeNames === "string" ? [storeNames] : [...storeNames];
    return this.openDb().then((db) => {
      if (!db) throw new Error("indexeddb unavailable");
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let tx: IDBTransaction | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const clearTimer = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };
        const isActive = () => !settled && !timedOut && !aborted;
        const fail = (reason: unknown, stepName?: string) => {
          const fullStage = stepName ? `${stage}:${stepName}` : stage;
          const errName =
            extractErrorName(reason) ||
            (timedOut ? "TimeoutError" : aborted ? "AbortError" : "IdbTransactionError");
          const message =
            extractErrorMessage(reason) ||
            (timedOut
              ? "indexeddb transaction timeout"
              : aborted
                ? "indexeddb transaction aborted"
                : "indexeddb transaction failed");
          const fallbackStack = extractErrorStack(reason) ?? new Error(message).stack;
          const diagnostics: IdbTransactionDiagnostics = {
            stage: fullStage,
            storeNames: stores,
            timedOut,
            aborted,
            settled,
            lateCallback: false,
            errorName: errName,
            errorStack: fallbackStack,
          };
          this.emitDiagnostic(diagnostics);
          if (settled) return;
          settled = true;
          clearTimer();
          if (reason instanceof IdbTransactionError) {
            reject(reason);
            return;
          }
          reject(new IdbTransactionError(message, diagnostics, reason));
        };
        const ctx: DurableTxContext = {
          isActive,
          fail,
          guardRequest: <R>(
            req: IDBRequest<R>,
            stepName: string,
            onSuccess: (result: R) => void,
          ) => {
            req.onerror = () => {
              if (!isActive()) return;
              fail(req.error, stepName);
            };
            req.onsuccess = () => {
              if (!isActive()) {
                this.emitDiagnostic({
                  stage: `${stage}:${stepName}`,
                  storeNames: stores,
                  timedOut,
                  aborted,
                  settled,
                  lateCallback: true,
                  errorName: timedOut
                    ? "TimeoutError"
                    : aborted
                      ? "AbortError"
                      : "TransactionInactiveError",
                });
                return;
              }
              try {
                const value = req.result;
                if (!isActive()) return;
                onSuccess(value);
              } catch (error) {
                const errName = extractErrorName(error);
                if (errName === "InvalidStateError") {
                  this.invalidateDb(db);
                }
                if (!isInactiveTransactionError(error) && isActive()) {
                  try {
                    tx?.abort();
                  } catch {
                    /* ignore */
                  }
                }
                fail(error, stepName);
              }
            };
            return req;
          },
        };
        timer = setTimeout(() => {
          timedOut = true;
          try {
            tx?.abort();
          } catch {
            /* ignore */
          }
          this.invalidateDb(db);
          fail(new Error("indexeddb transaction timeout"), "timeout");
        }, this.txTimeoutMs);
        try {
          const activeTx = db.transaction(storeNames as string | string[], "readwrite");
          tx = activeTx;
          const req = work(activeTx, ctx);
          if (req && !req.onerror) {
            req.onerror = () => {
              if (!isActive()) return;
              fail(req.error, "request_error");
            };
          }
          activeTx.onerror = () => {
            if (!isActive()) return;
            fail(activeTx.error, "tx_error");
          };
          activeTx.onabort = () => {
            aborted = true;
            if (settled) return;
            fail(activeTx.error ?? new DOMException("indexeddb transaction aborted", "AbortError"), "abort");
          };
          activeTx.oncomplete = () => {
            if (!isActive()) return;
            settled = true;
            clearTimer();
            resolve();
          };
        } catch (error) {
          if (extractErrorName(error) === "InvalidStateError") {
            this.invalidateDb(db);
          }
          fail(error, "init");
        }
      });
    });
  }

  get<T>(storeName: string, key: string): Promise<T | undefined> {
    return this.run<T>("get", storeName, "readonly", (s) => s.get(key) as IDBRequest<T>);
  }
  getMany<T>(storeName: string, keys: readonly string[]): Promise<T[]> {
    if (keys.length === 0) return Promise.resolve([]);
    return this.openDb().then((db) => {
      if (!db || !db.objectStoreNames.contains(storeName)) return [];
      return new Promise<T[]>((resolve) => {
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let tx: IDBTransaction | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const results: T[] = [];
        const finish = (value: T[]) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          resolve(value);
        };
        timer = setTimeout(() => {
          timedOut = true;
          try {
            tx?.abort();
          } catch {
            /* ignore */
          }
          this.invalidateDb(db);
          this.emitDiagnostic({
            stage: "getMany:timeout",
            storeNames: [storeName],
            timedOut: true,
            aborted,
            settled,
            lateCallback: false,
            errorName: "TimeoutError",
          });
          finish([]);
        }, this.txTimeoutMs);
        try {
          tx = db.transaction(storeName, "readonly");
          const store = tx.objectStore(storeName);
          for (const key of keys) {
            const req = store.get(key) as IDBRequest<T | undefined>;
            req.onsuccess = () => {
              if (settled || timedOut || aborted) return;
              if (req.result !== undefined) results.push(req.result);
            };
            req.onerror = () => {
              /* skip failed individual key read */
            };
          }
          tx.oncomplete = () => {
            if (settled || timedOut || aborted) return;
            finish(results);
          };
          tx.onerror = () => {
            if (settled || timedOut || aborted) return;
            finish(results);
          };
          tx.onabort = () => {
            aborted = true;
            if (settled) return;
            finish([]);
          };
        } catch {
          finish([]);
        }
      });
    });
  }
  getAll<T>(storeName: string): Promise<T[]> {
    return this.run<T[]>("getAll", storeName, "readonly", (s) => s.getAll() as IDBRequest<T[]>).then((r) => r ?? []);
  }
  put(storeName: string, key: string, value: unknown): Promise<unknown> {
    return this.run("put", storeName, "readwrite", (s) => s.put(value, key));
  }
  putDurably(storeName: string, key: string, value: unknown): Promise<void> {
    return this.executeDurableTransaction("putDurably", storeName, (tx) => tx.objectStore(storeName).put(value, key));
  }
  /** An already retired control must not be put back by another tab or a late persist. */
  stageControl(key: string, item: StoredPendingControl): Promise<void> {
    return this.executeDurableTransaction(
      "stageControl",
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      (tx, ctx) => {
        const settled = tx.objectStore(SETTLED_DISPATCH_STORE).get(key);
        ctx.guardRequest(settled, "read_settled", (record) => {
          if (!record) tx.objectStore(PENDING_DISPATCH_STORE).put(item, key);
        });
        return settled;
      },
    );
  }

  /** After a failed paired delete, retire the exact key without relying on delete working.
   * An inert row cannot turn back into a command even after the settlement retention window. */
  retireControl(key: string, settledAt: number): Promise<void> {
    return this.executeDurableTransaction(
      "retireControl",
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      (tx) => {
        tx.objectStore(SETTLED_DISPATCH_STORE).put({ key, settledAt, terminal: true }, key);
        return tx.objectStore(PENDING_DISPATCH_STORE).put({ kind: "retired_control" }, key);
      },
    );
  }
  putSessionGuarded(
    storeName: string,
    key: string,
    value: StoredSession,
    durable: boolean,
  ): Promise<SessionPutResult> {
    const incomingEpoch = normalizeWriteEpoch(value._writeEpoch);
    let result: SessionPutResult = { written: false, writeEpoch: incomingEpoch };
    const work = (tx: IDBTransaction, ctx: DurableTxContext) => {
      const store = tx.objectStore(storeName);
      const getReq = store.get(key);
      ctx.guardRequest(getReq, "read_existing", (rawExisting) => {
        const existing = rawExisting as StoredSession | undefined;
        // OCV5-1150/1167: `_writeEpoch` 单调守卫的唯一裁决点在 client-core 策略里，这里只在同一事务内执行。
        const decision = decideSessionPut<StoredSession>(existing, value, stripSessionJournalFields);
        result = decision;
        if (decision.written && ctx.isActive()) {
          const putReq = store.put(value, key);
          if (putReq) {
            putReq.onerror = () => {
              if (ctx.isActive()) ctx.fail(putReq.error, "put_session");
            };
          }
        }
      });
      return getReq;
    };
    if (durable) {
      return this.executeDurableTransaction("putSessionGuarded", storeName, work).then(() => result);
    }
    return this.openDb().then((db) => {
      if (!db || !db.objectStoreNames.contains(storeName)) {
        return { written: false, writeEpoch: incomingEpoch };
      }
      return this.executeDurableTransaction("putSessionGuarded", storeName, work)
        .then(() => result)
        .catch(() => ({ written: false, writeEpoch: incomingEpoch }));
    });
  }
  delete(storeName: string, key: string): Promise<unknown> {
    return this.run("delete", storeName, "readwrite", (s) => s.delete(key));
  }
  // Only v2 session DBs have this optional journal. A streamed answer can
  // confirm the same dispatch many times: don't throw NotFoundError on every
  // frame. Check the current connection, never cache across version changes.
  async readLegacyPending(): Promise<StoredPendingDispatchRecord[]> {
    const db = await this.openDb();
    if (!db?.objectStoreNames.contains(PENDING_DISPATCH_STORE)) return [];
    return this.getAll<StoredPendingDispatchRecord>(PENDING_DISPATCH_STORE);
  }
  async deleteLegacyPending(key: string): Promise<void> {
    const storeName = PENDING_DISPATCH_STORE;
    const db = await this.openDb();
    if (!db?.objectStoreNames.contains(storeName)) return;
    return this.executeDurableTransaction("deleteDurably", storeName, (tx) => tx.objectStore(storeName).delete(key));
  }
  /**
   * Atomically read the latest session row and remove one legacy inline pending
   * dispatch inside a single `readwrite` transaction so concurrent cleanups
   * cannot overwrite each other at the same `_writeEpoch` or roll back newer frames.
   */
  removeLegacyInlinePendingDispatch(
    storeName: string,
    sessId: string,
    msgId: string,
  ): Promise<void> {
    return this.openDb().then((db) => {
      if (!db || !db.objectStoreNames.contains(storeName)) return;
      return this.executeDurableTransaction("removeLegacyInlinePendingDispatch", storeName, (tx, ctx) => {
        const store = tx.objectStore(storeName);
        const getReq = store.get(sessId);
        ctx.guardRequest(getReq, "read_session", (rawExisting) => {
          const existing = rawExisting as StoredSession | undefined;
          if (!existing?._pendingDispatches?.some((item) => item.msgId === msgId)) return;
          const { _pendingDispatches: legacyPending, ...clean } = existing;
          const remaining = legacyPending.filter((item) => item.msgId !== msgId);
          const next: StoredSession =
            remaining.length > 0 ? { ...clean, _pendingDispatches: remaining } : clean;
          if (ctx.isActive()) {
            const putReq = store.put(next, sessId);
            if (putReq) {
              putReq.onerror = () => {
                if (ctx.isActive()) ctx.fail(putReq.error, "put_session");
              };
            }
          }
        });
        return getReq;
      }).catch(() => undefined);
    });
  }
  /** A delayed enqueue must never replace a chat/steer claim or resurrect an edited/deleted prompt. */
  stageWaitingDispatch(key: string, item: StoredPendingDispatchRecord): Promise<void> {
    return this.executeDurableTransaction(
      "stageWaitingDispatch",
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      (tx, ctx) => {
        const pending = tx.objectStore(PENDING_DISPATCH_STORE);
        const settled = tx.objectStore(SETTLED_DISPATCH_STORE).get(key);
        ctx.guardRequest(settled, "read_settled", (settledRecord) => {
          if (isDispatchItemAlreadySettled(settledRecord as SettledDispatchRecord | undefined, item)) return;
          const prior = pending.get(key);
          ctx.guardRequest(prior, "read_pending", (priorRecord) => {
            if (!priorRecord && ctx.isActive()) {
              const putReq = pending.put(item, key);
              if (putReq) {
                putReq.onerror = () => {
                  if (ctx.isActive()) ctx.fail(putReq.error, "put_pending");
                };
              }
            }
          });
        });
        return settled;
      },
    );
  }
  settleDispatchDurably(
    key: string,
    settledAt: number,
    opts?: DeletePendingDispatchOptions,
  ): Promise<boolean> {
    let deletedPending = true;
    return this.executeDurableTransaction(
      "settleDispatchDurably",
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      (tx, ctx) => {
        const settledStore = tx.objectStore(SETTLED_DISPATCH_STORE);
        const pendingStore = tx.objectStore(PENDING_DISPATCH_STORE);
        // A stream may acknowledge the same dispatch on every delta. Queue both
        // reads in the original transaction; neither depends on the other.
        const prevReq = settledStore.get(key);
        const pendingReq = pendingStore.get(key);
        let readsLeft = 2;
        const settleWhenReady = () => {
          if (--readsLeft !== 0 || !ctx.isActive()) return;
          const prevSettled = prevReq.result as SettledDispatchRecord | undefined;
          const existingPending = pendingReq.result as StoredPendingDispatchRecord | undefined;
          const decision = decideDispatchSettlement(
            key,
            settledAt,
            prevSettled,
            existingPending,
            opts,
          );
          const alreadySettled =
            existingPending === undefined &&
            prevSettled !== undefined &&
            (prevSettled.terminal === true ||
              (!decision.nextSettled.terminal &&
                (prevSettled.settledAttempt ?? 0) >= (decision.nextSettled.settledAttempt ?? 0) &&
                (!decision.nextSettled.settledIdempotencyKey ||
                  prevSettled.settledIdempotencyKey === decision.nextSettled.settledIdempotencyKey)));
          if (alreadySettled) {
            deletedPending = false;
            return;
          }
          // Even if this journal has no row, the first durable settlement must still
          // clean up v2 and inline entries. Subsequent identical deltas short-circuit above.
          deletedPending = decision.shouldDeletePending;
          const putReq = settledStore.put(decision.nextSettled, key);
          if (putReq) {
            putReq.onerror = () => {
              if (ctx.isActive()) ctx.fail(putReq.error, "put_settled");
            };
          }
          if (existingPending !== undefined && decision.shouldDeletePending && ctx.isActive()) {
            const delReq = pendingStore.delete(key);
            if (delReq) {
              delReq.onerror = () => {
                if (ctx.isActive()) ctx.fail(delReq.error, "delete_pending");
              };
            }
          }
        };
        ctx.guardRequest(prevReq, "read_settled", settleWhenReady);
        ctx.guardRequest(pendingReq, "read_pending", settleWhenReady);
        return prevReq;
      },
    ).then(() => deletedPending);
  }
  claimDispatchExclusively(
    key: string,
    callerLeaseKey: string,
    callerLeaseValue: DispatchOwnerLeaseRecord,
    decide: (
      settled: SettledDispatchRecord | undefined,
      existing: StoredPendingDispatchRecord | undefined,
      otherLease: DispatchOwnerLeaseRecord | undefined,
    ) => { result: DispatchClaimResult; nextRecord?: StoredPendingDispatchRecord },
  ): Promise<DispatchClaimResult> {
    let outcome: DispatchClaimResult = { status: "conflict_other_channel" };
    return this.executeDurableTransaction(
      "claimDispatchExclusively",
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      (tx, ctx) => {
        const settledReq = tx.objectStore(SETTLED_DISPATCH_STORE).get(key);
        ctx.guardRequest(settledReq, "read_settled", (rawSettled) => {
          const pendingStore = tx.objectStore(PENDING_DISPATCH_STORE);
          const pendingReq = pendingStore.get(key);
          ctx.guardRequest(pendingReq, "read_pending", (rawExisting) => {
            const existing = rawExisting as StoredPendingDispatchRecord | undefined;
            const settled = rawSettled as SettledDispatchRecord | undefined;
            const applyStep = (otherLease: DispatchOwnerLeaseRecord | undefined) => {
              if (!ctx.isActive()) return;
              const step = decide(settled, existing, otherLease);
              outcome = step.result;
              if (step.nextRecord && ctx.isActive()) {
                const leasePutReq = pendingStore.put(callerLeaseValue, callerLeaseKey);
                if (leasePutReq) {
                  leasePutReq.onerror = () => {
                    if (ctx.isActive()) ctx.fail(leasePutReq.error, "put_lease");
                  };
                }
                const recPutReq = pendingStore.put(step.nextRecord, key);
                if (recPutReq) {
                  recPutReq.onerror = () => {
                    if (ctx.isActive()) ctx.fail(recPutReq.error, "put_claim");
                  };
                }
              }
            };
            const otherOwnerId = existing?._dispatchOwnerId;
            if (otherOwnerId && otherOwnerId !== callerLeaseValue.ownerId) {
              const leaseReq = pendingStore.get(tabLeaseStorageKey(otherOwnerId));
              ctx.guardRequest(leaseReq, "read_other_lease", (rawLease) =>
                applyStep(rawLease as DispatchOwnerLeaseRecord | undefined),
              );
              return;
            }
            applyStep(undefined);
          });
        });
        return settledReq;
      },
    ).then(() => outcome);
  }
  async clearStores(storeNames: readonly string[]): Promise<void> {
    const db = await this.openDb();
    if (!db) return;
    const existing = storeNames.filter((storeName) => db.objectStoreNames.contains(storeName));
    if (existing.length === 0) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(existing, "readwrite");
        for (const storeName of existing) tx.objectStore(storeName).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  close(): void {
    const p = this.dbp;
    this.dbp = null;
    this.currentDb = null;
    if (p) void p.then((db) => db?.close());
  }
}

/**
 * 单一 user 命名空间下的会话持久存储。put/get/getAll/delete 直透 IdbKV，
 * wipe 清空整个命名空间（登出隐私收尾）。无 IndexedDB 时全 no-op。
 */
export class SessionStore implements SessionStorageAdapter {
  readonly userId: string;
  readonly ownerId: string;
  private readonly sessionsKv: IdbKV;
  private readonly dispatchKv: IdbKV;
  private readonly leaseTtlMs: number;
  private readonly nowFn: () => number;
  private onRemoteNewerSession?: (newer: StoredSession) => void;
  private readonly pendingJournalWrites = new Set<Promise<void>>();
  private leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private recentIndexIds: string[] | null = null;
  // wipe 后置 dead：让随后到来的 flush/debounce 写（如登出 teardown 的 final flush）变 no-op，
  // 否则 live 会话会被重新写回刚清空的命名空间 → 击穿隐私 wipe。
  private dead = false;

  constructor(userId: string, factory?: IDBFactory, opts?: SessionStoreOptions) {
    this.userId = userId;
    this.ownerId = `tab_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
    this.leaseTtlMs = Math.max(50, opts?.leaseTtlMs ?? DEFAULT_DISPATCH_LEASE_TTL_MS);
    this.nowFn = opts?.now ?? Date.now;
    this.onRemoteNewerSession = opts?.onRemoteNewerSession;
    const kvOpts = {
      openTimeoutMs: opts?.openTimeoutMs,
      txTimeoutMs: opts?.txTimeoutMs,
      onTransactionDiagnostic: opts?.onTransactionDiagnostic,
    };
    const profileId = opts?.profileId;
    const sessionsDbName = profileId
      ? buildProfileSessionStoreName(profileId, userId)
      : dbNameForUser(userId);
    const dispatchDbName = profileId
      ? buildProfileDispatchStoreName(profileId, userId)
      : dispatchDbNameForUser(userId);
    this.sessionsKv = new IdbKV(sessionsDbName, [SESSION_STORE], factory, undefined, kvOpts);
    this.dispatchKv = new IdbKV(
      dispatchDbName,
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      factory,
      DISPATCH_DB_VERSION,
      kvOpts,
    );
  }

  private ensureLeaseHeartbeat(): void {
    if (this.dead || this.leaseHeartbeatTimer !== null) return;
    const intervalMs = Math.max(20, Math.min(5_000, Math.floor(this.leaseTtlMs / 3)));
    const timer = setInterval(() => {
      if (this.dead) return;
      const rec: DispatchOwnerLeaseRecord = {
        kind: "tab_lease",
        ownerId: this.ownerId,
        heartbeatAt: this.nowFn(),
      };
      void this.dispatchKv.put(PENDING_DISPATCH_STORE, tabLeaseStorageKey(this.ownerId), rec);
    }, intervalMs);
    if (typeof timer === "object" && timer && "unref" in timer) timer.unref();
    this.leaseHeartbeatTimer = timer;
  }

  private stopLeaseHeartbeat(): void {
    if (this.leaseHeartbeatTimer !== null) {
      clearInterval(this.leaseHeartbeatTimer);
      this.leaseHeartbeatTimer = null;
    }
  }

  setOnRemoteNewerSession(cb: ((newer: StoredSession) => void) | undefined): void {
    this.onRemoteNewerSession = cb;
  }

  private recordRecentSession(sessId: string): void {
    if (this.dead || !sessId) return;
    const base = this.recentIndexIds ?? [];
    if (base[0] === sessId && this.recentIndexIds !== null) return;
    const next = [sessId, ...base.filter((id) => id !== sessId)].slice(0, RECENT_SESSION_INDEX_MAX);
    this.recentIndexIds = next;
    const record: RecentSessionsIndexRecord = {
      kind: "recent_sessions_index",
      ids: next,
      updatedAt: this.nowFn(),
    };
    void this.dispatchKv.put(PENDING_DISPATCH_STORE, RECENT_SESSIONS_INDEX_KEY, record).catch(() => {});
  }

  private removeRecentSession(sessId: string): void {
    if (this.dead || !sessId || !this.recentIndexIds) return;
    const next = this.recentIndexIds.filter((id) => id !== sessId);
    if (next.length === this.recentIndexIds.length) return;
    this.recentIndexIds = next;
    const record: RecentSessionsIndexRecord = {
      kind: "recent_sessions_index",
      ids: next,
      updatedAt: this.nowFn(),
    };
    void this.dispatchKv.put(PENDING_DISPATCH_STORE, RECENT_SESSIONS_INDEX_KEY, record).catch(() => {});
  }

  async putSessionWithResult(s: StoredSession): Promise<SessionPutResult> {
    if (this.dead || !s?.id) {
      return { written: false, writeEpoch: s?._writeEpoch ?? 0 };
    }
    const result = await this.sessionsKv.putSessionGuarded(
      SESSION_STORE,
      s.id,
      stripSessionJournalFields(s),
      false,
    );
    if (result.written) {
      this.recordRecentSession(s.id);
    } else if (result.newerRemote) {
      this.onRemoteNewerSession?.(result.newerRemote);
    }
    return result;
  }

  async putSession(s: StoredSession): Promise<void> {
    await this.putSessionWithResult(s);
  }

  /** Whole-session durable write. It deliberately cannot mutate the exact
   * pending-dispatch store. */
  async putSessionDurably(s: StoredSession): Promise<void> {
    if (this.dead) throw new Error("session store is closed");
    if (!s?.id) throw new Error("session id is required");
    const result = await this.sessionsKv.putSessionGuarded(
      SESSION_STORE,
      s.id,
      stripSessionJournalFields(s),
      true,
    );
    if (result.written) {
      this.recordRecentSession(s.id);
    } else if (result.newerRemote) {
      this.onRemoteNewerSession?.(result.newerRemote);
    }
  }

  /** Exact journal write: success means its own readwrite transaction committed. */
  async putPendingDispatch(sessId: string, item: StoredPendingDispatch): Promise<void> {
    if (this.dead) throw new Error("session store is closed");
    if (!sessId || !item?.msgId) throw new Error("pending dispatch identity is required");
    const key = pendingDispatchKey(sessId, item.msgId);
    const record = { sessId, ...item } satisfies StoredPendingDispatchRecord;
    const write = item._queueWait
      ? this.dispatchKv.stageWaitingDispatch(key, record)
      : this.dispatchKv.putDurably(PENDING_DISPATCH_STORE, key, record);
    this.pendingJournalWrites.add(write);
    try {
      await write;
    } finally {
      this.pendingJournalWrites.delete(write);
    }
  }

  async claimPendingDispatch(
    sessId: string,
    item: StoredPendingDispatch,
    opts: {
      channel: DispatchClaimChannel;
      claimToken: string;
      action?: "claim" | "release";
      clearSteerPendingKey?: boolean;
      overrideAmbiguousSteer?: boolean;
    },
  ): Promise<DispatchClaimResult> {
    if (this.dead) throw new Error("session store is closed");
    if (!sessId || !item?.msgId || !opts.claimToken) {
      throw new Error("pending dispatch claim identity is required");
    }
    const nowMs = this.nowFn();
    const leaseRec: DispatchOwnerLeaseRecord = {
      kind: "tab_lease",
      ownerId: this.ownerId,
      heartbeatAt: nowMs,
    };
    const txPromise = this.dispatchKv.claimDispatchExclusively(
      pendingDispatchKey(sessId, item.msgId),
      tabLeaseStorageKey(this.ownerId),
      leaseRec,
      (settled, existing, otherLease) =>
        decideDispatchChannelClaim(
          sessId,
          item,
          { ...opts, ownerId: this.ownerId, nowMs, leaseTtlMs: this.leaseTtlMs },
          settled,
          existing,
          otherLease,
        ),
    );
    const tracked = txPromise.then(
      (res) => { if (res.status === "acquired" && opts.action !== "release") this.ensureLeaseHeartbeat(); },
      () => undefined,
    );
    this.pendingJournalWrites.add(tracked);
    try {
      return await txPromise;
    } finally {
      this.pendingJournalWrites.delete(tracked);
    }
  }

  async deletePendingDispatch(
    sessId: string,
    msgId: string,
    opts?: DeletePendingDispatchOptions,
  ): Promise<void> {
    if (this.dead || !sessId || !msgId) return;
    const key = pendingDispatchKey(sessId, msgId);
    const deletedPending = await this.dispatchKv.settleDispatchDurably(key, Date.now(), opts);
    if (!deletedPending) return;
    await this.sessionsKv.deleteLegacyPending(key).catch((err) => {
      void err;
    });
    await this.sessionsKv.removeLegacyInlinePendingDispatch(SESSION_STORE, sessId, msgId);
  }

  async putPendingControl(item: StoredPendingControl): Promise<void> {
    if (this.dead) throw new Error("session store is closed");
    if (!item?.sessId || !item.controlId || item.kind !== "control") {
      throw new Error("pending control identity is required");
    }
    const write = this.dispatchKv.stageControl(pendingControlKey(item.sessId, item.controlId), item);
    this.pendingJournalWrites.add(write);
    try {
      await write;
    } finally {
      this.pendingJournalWrites.delete(write);
    }
  }

  async deletePendingControl(sessId: string, controlId: string): Promise<void> {
    if (this.dead || !sessId || !controlId) return;
    const key = pendingControlKey(sessId, controlId);
    const now = Date.now();
    try {
      await this.dispatchKv.settleDispatchDurably(key, now, { terminal: true });
    } catch (error) {
      if (this.dead) throw error;
      await this.dispatchKv.retireControl(key, now);
      // Only the inert placeholder remains; its physical removal is best-effort.
      if (!this.dead) void this.dispatchKv.delete(PENDING_DISPATCH_STORE, key);
    }
  }

  private async readAndPruneSettledRecords(
    now = Date.now(),
  ): Promise<Map<string, SettledDispatchRecord>> {
    const settled = await this.dispatchKv.getAll<SettledDispatchRecord>(SETTLED_DISPATCH_STORE);
    const cutoff = now - SETTLED_RETENTION_MS;
    const records = new Map<string, SettledDispatchRecord>();
    const expired: string[] = [];
    for (const item of settled) {
      if (typeof item?.key !== "string") continue;
      if (typeof item.settledAt === "number" && item.settledAt > 0 && item.settledAt < cutoff) {
        expired.push(item.key);
      } else {
        records.set(item.key, item);
      }
    }
    if (expired.length > 0) {
      void Promise.allSettled(
        expired.map((k) => this.dispatchKv.delete(SETTLED_DISPATCH_STORE, k)),
      );
    }
    return records;
  }

  private async collectPendingControls(
    settledRecords?: ReadonlyMap<string, SettledDispatchRecord>,
  ): Promise<StoredPendingControl[]> {
    const [pending, records] = await Promise.all([
      this.dispatchKv.getAll<StoredPendingControl>(PENDING_DISPATCH_STORE),
      settledRecords ? Promise.resolve(settledRecords) : this.readAndPruneSettledRecords(),
    ]);
    return pending
      .filter((item) =>
        item?.kind === "control" &&
        typeof item.sessId === "string" && item.sessId.length > 0 &&
        typeof item.controlId === "string" && item.controlId.length > 0 &&
        !records.has(pendingControlKey(item.sessId, item.controlId)))
      .sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  }

  async getPendingControls(): Promise<StoredPendingControl[]> {
    return this.dead ? [] : this.collectPendingControls();
  }

  private async collectPendingDispatches(
    sessions?: StoredSession[],
    settledRecords?: ReadonlyMap<string, SettledDispatchRecord>,
  ): Promise<StoredPendingDispatchRecord[]> {
    const sessionRows = sessions ?? (await this.sessionsKv.getAll<StoredSession>(SESSION_STORE));
    const [pending, legacyV2, records] = await Promise.all([
      this.dispatchKv.getAll<StoredPendingDispatchRecord>(PENDING_DISPATCH_STORE),
      this.sessionsKv.readLegacyPending(),
      settledRecords ? Promise.resolve(settledRecords) : this.readAndPruneSettledRecords(),
    ]);
    const unresolved = new Map<string, StoredPendingDispatchRecord>();
    const add = (item: StoredPendingDispatchRecord) => {
      if (!item || typeof item.sessId !== "string" || !item.sessId || typeof item.msgId !== "string" || !item.msgId) return;
      const key = pendingDispatchKey(item.sessId, item.msgId);
      if (!isDispatchItemAlreadySettled(records.get(key), item) && !unresolved.has(key)) {
        unresolved.set(key, item);
      }
    };
    for (const item of pending) add(item);
    for (const item of legacyV2) add(item);
    for (const session of sessionRows) {
      if (!session?.id || !Array.isArray(session._pendingDispatches)) continue;
      for (const item of session._pendingDispatches) add({ sessId: session.id, ...item });
    }
    return [...unresolved.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  }

  async getPendingDispatches(): Promise<StoredPendingDispatchRecord[]> {
    return this.dead ? [] : this.collectPendingDispatches();
  }

  /** Hydration-only view: merge the independent journal into session values
   * in memory without ever writing it back into the sessions store. */
  async getAllForHydration(): Promise<StoredSession[]> {
    if (this.dead) return [];
    const [sessions, settledRecords] = await Promise.all([
      this.sessionsKv.getAll<StoredSession>(SESSION_STORE),
      this.readAndPruneSettledRecords(),
    ]);
    const [pending, pendingControls] = await Promise.all([
      this.collectPendingDispatches(sessions, settledRecords),
      this.collectPendingControls(settledRecords),
    ]);
    const { bySession, controlsBySession } = groupPendingJournalsBySession(pending, pendingControls);
    const hydrated = sessions.map((session) =>
      hydrateSessionWithJournals(session, bySession, controlsBySession, settledRecords),
    );
    for (const [sessId, items] of bySession) {
      hydrated.push(reconstructDispatchOnlySession(sessId, items));
    }
    for (const [sessId, controls] of controlsBySession) {
      hydrated.push(reconstructControlOnlySession(sessId, controls));
    }
    return hydrated;
  }

  /**
   * Staged cold-start hydration (R2): reads `pending_dispatches` + `pending_controls` +
   * target `activeSessionId` + recent Top-N sessions without deserializing 100+ historical
   * session message bodies on startup. Falls back once to `getAllForHydration()` if the
   * lightweight recency index has not been initialized yet, then persists the index so
   * subsequent cold starts stay O(1) without scanning `SESSION_STORE`.
   */
  async getStartupHydration(opts?: StartupHydrationOptions): Promise<StartupHydrationResult> {
    if (this.dead) return { sessions: [], staged: true };
    const recentLimit = Math.max(0, opts?.recentLimit ?? STARTUP_RECENT_HYDRATION_MAX);
    const activeId = typeof opts?.activeSessionId === "string" && opts.activeSessionId.trim()
      ? opts.activeSessionId.trim()
      : null;

    const [dispatchEntries, legacyV2, settledRecords] = await Promise.all([
      this.dispatchKv.getAll<unknown>(PENDING_DISPATCH_STORE),
      this.sessionsKv.readLegacyPending(),
      this.readAndPruneSettledRecords(),
    ]);

    let recentRecord: RecentSessionsIndexRecord | null = null;
    const rawControls: StoredPendingControl[] = [];
    const unresolvedDispatches = new Map<string, StoredPendingDispatchRecord>();
    const addDispatch = (item: StoredPendingDispatchRecord) => {
      if (
        !item ||
        typeof item.sessId !== "string" ||
        !item.sessId ||
        typeof item.msgId !== "string" ||
        !item.msgId
      ) {
        return;
      }
      const key = pendingDispatchKey(item.sessId, item.msgId);
      if (!isDispatchItemAlreadySettled(settledRecords.get(key), item) && !unresolvedDispatches.has(key)) {
        unresolvedDispatches.set(key, item);
      }
    };

    for (const raw of dispatchEntries) {
      if (isRecentSessionsIndexRecord(raw)) {
        if (!recentRecord || raw.updatedAt >= recentRecord.updatedAt) recentRecord = raw;
        continue;
      }
      const rec = raw as Partial<StoredPendingControl & StoredPendingDispatchRecord> | null;
      if (
        rec?.kind === "control" &&
        typeof rec.sessId === "string" &&
        rec.sessId.length > 0 &&
        typeof rec.controlId === "string" &&
        rec.controlId.length > 0 &&
        !settledRecords.has(pendingControlKey(rec.sessId, rec.controlId))
      ) {
        rawControls.push(rec as unknown as StoredPendingControl);
        continue;
      }
      addDispatch(raw as StoredPendingDispatchRecord);
    }
    for (const item of legacyV2) addDispatch(item);

    const pendingControls = rawControls.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
    const pendingDispatches = [...unresolvedDispatches.values()].sort(
      (a, b) => a.enqueuedAt - b.enqueuedAt,
    );

    if (!recentRecord) {
      const all = await this.getAllForHydration();
      const sorted = [...all].sort((a, b) => {
        const aBusy = a._sendingInFlight ? 1 : 0;
        const bBusy = b._sendingInFlight ? 1 : 0;
        if (aBusy !== bBusy) return bBusy - aBusy;
        return (b.updatedAt ?? b.lastAt ?? 0) - (a.updatedAt ?? a.lastAt ?? 0);
      });
      const indexedIds = sorted.map((s) => s.id).slice(0, RECENT_SESSION_INDEX_MAX);
      this.recentIndexIds = indexedIds;
      const indexRec: RecentSessionsIndexRecord = {
        kind: "recent_sessions_index",
        ids: indexedIds,
        updatedAt: this.nowFn(),
      };
      void this.dispatchKv.put(PENDING_DISPATCH_STORE, RECENT_SESSIONS_INDEX_KEY, indexRec).catch(() => {});

      const keepIds = new Set<string>(indexedIds.slice(0, recentLimit));
      if (activeId) keepIds.add(activeId);
      const priority = sorted.filter(
        (s) =>
          keepIds.has(s.id) ||
          s._sendingInFlight === true ||
          (Array.isArray(s._pendingDispatches) && s._pendingDispatches.length > 0) ||
          (Array.isArray(s._pendingControls) && s._pendingControls.length > 0),
      );
      return { sessions: priority, staged: false };
    }

    const indexedIds = recentRecord.ids
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .slice(0, RECENT_SESSION_INDEX_MAX);
    this.recentIndexIds = indexedIds;

    const priorityIds: string[] = [];
    const seen = new Set<string>();
    const addPriority = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      priorityIds.push(id);
    };
    addPriority(activeId);
    for (const item of pendingDispatches) addPriority(item.sessId);
    for (const item of pendingControls) addPriority(item.sessId);
    for (const id of indexedIds.slice(0, recentLimit)) addPriority(id);

    const loaded = await this.sessionsKv.getMany<StoredSession>(SESSION_STORE, priorityIds);
    const { bySession, controlsBySession } = groupPendingJournalsBySession(
      pendingDispatches,
      pendingControls,
    );
    const hydrated = loaded.map((session) =>
      hydrateSessionWithJournals(session, bySession, controlsBySession, settledRecords),
    );
    for (const [sessId, items] of bySession) {
      hydrated.push(reconstructDispatchOnlySession(sessId, items));
    }
    for (const [sessId, controls] of controlsBySession) {
      hydrated.push(reconstructControlOnlySession(sessId, controls));
    }
    return { sessions: hydrated, staged: true };
  }

  getSession(id: string): Promise<StoredSession | undefined> {
    if (this.dead) return Promise.resolve(undefined);
    return this.sessionsKv
      .get<StoredSession>(SESSION_STORE, id)
      .then((session) => (session ? stripSessionJournalFields(session) : undefined));
  }

  async getAll(): Promise<StoredSession[]> {
    if (this.dead) return [];
    const sessions = await this.sessionsKv.getAll<StoredSession>(SESSION_STORE);
    return sessions.map(stripSessionJournalFields);
  }

  async deleteSession(id: string): Promise<void> {
    if (this.dead) return;
    this.removeRecentSession(id);
    const [pending, controls] = await Promise.all([
      this.getPendingDispatches(),
      this.getPendingControls(),
    ]);
    await Promise.all([
      ...pending
        .filter((item) => item.sessId === id)
        .map((item) => this.deletePendingDispatch(id, item.msgId, { terminal: true })),
      ...controls
        .filter((item) => item.sessId === id)
        .map((item) => this.deletePendingControl(id, item.controlId)),
    ]);
    await this.sessionsKv.delete(SESSION_STORE, id);
  }

  /** 清空本 user 命名空间（登出/隐私收尾）。同步置 dead 防 wipe 与 final flush 竞态。*/
  async wipe(): Promise<void> {
    this.dead = true;
    this.recentIndexIds = null;
    this.stopLeaseHeartbeat();
    await Promise.allSettled([...this.pendingJournalWrites]);
    const [pending, controls] = await Promise.all([
      this.collectPendingDispatches(),
      this.collectPendingControls(),
    ]);
    await Promise.all([
      this.sessionsKv.clearStores([SESSION_STORE, PENDING_DISPATCH_STORE]),
      this.dispatchKv.clearStores([PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE]),
    ]);
    const now = this.nowFn();
    await Promise.allSettled([
      ...pending.map((item) =>
        this.dispatchKv.settleDispatchDurably(pendingDispatchKey(item.sessId, item.msgId), now, {
          terminal: true,
        }),
      ),
      ...controls.map((item) =>
        this.dispatchKv.settleDispatchDurably(
          pendingControlKey(item.sessId, item.controlId),
          now,
          { terminal: true },
        ),
      ),
    ]);
  }

  close(): void {
    this.dead = true;
    this.stopLeaseHeartbeat();
    const closedLease: DispatchOwnerLeaseRecord = {
      kind: "tab_lease",
      ownerId: this.ownerId,
      heartbeatAt: 0,
      closed: true,
    };
    const releaseWrite = this.dispatchKv.put(
      PENDING_DISPATCH_STORE,
      tabLeaseStorageKey(this.ownerId),
      closedLease,
    );
    this.sessionsKv.close();
    void releaseWrite.finally(() => this.dispatchKv.close());
  }
}

/** Web 宿主工厂：组合根注入 `SessionStorageAdapter`（IndexedDB 实现）。 */
export function createWebSessionStorage(
  userId: string,
  opts?: SessionStoreOptions,
  factory?: IDBFactory,
): WebSessionStorageAdapter {
  return new SessionStore(userId, factory, opts);
}
