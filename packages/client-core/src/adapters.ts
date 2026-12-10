/**
 * client-core 宿主 Adapter 契约（V5 单主干多端统一 · Phase 5A / OCV5-1167）。
 *
 * 本文件只声明「纯接口 + 契约类型」，零 DOM / 零浏览器全局：Web（`packages/web-react`）、
 * Desktop（Electron）、Mobile（RN）各自提供宿主实现并在组合根注入。
 * 6 大宿主接口：
 *   1. KeyValueStorageAdapter   轻量 KV（Web localStorage / Native Keychain·Keystore）
 *   2. AuthCredentialAdapter    refresh 凭证（Web HttpOnly cookie → 恒 null / Native 安全存储）
 *   3. CrossTabSyncAdapter      跨标签页/窗口会话同步总线（BroadcastChannel / IPC / noop）
 *   4. RefreshLockAdapter       refresh 互斥（Web Locks / 进程内 Mutex）
 *   5. RuntimeEnvAdapter        运行时环境（前后台、在线态、WebSocket / fetch 工厂、构建号）
 *   6. SessionStorageAdapter    会话 + 精确出站/控制日志持久层（IndexedDB / SQLite / MMKV）
 */
import type {
  DeletePendingDispatchOptions,
  DispatchClaimChannel,
  DispatchClaimResult,
} from "./chat/dispatchClaimPolicy";
import type {
  PutSessionResult,
  StoredPendingControl,
  StoredPendingDispatch,
  StoredPendingDispatchRecord,
  StoredSessionRecord,
} from "./chat/sessionStoreTypes";

export type { PutSessionResult, StoredPendingControl, StoredPendingDispatch, StoredPendingDispatchRecord, StoredSessionRecord };

/** 1. 轻量 KV（同步或异步均可；宿主按自身能力实现）。 */
export interface KeyValueStorageAdapter {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}

/** 2. refresh 凭证：`mode` 决定凭证是 HttpOnly cookie（web）还是安全存储里的 token（native）。 */
export interface AuthCredentialAdapter {
  readonly mode: "cookie" | "token";
  /** Native 从 Keychain/SafeStorage 读取；Web 恒返回 null（由 HttpOnly cookie 携带，JS 不可见）。 */
  getRefreshToken(profileId: string, userId?: string): Promise<string | null>;
  setRefreshToken(profileId: string, token: string, exp: number, userId?: string): Promise<void>;
  clearRefreshToken(profileId: string, userId?: string): Promise<void>;
}

/** 3. 跨标签页同步事件（`senderTabId` 用于过滤自发回环）。 */
export type CrossTabSyncEvent =
  | {
      type: "session_persisted";
      sessionId: string;
      writeEpoch: number;
      updatedAt: number;
      senderTabId: string;
    }
  | { type: "session_deleted"; sessionId: string; senderTabId: string }
  | { type: "auth_logout"; senderTabId: string };

export type CrossTabSyncListener = (ev: CrossTabSyncEvent) => void;

export interface CrossTabSyncAdapter {
  readonly channelName: string;
  readonly tabId: string;
  readonly mode: "broadcast" | "storage" | "memory" | "noop";
  publishSessionPersisted(ev: { sessionId: string; writeEpoch: number; updatedAt: number }): void;
  publishSessionDeleted(ev: { sessionId: string }): void;
  publishAuthLogout(): void;
  subscribe(listener: CrossTabSyncListener): () => void;
  close(): void;
}

/** 4. refresh 互斥：保证同一 profile 下同一时刻只有一个 refresh 在飞。 */
export interface RefreshLockAdapter {
  withRefreshLock<T>(profileId: string, run: () => Promise<T>): Promise<T>;
}

/** 5. 运行时环境所需的最小 WebSocket 形状（DOM `WebSocket` 与 RN `WebSocket` 均结构兼容）。 */
type Bivariant<F extends (...args: never[]) => unknown> = { bivarianceHack(...args: Parameters<F>): ReturnType<F> }["bivarianceHack"];

