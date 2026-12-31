/**
 * durable turn dispatch(RFC-v5-durable-turn-dispatch)前端行为断言。
 * 覆盖:hello 在飞身份上报、turn_state_unknown 对账+保发送态、reconcile 归属 exact 匹配、
 * REST 终态收敛(清发送态+user 行终态)、durable status 渲染/抑制、重试 clientMessageId 分流。
 *
 * 构造风格照 lib/chat/chat.test.ts:sess() / msgFrame() / FakeWS / makeSocket()。
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { addMessage, createSession, type ChatMessage } from "./model";
import { applyOutboundMessage } from "./reducer";
import {
  collectResolvedDispatchTurnIds,
  errorPresentation,
  isDispatchLostCode,
  isDispatchTerminalRow,
  isTurnStatusSuppressedByTape,
  collectTurnStatusRecordTurnIds,
  isErrorCardSupersededByTurnStatus,
} from "./render";
import { detectServerTerminalTurns } from "../persist";
import { ChatSocket, TAPE_COMMIT_FINAL_GRACE_MS, messageAttemptIdempotencyKey, type ChatSocketDeps } from "./socket";
import type { OutboundMessageWire } from "./frames";

// ─── helpers（照 chat.test.ts）────────────────────────────────────────
function sess(id = "s1", agentId = "main") {
  return createSession({ id, agentId });
}
type AnyFrame = Record<string, unknown>;
function msgFrame(over: AnyFrame): OutboundMessageWire {
  return {
    type: "outbound.message",
    sessionKey: "agent:main:webchat:dm:s1",
    channel: "webchat",
    peer: { id: "s1", kind: "dm" },
    blocks: [],
    isFinal: false,
    ...over,
  } as unknown as OutboundMessageWire;
}
function srvRow(over: Partial<ChatMessage>): ChatMessage {
  return { id: "x", role: "assistant", text: "", ts: 1, _source: "server", ...over } as ChatMessage;
}

class FakeWS {
  static instances: FakeWS[] = [];
  // autoPong：收到 keepalive ping 异步回 pong,使连接在快进期间保持「确认存活」(照 thinkingSafety.test.ts)。
  static autoPong = false;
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
function helloFrames(ws: FakeWS): Array<{
  peers: Array<Record<string, unknown>>;
  automaticRecoveryOwner?: string;
}> {
  return ws.sent
    .filter((raw) => raw.includes('"inbound.hello"'))
    .map((raw) => JSON.parse(raw) as {
      peers: Array<Record<string, unknown>>;
      automaticRecoveryOwner?: string;
    });
}

// ═══════════════ 1. hello 携带在飞 turn 身份 ═══════════════
describe("hello inFlightClientMessageId (RFC §4)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("重连 hello 在 _sendingInFlight 时携带 _activeClientMessageId,收尾后不携带", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "在飞问题" });
    const s = sock.sessions.get("s1")!;
    const userId = s.messages.find((m) => m.role === "user")!.id;
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(userId);
    ws1.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: userId,
    }) });
    expect(s._sendingInFlight).toBe(true);

    const waitForReconnectSocket = async (prevCount: number): Promise<FakeWS> => {
      for (let step = 0; step < 35; step += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        if (FakeWS.instances.length > prevCount) {
          return FakeWS.instances.at(-1)!;
        }
      }
      throw new Error("expected reconnect WebSocket within 35s");
    };

    // 断连 → 退避重连 → 新 ws onopen 发 hello(includeInFlight)。
    const countBeforeWs2 = FakeWS.instances.length;
    ws1.readyState = 3;
    ws1.onclose?.({ code: 1006, reason: "drop" });
    const ws2 = await waitForReconnectSocket(countBeforeWs2);
    expect(ws2).not.toBe(ws1);
    expect(ws2.readyState).toBe(0);
    ws2.open();
    const helloInflight = helloFrames(ws2).at(-1)!;
    expect(helloInflight.automaticRecoveryOwner).toBe("master-v1");
    expect(helloInflight.peers[0]).toMatchObject({ inFlight: true, inFlightClientMessageId: userId });

    // 收尾后再重连 → inFlight=false 且不带 inFlightClientMessageId。
    ws2.onmessage?.({ data: JSON.stringify(msgFrame({ frameSeq: 1, ts: Date.now(), blocks: [], isFinal: true })) });
    expect(s._sendingInFlight).toBe(false);
    const countBeforeWs3 = FakeWS.instances.length;
    ws2.readyState = 3;
    ws2.onclose?.({ code: 1006, reason: "drop" });
    const ws3 = await waitForReconnectSocket(countBeforeWs3);
    expect(ws3).not.toBe(ws2);
    expect(ws3.readyState).toBe(0);
    ws3.open();
    const helloIdle = helloFrames(ws3).at(-1)!;
    expect(helloIdle.peers[0].inFlight).toBe(false);
    expect(helloIdle.peers[0].inFlightClientMessageId).toBeUndefined();
    sock.stop();
  });

  test("only an explicit master-v1 relay owner disables browser semantic recovery", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);

    const masterOwned = makeSocket();
    masterOwned.setGateReady(true);
    const masterWs = FakeWS.instances.at(-1)!;
    masterWs.open();
    masterWs.onmessage?.({ data: JSON.stringify({
      type: "sys.relay_ready",
      automaticRecoveryOwner: "master-v1",
    }) });
    const masterRecovery = vi.spyOn(masterOwned as any, "autoRecoverTerminalTurn");
    (masterOwned as any).effects().scheduleAutomaticRecovery("s-master", "u-master");
    await vi.advanceTimersByTimeAsync(0);
    expect(masterRecovery).not.toHaveBeenCalled();

    const legacy = makeSocket();
    legacy.setGateReady(true);
    FakeWS.instances.at(-1)!.open(); // relay_ready without an owner = rolling legacy peer
    const legacyRecovery = vi.spyOn(legacy as any, "autoRecoverTerminalTurn");
    (legacy as any).effects().scheduleAutomaticRecovery("s-legacy", "u-legacy");
    await vi.advanceTimersByTimeAsync(0);
    expect(legacyRecovery).toHaveBeenCalledWith("s-legacy", "u-legacy");

    masterOwned.stop();
    legacy.stop();
  });
});

// ═══════════════ 2. turn_state_unknown ═══════════════
describe("reconcile turn_state_unknown (RFC §4)", () => {
  test("非 final:保发送态 + forceSync(带 clientMessageId)", () => {
    const s = sess();
    const u = addMessage(s, "user", "问题", { status: "sent" });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    s._activeClientMessageId = u.id;
    const forceSync = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        ts: Date.now(),
        isFinal: false,
        blocks: [],
        clientMessageId: u.id,
        meta: { reconcile: "turn_state_unknown" },
      }),
      { forceSync },
    );
    // **绝不清发送态**(turn 可能仍在执行,静默清态=丢 turn)。
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(u.id);
    expect(forceSync).toHaveBeenCalledWith("s1", { clientMessageId: u.id });
  });

  test("turn_state_unknown 不清发送态、不挂本地软提示,交给权威对账", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const syncSession = vi.fn();
    const sock = makeSocket({ syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "长任务" });
    const s = sock.sessions.get("s1")!;
    const userId = s.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({
      data: JSON.stringify(
        msgFrame({
          frameSeq: 1,
          ts: Date.now(),
          isFinal: false,
          blocks: [],
          clientMessageId: userId,
          meta: { reconcile: "turn_state_unknown" },
        }),
      ),
    });
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: userId });
    vi.advanceTimersByTime(11 * 60_000);
    expect(s._sendingInFlight).toBe(true);
    expect(sock.getTransientNotice("s1")).toBeNull();
    sock.stop();
    vi.useRealTimers();
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });
});

// ═══════════════ 3. reconcile 归属 exact clientMessageId ═══════════════
describe("reconcile turn_completed/interrupted 归属 exact 匹配 (RFC §4)", () => {
  test("exact 命中 active turn → 清发送态 + forceSync 带 id", () => {
    const s = sess();
    const u = addMessage(s, "user", "问题", { status: "sent" });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    s._activeClientMessageId = u.id;
    const forceSync = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        ts: Date.now(),
        isFinal: true,
        blocks: [],
        clientMessageId: u.id,
        meta: { reconcile: "turn_completed" },
      }),
      { forceSync },
    );
    expect(s._sendingInFlight).toBe(false);
    expect(s._activeClientMessageId).toBeUndefined();
    expect(forceSync).toHaveBeenCalledWith("s1", { clientMessageId: u.id });
  });

  test("旧轮 turn_completed reconcile 命中新轮 → **不清**新轮 sending,只对账旧轮", () => {
    const s = sess();
    const uNew = addMessage(s, "user", "新一轮", { status: "sent" });
    s._replyingToMsgId = uNew.id;
    s._sendingInFlight = true;
    s._activeClientMessageId = uNew.id;
    const forceSync = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        ts: Date.now(),
        isFinal: true,
        blocks: [],
        clientMessageId: "cm-old-turn",
        meta: { reconcile: "turn_completed" },
      }),
      { forceSync },
    );
    // 旧轮 final 绝不误杀新轮发送态(R3 端上闭合)。
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(uNew.id);
    expect(forceSync).toHaveBeenCalledWith("s1", { clientMessageId: "cm-old-turn" });
  });

  test("interrupted reconcile 同样按 exact id 收口 active turn", () => {
    const s = sess();
    const u = addMessage(s, "user", "问题", { status: "sent" });
    s._sendingInFlight = true;
    s._activeClientMessageId = u.id;
    const forceSync = vi.fn();
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        ts: Date.now(),
        isFinal: true,
        blocks: [],
        clientMessageId: u.id,
        meta: { reconcile: "interrupted" },
      }),
      { forceSync },
    );
    expect(s._sendingInFlight).toBe(false);
    expect(forceSync).toHaveBeenCalledWith("s1", { clientMessageId: u.id });
  });
});

// ═══════════════ 4. detectServerTerminalTurns + REST 终态收敛 ═══════════════
describe("detectServerTerminalTurns (persist)", () => {
  test("typed durable status 单行 → error", () => {
    const m = detectServerTerminalTurns([
      srvRow({
        id: "turn-status:d1",
        role: "system",
        _turnStatusRecord: true,
        _dispatchTerminal: true,
        _errorCode: "dispatch_lost",
        _clientMessageId: "cm1",
      }),
    ]);
    expect(m.get("cm1")).toBe("error");
  });
  test("service_restart 终态 → interrupted，不伪装成发送失败", () => {
    const m = detectServerTerminalTurns([
      srvRow({
        id: "turn-status:d2",
        role: "system",
        _turnStatusRecord: true,
        _dispatchTerminal: true,
        _errorCode: "service_restart",
        _clientMessageId: "cm2",
      }),
    ]);
    expect(m.get("cm2")).toBe("interrupted");
  });
  test("server-authored 生成行 → completed", () => {
    const m = detectServerTerminalTurns([srvRow({ id: "srv-a-t1-s0", text: "答复", _clientMessageId: "cm1" })]);
    expect(m.get("cm1")).toBe("completed");
  });
  test("未封口的 timeline 记录不算整轮收尾 (OCV5-272)", () => {
    const m = detectServerTerminalTurns([
      srvRow({
        id: "unit-tool",
        role: "tool",
        text: "正在读取文件",
        _clientMessageId: "cm-open",
        _timelineRecord: true,
        toolName: "Read",
      }),
    ]);
    expect(m.has("cm-open")).toBe(false);
  });
  test("只有 plan/runtime-event 的 finalized tape 也能收敛丢失的 final WS", () => {
    const m = detectServerTerminalTurns([
      srvRow({
        id: "plan-only",
        role: "plan",
        text: "完成部署",
        _clientMessageId: "cm-plan",
        _turnTapeComplete: true,
        _dispatchOutcome: "completed",
      }),
      srvRow({
        id: "runtime-only",
        role: "runtime-event",
        text: "真实运行事件",
        _clientMessageId: "cm-interrupted",
        _turnTapeComplete: true,
        _dispatchOutcome: "interrupted",
      }),
    ]);
    expect(m.get("cm-plan")).toBe("completed");
    expect(m.get("cm-interrupted")).toBe("completed");
  });
  test("只有非正文角色的 crashed finalized tape 收敛为 error", () => {
    const m = detectServerTerminalTurns([
      srvRow({
        id: "goal-crashed",
        role: "goal",
        text: "目标状态",
        _clientMessageId: "cm-crashed",
        _turnTapeComplete: true,
        _dispatchOutcome: "crashed",
      }),
    ]);
    expect(m.get("cm-crashed")).toBe("error");
  });
  test("completed 覆盖 error(真 tape 胜过短暂残留状态)", () => {
    const m = detectServerTerminalTurns([
      srvRow({ id: "turn-status:d1", role: "system", _turnStatusRecord: true, _dispatchTerminal: true,
        _errorCode: "dispatch_lost", _clientMessageId: "cm1" }),
      srvRow({ id: "srv-a-t1-s0", text: "答复", _clientMessageId: "cm1" }),
    ]);
    expect(m.get("cm1")).toBe("completed");
  });
  test("无 _clientMessageId 的行不入证据", () => {
    const m = detectServerTerminalTurns([srvRow({ id: "srv-x", text: "答复" })]);
    expect(m.size).toBe(0);
  });
});

describe("admission 重确认不回退用户行状态", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });

  test("回复开始后,无正文的状态/用量帧不把 read 拉回 sent(已送达不闪烁)", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "长任务" });
    const s = sock.sessions.get("s1")!;
    const cmid = s.messages.find((m) => m.role === "user")!.id;
    const userRow = () => s.messages.find((m) => m.role === "user" && m.id === cmid)!;
    const peer = { id: "s1", kind: "dm" };
    const base = { sessionKey: "agent:main:webchat:dm:s1", channel: "webchat", peer, clientMessageId: cmid };

    ws.onmessage?.({ data: JSON.stringify({ type: "outbound.ack", admitted: true, peer, clientMessageId: cmid }) });
    expect(userRow().status).toBe("sent");

    ws.onmessage?.({ data: JSON.stringify(msgFrame({
      clientMessageId: cmid, frameSeq: 1, ts: Date.now(),
      blocks: [{ kind: "text", blockId: "b1", text: "开始处理" }],
    })) });
    expect(userRow().status).toBe("read");

    ws.onmessage?.({ data: JSON.stringify({ ...base, type: "outbound.turn_status", status: "compacting" }) });
    expect(userRow().status).toBe("read");
    ws.onmessage?.({ data: JSON.stringify({ ...base, type: "outbound.turn_usage", usage: { totalTokens: 1 } }) });
    expect(userRow().status).toBe("read");
    ws.onmessage?.({ data: JSON.stringify({
      ...base, type: "outbound.call_usage",
      call: { callId: "c1", targetIds: ["b1"], usage: { totalTokens: 1 } },
    }) });
    expect(userRow().status).toBe("read");
    ws.onmessage?.({ data: JSON.stringify(msgFrame({ clientMessageId: cmid, frameSeq: 2, ts: Date.now(), blocks: [] })) });
    expect(userRow().status).toBe("read");
    ws.onmessage?.({ data: JSON.stringify({ type: "outbound.ack", admitted: true, peer, clientMessageId: cmid }) });
    expect(userRow().status).toBe("read");
    expect(s._sendingInFlight).toBe(true);
    sock.stop();
  });
});

describe("REST sync 终态收敛 applyServerMessages (RFC §5 M5)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });

  test("durable not_accepted status 到达 → 清发送态 + user 行置 error 以保留重试", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "会丢的消息" });
    const s = sock.sessions.get("s1")!;
    const cmid = s.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: cmid,
    }) });
    expect(s._sendingInFlight).toBe(true);

    sock.applyServerMessages(
      "s1",
      "main",
      [srvRow({ id: "turn-status:d1", role: "system", _seq: 2, _turnStatusRecord: true,
        _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: cmid })],
      true,
      2,
      { serverUpdatedAt: 100 },
    );

    expect(s._sendingInFlight).toBe(false);
    expect(s._activeClientMessageId).toBeUndefined();
    const userRow = s.messages.find((m) => m.role === "user" && m.id === cmid)!;
    expect(userRow.status).toBe("error");
    sock.stop();
  });

  test("service_restart status 到达 → 清发送态 + 已成功送达的 user 行保持 sent", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s-restart", agentId: "main", text: "已经开始处理" });
    const s = sock.sessions.get("s-restart")!;
    const cmid = s.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s-restart", kind: "dm" },
      clientMessageId: cmid,
    }) });

    sock.applyServerMessages(
      "s-restart",
      "main",
      [srvRow({ id: "turn-status:d2", role: "system", _seq: 2, _turnStatusRecord: true,
        _dispatchTerminal: true, _errorCode: "service_restart", _clientMessageId: cmid })],
      true,
      2,
      { serverUpdatedAt: 100 },
    );

    expect(s._sendingInFlight).toBe(false);
    expect(s._activeClientMessageId).toBeUndefined();
    const userRow = s.messages.find((m) => m.role === "user" && m.id === cmid)!;
    expect(userRow.status).toBe("sent");
    sock.stop();
  });

  test("completed server 行到达 → 清发送态 + user 行置 replied", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "已完成但丢了 final" });
    const s = sock.sessions.get("s1")!;
    const cmid = s.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: cmid,
    }) });

    sock.applyServerMessages(
      "s1",
      "main",
      [srvRow({ id: "srv-a-t1-s0", _seq: 2, text: "服务端已生成的答复", _clientMessageId: cmid })],
      true,
      2,
      { serverUpdatedAt: 100 },
    );

    expect(s._sendingInFlight).toBe(false);
    const userRow = s.messages.find((m) => m.role === "user" && m.id === cmid)!;
    expect(userRow.status).toBe("replied");
    sock.stop();
  });

  test("进行中的 timeline 记录不把直播过程收成已结束 (OCV5-272)", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "还在看文件" });
    const s = sock.sessions.get("s1")!;
    const cmid = s.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: cmid,
    }) });
    s.messages.push({
      id: "live-read",
      role: "tool",
      text: "读取",
      ts: Date.now(),
      toolName: "Read",
      _clientMessageId: cmid,
      _completed: false,
    });

    sock.applyServerMessages(
      "s1",
      "main",
      [
        srvRow({ id: cmid, role: "user", text: "还在看文件", _seq: 1 }),
        srvRow({
          id: "unit-read",
          role: "tool",
          text: "磁带读取",
          _seq: 2,
          _clientMessageId: cmid,
          _timelineRecord: true,
          toolName: "Read",
        }),
      ],
      true,
      2,
      { serverUpdatedAt: 100 },
    );

    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(cmid);
    expect(s.messages.some((message) => message.id === "live-read")).toBe(true);
    expect(s.messages.some((message) => message.id === "unit-read")).toBe(false);
    sock.stop();
  });

  test("REST terminal authority also settles a Stop whose live final was lost", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const deletePendingControl = vi.fn().mockResolvedValue(undefined);
    const sock = makeSocket({ deletePendingControl });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "stop then lose final" });
    const s = sock.sessions.get("s1")!;
    const cmid = s.messages.find((m) => m.role === "user")!.id;
    sock.stopTurn("s1");
    const controlId = s._stopSettlement!.controlId!;

    sock.applyServerMessages(
      "s1",
      "main",
      [srvRow({ id: "srv-stop-final", _seq: 2, text: "stopped", _clientMessageId: cmid })],
      true,
      2,
      { serverUpdatedAt: 100 },
    );

    expect(s._stopSettlement).toBeUndefined();
    expect(s._sendingInFlight).toBe(false);
    expect(deletePendingControl).toHaveBeenCalledWith("s1", controlId);
    sock.stop();
  });

  test("非活跃轮的终态证据不误清其他会话的发送态", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "在飞轮" });
    const s = sock.sessions.get("s1")!;
    const cmid = s.messages.find((m) => m.role === "user")!.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.ack",
      admitted: true,
      peer: { id: "s1", kind: "dm" },
      clientMessageId: cmid,
    }) });
    // 载荷只带一个**不同** clientMessageId 的终态行 → 不动当前活跃轮。
    sock.applyServerMessages(
      "s1",
      "main",
      [srvRow({ id: "turn-status:dz", role: "system", _seq: 2, _turnStatusRecord: true,
        _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: "cm-别的轮" })],
      true,
      2,
      { serverUpdatedAt: 100 },
    );
    expect(s._sendingInFlight).toBe(true);
    sock.stop();
  });
});

// ═══════════════ 5. durable status 渲染映射 + 抑制 ═══════════════
describe("durable failure status 渲染 (RFC §5)", () => {
  test("errorPresentation dispatch_lost → 免单 tone + 未计费文案", () => {
    const p = errorPresentation("dispatch_lost", "", undefined);
    expect(p.waived).toBe(true);
    expect(p.message).toContain("未能开始处理");
    expect(p.message).toContain("未计费");
  });
  test("errorPresentation SERVICE_RESTART(大小写归一)→ 免单 tone", () => {
    const p = errorPresentation("SERVICE_RESTART", "", undefined);
    expect(p.waived).toBe(true);
    expect(p.title).toBe("任务已中断");
    expect(p.message).toContain("此前已生成的过程已完整保留");
  });
  test("OCV5-646 SERVICE_RESTART 带折回的部分回答 → bodyText;裸合成行(text=detail / 码)无 bodyText", () => {
    const detail = "任务因服务重启中断，此前已生成的过程已完整保留";
    const folded = errorPresentation(
      "SERVICE_RESTART",
      "要根治，不能只加一次重试。\n\nFailed to authenticate. API Error: 403 model authority missing or invalid",
      detail,
    );
    expect(folded.title).toBe("任务已中断");
    expect(folded.waived).toBe(true);
    // 流式时用户看到的 403 句也照原样保留，不是合成文案。
    expect(folded.bodyText?.startsWith("要根治，不能只加一次重试。")).toBe(true);
    expect(errorPresentation("SERVICE_RESTART", detail, detail).bodyText).toBeUndefined();
    expect(errorPresentation("SERVICE_RESTART", "SERVICE_RESTART", undefined).bodyText).toBeUndefined();
  });
  test("isDispatchLostCode", () => {
    expect(isDispatchLostCode("dispatch_lost")).toBe(true);
    expect(isDispatchLostCode("SERVICE_RESTART")).toBe(true);
    expect(isDispatchLostCode("dispatch_not_accepted")).toBe(true); // MIN2
    expect(isDispatchLostCode("DURABLE_DISPATCH_UNAVAILABLE")).toBe(true);
    expect(isDispatchLostCode("durable_dispatch_unavailable")).toBe(true);
    expect(isDispatchLostCode("engine_error")).toBe(false);
    expect(isDispatchLostCode(undefined)).toBe(false);
  });
  test("idle recovery rejection shows remaining minutes, not an immediate retry invitation", () => {
    const p = errorPresentation("IDLE_RECOVERY_PENDING:7", "", undefined);
    expect(p.waived).toBe(true);
    expect(p.title).toBe("正在整理长对话");
    expect(p.message).toContain("约 7 分钟");
    expect(p.message).not.toContain("请重试");
  });
  test("errorPresentation dispatch_not_accepted → 免单 tone(MIN2)", () => {
    const p = errorPresentation("DISPATCH_NOT_ACCEPTED", "", undefined);
    expect(p.waived).toBe(true);
    expect(p.message).toContain("未能开始处理");
    expect(p.message).toContain("未计费");
  });

  test("errorPresentation attachment total says 2200MB and does not ask to retry", () => {
    const p = errorPresentation("ATTACHMENT_TOTAL_EXCEEDED:2306867200", "", undefined);
    expect(p.code).toBe("attachment_total_exceeded");
    expect(p.fixedMessage).toBe(true);
    expect(p.waived).toBe(true);
    expect(p.title).toBe("附件超过上限");
    expect(p.message).toContain("2200MB");
    expect(p.message).toContain("2048MB");
    expect(p.message).toContain("两条");
    expect(p.message).not.toContain("请重试");
    expect(isDispatchLostCode("ATTACHMENT_TOTAL_EXCEEDED:2306867200")).toBe(false);
  });
  test("isDispatchTerminalRow 去枚举化重试判据(M5)", () => {
    // ① server 持久标记 _dispatchTerminal(code-agnostic)。
    expect(isDispatchTerminalRow({ id: "srv-x", _dispatchTerminal: true })).toBe(true);
    // ② 不可变 tape / 实时 error 帧稳定协议码(无 _dispatchTerminal 也要命中)。
    expect(isDispatchTerminalRow({ id: "srv-y", _errorCode: "SERVICE_RESTART" })).toBe(true);
    expect(isDispatchTerminalRow({ id: "srv-z", _errorCode: "dispatch_not_accepted" })).toBe(true);
    expect(isDispatchTerminalRow({ id: "srv-bind", _errorCode: "DURABLE_DISPATCH_UNAVAILABLE" })).toBe(true);
    // 普通错误 / 无标记 → 不命中(不误伤,复用旧 id 走 dedup 保护)。
    expect(isDispatchTerminalRow({ id: "srv-w", _errorCode: "engine_error" })).toBe(false);
    expect(isDispatchTerminalRow({ id: "srv-v" })).toBe(false);
    expect(isDispatchTerminalRow(null)).toBe(false);
  });
  test("同 _clientMessageId 存在真 tape 生成行 → 抑制 stale status(渲染层双保险)", () => {
    const status = srvRow({ id: "turn-status:d1", role: "system", _turnStatusRecord: true,
      _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: "cm1" });
    const completed = srvRow({ id: "srv-a-t1-s0", text: "答复", _clientMessageId: "cm1" });
    const resolved = collectResolvedDispatchTurnIds([status, completed]);
    expect(resolved.has("cm1")).toBe(true);
    expect(isTurnStatusSuppressedByTape(status, resolved)).toBe(true);
  });
  test("仅 durable status(无真 tape 行)→ 不抑制,状态卡正常渲染", () => {
    const status = srvRow({ id: "turn-status:d1", role: "system", _turnStatusRecord: true,
      _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: "cm1" });
    const resolved = collectResolvedDispatchTurnIds([status]);
    expect(isTurnStatusSuppressedByTape(status, resolved)).toBe(false);
  });
  test("同轮已有核实的未计费状态卡 → 同一次失败的 assistant 红卡被收起,只剩一张卡", () => {
    const status = srvRow({ id: "turn-status:d1", role: "system", _turnStatusRecord: true,
      _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: "cm1" });
    const redCard = srvRow({ id: "srv-err-1", _errorCode: "engine_error", _clientMessageId: "cm1" });
    const ids = collectTurnStatusRecordTurnIds([status, redCard]);
    expect(isErrorCardSupersededByTurnStatus(redCard, ids)).toBe(true);
    expect(isErrorCardSupersededByTurnStatus(status, ids)).toBe(false);
  });
  test("live bridge 错误帧自带兜底/按码文案(非模型部分回答) → 仍被同轮状态卡收起,避免一黄一红双卡 (OCV5-1031)", () => {
    const status = srvRow({ id: "turn-status:d1", role: "system", _turnStatusRecord: true,
      _dispatchTerminal: true, _errorCode: "ANTIGRAVITY_UNAVAILABLE", _clientMessageId: "cm1" });
    const liveRedCard = srvRow({
      id: "local-err-1",
      role: "assistant",
      text: "系统暂时不可用，请稍后重试。",
      _errorCode: "antigravity_unavailable",
      _clientMessageId: "cm1",
    });
    const ids = collectTurnStatusRecordTurnIds([status, liveRedCard]);
    expect(isErrorCardSupersededByTurnStatus(liveRedCard, ids)).toBe(true);
  });
  test("状态卡已被同轮真实 tape 抑制 → 不再收起同轮红卡(部分回答 + 红卡不能一起消失)", () => {
    const status = srvRow({ id: "turn-status:d1", role: "system", _turnStatusRecord: true,
      _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: "cm1" });
    const partial = srvRow({ id: "srv-a-t1-s0", text: "已经写出的部分", _clientMessageId: "cm1" });
    const redCard = srvRow({ id: "srv-err-1", _errorCode: "engine_error", _clientMessageId: "cm1" });
    const all = [status, partial, redCard];
    const resolved = collectResolvedDispatchTurnIds(all);
    expect(isTurnStatusSuppressedByTape(status, resolved)).toBe(true);
    const ids = collectTurnStatusRecordTurnIds(all, resolved);
    expect(isErrorCardSupersededByTurnStatus(redCard, ids)).toBe(false);
  });
  test("红卡带部分回答正文 / 属于别的轮 / 无状态卡 → 不收起", () => {
    const status = srvRow({ id: "turn-status:d1", role: "system", _turnStatusRecord: true,
      _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: "cm1" });
    const ids = collectTurnStatusRecordTurnIds([status]);
    expect(isErrorCardSupersededByTurnStatus(
      srvRow({ id: "e2", text: "已经写出的部分", _errorCode: "engine_error", _clientMessageId: "cm1" }), ids)).toBe(false);
    expect(isErrorCardSupersededByTurnStatus(
      srvRow({ id: "e3", _errorCode: "engine_error", _clientMessageId: "cm2" }), ids)).toBe(false);
    expect(isErrorCardSupersededByTurnStatus(
      srvRow({ id: "e4", _errorCode: "engine_error", _clientMessageId: "cm1" }), new Set())).toBe(false);
  });
});

// ═══════════════ 6. 重试 clientMessageId 分流 ═══════════════
describe("retryMessage clientMessageId 分流 (RFC §5)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
  });

  test("dispatch 终态失败 → 铸新 clientMessageId(新逻辑 turn)+ 清旧轮 status", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const replyTo = {
      messageId: "assistant-before-retry",
      role: "assistant" as const,
      text: "必须随新 turn 原样保留的完整引用",
    };
    sock.sendMessage({
      sessId: "s1",
      agentId: "main",
      text: "会丢的消息",
      draftChatProjectId: "chat-project-first",
      replyTo,
    });
    const first = ws.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");
    expect(first.draftChatProjectId).toBe("chat-project-first");
    const s = sock.sessions.get("s1")!;
    const userMsg = s.messages.find((m) => m.role === "user")!;
    const oldId = userMsg.id;
    // 模拟 dispatch 终态:发送态清空、user 行 error、durable status 到位。
    sock.stopTurn("s1");
    const stopped = s._stopSettlement!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stopped.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: oldId,
    }) });
    userMsg.status = "error";
    s.messages.push(
      srvRow({ id: "turn-status:d1", role: "system", _seq: 2, _turnStatusRecord: true,
        _dispatchTerminal: true, _errorCode: "dispatch_lost", _clientMessageId: oldId }),
    );
    ws.sent.length = 0;

    sock.retryMessage({ sessId: "s1", msgId: oldId, agentId: "main" });

    // user 行拿到**新** id = 新 clientMessageId。
    expect(userMsg.id).not.toBe(oldId);
    const inbound = ws.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");
    expect(inbound.clientMessageId).toBe(userMsg.id);
    expect(inbound.clientMessageId).not.toBe(oldId);
    expect(inbound.draftChatProjectId).toBe("chat-project-first");
    expect(inbound.replyToId).toBe(replyTo.messageId);
    expect(inbound.content).toEqual({
      text: "会丢的消息",
      replyTo,
    });
    // 新逻辑 turn 从 attempt 0 起,幂等键绑新 id。
    expect(inbound.idempotencyKey).toBe(messageAttemptIdempotencyKey(userMsg.id, 0));
    expect(userMsg._sendAttempt).toBe(0);
    // 旧轮 status 被清。
    expect(s.messages.some((m) => m.id === "turn-status:d1")).toBe(false);
    sock.stop();
  });

  test("deferred + dispatch 终态 + offline 后 reload 仍保留旧 exact sidecar locator", () => {
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    const s = sock.sessions.get("s1")!;
    const staleId = "cm-deferred-terminal";
    const locator = addMessage(s, "user", "", {
      id: staleId,
      status: "error",
      _source: "server",
      _payloadDeferred: true,
      _userPayloadDeferred: true,
      _userPayloadId: staleId,
      _payloadBytes: 8_000_000,
      _payloadSha256: "a".repeat(64),
      _routing: { model: "gpt-5.6-terra", teamMode: false, effortLevel: "high" },
      _deferredRetryEligible: true,
    });
    s.messages.push(srvRow({
      id: "turn-status:deferred",
      role: "system",
      _turnStatusRecord: true,
      _dispatchTerminal: true,
      _clientMessageId: staleId,
    }));
    const exact = {
      ...locator,
      text: "旧 sidecar 中的完整超长提问",
      _payloadDeferred: undefined,
      _userPayloadDeferred: undefined,
    } satisfies ChatMessage;

    // No open WebSocket: the fresh dispatch cannot create its server sidecar.
    sock.retryMessage({ sessId: "s1", msgId: staleId, agentId: "main", sourceOverride: exact });
    const retried = s.messages.find((m) => m.role === "user")!;
    expect(retried.id).not.toBe(staleId);
    expect(retried.status).toBe("queued");
    expect(retried._userPayloadId).toBe(staleId);

    const stored = sock.toStored("s1")!;
    const persisted = stored.messages.find((message) => message.id === retried.id)!;
    expect(persisted._userPayloadId).toBe(staleId);
    expect(persisted.text).toBe("");

    const reloaded = makeSocket();
    reloaded.loadStored(stored);
    const restored = reloaded.sessions.get("s1")!.messages.find((message) => message.id === retried.id)!;
    expect(restored._userPayloadDeferred).toBe(true);
    expect(restored._userPayloadId).toBe(staleId);
    expect(restored.text).toBe("");
    sock.stop();
    reloaded.stop();
  });

  test("resend-uncertain(普通发送失败)→ 复用旧 id + attempt 递增(dedup 保护)", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "网络抖动" });
    const s = sock.sessions.get("s1")!;
    const userMsg = s.messages.find((m) => m.role === "user")!;
    const oldId = userMsg.id;
    // 普通失败:无 dispatch 终态证据。
    sock.stopTurn("s1");
    const stopped = s._stopSettlement!;
    ws.onmessage?.({ data: JSON.stringify({
      type: "outbound.control.receipt",
      controlId: stopped.controlId,
      controlKind: "stop",
      status: "terminal",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: oldId,
    }) });
    userMsg.status = "error";
    ws.sent.length = 0;

    sock.retryMessage({ sessId: "s1", msgId: oldId, agentId: "main" });

    // 复用旧 id,不铸新。
    expect(userMsg.id).toBe(oldId);
    const inbound = ws.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");
    expect(inbound.clientMessageId).toBe(oldId);
    expect(userMsg._sendAttempt).toBe(1);
    expect(inbound.idempotencyKey).toBe(messageAttemptIdempotencyKey(oldId, 1));
    sock.stop();
  });

  test("DURABLE_DISPATCH_UNAVAILABLE 实时红卡 → 铸新 clientMessageId", () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.sendMessage({ sessId: "s1", agentId: "main", text: "定时续跑" });
    const s = sock.sessions.get("s1")!;
    const userMsg = s.messages.find((m) => m.role === "user")!;
    const oldId = userMsg.id;
    ws.onmessage?.({ data: JSON.stringify({
      type: "error",
      code: "DURABLE_DISPATCH_UNAVAILABLE",
      message: "durable dispatch attribution unavailable, retry this turn shortly",
      peer: { id: "s1", kind: "dm" },
      clientMessageId: oldId,
    }) });
    expect(userMsg.status).toBe("error");
    expect(s.messages.some((m) =>
      m._errorCode === "durable_dispatch_unavailable" && m._clientMessageId === oldId,
    )).toBe(true);
    ws.sent.length = 0;

    sock.retryMessage({ sessId: "s1", msgId: oldId, agentId: "main" });

    expect(userMsg.id).not.toBe(oldId);
    const inbound = ws.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");
    expect(inbound.clientMessageId).toBe(userMsg.id);
    expect(inbound.clientMessageId).not.toBe(oldId);
    expect(inbound.idempotencyKey).toBe(messageAttemptIdempotencyKey(userMsg.id, 0));
    expect(userMsg._sendAttempt).toBe(0);
    sock.stop();
  });
});

// ═══════════════ OCV5-424:tape 提交合成 final 抢在 live 尾巴前 ═══════════════
// 线上复现(grok 带工具的轮次 4/8):master 在 lossless tape 提交后广播 reconcile:"turn_completed",
// 比同一轮仍在 WS 上的 live 尾巴早 0.4–1s 到达;旧实现立即收口并把 stale 截止定在该帧 ts,随后
// 尾巴帧(ts 更早)被丢,本轮显示「已完成」但正文停在半句。
describe("tape_commit reconcile final 领先 live 尾巴 (OCV5-424)", () => {
  afterEach(() => {
    FakeWS.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function streamingTurn() {
    const s = sess();
    const u = addMessage(s, "user", "今天第一张采购单的编号是多少？", { status: "sent" });
    s._replyingToMsgId = u.id;
    s._sendingInFlight = true;
    s._activeClientMessageId = u.id;
    return { s, cmid: u.id };
  }
  const answer = (s: ReturnType<typeof sess>) =>
    s.messages.filter((m) => m.role === "assistant").map((m) => m.text).join("");

  test("本轮仍在流式 → 不收口;更早 ts 的尾巴照常追加,真 final 收口", () => {
    const { s, cmid } = streamingTurn();
    const t0 = 1_800_000_000_000;
    const deferTapeCommitFinal = vi.fn(() => true);
    const forceSync = vi.fn();
    const effects = { deferTapeCommitFinal, forceSync };
    applyOutboundMessage(s, msgFrame({ clientMessageId: cmid, frameSeq: 1, ts: t0, blocks: [{ kind: "text", blockId: "b1", text: "编号是 " }] }), effects);
    applyOutboundMessage(s, msgFrame({
      clientMessageId: cmid, ts: t0 + 300, isFinal: true, blocks: [], agentId: "main",
      meta: { reconcile: "turn_completed", reconcileSource: "tape_commit", clientMessageId: cmid },
    }), effects);
    expect(deferTapeCommitFinal).toHaveBeenCalledTimes(1);
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(cmid);
    expect(forceSync).not.toHaveBeenCalled();
    // 尾巴帧在 gateway 侧更早生成(ts 小于合成 final),只是更晚送达。
    applyOutboundMessage(s, msgFrame({ clientMessageId: cmid, frameSeq: 2, ts: t0 + 100, blocks: [{ kind: "text", blockId: "b1", text: "PO-ABCD1234。" }] }), effects);
    expect(answer(s)).toBe("编号是 PO-ABCD1234。");
    applyOutboundMessage(s, msgFrame({ clientMessageId: cmid, frameSeq: 3, ts: t0 + 400, isFinal: true, blocks: [] }), effects);
    expect(s._sendingInFlight).toBe(false);
    expect(answer(s)).toBe("编号是 PO-ABCD1234。");
  });

  test("hello 对账的 turn_completed(无 tape_commit 来源)仍立即收口,不询问 socket", () => {
    const { s, cmid } = streamingTurn();
    const deferTapeCommitFinal = vi.fn(() => true);
    const forceSync = vi.fn();
    applyOutboundMessage(s, msgFrame({
      clientMessageId: cmid, ts: Date.now(), isFinal: true, blocks: [],
      meta: { reconcile: "turn_completed", clientMessageId: cmid },
    }), { deferTapeCommitFinal, forceSync });
    expect(deferTapeCommitFinal).not.toHaveBeenCalled();
    expect(s._sendingInFlight).toBe(false);
    expect(forceSync).toHaveBeenCalledWith("s1", { clientMessageId: cmid });
  });

  test("真 final 已先到(不在发送态)→ tape_commit 帧照旧对账,不延后", () => {
    const { s, cmid } = streamingTurn();
    const deferTapeCommitFinal = vi.fn(() => true);
    const forceSync = vi.fn();
    applyOutboundMessage(s, msgFrame({ clientMessageId: cmid, frameSeq: 1, ts: 1_800_000_000_000, isFinal: true, blocks: [] }), { forceSync });
    expect(s._sendingInFlight).toBe(false);
    applyOutboundMessage(s, msgFrame({
      clientMessageId: cmid, ts: 1_800_000_000_500, isFinal: true, blocks: [],
      meta: { reconcile: "turn_completed", reconcileSource: "tape_commit", clientMessageId: cmid },
    }), { deferTapeCommitFinal, forceSync });
    expect(deferTapeCommitFinal).not.toHaveBeenCalled();
    expect(forceSync).toHaveBeenLastCalledWith("s1", { clientMessageId: cmid });
  });

  test("socket 未接管(无 effect)→ 保持旧行为立即收口", () => {
    const { s, cmid } = streamingTurn();
    const forceSync = vi.fn();
    applyOutboundMessage(s, msgFrame({
      clientMessageId: cmid, ts: Date.now(), isFinal: true, blocks: [],
      meta: { reconcile: "turn_completed", reconcileSource: "tape_commit", clientMessageId: cmid },
    }), { forceSync });
    expect(s._sendingInFlight).toBe(false);
    expect(forceSync).toHaveBeenCalledWith("s1", { clientMessageId: cmid });
  });

  test("ChatSocket:宽限期内真 final 收口;真 final 丢失则期满按 reconcile 收口", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const send = () => {
      sock.sendMessage({ sessId: "s1", agentId: "main", text: "问题" });
      const sess1 = sock.sessions.get("s1")!;
      return { sess1, cmid: sess1._activeClientMessageId! };
    };
    const tapeFinal = (cmid: string, ts: number) => JSON.stringify(msgFrame({
      clientMessageId: cmid, ts, isFinal: true, blocks: [], agentId: "main",
      meta: { reconcile: "turn_completed", reconcileSource: "tape_commit", clientMessageId: cmid },
    }));

    // ① 真 final 在宽限期内到达:合成帧不收口,真 final 收口,期满计时器无副作用。
    const a = send();
    const t0 = Date.now();
    ws.onmessage?.({ data: JSON.stringify(msgFrame({ clientMessageId: a.cmid, frameSeq: 1, ts: t0, blocks: [{ kind: "text", blockId: "b1", text: "编号是 " }] })) });
    ws.onmessage?.({ data: tapeFinal(a.cmid, t0 + 300) });
    expect(a.sess1._sendingInFlight).toBe(true);
    ws.onmessage?.({ data: JSON.stringify(msgFrame({ clientMessageId: a.cmid, frameSeq: 2, ts: t0 + 100, blocks: [{ kind: "text", blockId: "b1", text: "PO-ABCD1234。" }] })) });
    ws.onmessage?.({ data: JSON.stringify(msgFrame({ clientMessageId: a.cmid, frameSeq: 3, ts: t0 + 400, isFinal: true, blocks: [] })) });
    expect(a.sess1._sendingInFlight).toBe(false);
    expect(a.sess1.messages.filter((m) => m.role === "assistant").map((m) => m.text).join("")).toBe("编号是 PO-ABCD1234。");
    await vi.advanceTimersByTimeAsync(TAPE_COMMIT_FINAL_GRACE_MS + 10);
    expect(a.sess1._sendingInFlight).toBe(false);

    // ② 真 final 丢失:期满按 reconcile 收口(兜底语义不变)。
    const b = send();
    expect(b.cmid).not.toBe(a.cmid);
    ws.onmessage?.({ data: tapeFinal(b.cmid, Date.now() + 1000) });
    expect(b.sess1._sendingInFlight).toBe(true);
    await vi.advanceTimersByTimeAsync(TAPE_COMMIT_FINAL_GRACE_MS - 100);
    expect(b.sess1._sendingInFlight).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(b.sess1._sendingInFlight).toBe(false);
    expect(b.sess1._activeClientMessageId).toBeUndefined();
    sock.stop();
  });
});
