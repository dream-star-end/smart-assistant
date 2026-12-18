import { StrictMode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { MessageList } from "../../src/components/MessageRenderer";
import type { UseChatSocket } from "../../src/hooks/useChatSocket";
import { useSessionList } from "../../src/hooks/useSessionList";
import { createMemoryAuthSession } from "../../src/lib/authSession";
import { isTurnDetached } from "../../src/lib/chat/model";
import { ChatSocket, type ChatSocketDeps } from "../../src/lib/chat/socket";
import type { User } from "../../src/lib/types";
import {
  REPLAY_AGENT_ID,
  REPLAY_SESSION_ID,
  relayReadyFrame,
} from "../fixtures/turnReplay";
import { createBasicReplayDrive } from "./replayDriveBasic";
import { createDurableReplayDrive } from "./replayDriveDurable";
import { createLifecycleReplayDrive } from "./replayDriveLifecycle";
import "./windowGlobals";

// ── T21 真 WS 帧 → 真 ChatSocket → 真 MessageList ────────────────────────────
//
// 补的是"帧 → reducer → 虚拟列表 → 卡片"这条链的中段:jsdom 单测只喂 reducer 已经
// 消化过的 ChatMessage 行,其他 browser 用例直接把手写 stub 行挂 MessageRenderer;
// 真实 wire 帧被 ChatSocket 消化后到底渲成什么,过去两侧都没有人守(#147→#158 十一连修
// 全落在这段上)。
//
// stub 只替换**传输**(WebSocket),ChatSocket / reducer / MessageList / 各卡片全部是
// 生产实现;帧来自单一权威 fixture,且由 replayFrames.contract.test.ts 对 protocol
// typebox schema 逐帧校验,不是"看起来像"的手写 JSON。
type HarnessSocketEvent = { data: string };

export class HarnessWebSocket {
  static latest: HarnessWebSocket | null = null;
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: HarnessSocketEvent) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(_url: string, _protocols?: string[]) {
    HarnessWebSocket.latest = this;
    // 真握手是异步的;同步 open 会把"连接前入队、就绪后排空"这条真实路径抹掉。
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }

  send(data: string): void {
    window.__replay.sent.push(data);
    // keepalive ping 必须有 pong,否则 10s 后 socket 自判死链主动重连,给用例引入噪声。
    let parsed: { type?: string; id?: number } | null = null;
    try {
      parsed = JSON.parse(data) as { type?: string; id?: number };
    } catch {
      parsed = null;
    }
    if (parsed?.type === "ping") {
      setTimeout(() => this.deliver({ type: "pong", id: parsed?.id }), 0);
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  /** 把一帧 server → client 的 wire 帧交给真实 onmessage handler。 */
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

export interface ReplayDriveState {
  reportedErrors: number;
  syncCalls: number;
  snapshotRead: () => Promise<unknown>;
}

export interface ReplayDriveContext {
  replaySocket: ChatSocket;
  live: () => HarnessWebSocket;
  HarnessWebSocket: typeof HarnessWebSocket;
  rerenderEvent: string;
  state: ReplayDriveState;
}

const replayState: ReplayDriveState = {
  reportedErrors: 0,
  syncCalls: 0,
  snapshotRead: async () => null,
};

const replaySocket = new ChatSocket({
  getToken: () => "harness-replay-token",
  getAuthEpoch: () => 0,
  silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 1000 }),
  onAuthExpired: () => {},
  defaultAgentId: REPLAY_AGENT_ID,
  reportClientError: () => { replayState.reportedErrors += 1; },
  syncSession: () => { replayState.syncCalls += 1; },
  readSessionSnapshot: () => replayState.snapshotRead() as ReturnType<NonNullable<ChatSocketDeps["readSessionSnapshot"]>>,
});
replaySocket.ensureSession(REPLAY_SESSION_ID, REPLAY_AGENT_ID, "replay 会话");

/** ageTurnClock mutates session timestamps in place; this re-renders the probe. */
const REPLAY_RERENDER_EVENT = "replay-rerender";

function ReplayTimelineProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [, setRerender] = useState(0);
  useEffect(() => {
    const onRerender = () => setRerender((n) => n + 1);
    window.addEventListener(REPLAY_RERENDER_EVENT, onRerender);
    return () => window.removeEventListener(REPLAY_RERENDER_EVENT, onRerender);
  }, []);
  const snap = useSyncExternalStore(replaySocket.subscribe, replaySocket.getSnapshot);
  void snap.version;
  const session = snap.sessions.get(REPLAY_SESSION_ID);
  const messages = session?.messages ?? [];
  const sending = replaySocket.isSessionBusy(REPLAY_SESSION_ID);
  window.__replay.sending = sending;
  window.__replay.rows = messages.map((m) => ({ role: m.role, id: m.id }));
  return (
    <div
      ref={setScroller}
      className="chat-scroll-area timeline-scroll-probe"
      data-testid="replay-timeline-probe"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable probe container needs focus for keyboard/scroll tests
      tabIndex={0}
    >
      <MessageList
        messages={messages}
        sending={sending}
        turnActivity={sending ? {
          startedAt: session?._turnStartedAt ?? null,
          lastFrameAt: session?._lastFrameAt,
          transport: snap.status.cls,
          detached: session ? isTurnDetached(session) : false,
          // 与 App.tsx turnActivity 同源:working detail(含模型思考态)走 progressHint。
          progressHint: session?._turnProgressHint,
          turnStatus: session?._turnStatus ?? null,
          agentName: "助手",
        } : null}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration={`replay::${REPLAY_SESSION_ID}`}
      />
    </div>
  );
}

