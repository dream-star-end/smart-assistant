/**
 * v5 会话本地 IndexedDB 持久存储（`SessionStore` + 双库事务队列 `IdbKV`）。
 *
 * 从 `lib/persist.ts` 抽离的纯浏览器存储层（OCV5-490 / OCV5-928）：
 *  - 按 user 命名空间隔离（`ocv5_sessions__<safeUser>` + `ocv5_dispatches__<safeUser>`）；
 *  - 会话缓存库保持无显式版本号（防跨版本降级报错），精确出站/控制日志独立使用 v1 库；
 *  - 无 IndexedDB 环境（SSR / jsdom / 隐私模式禁用）自动降级为安全 no-op / 显式事务拒绝。
 */
import type { ChatMessage, ChatRoutingSnapshot } from "./model";
import type {
  InboundControlStop,
  InboundMessage,
  InboundPermissionResponse,
} from "./frames";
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
} from "./dispatchClaimPolicy";

export type { DeletePendingDispatchOptions, DispatchClaimChannel, DispatchClaimResult };

export interface SessionStoreOptions {
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  /** OCV5-1157: IndexedDB open 总超时（默认 4000ms），防移动端多标签/切后台后 open 静默挂起。 */
  readonly openTimeoutMs?: number;
  /** OCV5-1157: IndexedDB 单次事务硬超时（默认 4000ms），防 readwrite/readonly 事务永不回调。 */
  readonly txTimeoutMs?: number;
  /** OCV5-1150: IDB `writeEpoch` 守卫拦截到旧写时回调最新远端快照，供当前标签页拉取合并。 */
  readonly onRemoteNewerSession?: (newer: StoredSession) => void;
}

export type SessionPutResult = {
  written: boolean;
  writeEpoch: number;
  newerRemote?: StoredSession;
};

/** A browser turn that has not yet received the server's durable-admission
 * acknowledgement. The exact wire payload is journaled without a count/byte
 * cap so reload/reconnect can replay the same idempotent logical turn. */
export type StoredPendingDispatch = {
  msgId: string;
  payload: InboundMessage;
  enqueuedAt: number;
  /** Deterministic idempotency key persisted while a swarm steer outcome is in-flight or ambiguous (OCV5-945 B11). */
  _steerPendingKey?: string;
  _steerHasPriorAttempt?: boolean;
  /** Cross-tab exclusive transport claim recorded atomically inside the shared dispatch IDB transaction. */
  _dispatchChannel?: DispatchClaimChannel;
  _dispatchOwnerId?: string;
  _dispatchClaimToken?: string;
  _dispatchClaimedAt?: number;
};

export type StoredPendingDispatchRecord = StoredPendingDispatch & {
  sessId: string;
};

export type StoredPendingControl = {
  kind: "control";
  sessId: string;
  controlId: string;
  controlKind: "stop" | "permission";
  clientMessageId?: string;
  requestId?: string;
  behavior?: "allow" | "deny";
  agentId: string;
  payload:
    | (InboundControlStop & { controlId: string })
    | (InboundPermissionResponse & { controlId: string });
  enqueuedAt: number;
  attempt: number;
  status?: "queued" | "awaiting_receipt" | "persisted";
  /**
   * 仅作服务端围栏的 stop(「正在重试中」软状态下用户按停止):源轮在服务端已终态,这条控制只为
   * 让 master 取消已入队的自动恢复子轮。它**不**代表一个待收尾的在飞 turn:reload 不据此恢复
   * in-flight / 「正在停止…」,回执也不清当前(可能已是下一轮的)发送态。
   */
  fenceOnly?: true;
};

/**
 * 持久化的会话快照。**刻意只持久 reducer 产出的稳定数据 + 断点续传游标**，剥离流式
 * 指针 / Map 等运行期瞬态（注水后由 rebuildIndexes 重建，详见 socket.loadStored）。
 */
