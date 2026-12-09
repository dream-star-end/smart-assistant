/**
 * 跨标签页会话同步总线（OCV5-1150）——web-react 兼容层（OCV5-1167）。
 *
 * 实际的 校验 / 回环过滤 / 监听者隔离 在 `@openclaude/client-core/chat/crossTabCore`；
 * Web 传输（BroadcastChannel / localStorage `storage` 事件降级 / noop）在 `lib/adapters/webCrossTabSync`。
 * 本文件保持原导出签名 100% 兼容：`createSessionTabSync(userId, opts)` 返回的 `SessionTabSync`
 * 现在是 `CrossTabSyncAdapter` 的薄包装（可经 `.adapter` 取到底层 Adapter）。
 */
import type { CrossTabSyncAdapter } from "@openclaude/client-core/adapters";
import { parseCrossTabEvent } from "@openclaude/client-core/chat/crossTabCore";
import { buildProfileBroadcastChannelName } from "@openclaude/client-core/profile";
import {
  type BroadcastChannelLike,
  type StorageLike,
  createWebCrossTabSync,
} from "../adapters/webCrossTabSync";

export type { BroadcastChannelLike, StorageLike };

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

export interface SessionTabSyncOptions {
  /** 多实例 profile 隔离（§2.3）；缺省 = 历史单实例通道名 `oc-session-sync:${userId}`。 */
  readonly profileId?: string;
  readonly tabId?: string;
  readonly createChannel?: (name: string) => BroadcastChannelLike | null;
  readonly storage?: StorageLike | null;
  readonly addStorageListener?: (listener: (ev: { key: string | null; newValue: string | null }) => void) => () => void;
}

export interface SessionTabSync {
  readonly channelName: string;
  readonly tabId: string;
  readonly mode: "broadcast" | "storage" | "noop";
  /** 底层 client-core `CrossTabSyncAdapter`（宿主无关契约）。 */
  readonly adapter: CrossTabSyncAdapter;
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

export function parseTabSyncMessage(raw: unknown): TabSyncMessage | null {
  const event = parseCrossTabEvent(raw);
  if (!event || event.type === "auth_logout") return null;
  return event;
}

export function createSessionTabSync(
  userId: string,
  opts?: SessionTabSyncOptions,
): SessionTabSync {
  const channelName = opts?.profileId
    ? buildProfileBroadcastChannelName(opts.profileId, userId)
    : tabSyncChannelName(userId);
  const adapter = createWebCrossTabSync({
    channelName,
    storageKey: tabSyncStorageKey(userId),
    tabId: opts?.tabId,
    createChannel: opts?.createChannel,
    storage: opts?.storage,
    addStorageListener: opts?.addStorageListener,
  });
  return {
    channelName,
    tabId: adapter.tabId,
    mode: adapter.mode === "memory" ? "noop" : adapter.mode,
    adapter,
    broadcastPersisted(sessionId, writeEpoch, updatedAt) {
      adapter.publishSessionPersisted({ sessionId, writeEpoch, updatedAt });
    },
    broadcastDeleted(sessionId) {
      adapter.publishSessionDeleted({ sessionId });
    },
    subscribe(listener) {
      return adapter.subscribe((event) => {
        if (event.type === "auth_logout") return;
        listener(event);
      });
    },
    close() {
      adapter.close();
    },
  };
}