const chatEntryUxAuth = createMemoryAuthSession(() => {}, "browser-chat-entry-ux-token");
const chatEntryUxUser: User = {
  id: "browser-chat-entry-user",
  displayName: "Browser User",
  roles: ["user"],
};

function ChatEntryUxProbe() {
  const socketRef = useRef<UseChatSocket | null>(null);
  const { sessions, activeId, newSession, onHydrated } = useSessionList({
    demo: false,
    auth: null,
    authSession: chatEntryUxAuth,
    user: chatEntryUxUser,
    agentId: "main",
    sockRef: socketRef,
    confirmDialog: async () => true,
    promptText: async () => null,
    clearChatError: () => {},
    onNewSessionReset: () => {},
    onActiveSessionDeleted: () => {},
  });
  useLayoutEffect(() => {
    onHydrated([{
      id: "browser-existing-session",
      agentId: "main",
      title: "已有会话",
      messages: [],
      createdAt: 1,
      lastAt: 1,
    }]);
  }, [onHydrated]);

  return (
    <div>
      <section data-testid="new-session-probe">
        <button type="button" onClick={newSession}>新建会话测试</button>
        <span data-testid="new-session-active-state">{activeId ?? "blank"}</span>
        <div data-testid="new-session-count">{sessions.length}</div>
        {sessions.map((session) => (
          <div key={session.id} data-testid="new-session-row">{session.title}</div>
        ))}
      </section>
      <section data-testid="partial-history-probe">
        <MessageList
          messages={[{
            id: "partial-history-visible",
            role: "user",
            text: "PARTIAL_HISTORY_VISIBLE_MESSAGE",
            ts: 1,
            status: "sent",
          }]}
          sending={false}
          historyLoading
          cb={{}}
          onRespondPermission={() => {}}
        />
      </section>
    </div>
  );
}

export function mountReplayAndEntryProbes(): void {
  createRoot(document.getElementById("timeline-replay-root")!).render(
    <StrictMode><ReplayTimelineProbe /></StrictMode>,
  );

  createRoot(document.getElementById("chat-entry-ux-root")!).render(
    <StrictMode><ChatEntryUxProbe /></StrictMode>,
  );

  const live = (): HarnessWebSocket => {
    const ws = HarnessWebSocket.latest;
    if (!ws || ws.readyState !== 1) throw new Error("replay 传输未就绪");
    return ws;
  };
  const ctx: ReplayDriveContext = {
    replaySocket,
    live,
    HarnessWebSocket,
    rerenderEvent: REPLAY_RERENDER_EVENT,
    state: replayState,
  };
  window.__replayDrive = {
    ...createBasicReplayDrive(ctx),
    ...createDurableReplayDrive(ctx),
    ...createLifecycleReplayDrive(ctx),
  };
}