export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: Bivariant<(ev: unknown) => void> | null;
  onmessage: Bivariant<(ev: { data: unknown }) => void> | null;
  onclose: Bivariant<(ev: { code?: number; reason?: string; wasClean?: boolean }) => void> | null;
  onerror: Bivariant<(ev: unknown) => void> | null;
}

/** 5. 最小 fetch 形状（与 DOM `fetch` 结构兼容，避免 client-core 依赖 DOM lib）。 */
export interface HttpRequestInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  credentials?: "omit" | "same-origin" | "include";
  keepalive?: boolean;
  signal?: unknown;
}

export interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type RuntimeLifecycleEvent =
  | "focus"
  | "pageshow"
  | "billing-paid"
  | "model-policy-fixed";

export interface RuntimeEnvAdapter {
  readonly clientKind: "web" | "desktop" | "mobile";
  readonly clientVersion: string;
  readonly clientBuildId?: string;
  /** Web: `document.visibilityState !== "visible"`；RN: `AppState.currentState !== "active"`。 */
  isBackground(): boolean;
  isOnline(): boolean;
  createWebSocket(url: string, protocols?: string[]): WebSocketLike;
  fetch(input: string, init?: HttpRequestInitLike): Promise<HttpResponseLike>;
  subscribeBackgroundChange?: (listener: (isBackground: boolean) => void) => () => void;
  subscribeNetworkChange?: (listener: (online: boolean) => void) => () => void;
  subscribeLifecycleEvent?: (
    event: "focus" | "pageshow" | "billing-paid" | "model-policy-fixed",
    listener: () => void,
  ) => () => void;
}

/**
 * 6. 会话持久层。语义契约：
 *  - 所有方法按 (profileId × userId) 命名空间隔离，宿主实现负责落到 `buildProfile*StoreName`；
 *  - `putSessionWithResult` / `putSessionDurably` 必须在**同一事务内**执行
 *    `sessionPersistencePolicy.decideSessionPut`（`existing._writeEpoch > incoming._writeEpoch` 即拦截）；
 *  - 精确出站/控制日志写（putPendingDispatch / putPendingControl / claimPendingDispatch）
 *    只有在其事务提交后才 resolve，这是「物理发送」栅栏；
 *  - `wipe()` 之后实例进入 dead 态，后续写入为 no-op（隐私收尾，防 final flush 击穿）。
 */
export interface SessionStorageAdapter {
  readonly userId: string;
  readonly ownerId: string;
  setOnRemoteNewerSession(cb: ((newer: StoredSessionRecord) => void) | undefined): void;
  putSessionWithResult(s: StoredSessionRecord): Promise<PutSessionResult>;
  putSession(s: StoredSessionRecord): Promise<void>;
  putSessionDurably(s: StoredSessionRecord): Promise<void>;
  putPendingDispatch(sessId: string, item: StoredPendingDispatch): Promise<void>;
  claimPendingDispatch(
    sessId: string,
    item: StoredPendingDispatch,
    opts: {
      channel: DispatchClaimChannel;
      claimToken: string;
      action?: "claim" | "release";
      clearSteerPendingKey?: boolean;
      overrideAmbiguousSteer?: boolean;
    },
  ): Promise<DispatchClaimResult>;
  deletePendingDispatch(sessId: string, msgId: string, opts?: DeletePendingDispatchOptions): Promise<void>;
  putPendingControl(item: StoredPendingControl): Promise<void>;
  deletePendingControl(sessId: string, controlId: string): Promise<void>;
  getPendingControls(): Promise<StoredPendingControl[]>;
  getPendingDispatches(): Promise<StoredPendingDispatchRecord[]>;
  getAllForHydration(): Promise<StoredSessionRecord[]>;
  getSession(id: string): Promise<StoredSessionRecord | undefined>;
  getAll(): Promise<StoredSessionRecord[]>;
  deleteSession(id: string): Promise<void>;
  wipe(): Promise<void>;
  close(): void;
}