export type StoredSession = {
  id: string;
  agentId: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  lastAt: number;
  updatedAt?: number;
  /** OCV5-1150: 跨标签页 IDB 单调递增写纪元，防止双标签页 debounce 过期写覆盖更新快照。 */
  _writeEpoch?: number;
  _lastFrameSeqByKey?: Record<string, number>;
  _lastFrameSeq?: number;
  _frameSeqContainerId?: number;
  _sendingInFlight?: boolean;
  _activeClientMessageId?: string;
  _activeAgentId?: string;
  _dispatchPaused?: boolean;
  _cancelledAutomaticRecoveryIds?: Record<string, true>;
  /** Permission requestIds already settled in this browser; a stale re-sent
   *  `outbound.permission_request` for them must not open a new card. */
  _settledPermissionRequestIds?: Record<string, true>;
  _automaticRecoveryDecisions?: Record<string, true>;
  /** Client-only rejection feedback survives a placeholder preceding history hydration. */
  _recoveryRejectedNotices?: Record<string, { code: string; notice: string }>;
  /** 刷新后仍未裁决的源轮。历史失败 tape 不能把它当成终态否决。 */
  _deferredTerminalErrorClientMessageId?: string;
  _deferredTerminalErrorPaint?: {
    normalized: string;
    text: string;
    detail?: string;
    displayMessage?: string;
    clientMessageId?: string;
    traceId?: string;
  };
  _turnStartedAt?: number;
  _lastFrameAt?: number;
  _maxSeq?: number;
  /** History revision paired with `_maxSeq` for safe incremental reads. */
  _historyRevision?: number;
  /** 归档 `_orderSeq` 水位(字段名为滚动兼容保留)。*/
  _archivedThroughSeq?: number;
  /** 已归档消息条数(会话总数 = tail + 此值;UI"还有 N 条"与"从云端加载"按钮据此)。*/
  _archivedCount?: number;
  _trackerResetAt?: number;
  /** server 时钟域的 tracker reset 截止（见 chat/model.ts 字段注释）,随 reload 保留。*/
  _trackerResetServerTs?: number;
  _localTeardownAt?: number;
  _agentSwitchedAt?: number | null;
  /** 最近一次发送的路由字段快照(model/teamMode/effort);reload 后合成续写复用。 */
  _lastRouting?: ChatRoutingSnapshot;
  /** 会话级模型选择(per-session 持久化;同设备 reload 即时恢复,服务端 canonical 到达后 server-wins)。 */
  _selectedModelId?: string;
  _preparedModelSwitch?: { id: string; targetModel: string };
  _snapshotStream?: { streamKey: string; agentId: string };
  _pendingDispatches?: StoredPendingDispatch[];
  /** Hydration-only view of the exact durable control journal. It is stored in
   * the existing v1 dispatch DB, never inline in the best-effort session row. */
  _pendingControls?: StoredPendingControl[];
  /** Hydration-only view of settled dispatch msgIds from `settled_dispatches` so stale session
   * snapshots never resurrect already-committed steers. */
  _settledDispatchMsgIds?: string[];
};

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
  private dbp: Promise<IDBDatabase | null> | null = null;
  private currentDb: IDBDatabase | null = null;

  constructor(
    dbName: string,
    storesToCreate: readonly string[],
    factory?: IDBFactory,
    version?: number,
    opts?: { openTimeoutMs?: number; txTimeoutMs?: number },
  ) {
    this.dbName = dbName;
    this.factory = resolveFactory(factory);
    this.version = version;
    this.storesToCreate = storesToCreate;
    this.openTimeoutMs = Math.max(20, opts?.openTimeoutMs ?? DEFAULT_IDB_OPEN_TIMEOUT_MS);
    this.txTimeoutMs = Math.max(20, opts?.txTimeoutMs ?? DEFAULT_IDB_TX_TIMEOUT_MS);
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
            try {
              tx?.abort();
            } catch {
              /* ignore */
            }
            this.invalidateDb(db);
            finish(undefined);
          }, this.txTimeoutMs);
          let req: IDBRequest<T>;
          try {
            tx = db.transaction(storeName, mode);
            req = make(tx.objectStore(storeName));
          } catch (error) {
            if ((error as { name?: unknown } | null)?.name === "InvalidStateError") {
              this.invalidateDb(db);
            }
            finish(undefined);
            return;
          }
          req.onsuccess = () => finish(req.result);
          req.onerror = () => finish(undefined);
          tx.onerror = () => finish(undefined);
          tx.onabort = () => finish(undefined);
        }),
    );
  }

  private executeDurableTransaction<T = void>(
    storeNames: string | readonly string[],
    work: (tx: IDBTransaction) => IDBRequest<T> | undefined,
  ): Promise<void> {
    return this.openDb().then((db) => {
      if (!db) throw new Error("indexeddb unavailable");
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        let tx: IDBTransaction | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const clearTimer = () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };
        const fail = (reason: unknown) => {
          if (settled) return;
          settled = true;
          clearTimer();
          reject(reason instanceof Error ? reason : new Error("indexeddb transaction failed"));
        };
        timer = setTimeout(() => {
          try {
            tx?.abort();
          } catch {
            /* ignore */
          }
          this.invalidateDb(db);
          fail(new Error("indexeddb transaction timeout"));
        }, this.txTimeoutMs);
        try {
          const activeTx = db.transaction(storeNames as string | string[], "readwrite");
          tx = activeTx;
          const req = work(activeTx);
          if (req) req.onerror = () => fail(req.error);
          activeTx.onerror = () => fail(activeTx.error);
          activeTx.onabort = () => fail(activeTx.error);
          activeTx.oncomplete = () => {
            if (settled) return;
            settled = true;
            clearTimer();
            resolve();
          };
        } catch (error) {
          if ((error as { name?: unknown } | null)?.name === "InvalidStateError") {
            this.invalidateDb(db);
          }
          fail(error);
        }
      });
    });
  }

  get<T>(storeName: string, key: string): Promise<T | undefined> {
    return this.run<T>(storeName, "readonly", (s) => s.get(key) as IDBRequest<T>);
  }
  getAll<T>(storeName: string): Promise<T[]> {
    return this.run<T[]>(storeName, "readonly", (s) => s.getAll() as IDBRequest<T[]>).then((r) => r ?? []);
  }
  put(storeName: string, key: string, value: unknown): Promise<unknown> {
    return this.run(storeName, "readwrite", (s) => s.put(value, key));
  }
  putDurably(storeName: string, key: string, value: unknown): Promise<void> {
    return this.executeDurableTransaction(storeName, (tx) => tx.objectStore(storeName).put(value, key));
  }
  putSessionGuarded(
    storeName: string,
    key: string,
    value: StoredSession,
    durable: boolean,
  ): Promise<SessionPutResult> {
    const incomingEpoch =
      typeof value._writeEpoch === "number" && Number.isFinite(value._writeEpoch)
        ? value._writeEpoch
        : 0;
    let result: SessionPutResult = { written: false, writeEpoch: incomingEpoch };
    const work = (tx: IDBTransaction) => {
      const store = tx.objectStore(storeName);
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        const existing = getReq.result as StoredSession | undefined;
        const existingEpoch =
          typeof existing?._writeEpoch === "number" && Number.isFinite(existing._writeEpoch)
            ? existing._writeEpoch
            : 0;
        if (existing && existingEpoch > incomingEpoch) {
          result = {
            written: false,
            writeEpoch: existingEpoch,
            newerRemote: stripSessionJournalFields(existing),
          };
          return;
        }
        result = { written: true, writeEpoch: incomingEpoch };
        store.put(value, key);
      };
      return getReq;
    };
    if (durable) {
      return this.executeDurableTransaction(storeName, work).then(() => result);
    }
    return this.openDb().then((db) => {
      if (!db || !db.objectStoreNames.contains(storeName)) {
        return { written: false, writeEpoch: incomingEpoch };
      }
      return this.executeDurableTransaction(storeName, work)
        .then(() => result)
        .catch(() => ({ written: false, writeEpoch: incomingEpoch }));
    });
  }
  delete(storeName: string, key: string): Promise<unknown> {
    return this.run(storeName, "readwrite", (s) => s.delete(key));
  }
  deleteDurably(storeName: string, key: string): Promise<void> {
    return this.executeDurableTransaction(storeName, (tx) => tx.objectStore(storeName).delete(key));
  }
  settleDispatchDurably(
    key: string,
    settledAt: number,
    opts?: DeletePendingDispatchOptions,
  ): Promise<boolean> {
    let deletedPending = true;
    return this.executeDurableTransaction(
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      (tx) => {
        const settledStore = tx.objectStore(SETTLED_DISPATCH_STORE);
        const pendingStore = tx.objectStore(PENDING_DISPATCH_STORE);
        const prevReq = settledStore.get(key);
        prevReq.onsuccess = () => {
          const prevSettled = prevReq.result as SettledDispatchRecord | undefined;
          const pendingReq = pendingStore.get(key);
          pendingReq.onsuccess = () => {
            const existingPending = pendingReq.result as StoredPendingDispatchRecord | undefined;
            const decision = decideDispatchSettlement(
              key,
              settledAt,
              prevSettled,
              existingPending,
              opts,
            );
            deletedPending = decision.shouldDeletePending;
            settledStore.put(decision.nextSettled, key);
            if (decision.shouldDeletePending) {
              pendingStore.delete(key);
            }
          };
        };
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
      [PENDING_DISPATCH_STORE, SETTLED_DISPATCH_STORE],
      (tx) => {
        const settledReq = tx.objectStore(SETTLED_DISPATCH_STORE).get(key);
        settledReq.onsuccess = () => {
          const pendingStore = tx.objectStore(PENDING_DISPATCH_STORE);
          const pendingReq = pendingStore.get(key);
          pendingReq.onsuccess = () => {
            const existing = pendingReq.result as StoredPendingDispatchRecord | undefined;
            const settled = settledReq.result as SettledDispatchRecord | undefined;
            const applyStep = (otherLease: DispatchOwnerLeaseRecord | undefined) => {
              const step = decide(settled, existing, otherLease);
              outcome = step.result;
              if (step.nextRecord) {
                pendingStore.put(callerLeaseValue, callerLeaseKey);
                pendingStore.put(step.nextRecord, key);
              }
            };
            const otherOwnerId = existing?._dispatchOwnerId;
            if (otherOwnerId && otherOwnerId !== callerLeaseValue.ownerId) {
              const leaseReq = pendingStore.get(tabLeaseStorageKey(otherOwnerId));
              leaseReq.onsuccess = () =>
                applyStep(leaseReq.result as DispatchOwnerLeaseRecord | undefined);
              return;
            }
            applyStep(undefined);
          };
        };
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
export class SessionStore {
  readonly userId: string;
  readonly ownerId: string;
  private readonly sessionsKv: IdbKV;
  private readonly dispatchKv: IdbKV;
  private readonly leaseTtlMs: number;
  private readonly nowFn: () => number;
  private onRemoteNewerSession?: (newer: StoredSession) => void;
  private readonly pendingJournalWrites = new Set<Promise<void>>();
  private leaseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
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
    };
    this.sessionsKv = new IdbKV(dbNameForUser(userId), [SESSION_STORE], factory, undefined, kvOpts);
    this.dispatchKv = new IdbKV(
      dispatchDbNameForUser(userId),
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
    if (!result.written && result.newerRemote) {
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
    if (!result.written && result.newerRemote) {
      this.onRemoteNewerSession?.(result.newerRemote);
    }
  }

  /** Exact journal write: success means its own readwrite transaction committed. */
  async putPendingDispatch(sessId: string, item: StoredPendingDispatch): Promise<void> {
    if (this.dead) throw new Error("session store is closed");
    if (!sessId || !item?.msgId) throw new Error("pending dispatch identity is required");
    const write = this.dispatchKv.putDurably(
      PENDING_DISPATCH_STORE,
      pendingDispatchKey(sessId, item.msgId),
      { sessId, ...item } satisfies StoredPendingDispatchRecord,
    );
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
    await this.sessionsKv.deleteDurably(PENDING_DISPATCH_STORE, key).catch((err) => {
      void err;
    });
    const session = await this.sessionsKv.get<StoredSession>(SESSION_STORE, sessId);
    if (session?._pendingDispatches?.some((item) => item.msgId === msgId)) {
      const { _pendingDispatches: legacyPending, ...clean } = session;
      const remaining = legacyPending.filter((item) => item.msgId !== msgId);
      await this.sessionsKv.put(
        SESSION_STORE,
        sessId,
        remaining.length > 0 ? { ...clean, _pendingDispatches: remaining } : clean,
      );
    }
  }

  async putPendingControl(item: StoredPendingControl): Promise<void> {
    if (this.dead) throw new Error("session store is closed");
    if (!item?.sessId || !item.controlId || item.kind !== "control") {
      throw new Error("pending control identity is required");
    }
    const write = this.dispatchKv.putDurably(
      PENDING_DISPATCH_STORE,
      pendingControlKey(item.sessId, item.controlId),
      item,
    );
    this.pendingJournalWrites.add(write);
    try {
      await write;
    } finally {
      this.pendingJournalWrites.delete(write);
    }
  }

  async deletePendingControl(sessId: string, controlId: string): Promise<void> {
    if (this.dead || !sessId || !controlId) return;
    await this.dispatchKv.settleDispatchDurably(pendingControlKey(sessId, controlId), Date.now(), {
      terminal: true,
    });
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
      this.sessionsKv.getAll<StoredPendingDispatchRecord>(PENDING_DISPATCH_STORE),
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