// ── T73 / OCV5-428: cold-start queue. A message that waits for the container (transport open,
// relay not ready, then 4503 starting) must show the connection state; 「思考中」 only after the
// server's admission ACK. Own socket + own fake transport so the shared replay socket is untouched.
const COLD_SESSION_ID = "cold-start-queue";
class ColdStartWebSocket {
  static latest: ColdStartWebSocket | null = null;
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(_url: string, _protocols?: string[]) {
    ColdStartWebSocket.latest = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }
  send(data: string): void {
    this.sent.push(data);
    try {
      const frame = JSON.parse(data) as { type?: string; id?: number };
      if (frame?.type === "ping") setTimeout(() => this.deliver({ type: "pong", id: frame.id }), 0);
    } catch {
      /* 非 JSON 帧忽略 */
    }
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}
const coldStartSocket = new ChatSocket({
  getToken: () => "harness-cold-start",
  getAuthEpoch: () => 0,
  silentRefresh: async (epoch) => ({ kind: "transient" as const, epoch, retryAfterMs: 1000 }),
  onAuthExpired: () => {},
  defaultAgentId: REPLAY_AGENT_ID,
});
coldStartSocket.ensureSession(COLD_SESSION_ID, REPLAY_AGENT_ID, "冷启动会话");

function ColdStartQueueProbe() {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const snap = useSyncExternalStore(coldStartSocket.subscribe, coldStartSocket.getSnapshot);
  void snap.version;
  const session = snap.sessions.get(COLD_SESSION_ID);
  const sending = coldStartSocket.isSessionBusy(COLD_SESSION_ID);
  // Same gating as App.tsx turnActivity (OCV5-428).
  const dispatch = coldStartSocket.getDispatchStatus(COLD_SESSION_ID);
  const turnActivity = session && (session._sendingInFlight || dispatch)
    ? { dispatch, startedAt: session._turnStartedAt ?? null, agentName: "助手" }
    : null;
  return (
    <div ref={setScroller} className="chat-scroll-area timeline-scroll-probe" data-testid="cold-start-queue-probe">
      <MessageList
        messages={session?.messages ?? []}
        sending={sending}
        turnActivity={turnActivity}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        historyGeneration={`cold::${COLD_SESSION_ID}`}
      />
    </div>
  );
}

export function mountColdStartQueueProbe(): void {
  createRoot(document.getElementById("cold-start-queue-root")!).render(
    <StrictMode><ColdStartQueueProbe /></StrictMode>,
  );

  let coldStartOriginalWebSocket: typeof WebSocket | null = null;
  const coldStartWaitOpen = async (previous: ColdStartWebSocket | null) => {
    for (let i = 0; i < 100; i++) {
      const ws = ColdStartWebSocket.latest;
      if (ws && ws !== previous && ws.readyState === 1) return ws;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("冷启动探针传输未打开");
  };
  (window as unknown as { __coldStartDrive: unknown }).__coldStartDrive = {
    /** Bridge accepted the socket, ensureRunning still waiting: no relay_ready. */
    connectWithoutRelay: async () => {
      coldStartOriginalWebSocket = window.WebSocket;
      (window as unknown as { WebSocket: unknown }).WebSocket = ColdStartWebSocket;
      coldStartSocket.setGateReady(true);
      coldStartSocket.start();
      await coldStartWaitOpen(null);
    },
    send: () => {
      coldStartSocket.sendMessage({
        sessId: COLD_SESSION_ID,
        agentId: REPLAY_AGENT_ID,
        text: "COLD_START_QUEUED_MESSAGE",
        model: "glm-5.2",
      });
    },
    /** The master gives up for now: 4503 {reason:"starting"}. */
    closeStarting: () => {
      ColdStartWebSocket.latest?.close(4503, JSON.stringify({ retryAfterSec: 5, reason: "starting" }));
    },
    /** Container ready: reconnect, relay_ready flushes the queue. Returns the sent clientMessageId. */
    reconnectReady: async () => {
      const previous = ColdStartWebSocket.latest;
      coldStartSocket.retryConnectNow();
      const ws = await coldStartWaitOpen(previous);
      ws.deliver(relayReadyFrame);
      for (let i = 0; i < 100; i++) {
        for (const raw of ws.sent) {
          const frame = JSON.parse(raw) as { type?: string; clientMessageId?: string };
          if (frame.type === "inbound.message" && frame.clientMessageId) return frame.clientMessageId;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("relay 就绪后排队消息没有发出");
    },
    admit: (clientMessageId: string) => {
      ColdStartWebSocket.latest?.deliver({
        type: "outbound.ack",
        admitted: true,
        peer: { id: COLD_SESSION_ID, kind: "dm" },
        clientMessageId,
      });
    },
    finish: () => {
      coldStartSocket.stop();
      if (coldStartOriginalWebSocket) {
        (window as unknown as { WebSocket: unknown }).WebSocket = coldStartOriginalWebSocket;
        coldStartOriginalWebSocket = null;
      }
    },
  };

}
