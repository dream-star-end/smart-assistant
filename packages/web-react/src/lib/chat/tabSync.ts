/**
 * 跨标签页会话同步总线（OCV5-1150）：
 * - 优先使用 `BroadcastChannel("oc-session-sync:${userId}")` 实时广播；
 * - 不可用或受限（Safari 旧版/隐私模式）时自动降级到 `localStorage` `storage` 事件；
 * - SSR / 隐私模式存储被禁 / 无浏览器环境时安全降级为静默 no-op，绝不抛错阻断对话。
 */

export type TabSyncSessionPersistedMessage = {
  type: "session_persisted";
  sessionId: string;
  writeEpoch: number;
  updatedAt: number;
  senderTabId: string;
};

export type TabSyncSessionDeletedMessage = {
  type: "session_deleted";
  sessionId: string;
  senderTabId: string;
};

export type TabSyncMessage = TabSyncSessionPersistedMessage | TabSyncSessionDeletedMessage;

export type TabSyncListener = (message: TabSyncMessage) => void;

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener?(type: "message", listener: (ev: { data: unknown }) => void): void;
  removeEventListener?(type: "message", listener: (ev: { data: unknown }) => void): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export interface StorageLike {
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SessionTabSyncOptions {
  readonly tabId?: string;
  readonly createChannel?: (name: string) => BroadcastChannelLike | null;
  readonly storage?: StorageLike | null;
  readonly addStorageListener?: (listener: (ev: { key: string | null; newValue: string | null }) => void) => () => void;
}

export interface SessionTabSync {
  readonly channelName: string;
  readonly tabId: string;
  readonly mode: "broadcast" | "storage" | "noop";
  broadcastPersisted(sessionId: string, writeEpoch: number, updatedAt: number): void;
  broadcastDeleted(sessionId: string): void;
  subscribe(listener: TabSyncListener): () => void;
  close(): void;
}

export function tabSyncChannelName(userId: string): string {
  return `oc-session-sync:${userId}`;
}

function tabSyncStorageKey(userId: string): string {
  return `oc_session_sync_v1:${userId}`;
}

function mintTabId(): string {
  return `tab_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

export function parseTabSyncMessage(raw: unknown): TabSyncMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) return null;
  if (typeof obj.senderTabId !== "string" || obj.senderTabId.length === 0) return null;
  if (obj.type === "session_persisted") {
    if (
      typeof obj.writeEpoch !== "number" ||
      !Number.isFinite(obj.writeEpoch) ||
      obj.writeEpoch < 0 ||
      typeof obj.updatedAt !== "number" ||
      !Number.isFinite(obj.updatedAt)
    ) {
      return null;
    }
    return {
      type: "session_persisted",
      sessionId: obj.sessionId,
      writeEpoch: obj.writeEpoch,
      updatedAt: obj.updatedAt,
      senderTabId: obj.senderTabId,
    };
  }
  if (obj.type === "session_deleted") {
    return {
      type: "session_deleted",
      sessionId: obj.sessionId,
      senderTabId: obj.senderTabId,
    };
  }
  return null;
}

function tryOpenBroadcastChannel(
  name: string,
  factory?: (name: string) => BroadcastChannelLike | null,
): BroadcastChannelLike | null {
  try {
    if (factory) return factory(name);
    if (typeof BroadcastChannel === "function") {
      return new BroadcastChannel(name) as unknown as BroadcastChannelLike;
    }
  } catch {
    /* Safari 隐私模式或受限沙箱下 BroadcastChannel 构造可能抛错，静默降级 */
  }
  return null;
}

function tryGetLocalStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    /* 隐私模式访问 localStorage 可能抛 SecurityError，静默降级 */
  }
  return null;
}

export function createSessionTabSync(
  userId: string,
  opts?: SessionTabSyncOptions,
): SessionTabSync {
  const channelName = tabSyncChannelName(userId);
  const storageKey = tabSyncStorageKey(userId);
  const tabId = opts?.tabId || mintTabId();
  const listeners = new Set<TabSyncListener>();
  let closed = false;

  const deliver = (raw: unknown) => {
    if (closed) return;
    const parsed = parseTabSyncMessage(raw);
    if (!parsed || parsed.senderTabId === tabId) return;
    for (const listener of listeners) {
      try {
        listener(parsed);
      } catch {
        /* 单个监听异常不得影响其他订阅者 */
      }
    }
  };

  const channel = tryOpenBroadcastChannel(channelName, opts?.createChannel);
  let cleanupStorage: (() => void) | null = null;
  let storage: StorageLike | null = null;
  let mode: SessionTabSync["mode"] = "noop";

  if (channel) {
    mode = "broadcast";
    const onMessage = (ev: { data: unknown }) => deliver(ev.data);
    try {
      if (typeof channel.addEventListener === "function") {
        channel.addEventListener("message", onMessage);
        cleanupStorage = () => {
          try {
            channel.removeEventListener?.("message", onMessage);
          } catch {
            /* ignore */
          }
        };
      } else {
        channel.onmessage = onMessage;
        cleanupStorage = () => {
          try {
            channel.onmessage = null;
          } catch {
            /* ignore */
          }
        };
      }
    } catch {
      /* ignore */
    }
  } else {
    storage = tryGetLocalStorage(opts?.storage);
    if (storage) {
      mode = "storage";
      const onStorage = (ev: { key: string | null; newValue: string | null }) => {
        if (ev.key !== storageKey || typeof ev.newValue !== "string" || !ev.newValue) return;
        try {
          deliver(JSON.parse(ev.newValue));
        } catch {
          /* ignore malformed storage payload */
        }
      };
      if (opts?.addStorageListener) {
        cleanupStorage = opts.addStorageListener(onStorage);
      } else if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("storage", onStorage as unknown as EventListener);
        cleanupStorage = () =>
          window.removeEventListener("storage", onStorage as unknown as EventListener);
      }
    }
  }

  const send = (msg: TabSyncMessage) => {
    if (closed) return;
    if (channel) {
      try {
        channel.postMessage(msg);
      } catch {
        /* ignore postMessage errors when channel is closing or restricted */
      }
      return;
    }
    if (storage) {
      try {
        const serialized = JSON.stringify({ ...msg, _nonce: Math.random().toString(36).slice(2, 8) });
        storage.setItem(storageKey, serialized);
        storage.removeItem(storageKey);
      } catch {
        /* ignore QuotaExceededError / SecurityError in privacy mode */
      }
    }
  };

  return {
    channelName,
    tabId,
    mode,
    broadcastPersisted(sessionId: string, writeEpoch: number, updatedAt: number) {
      if (!sessionId) return;
      send({
        type: "session_persisted",
        sessionId,
        writeEpoch,
        updatedAt,
        senderTabId: tabId,
      });
    },
    broadcastDeleted(sessionId: string) {
      if (!sessionId) return;
      send({
        type: "session_deleted",
        sessionId,
        senderTabId: tabId,
      });
    },
    subscribe(listener: TabSyncListener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      cleanupStorage?.();
      cleanupStorage = null;
      if (channel) {
        try {
          channel.close();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
