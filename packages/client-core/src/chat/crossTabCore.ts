/**
 * 跨标签页/窗口同步总线核心（纯逻辑，零宿主依赖）。
 *
 * 宿主只需提供一个极薄的 `CrossTabTransport`（Web = BroadcastChannel / localStorage storage 事件；
 * Electron = IPC；Native 单进程 = 无 transport ⇒ noop），核心负责：
 *  - 事件校验（`parseCrossTabEvent`，不信任任何入站载荷）；
 *  - 过滤自发回环（`senderTabId === tabId`）；
 *  - 监听者隔离（单个 listener 抛错不影响其他订阅者）；
 *  - close 后静默 no-op。
 */
import type { CrossTabSyncAdapter, CrossTabSyncEvent, CrossTabSyncListener } from "../adapters";

export interface CrossTabTransport {
  readonly mode: "broadcast" | "storage" | "memory";
  /** 发送一个已通过构造的事件对象（序列化方式由宿主决定）。 */
  post(payload: CrossTabSyncEvent): void;
  /** 订阅入站原始载荷（未校验）；返回取消函数。 */
  listen(handler: (raw: unknown) => void): () => void;
  close(): void;
}

export function mintTabId(): string {
  return `tab_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

/** 校验入站载荷；非法 / 未知类型一律返回 null。 */
export function parseCrossTabEvent(raw: unknown): CrossTabSyncEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.senderTabId !== "string" || obj.senderTabId.length === 0) return null;
  if (obj.type === "auth_logout") {
    return { type: "auth_logout", senderTabId: obj.senderTabId };
  }
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) return null;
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
    return { type: "session_deleted", sessionId: obj.sessionId, senderTabId: obj.senderTabId };
  }
  return null;
}

export interface CrossTabSyncCoreOptions {
  readonly channelName: string;
  readonly tabId?: string;
  /** null ⇒ 无可用传输，退化为 noop（SSR / 隐私模式 / 单进程 Native）。 */
  readonly transport: CrossTabTransport | null;
}

export function createCrossTabSyncCore(opts: CrossTabSyncCoreOptions): CrossTabSyncAdapter {
  const tabId = opts.tabId || mintTabId();
  const transport = opts.transport;
  const listeners = new Set<CrossTabSyncListener>();
  let closed = false;
  let stopListening: (() => void) | null = null;

  const deliver = (raw: unknown) => {
    if (closed) return;
    const parsed = parseCrossTabEvent(raw);
    if (!parsed || parsed.senderTabId === tabId) return;
    for (const listener of listeners) {
      try {
        listener(parsed);
      } catch {
        /* 单个监听异常不得影响其他订阅者 */
      }
    }
  };

  if (transport) {
    try {
      stopListening = transport.listen(deliver);
    } catch {
      stopListening = null;
    }
  }

  const send = (event: CrossTabSyncEvent) => {
    if (closed || !transport) return;
    try {
      transport.post(event);
    } catch {
      /* channel 关闭中 / 受限环境：广播是 best-effort，绝不阻断对话 */
    }
  };

  return {
    channelName: opts.channelName,
    tabId,
    mode: transport ? transport.mode : "noop",
    publishSessionPersisted(ev) {
      if (!ev.sessionId) return;
      send({
        type: "session_persisted",
        sessionId: ev.sessionId,
        writeEpoch: ev.writeEpoch,
        updatedAt: ev.updatedAt,
        senderTabId: tabId,
      });
    },
    publishSessionDeleted(ev) {
      if (!ev.sessionId) return;
      send({ type: "session_deleted", sessionId: ev.sessionId, senderTabId: tabId });
    },
    publishAuthLogout() {
      send({ type: "auth_logout", senderTabId: tabId });
    },
    subscribe(listener) {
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
      try {
        stopListening?.();
      } catch {
        /* ignore */
      }
      stopListening = null;
      try {
        transport?.close();
      } catch {
        /* ignore */
      }
    },
  };
}

/** 无任何传输的 noop 总线（Native 单进程默认）。 */
export function createNoopCrossTabSync(channelName = "noop", tabId?: string): CrossTabSyncAdapter {
  return createCrossTabSyncCore({ channelName, tabId, transport: null });
}

/**
 * 进程内总线（Electron 多窗口同进程 / 纯 Node 测试）：同一个 hub 上同名 channel 的所有 adapter 互相广播。
 * 投递是异步微任务，模拟真实 BroadcastChannel 的「不同步回调」语义。
 */
export function createInProcessCrossTabHub(): {
  connect(channelName: string, tabId?: string): CrossTabSyncAdapter;
} {
  const channels = new Map<string, Set<(raw: unknown) => void>>();
  return {
    connect(channelName, tabId) {
      let handler: ((raw: unknown) => void) | null = null;
      const transport: CrossTabTransport = {
        mode: "memory",
        post(payload) {
          const peers = channels.get(channelName);
          if (!peers) return;
          const snapshot = JSON.parse(JSON.stringify(payload)) as unknown;
          for (const peer of [...peers]) {
            if (peer === handler) continue;
            void Promise.resolve().then(() => peer(snapshot));
          }
        },
        listen(h) {
          handler = h;
          let set = channels.get(channelName);
          if (!set) {
            set = new Set();
            channels.set(channelName, set);
          }
          set.add(h);
          return () => {
            set?.delete(h);
          };
        },
        close() {
          handler = null;
        },
      };
      return createCrossTabSyncCore({ channelName, tabId, transport });
    },
  };
}
