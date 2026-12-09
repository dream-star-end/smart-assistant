import { afterEach, describe, expect, test, vi } from "vitest";
import { ChatSocket, messageAttemptIdempotencyKey, type ChatSocketDeps } from "./socket";
import { KEEPALIVE_INTERVAL_MS, PROBE_TIMEOUT_KEEPALIVE_MS } from "./pure";

/**
 * 长时间无帧不再本地猜测 + transient 软提示 + 发送失败重试的行为测试。
 *
 * 覆盖：
 *  - 久无帧：回合生死只看服务端快照，本地不发 stop、不插消息、不清 in-flight、不挂软提示；
 *  - 死链由 keepalive 探活发现 → 重连，未受理 turn 回队列重放，行保持「发送中」；
 *  - transient 不入 messages、不落 IndexedDB（toStored 不含它）；
 *  - transient 清除时机（用户手动停止）；
 *  - retryMessage 复用原 payload 原地重发（不新增气泡、保留附件）。
 */

// FakeWS：可选 autoPong —— 收到 keepalive ping 后异步回 pong，使连接在快进 10min 期间
// 保持"确认存活"（真实死链场景 autoPong=false，keepalive 探活超时即 close→reconnect）。
class FakeWS {
  static instances: FakeWS[] = [];
  static autoPong = true;
  static OPEN = 1;
  url: string;
  protocols?: string | string[];
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed?: { code: number; reason: string };
  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
    if (!FakeWS.autoPong) return;
    try {
      const f = JSON.parse(d) as { type?: string; id?: number };
      // 注意异步回 pong：pendingPing 在 safeWsSend 返回后才 set，同步回会错过匹配。
      if (f && f.type === "ping") {
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", id: f.id }) }), 0);
      }
    } catch {
      /* ignore */
    }
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready" }) });
  }
}

function makeSocket(overrides: Partial<ChatSocketDeps> = {}) {
  return new ChatSocket({
    getToken: () => "tok",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: "main",
    ...overrides,
  });
}

function anySent(pred: (d: string) => boolean): boolean {
  return FakeWS.instances.some((w) => w.sent.some(pred));
}

function admitLatest(sock: ChatSocket, ws: FakeWS, sessId = "s1"): void {
  const clientMessageId = [...sock.sessions.get(sessId)!.messages]
    .reverse()
    .find((message) => message.role === "user")!.id;
  ws.onmessage?.({ data: JSON.stringify({
    type: "outbound.ack",
    admitted: true,
    peer: { id: sessId, kind: "dm" },
    clientMessageId,
  }) });
}

describe("久无帧不再本地猜测（快照是唯一裁决）", () => {
  afterEach(() => {
    FakeWS.instances = [];
    FakeWS.autoPong = true;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("连接活 + 长时间无帧 → 不发 stop、不插消息、不清 in-flight、不挂软提示", () => {
    vi.useFakeTimers();
    FakeWS.autoPong = true;
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    admitLatest(sock, ws);
    const s = sock.sessions.get("s1")!;
    const msgCountBefore = s.messages.length;

    vi.advanceTimersByTime(30 * 60_000);

    expect(sock.getTransientNotice("s1")).toBeNull();
    expect(s._sendingInFlight).toBe(true);
    expect(s.messages.length).toBe(msgCountBefore);
    expect(anySent((d) => d.includes("inbound.control.stop"))).toBe(false);
    expect(FakeWS.instances).toHaveLength(1);
    sock.stop();
  });

  test("死链由 keepalive 探活发现 → 重连，未受理 turn 回队列重放且仍显示发送中", () => {
    vi.useFakeTimers();
    FakeWS.autoPong = false;
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    FakeWS.instances.at(-1)!.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    const s = sock.sessions.get("s1")!;

    vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS + PROBE_TIMEOUT_KEEPALIVE_MS + 5000);

    expect(s.messages.some((m) => m._emptyTurn)).toBe(false);
    expect(anySent((d) => d.includes("inbound.control.stop"))).toBe(false);
    expect(sock.getTransientNotice("s1")).toBeNull();
    expect(s._sendingInFlight).toBeFalsy();
    expect(s.messages.find((message) => message.role === "user")?.status).toBe("sending");
    expect(sock.offlineQueue.filter((item) => item.sessId === "s1")).toHaveLength(1);
    expect(FakeWS.instances.length).toBeGreaterThan(1);
    sock.stop();
  });
});

describe("transient 软提示：不落 IndexedDB / 清除时机", () => {
  afterEach(() => {
    FakeWS.instances = [];
    FakeWS.autoPong = true;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** 本地 journal 写入未完成时，pump 认领后挂「正在发送…」软提示。 */
  function sendingNotice() {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket({ persistPendingDispatch: () => new Promise<void>(() => {}) });
    sock.setGateReady(true);
    FakeWS.instances.at(-1)!.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    return sock;
  }

  test("发送阶段不再重复挂「正在发送…」transient 蓝框（由 UserCard + TurnActivity 承载）", () => {
    const sock = sendingNotice();
    expect(sock.getTransientNotice("s1")).toBeNull();
    const stored = sock.toStored("s1")!;
    expect(JSON.stringify(stored)).not.toContain("正在发送…");
    expect((stored as Record<string, unknown>)._transientNotice).toBeUndefined();
    sock.stop();
  });

  test("confirmed stop rejects a replaced live identity and freezes its payload before async persistence", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    let release!: () => void;
    const persisted = new Promise<void>((resolve) => { release = resolve; });
    const persistPendingControl = vi.fn(() => persisted);
    const sock = makeSocket({ persistPendingControl });
    try {
      sock.setGateReady(true);
      const ws = FakeWS.instances.at(-1)!;
      ws.open();
      sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
      admitLatest(sock, ws);
      const session = sock.sessions.get("s1")!;
      const original = session._activeClientMessageId!;
      session._activeClientMessageId = "replacement";
      sock.stopTurn("s1", original);
      expect(persistPendingControl).not.toHaveBeenCalled();
      expect(session._stopSettlement).toBeUndefined();
      sock.stopTurn("s1", "replacement");
      expect(persistPendingControl).toHaveBeenCalledTimes(1);
      expect(ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "inbound.control.stop")).toHaveLength(0);
      session._activeClientMessageId = "third-turn";
      release();
      await persisted;
      await Promise.resolve();
      const frames = ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "inbound.control.stop");
      expect(frames).toHaveLength(1);
      expect(frames[0].clientMessageId).toBe("replacement");
    } finally {
      sock.stop();
    }
  });

  test("用户手动停止 → 保持无残留 transient 软提示", () => {
    const sock = sendingNotice();
    sock.stopTurn("s1");
    expect(sock.getTransientNotice("s1")).toBeNull();
    sock.stop();
  });
});

