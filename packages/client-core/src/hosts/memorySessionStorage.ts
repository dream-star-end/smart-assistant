/**
 * `SessionStorageAdapter` 的纯内存参考实现（零 DOM）。
 *
 * 语义与 Web IndexedDB `SessionStore` 逐项对齐，且**同样走 `sessionPersistencePolicy.decideSessionPut`**：
 *  - 多个 adapter 共享同一个 `MemorySessionBacking` 即可模拟多标签页/多窗口；
 *  - 单线程内每个方法同步完成读-判-写，天然等价于一次事务；
 *  - 不起心跳定时器：lease 仅在 claim 时落记录，其它 owner 的存活判定仍由 `isOtherDispatchOwnerAlive` 的 TTL 决定。
 */
import type { SessionStorageAdapter } from "../adapters";
import {
  DEFAULT_DISPATCH_LEASE_TTL_MS,
  type DeletePendingDispatchOptions,
  type DispatchClaimChannel,
  type DispatchClaimResult,
  type DispatchOwnerLeaseRecord,
  type SettledDispatchRecord,
  decideDispatchChannelClaim,
  decideDispatchSettlement,
  groupPendingJournalsBySession,
  hydrateSessionWithJournals,
  isDispatchItemAlreadySettled,
  reconstructControlOnlySession,
  reconstructDispatchOnlySession,
  stripSessionJournalFields,
  tabLeaseStorageKey,
} from "../chat/dispatchClaimPolicy";
import { decideSessionPut } from "../chat/sessionPersistencePolicy";
import type {
  PutSessionResult,
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSessionRecord,
} from "../chat/sessionStoreTypes";

const SETTLED_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export interface MemorySessionBacking {
  readonly sessions: Map<string, StoredSessionRecord>;
  /** pending dispatch + pending control + tab lease 共用一个 store（与 IDB v1 dispatch 库一致）。 */
  readonly pending: Map<string, unknown>;
  readonly settled: Map<string, SettledDispatchRecord>;
}

export function createMemorySessionBacking(): MemorySessionBacking {
  return { sessions: new Map(), pending: new Map(), settled: new Map() };
}

export interface MemorySessionStorageOptions {
  readonly backing?: MemorySessionBacking;
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  readonly ownerId?: string;
  readonly onRemoteNewerSession?: (newer: StoredSessionRecord) => void;
}

function pendingDispatchKey(sessId: string, msgId: string): string {
  return `${sessId}\0${msgId}`;
}

