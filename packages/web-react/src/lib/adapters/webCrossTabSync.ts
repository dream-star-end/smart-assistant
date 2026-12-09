/**
 * Web `CrossTabSyncAdapter`：优先 `BroadcastChannel`，不可用/受限时降级到 `localStorage` `storage` 事件，
 * 两者都不可用时核心退化为 noop（OCV5-1150）。校验 / 回环过滤 / 监听者隔离在 client-core 核心里。
 */
import type { CrossTabSyncAdapter, CrossTabSyncEvent } from "@openclaude/client-core/adapters";
import {
  type CrossTabTransport,
  createCrossTabSyncCore,
} from "@openclaude/client-core/chat/crossTabCore";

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

export interface WebCrossTabSyncOptions {
  readonly channelName: string;
  /** localStorage 降级通道使用的键（默认 `oc_session_sync_v1:${channelName}`）。 */
  readonly storageKey?: string;
  readonly tabId?: string;
  readonly createChannel?: (name: string) => BroadcastChannelLike | null;
  readonly storage?: StorageLike | null;
  readonly addStorageListener?: (
    listener: (ev: { key: string | null; newValue: string | null }) => void,
  ) => () => void;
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

function broadcastTransport(channel: BroadcastChannelLike): CrossTabTransport {
  return {
    mode: "broadcast",
    post: (payload) => channel.postMessage(payload),
    listen(handler) {
      const onMessage = (ev: { data: unknown }) => handler(ev.data);
      try {
        if (typeof channel.addEventListener === "function") {
          channel.addEventListener("message", onMessage);
          return () => {
            try {
              channel.removeEventListener?.("message", onMessage);
            } catch {
              /* ignore */
            }
          };
        }
        channel.onmessage = onMessage;
        return () => {
          try {
            channel.onmessage = null;
          } catch {
            /* ignore */
          }
        };
      } catch {
        return () => {};
      }
    },
    close: () => channel.close(),
  };
}

function storageTransport(
  storage: StorageLike,
  storageKey: string,
  addStorageListener: WebCrossTabSyncOptions["addStorageListener"],
): CrossTabTransport {
  return {
    mode: "storage",
    post(payload: CrossTabSyncEvent) {
      const serialized = JSON.stringify({ ...payload, _nonce: Math.random().toString(36).slice(2, 8) });
      storage.setItem(storageKey, serialized);
      storage.removeItem(storageKey);
    },
    listen(handler) {
      const onStorage = (ev: { key: string | null; newValue: string | null }) => {
        if (ev.key !== storageKey || typeof ev.newValue !== "string" || !ev.newValue) return;
        try {
          handler(JSON.parse(ev.newValue));
        } catch {
          /* ignore malformed storage payload */
        }
      };
      if (addStorageListener) return addStorageListener(onStorage);
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("storage", onStorage as unknown as EventListener);
        return () => window.removeEventListener("storage", onStorage as unknown as EventListener);
      }
      return () => {};
    },
    close() {},
  };
}

export function createWebCrossTabSync(opts: WebCrossTabSyncOptions): CrossTabSyncAdapter {
  const storageKey = opts.storageKey ?? `oc_session_sync_v1:${opts.channelName}`;
  const channel = tryOpenBroadcastChannel(opts.channelName, opts.createChannel);
  let transport: CrossTabTransport | null = null;
  if (channel) {
    transport = broadcastTransport(channel);
  } else {
    const storage = tryGetLocalStorage(opts.storage);
    if (storage) transport = storageTransport(storage, storageKey, opts.addStorageListener);
  }
  return createCrossTabSyncCore({ channelName: opts.channelName, tabId: opts.tabId, transport });
}