describe("retryMessage：发送失败原地重发", () => {
  afterEach(() => {
    FakeWS.instances = [];
    FakeWS.autoPong = true;
    vi.unstubAllGlobals();
  });

  test("复用原 payload（保留附件/保真文本），不新增气泡，状态回到 sent", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "带图问题", displayText: "看这张图", media: [{ path: "/x.png", kind: "image" } as never] });
    const s = sock.sessions.get("s1")!;
    const userMsg = s.messages.find((m) => m.role === "user")!;
    // 模拟先前发送失败：Stop 控制帧未进入传输，故不存在等待服务端终态的 settlement。
    ws.readyState = 0;
    sock.stopTurn("s1");
    ws.readyState = 1;
    const stopped = s._stopSettlement!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stopped.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: stopped.clientMessageId,
    }) });
    userMsg.status = "error";
    ws.sent.length = 0;

    const userCountBefore = s.messages.filter((m) => m.role === "user").length;
    sock.retryMessage({ sessId: "s1", msgId: userMsg.id, agentId: "main" });

    // 不新增气泡（原地复用同一条）。Submit/retry 立刻进入回复中，避免 admission ACK 前作曲器静默。
    expect(s.messages.filter((m) => m.role === "user").length).toBe(userCountBefore);
    expect(s.messages.find((m) => m.id === userMsg.id)?.status).toBe("sending");
    expect(s._sendingInFlight).toBe(true);
    // 重发帧复用 clientMessageId，只把持久化 attempt 从 0 精确推进到 1。
    const inbound = ws.sent.find((d) => d.includes('"inbound.message"'))!;
    expect(inbound).toBeTruthy();
    const frame = JSON.parse(inbound);
    expect(frame.idempotencyKey).toBe(messageAttemptIdempotencyKey(userMsg.id, 1));
    expect(s.messages.find((m) => m.id === userMsg.id)?._sendAttempt).toBe(1);
    expect(frame.content.text).toBe("带图问题"); // _modelText（含附件的完整模型可见文本）
    expect(Array.isArray(frame.content.media)).toBe(true);
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: userMsg.id,
    }) });
    expect(s.messages.find((m) => m.id === userMsg.id)?.status).toBe("sent");
    expect(s._sendingInFlight).toBe(true);
  });

  test("非 error 消息 → no-op", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "hi" });
    const s = sock.sessions.get("s1")!;
    const userMsg = s.messages.find((m) => m.role === "user")!; // status = sent
    ws.sent.length = 0;
    sock.retryMessage({ sessId: "s1", msgId: userMsg.id, agentId: "main" });
    expect(ws.sent.some((d) => d.includes('"inbound.message"'))).toBe(false); // 未重发
  });
});