function pendingControlKey(sessId: string, controlId: string): string {
  return `control\0${sessId}\0${controlId}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function createMemorySessionStorage(
  userId: string,
  opts: MemorySessionStorageOptions = {},
): SessionStorageAdapter {
  const backing = opts.backing ?? createMemorySessionBacking();
  const nowFn = opts.now ?? Date.now;
  const leaseTtlMs = Math.max(50, opts.leaseTtlMs ?? DEFAULT_DISPATCH_LEASE_TTL_MS);
  const ownerId =
    opts.ownerId ?? `mem_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
  let onRemoteNewerSession = opts.onRemoteNewerSession;
  let dead = false;

  const putSession = (s: StoredSessionRecord): PutSessionResult => {
    const existing = backing.sessions.get(s.id);
    const decision = decideSessionPut<StoredSessionRecord>(existing, s, stripSessionJournalFields);
    if (!decision.written) {
      const newer = clone(decision.newerRemote);
      onRemoteNewerSession?.(newer);
      return { written: false, writeEpoch: decision.writeEpoch, newerRemote: newer };
    }
    backing.sessions.set(s.id, clone(stripSessionJournalFields(s)));
    return { written: true, writeEpoch: decision.writeEpoch };
  };

  const readSettled = (now = nowFn()): Map<string, SettledDispatchRecord> => {
    const cutoff = now - SETTLED_RETENTION_MS;
    const records = new Map<string, SettledDispatchRecord>();
    for (const [key, item] of [...backing.settled]) {
      if (typeof item.settledAt === "number" && item.settledAt > 0 && item.settledAt < cutoff) {
        backing.settled.delete(key);
      } else {
        records.set(key, item);
      }
    }
    return records;
  };

  const collectControls = (settled: ReadonlyMap<string, SettledDispatchRecord>): StoredPendingControl[] => {
    const out: StoredPendingControl[] = [];
    for (const value of backing.pending.values()) {
      const item = value as StoredPendingControl;
      if (
        item?.kind === "control" &&
        typeof item.sessId === "string" && item.sessId.length > 0 &&
        typeof item.controlId === "string" && item.controlId.length > 0 &&
        !settled.has(pendingControlKey(item.sessId, item.controlId))
      ) {
        out.push(clone(item));
      }
    }
    return out.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  };

  const collectDispatches = (
    settled: ReadonlyMap<string, SettledDispatchRecord>,
  ): StoredPendingDispatchRecord[] => {
    const unresolved = new Map<string, StoredPendingDispatchRecord>();
    const add = (item: StoredPendingDispatchRecord) => {
      if (!item || typeof item.sessId !== "string" || !item.sessId || typeof item.msgId !== "string" || !item.msgId) return;
      const key = pendingDispatchKey(item.sessId, item.msgId);
      if (!isDispatchItemAlreadySettled(settled.get(key), item) && !unresolved.has(key)) {
        unresolved.set(key, item);
      }
    };
    for (const value of backing.pending.values()) {
      const item = value as StoredPendingDispatchRecord;
      if (item && (item as { kind?: string }).kind !== "control" && (item as { kind?: string }).kind !== "tab_lease") add(item);
    }
    for (const session of backing.sessions.values()) {
      if (!session?.id || !Array.isArray(session._pendingDispatches)) continue;
      for (const item of session._pendingDispatches) add({ sessId: session.id, ...item });
    }
    return [...unresolved.values()].map(clone).sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  };

  const settle = (key: string, settledAt: number, o?: DeletePendingDispatchOptions): boolean => {
    const prev = backing.settled.get(key);
    const existing = backing.pending.get(key) as StoredPendingDispatchRecord | undefined;
    const decision = decideDispatchSettlement(key, settledAt, prev, existing, o);
    backing.settled.set(key, decision.nextSettled);
    if (decision.shouldDeletePending) backing.pending.delete(key);
    return decision.shouldDeletePending;
  };

  const adapter: SessionStorageAdapter = {
    userId,
    ownerId,
    setOnRemoteNewerSession(cb) {
      onRemoteNewerSession = cb;
    },
    async putSessionWithResult(s) {
      if (dead || !s?.id) return { written: false, writeEpoch: s?._writeEpoch ?? 0 };
      return putSession(s);
    },
    async putSession(s) {
      await adapter.putSessionWithResult(s);
    },
    async putSessionDurably(s) {
      if (dead) throw new Error("session store is closed");
      if (!s?.id) throw new Error("session id is required");
      putSession(s);
    },
    async putPendingDispatch(sessId, item) {
      if (dead) throw new Error("session store is closed");
      if (!sessId || !item?.msgId) throw new Error("pending dispatch identity is required");
      const key = pendingDispatchKey(sessId, item.msgId);
      if (item._queueWait && (backing.pending.has(key) || isDispatchItemAlreadySettled(backing.settled.get(key), item))) return;
      backing.pending.set(key, clone({ sessId, ...item }));
    },
    async claimPendingDispatch(
      sessId: string,
      item: StoredPendingDispatch,
      o: {
        channel: DispatchClaimChannel;
        claimToken: string;
        action?: "claim" | "release";
        clearSteerPendingKey?: boolean;
        overrideAmbiguousSteer?: boolean;
      },
    ): Promise<DispatchClaimResult> {
      if (dead) throw new Error("session store is closed");
      if (!sessId || !item?.msgId || !o.claimToken) {
        throw new Error("pending dispatch claim identity is required");
      }
      const nowMs = nowFn();
      const key = pendingDispatchKey(sessId, item.msgId);
      const callerLease: DispatchOwnerLeaseRecord = { kind: "tab_lease", ownerId, heartbeatAt: nowMs };
      const existing = backing.pending.get(key) as StoredPendingDispatchRecord | undefined;
      const otherOwnerId = existing?._dispatchOwnerId;
      const otherLease =
        otherOwnerId && otherOwnerId !== ownerId
          ? (backing.pending.get(tabLeaseStorageKey(otherOwnerId)) as DispatchOwnerLeaseRecord | undefined)
          : undefined;
      const step = decideDispatchChannelClaim(
        sessId,
        item,
        { ...o, ownerId, nowMs, leaseTtlMs },
        backing.settled.get(key),
        existing,
        otherLease,
      );
      if (step.nextRecord) {
        backing.pending.set(tabLeaseStorageKey(ownerId), callerLease);
        backing.pending.set(key, clone(step.nextRecord));
      }
      return step.result;
    },
    async deletePendingDispatch(sessId, msgId, o) {
      if (dead || !sessId || !msgId) return;
      const key = pendingDispatchKey(sessId, msgId);
      if (!settle(key, nowFn(), o)) return;
      const session = backing.sessions.get(sessId);
      if (session?._pendingDispatches?.some((item) => item.msgId === msgId)) {
        const { _pendingDispatches: legacy, ...clean } = session;
        const remaining = legacy.filter((item) => item.msgId !== msgId);
        backing.sessions.set(sessId, remaining.length > 0 ? { ...clean, _pendingDispatches: remaining } : clean);
      }
    },
    async putPendingControl(item) {
      if (dead) throw new Error("session store is closed");
      if (!item?.sessId || !item.controlId || item.kind !== "control") {
        throw new Error("pending control identity is required");
      }
      backing.pending.set(pendingControlKey(item.sessId, item.controlId), clone(item));
    },
    async deletePendingControl(sessId, controlId) {
      if (dead || !sessId || !controlId) return;
      settle(pendingControlKey(sessId, controlId), nowFn(), { terminal: true });
    },
    async getPendingControls() {
      return dead ? [] : collectControls(readSettled());
    },
    async getPendingDispatches() {
      return dead ? [] : collectDispatches(readSettled());
    },
    async getAllForHydration() {
      if (dead) return [];
      const settled = readSettled();
      const sessions = [...backing.sessions.values()].map(clone);
      const pending = collectDispatches(settled);
      const controls = collectControls(settled);
      const { bySession, controlsBySession } = groupPendingJournalsBySession(pending, controls);
      const hydrated = sessions.map((session) =>
        hydrateSessionWithJournals(session, bySession, controlsBySession, settled),
      );
      for (const [sessId, items] of bySession) hydrated.push(reconstructDispatchOnlySession(sessId, items));
      for (const [sessId, ctrls] of controlsBySession) hydrated.push(reconstructControlOnlySession(sessId, ctrls));
      return hydrated;
    },
    async getSession(id) {
      if (dead) return undefined;
      const s = backing.sessions.get(id);
      return s ? clone(stripSessionJournalFields(s)) : undefined;
    },
    async getAll() {
      if (dead) return [];
      return [...backing.sessions.values()].map((s) => clone(stripSessionJournalFields(s)));
    },
    async deleteSession(id) {
      if (dead) return;
      const [pending, controls] = await Promise.all([adapter.getPendingDispatches(), adapter.getPendingControls()]);
      for (const item of pending) if (item.sessId === id) await adapter.deletePendingDispatch(id, item.msgId, { terminal: true });
      for (const item of controls) if (item.sessId === id) await adapter.deletePendingControl(id, item.controlId);
      backing.sessions.delete(id);
    },
    async wipe() {
      dead = true;
      const settled = readSettled();
      const pending = collectDispatches(settled);
      const controls = collectControls(settled);
      backing.sessions.clear();
      backing.pending.clear();
      backing.settled.clear();
      const now = nowFn();
      for (const item of pending) settle(pendingDispatchKey(item.sessId, item.msgId), now, { terminal: true });
      for (const item of controls) settle(pendingControlKey(item.sessId, item.controlId), now, { terminal: true });
    },
    close() {
      dead = true;
      backing.pending.set(tabLeaseStorageKey(ownerId), {
        kind: "tab_lease",
        ownerId,
        heartbeatAt: 0,
        closed: true,
      } satisfies DispatchOwnerLeaseRecord);
    },
  };
  return adapter;
}
