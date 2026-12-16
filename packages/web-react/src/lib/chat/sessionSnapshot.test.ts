/**
 * 唯一恢复入口：权威快照 + afterSeq 增量（FE-recovery，GOAL W1）。
 * WS hello 的 outbound.session_snapshot 与 HTTP live-frames 的 snapshot 走同一个应用入口；
 * 覆盖快照对齐、续页 / 超大帧 / cursor_reset / tape、B3 的 8s HTTP 兜底、新设备、
 * 「待发送 1」不闪、恢复宽限到点按快照收口（OD1）。
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import type { SessionSnapshot } from "./sessionSnapshot";
import { snapshotNeedsRebuild, snapshotQuery, SNAPSHOT_ACK_TIMEOUT_MS } from "./sessionSnapshot";
import { isTurnDetached, type ChatMessage } from "./model";
import { summarizeSystemCallbackUserTurn } from "./pure";
import { ChatSocket, RECOVERY_ADOPTION_GRACE_MS, RECOVERY_DECISION_GRACE_MS, type ChatSocketDeps } from "./socket";

class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" }) });
  }
  push(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const SK = "agent:main:webchat:dm:s1";
const CMID = "m-run-1";
const STREAM = "dispatch:11111111-1111-1111-1111-111111111111:1";
const peer = { id: "s1", kind: "dm" as const };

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

function dispatchRow(over: Partial<NonNullable<SessionSnapshot["dispatch"]>> = {}): NonNullable<SessionSnapshot["dispatch"]> {
  return {
    id: "11111111-1111-1111-1111-111111111111", clientMessageId: CMID, agentId: "main", status: "accepted",
    outcome: null, attempt: 1, since: 500, acceptedAt: 600, terminalAt: null, ...over,
  };
}

function snapshot(over: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    v: 1, sessionId: "s1", dispatch: null, streamKey: null, lastFrameSeq: null, lastFrameAt: null,
    engineReady: null, turnStatus: null, reconcile: null,
    pendingPermissions: { items: [], completeness: "complete" }, usage: null, credits: null,
    frames: [], nextAfterSeq: 0, hasMore: false, gap: null, asOf: 1_000, ...over,
  };
}

function textFrame(frameSeq: number, text: string, clientMessageId = CMID) {
  return {
    type: "outbound.message", sessionKey: SK, channel: "webchat", peer, clientMessageId,
    blocks: [{ kind: "text", text }], isFinal: false, frameSeq, ts: 10_000 + frameSeq,
  };
}

function record(frameSeq: number, text: string) {
  return { recordId: String(frameSeq), frameSeq, payload: textFrame(frameSeq, text) };
}

function detachedStatus(status: string | null = null) {
  return {
    type: "outbound.turn_status", sessionKey: SK, channel: "webchat", peer, clientMessageId: CMID,
    status, meta: { detached: true, since: 500 },
  };
}

function openSnapshot(over: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return snapshot({ dispatch: dispatchRow(), streamKey: STREAM, lastFrameSeq: 2, turnStatus: detachedStatus(), ...over });
}

function pushSnapshot(ws: FakeWS, snap: SessionSnapshot) {
  ws.push({ type: "outbound.session_snapshot", channel: "webchat", peer: { id: snap.sessionId, kind: "dm" }, snapshot: snap });
}

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function hellos(ws: FakeWS) {
  return ws.sent.filter((raw) => raw.includes('"inbound.hello"')).map((raw) => JSON.parse(raw) as {
    peers: Array<Record<string, unknown>>;
  });
}

function assistantText(messages: ChatMessage[], cmid = CMID) {
  return messages.filter((m) => m.role === "assistant" && (m._clientMessageId === cmid || m._turnOwnerId === cmid))
    .map((m) => m.text).join("");
}

async function waitForReconnectSocket(prevCount: number): Promise<FakeWS> {
  for (let step = 0; step < 35; step += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    if (FakeWS.instances.length > prevCount) {
      return FakeWS.instances.at(-1)!;
    }
  }
  throw new Error("expected reconnect WebSocket within 35s");
}

function boot(deps: Partial<ChatSocketDeps> = {}, open = true) {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  const sock = makeSocket(deps);
  sock.ensureSession("s1", "main");
  sock.setActiveSession("s1");
  sock.setGateReady(true);
  const ws = FakeWS.instances.at(-1)!;
  if (open) ws.open();
  return { sock, ws, s: sock.sessions.get("s1")! };
}

afterEach(() => {
  FakeWS.instances = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("hello = 订阅；快照对齐状态", () => {
  test("hello carries no exact-turn replay hints; a snapshot claims the open dispatch and aligns state", async () => {
    const { sock, ws, s } = boot();
    const [hello] = hellos(ws);
    expect(hello!.peers[0]).toEqual({ peerId: "s1", agentId: "main", inFlight: false, lastFrameSeq: 0 });

    pushSnapshot(ws, openSnapshot({
      frames: [record(1, "hello"), record(2, " world")], nextAfterSeq: 2,
      credits: { settled: "1520", requests: 3, asOf: 900 },
      usage: { frameSeq: 2, usage: { inputTokens: 7 } as never },
    }));
    await flush();

    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(CMID);
    expect(s._turnStartedAt).toBe(500);
    expect(isTurnDetached(s)).toBe(true);
    expect(s._turnCredits).toMatchObject({ clientMessageId: CMID, settled: "1520", requests: 3, asOf: 900 });
    expect(s._liveTurnUsage).toMatchObject({ clientMessageId: CMID, usage: { inputTokens: 7 } });
    expect(assistantText(s.messages)).toBe("hello world");
    expect(s._snapshotStream).toEqual({ streamKey: STREAM, agentId: "main" });
    expect(sock.toStored("s1")?._snapshotStream).toEqual({ streamKey: STREAM, agentId: "main" });

    // Reconnect: the hello reports the stream and the cursor of the same sessionKey.
    const before = FakeWS.instances.length;
    ws.close(1006, "");
    const next = await waitForReconnectSocket(before);
    next.open();
    expect(hellos(next)[0]!.peers[0]).toEqual({
      peerId: "s1", agentId: "main", inFlight: true, lastFrameSeq: 2,
      inFlightClientMessageId: CMID, lastStreamKey: STREAM,
    });
    sock.stop();
  });

  test("terminal dispatch of the local in-flight turn settles it through the reconcile final", async () => {
    const syncSession = vi.fn(async () => true);
    const { sock, ws, s } = boot({ syncSession });
    pushSnapshot(ws, openSnapshot());
    await flush();
    expect(s._sendingInFlight).toBe(true);

    pushSnapshot(ws, openSnapshot({
      dispatch: dispatchRow({ status: "terminal", outcome: "completed", terminalAt: 2_000 }),
      reconcile: "turn_completed", turnStatus: null,
    }));
    await flush();
    expect(s._sendingInFlight).toBe(false);
    expect(syncSession).toHaveBeenCalledWith("s1", expect.objectContaining({ clientMessageId: CMID }));
    sock.stop();
  });

  test("not_accepted / executed_error terminal reads history for the fail-visible card", async () => {
    const syncSession = vi.fn(async () => true);
    const { sock, ws } = boot({ syncSession });
    pushSnapshot(ws, openSnapshot());
    await flush();
    syncSession.mockClear();
    pushSnapshot(ws, openSnapshot({ dispatch: dispatchRow({ status: "terminal", outcome: "not_accepted" }), turnStatus: null }));
    await flush();
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: CMID });
    sock.stop();
  });

  test.each([
    { status: "terminal", outcome: "not_accepted", historyOk: false },
    { status: "terminal", outcome: "executed_error", historyOk: true },
    { status: "manual_reconcile", outcome: null, historyOk: false },
  ] as const)("$status/$outcome releases the turn even when history has no terminal row", async ({ status, outcome, historyOk }) => {
    const syncSession = vi.fn(async () => historyOk);
    const { sock, ws, s } = boot({ syncSession });
    pushSnapshot(ws, openSnapshot());
    await flush();
    pushSnapshot(ws, openSnapshot({ dispatch: dispatchRow({ status, outcome }), turnStatus: null }));
    await flush();
    expect(s._sendingInFlight).toBe(false);
    expect(s._activeClientMessageId).toBeUndefined();
    expect(sock.isSessionBusy("s1")).toBe(false);
    expect(s.messages.some((m) => m.text?.includes("已取消"))).toBe(false);
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: CMID });
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(syncSession).toHaveBeenCalledTimes(historyOk ? 1 : 2);
    ws.sent.length = 0;
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "next turn" });
    await flush();
    expect(ws.sent.map((raw) => JSON.parse(raw)).some((f) => f.type === "inbound.message" && f.content?.text === "next turn")).toBe(true);
    sock.stop();
  });

  test.each([
    { hasUser: false, historyOk: false },
    { hasUser: false, historyOk: true },
    { hasUser: true, historyOk: false },
    { hasUser: true, historyOk: true },
  ])("authoritative terminal survives a delayed open/reset (user=$hasUser, history=$historyOk)", async ({ hasUser, historyOk }) => {
    const syncSession = vi.fn(async () => historyOk);
    const readSessionSnapshot = vi.fn(async () => null);
    const { sock, ws, s } = boot({ syncSession, readSessionSnapshot });
    if (hasUser) s.messages.push({ id: CMID, role: "user", text: "q", ts: 1, status: "sent" } as ChatMessage);
    s.messages.push({
      id: "existing-process", role: "thinking", text: "visible process", ts: 2,
      _clientMessageId: CMID, _turnOwnerId: CMID,
    } as ChatMessage);
    pushSnapshot(ws, openSnapshot({ asOf: 1_000 }));
    await flush();
    ws.push({ ...detachedStatus(), frameSeq: 2 });
    expect(s._lastFrameSeqByKey?.[SK]).toBe(2);

    pushSnapshot(ws, openSnapshot({
      dispatch: dispatchRow({ status: "terminal", outcome: "executed_error", terminalAt: 2_000 }),
      asOf: 2_000, turnStatus: null,
    }));
    await flush();
    expect(sock.isSessionBusy("s1")).toBe(false);
    expect(s._activeClientMessageId).toBeUndefined();
    expect(s.messages.find((m) => m.role === "user")?.status).toBe(hasUser ? "sent" : undefined);
    expect(syncSession).toHaveBeenCalledTimes(1);

    pushSnapshot(ws, openSnapshot({
      asOf: 1_000, gap: { reason: "cursor_reset" }, hasMore: true,
      frames: [{ recordId: "1", frameSeq: 1, payload: {
        ...textFrame(1, ""), ts: Date.now() + 1,
        blocks: [{ kind: "thinking", text: "stale replay", messageId: "old-thinking" }],
      } }],
      pendingPermissions: {
        items: [{
          type: "outbound.permission_request", sessionKey: SK, channel: "webchat", peer,
          requestId: "perm-after-terminal", toolName: "Bash", inputPreview: "{}", ts: 2_000,
        }],
        completeness: "truncated",
      },
    }));
    await flush();
    expect(sock.isSessionBusy("s1")).toBe(false);
    expect(s._activeClientMessageId).toBeUndefined();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(2);
    expect(s._snapshotStream?.streamKey).toBe(STREAM);
    expect(s.messages.some((m) => m.id === "existing-process" && m.text === "visible process")).toBe(true);
    expect(s.messages.some((m) => m.text === "stale replay")).toBe(false);
    expect(s.messages.find((m) => m.role === "user")?.status).toBe(hasUser ? "sent" : undefined);
    expect(s.messages.some((m) => m.role === "permission" && m.requestId === "perm-after-terminal")).toBe(true);
    expect(syncSession).toHaveBeenCalledTimes(2);
    expect(readSessionSnapshot).not.toHaveBeenCalled();

    const next = dispatchRow({ id: "22222222-2222-2222-2222-222222222222", clientMessageId: "m-next-dispatch" });
    const nextStream = `dispatch:${next.id}:1`;
    pushSnapshot(ws, openSnapshot({
      dispatch: next, streamKey: nextStream, asOf: 3_000,
      turnStatus: { ...detachedStatus(), clientMessageId: next.clientMessageId },
    }));
    await flush();
    expect(s._activeClientMessageId).toBe(next.clientMessageId);
    expect(sock.isSessionBusy("s1")).toBe(true);
    pushSnapshot(ws, openSnapshot({
      dispatch: { ...next, status: "terminal", outcome: "executed_error", terminalAt: 4_000 },
      streamKey: nextStream, asOf: 4_000, turnStatus: null,
    }));
    await flush();
    expect(sock.isSessionBusy("s1")).toBe(false);

    pushSnapshot(ws, openSnapshot({
      dispatch: dispatchRow({ attempt: 2 }), streamKey: `dispatch:${dispatchRow().id}:2`, asOf: 5_000,
      lastFrameSeq: 1, nextAfterSeq: 1, gap: { reason: "cursor_reset" },
      frames: [{ recordId: "next-attempt", frameSeq: 1, payload: {
        ...textFrame(1, "next attempt started"), ts: Date.now() + 1,
      } }],
    }));
    await flush();
    expect(s._activeClientMessageId).toBe(CMID);
    expect(sock.isSessionBusy("s1")).toBe(true);
    expect(assistantText(s.messages)).toBe("next attempt started");
    sock.stop();
  });

  test("a final replayed from a snapshot retries a failed history read", async () => {
    const syncSession = vi.fn(async () => false);
    const { sock, ws, s } = boot({ syncSession });
    pushSnapshot(ws, openSnapshot());
    await flush();
    pushSnapshot(ws, openSnapshot({ frames: [{
      recordId: "2", frameSeq: 2,
      payload: { ...textFrame(2, "done"), isFinal: true, meta: { stopReason: "end_turn" } },
    }] }));
    await flush();
    expect(s._sendingInFlight).toBe(false);
    expect(syncSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(syncSession).toHaveBeenCalledTimes(2);
    sock.stop();
  });

  test("a late open snapshot never resurrects a turn this tab already finished", async () => {
    const { sock, ws, s } = boot();
    s.messages.push({ id: CMID, role: "user", text: "q", ts: 1, status: "replied" } as ChatMessage);
    pushSnapshot(ws, openSnapshot());
    await flush();
    expect(s._sendingInFlight).toBeFalsy();
    sock.stop();
  });

  test("snapshot permissions materialize pending prompts; an incomplete page reads history", async () => {
    const syncSession = vi.fn(async () => true);
    const { sock, ws, s } = boot({ syncSession });
    pushSnapshot(ws, snapshot({
      pendingPermissions: {
        items: [{
          type: "outbound.permission_request", sessionKey: SK, channel: "webchat", peer,
          requestId: "perm-1", toolName: "Bash", inputPreview: "{}", ts: 1,
        }],
        completeness: "truncated",
      },
    }));
    await flush();
    expect(s.messages.some((m) => m.role === "permission" && m.requestId === "perm-1")).toBe(true);
    expect(syncSession).toHaveBeenCalledWith("s1", undefined);
    sock.stop();
  });
});

describe("afterSeq 续页与缺口", () => {
  test("hasMore pages over HTTP from nextAfterSeq on the same stream", async () => {
    const readSessionSnapshot = vi.fn(async () => openSnapshot({ frames: [record(2, " world")], nextAfterSeq: 2 }));
    const { sock, ws, s } = boot({ readSessionSnapshot });
    pushSnapshot(ws, openSnapshot({ frames: [record(1, "hello")], nextAfterSeq: 1, hasMore: true, gap: { reason: "page_limit" } }));
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledWith("s1", { afterSeq: 1, streamKey: STREAM, limit: 500, dispatch: CMID });
    expect(assistantText(s.messages)).toBe("hello world");
    sock.stop();
  });

  test("byte_limit reads the exact oversized frame, then continues after it", async () => {
    const readLiveFramePayload = vi.fn(async () => ({ payload: textFrame(2, " big") }));
    const readSessionSnapshot = vi.fn(async () => openSnapshot({ frames: [record(3, " tail")], nextAfterSeq: 3 }));
    const { sock, ws, s } = boot({ readLiveFramePayload, readSessionSnapshot });
    pushSnapshot(ws, openSnapshot({
      frames: [record(1, "hello")], nextAfterSeq: 1, hasMore: true,
      gap: { reason: "byte_limit", recordId: "2", sha256: "abc", frameSeq: 2 },
    }));
    await flush();
    expect(readLiveFramePayload).toHaveBeenCalledWith("s1", { recordId: "2", sha256: "abc" });
    expect(readSessionSnapshot).toHaveBeenCalledWith("s1", expect.objectContaining({ afterSeq: 2, streamKey: STREAM }));
    expect(assistantText(s.messages)).toBe("hello big tail");
    sock.stop();
  });

  test.each([undefined, `${STREAM}-old`])("cursor_reset rebuilds a new stream instead of trusting stale cursor 50 (%s)", async (previousStream) => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.loadStored({
      id: "s1", agentId: "main", title: "", createdAt: 1, lastAt: 1,
      messages: [
        { id: CMID, role: "user", text: "q", ts: 1, status: "sent" },
        { id: "m-local", role: "assistant", text: "stale partial", ts: 2, _clientMessageId: CMID } as ChatMessage,
      ],
      _lastFrameSeqByKey: { [SK]: 50 },
      _snapshotStream: previousStream ? { streamKey: previousStream, agentId: "main" } : undefined,
      _sendingInFlight: true,
      _activeClientMessageId: CMID,
    });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    pushSnapshot(ws, openSnapshot({ frames: [record(1, "fresh")], nextAfterSeq: 1, gap: { reason: "cursor_reset" }, lastFrameSeq: 1 }));
    await flush();
    const s = sock.sessions.get("s1")!;
    expect(assistantText(s.messages)).toBe("fresh");
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);
    sock.stop();
  });

  test("a delayed cursor_reset on the same stream preserves newer live thinking and the cursor", async () => {
    const { sock, ws, s } = boot();
    const frames = [record(1, "hello"), record(2, " world")];
    pushSnapshot(ws, openSnapshot({ frames, lastFrameSeq: 2, nextAfterSeq: 2 }));
    await flush();
    ws.push({ ...textFrame(3, ""), blocks: [{ kind: "thinking", text: "newer live thinking", messageId: "thinking-3" }] });
    expect(s.messages.some((m) => m.role === "thinking" && m.text === "newer live thinking")).toBe(true);
    pushSnapshot(ws, openSnapshot({ frames, lastFrameSeq: 2, nextAfterSeq: 2, gap: { reason: "cursor_reset" } }));
    await flush();
    expect(s.messages.some((m) => m.role === "thinking" && m.text === "newer live thinking")).toBe(true);
    expect(assistantText(s.messages)).toBe("hello world");
    expect(s._lastFrameSeqByKey?.[SK]).toBe(3);
    sock.stop();
  });

  test("a tape gap hands the content to the history read", async () => {
    const syncSession = vi.fn(async () => true);
    const { sock, ws } = boot({ syncSession });
    pushSnapshot(ws, snapshot({
      dispatch: dispatchRow({ status: "terminal", outcome: "completed" }), streamKey: STREAM, gap: { reason: "tape" },
    }));
    await flush();
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: CMID });
    sock.stop();
  });
});

describe("B3：hello 没完成时 8s 内走 HTTP 快照", () => {
  test("a foreground reconnect arms HTTP fallback for an unselected in-flight session", async () => {
    const readSessionSnapshot = vi.fn(async (sessionId: string) => snapshot({ sessionId }));
    const { sock, ws } = boot({ readSessionSnapshot });
    const other = sock.ensureSession("s2", "main");
    other._sendingInFlight = true;
    other._activeClientMessageId = "m-run-2";
    const before = FakeWS.instances.length;
    ws.close(1006, "");
    const reconnect = await waitForReconnectSocket(before);
    await flush();
    readSessionSnapshot.mockClear();
    expect(reconnect).not.toBe(ws);
    reconnect.open();
    pushSnapshot(reconnect, snapshot());
    await flush();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS - 1);
    expect(readSessionSnapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledTimes(1);
    expect(readSessionSnapshot).toHaveBeenCalledWith("s2", { afterSeq: 0, dispatch: "m-run-2" });
    expect(other._sendingInFlight).toBe(false);
    sock.stop();
  });

  test("WS stuck connecting: visible → 8s → HTTP snapshot for the selected and every in-flight session", async () => {
    let resolve!: (snap: SessionSnapshot) => void;
    const readSessionSnapshot = vi.fn((sessId: string) => sessId === "s1"
      ? new Promise<SessionSnapshot>((r) => { resolve = r; })
      : Promise.resolve(snapshot({ sessionId: sessId })));
    const { sock, s } = boot({ readSessionSnapshot }, false);
    const other = sock.ensureSession("s2", "main");
    other._sendingInFlight = true;
    other._activeClientMessageId = "m-run-2";
    sock.notifyTabVisible();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS - 1);
    await flush();
    expect(readSessionSnapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledWith("s1", snapshotQuery(s, "main"));
    expect(readSessionSnapshot).toHaveBeenCalledWith("s2", { afterSeq: 0, dispatch: "m-run-2" });
    resolve(openSnapshot({ frames: [record(1, "seen over http")], nextAfterSeq: 1 }));
    await flush();
    expect(s._sendingInFlight).toBe(true);
    expect(s._turnStartedAt).toBe(500);
    expect(isTurnDetached(s)).toBe(true);
    expect(assistantText(s.messages)).toBe("seen over http");
    sock.stop();
  });

  test("a snapshot or stamped frame within 8s is the ack: no HTTP fallback", async () => {
    const readSessionSnapshot = vi.fn(async () => snapshot());
    const { sock, ws } = boot({ readSessionSnapshot });
    sock.notifyTabVisible();
    await vi.advanceTimersByTimeAsync(3_000);
    ws.push(textFrame(1, "live"));
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    expect(readSessionSnapshot).not.toHaveBeenCalled();
    sock.stop();
  });

  test("online arms the same fallback; a failed read retries once after 8s; one request per session", async () => {
    const readSessionSnapshot = vi.fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockReturnValue(new Promise(() => {}));
    const { sock } = boot({ readSessionSnapshot }, false);
    sock.notifyNetworkOnline();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledTimes(2);
    sock.notifyTabVisible();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS * 3);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledTimes(2);
    sock.stop();
  });

  test("an HTTP answer older than live WS evidence merges frames but not its state head", async () => {
    let resolve!: (snap: SessionSnapshot) => void;
    const readSessionSnapshot = vi.fn(() => new Promise<SessionSnapshot>((r) => { resolve = r; }));
    const { sock, ws, s } = boot({ readSessionSnapshot });
    pushSnapshot(ws, openSnapshot({ turnStatus: detachedStatus(null) }));
    await flush();
    await vi.advanceTimersByTimeAsync(10);
    sock.notifyTabVisible();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    ws.push({ type: "outbound.turn_status", sessionKey: SK, channel: "webchat", peer, clientMessageId: CMID, status: "compacting", frameSeq: 3 });
    // Watermark above the local cursor: only R2 (newer live evidence) can reject this head.
    resolve(openSnapshot({ turnStatus: detachedStatus("engine_starting"), lastFrameSeq: 5 }));
    await flush();
    expect(s._turnStatus).toBe("compacting");
    sock.stop();
  });
});

describe("新设备首次打开会话", () => {
  test("a session loaded after the hello subscribes once and is aligned by its snapshot", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    ws.sent.length = 0;
    sock.applyServerMessages("s1", "main", [
      { id: CMID, role: "user", text: "q", ts: 1, status: "sent", _source: "server" } as ChatMessage,
    ], true);
    sock.applyServerMessages("s1", "main", [], true);
    expect(hellos(ws).map((h) => h.peers)).toEqual([[{ peerId: "s1", agentId: "main", inFlight: false, lastFrameSeq: 0 }]]);
    pushSnapshot(ws, openSnapshot());
    await flush();
    const s = sock.sessions.get("s1")!;
    expect(s._sendingInFlight).toBe(true);
    expect(isTurnDetached(s)).toBe(true);
    sock.stop();
  });

  test("the live-frames page read on open carries the same snapshot head", async () => {
    const sock = makeSocket();
    sock.applyServerMessages("s1", "main", [
      { id: CMID, role: "user", text: "q", ts: 1, status: "sent", _source: "server" } as ChatMessage,
    ], true, undefined, { openDispatch: { dispatchId: "d", clientMessageId: CMID, status: "accepted" } });
    await sock.hydrateDurableLiveFrameJournal("s1", async () => ({
      frames: [], nextCursor: null, hasMore: false, streamClientMessageIds: [CMID], hasTapeProjection: false,
      snapshot: openSnapshot({ credits: { settled: "8", requests: 1, asOf: 9 } }),
    }), async () => {});
    const s = sock.sessions.get("s1")!;
    expect(s._turnStartedAt).toBe(500);
    expect(isTurnDetached(s)).toBe(true);
    expect(s._turnCredits?.settled).toBe("8");
    sock.stop();
  });
});

describe("「待发送 1」不闪", () => {
  test("an idle send is never 待发送 while its journal write is in flight", async () => {
    let commit: () => void = () => {};
    const { sock, s } = boot({ persistPendingDispatch: () => new Promise<void>((r) => { commit = r; }) });
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "你好" });
    const user = s.messages.find((m) => m.role === "user")!;
    expect(user.status).toBe("sending");
    commit();
    await flush();
    expect(user.status).toBe("sending");
    sock.stop();
  });

  test("a send with a model is never 待发送 while the queued cost authorization is in flight", async () => {
    let calls = 0;
    const { sock, s } = boot({
      authorizeSwitch: (input) => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ requestId: input.requestId ?? "r", choice: true });
        return new Promise(() => {});
      },
    });
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "你好", model: "gpt-6.1-sol" });
    expect(s.messages.find((m) => m.role === "user")!.status).toBe("sending");
    sock.stop();
  });

  test("cost authorization unavailable puts it back to 待发送", async () => {
    let calls = 0;
    const { sock, s } = boot({
      authorizeSwitch: (input) => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ requestId: input.requestId ?? "r", choice: true });
        return Promise.reject(new Error("offline"));
      },
    });
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "你好", model: "gpt-6.1-sol" });
    await flush();
    expect(s.messages.find((m) => m.role === "user")!.status).toBe("queued");
    sock.stop();
  });

  test("a sent turn whose WS drops before the admission ACK stays 发送中, not 待发送", async () => {
    const { sock, ws, s } = boot();
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "你好" });
    await flush();
    const user = s.messages.find((m) => m.role === "user")!;
    expect(ws.sent.some((raw) => raw.includes('"inbound.message"'))).toBe(true);
    ws.close(1006, "");
    expect(user.status).toBe("sending");
    expect(sock.offlineQueue[0]?.state).toBe("queued");
    sock.stop();
  });
});

describe("恢复宽限到点按快照收口（OD1）", () => {
  function deferred(deps: Partial<ChatSocketDeps>) {
    const { sock, ws, s } = boot({ syncSession: async () => true, ...deps });
    void sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task", model: "kimi-k3-ark" });
    const user = s.messages.find((m) => m.role === "user")!;
    ws.push({ type: "outbound.ack", admitted: true, peer, clientMessageId: user.id });
    ws.push({
      type: "outbound.error", peer, clientMessageId: user.id, code: "model_capacity",
      message: "at capacity", frameSeq: 1, ts: Date.now(),
    });
    return { sock, ws, s, user };
  }
  const cards = (messages: ChatMessage[]) => messages.filter((m) => m.role === "assistant" && !!m._errorCode);

  test("no recovery running on the server → the card is painted, 重试中 ends", async () => {
    const readSessionSnapshot = vi.fn(async () => snapshot());
    const { sock, s } = deferred({ readSessionSnapshot });
    expect(s._sendingInFlight).toBe(true);
    expect(cards(s.messages)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(RECOVERY_DECISION_GRACE_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledWith("s1", { afterSeq: 0, limit: 1 });
    expect(cards(s.messages)).toHaveLength(1);
    expect(s._sendingInFlight).toBe(false);
    sock.stop();
  });

  test("the recovery child is open on the server → soft state is true, re-checked later", async () => {
    const readSessionSnapshot = vi.fn(async () => snapshot({ dispatch: dispatchRow({ clientMessageId: "m-recover-x" }) }));
    const { sock, ws, s } = deferred({ readSessionSnapshot });
    ws.push({ type: "sys.recovery_decision", peer, sourceClientMessageId: s._activeClientMessageId, scheduled: true, attempt: 1, max: 10 });
    await vi.advanceTimersByTimeAsync(RECOVERY_ADOPTION_GRACE_MS);
    await flush();
    expect(cards(s.messages)).toHaveLength(0);
    expect(s._sendingInFlight).toBe(true);
    readSessionSnapshot.mockResolvedValue(snapshot());
    await vi.advanceTimersByTimeAsync(RECOVERY_ADOPTION_GRACE_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledTimes(2);
    expect(cards(s.messages)).toHaveLength(1);
    expect(s._sendingInFlight).toBe(false);
    sock.stop();
  });

  test("the [error] text final that trails a deferred error does not take the dispatch slot back", async () => {
    // Legacy gateways (no master-v1) recover in the browser: the recovery child queues behind
    // this slot, so a trailing frame of the failed turn re-claiming it stalls the recovery.
    const { sock, ws, s } = boot({ syncSession: () => new Promise<boolean>(() => {}) });
    ws.push({ type: "sys.relay_ready" });
    void sock.sendMessage({ sessId: "s1", agentId: "main", text: "long task" });
    await flush();
    const user = s.messages.find((m) => m.role === "user")!;
    const slots = (sock as unknown as { dispatchSlots: Map<string, string> }).dispatchSlots;
    ws.push({ type: "outbound.ack", admitted: true, peer, clientMessageId: user.id });
    expect(slots.get("s1")).toBe(user.id);
    ws.push({
      type: "outbound.error", peer, sessionKey: SK, clientMessageId: user.id, code: "engine_error",
      message: "temporary model error", frameSeq: 1, ts: Date.now(),
    });
    expect(s._deferredTerminalErrorClientMessageId).toBe(user.id);
    expect(slots.get("s1")).toBeUndefined();
    ws.push({
      type: "outbound.message", peer, sessionKey: SK, channel: "webchat", clientMessageId: user.id,
      blocks: [{ kind: "text", text: "[error] temporary model error" }], isFinal: true, frameSeq: 2, ts: Date.now(),
    });
    expect(slots.get("s1")).toBeUndefined();
    sock.stop();
  });

  test("snapshot unreadable (offline) → waits another grace instead of guessing", async () => {
    const readSessionSnapshot = vi.fn(async () => { throw new Error("offline"); });
    const { sock, s } = deferred({ readSessionSnapshot });
    await vi.advanceTimersByTimeAsync(RECOVERY_DECISION_GRACE_MS);
    await flush();
    expect(cards(s.messages)).toHaveLength(0);
    expect(s._sendingInFlight).toBe(true);
    await vi.advanceTimersByTimeAsync(RECOVERY_ADOPTION_GRACE_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledTimes(2);
    sock.stop();
  });
});

describe("snapshot recovery preserves container delivery truth", () => {
  function deliverySession(status: "sending" | "replied" = "sending") {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    const s = sock.sessions.get("s1")!;
    const user: ChatMessage = { id: CMID, role: "user", text: "q", ts: 1, status };
    s.messages.push(user);
    return { sock, s, user };
  }

  function applyDeliverySnapshot(sock: ChatSocket, snap: SessionSnapshot, via: "ws" | "http") {
    return (sock as unknown as {
      applySessionSnapshot(
        sessId: string, snapshot: SessionSnapshot, ctx: { via: "ws" | "http"; requestedAt: number },
      ): Promise<void>;
    }).applySessionSnapshot("s1", snap, { via, requestedAt: Date.now() });
  }

  test("an admitted snapshot with no acceptedAt does not claim container acceptance", async () => {
    const { sock, s, user } = deliverySession();
    try {
      await applyDeliverySnapshot(sock, openSnapshot({
        dispatch: dispatchRow({ status: "admitted", acceptedAt: null }), lastFrameSeq: null, turnStatus: null,
      }), "ws");
      expect(user._deliveryState).toBe("admitted");
      expect(s._sendingInFlight).toBe(true);
      expect(s._activeClientMessageId).toBe(CMID);
      expect(s._turnStartedAt).toBe(500);
      expect(s._turnCredits).toEqual({
        clientMessageId: CMID, settled: "0", requests: 0, asOf: 10_000, receivedAt: 10_000,
      });
    } finally {
      sock.stop();
    }
  });

  test.each(["ws", "http"] as const)("%s acceptedAt updates delivery through the same entry without clearing debits", async (via) => {
    const { sock, s, user } = deliverySession();
    try {
      user._deliveryState = "admitted";
      s._sendingInFlight = true;
      s._activeClientMessageId = CMID;
      s._turnStartedAt = 50;
      s._turnCostCredits = "71";
      s._turnCostSeenRequestIds = new Set(["already-charged"]);
      s._turnCredits = { clientMessageId: CMID, settled: "71", requests: 2, asOf: 90, receivedAt: 91 };
      await applyDeliverySnapshot(sock, openSnapshot({ lastFrameSeq: null, turnStatus: null }), via);
      expect(user._deliveryState).toBe("accepted");
      expect(s._sendingInFlight).toBe(true);
      expect(s._activeClientMessageId).toBe(CMID);
      expect(s._turnStartedAt).toBe(500);
      expect(s._turnCostCredits).toBe("71");
      expect(s._turnCostSeenRequestIds).toEqual(new Set(["already-charged"]));
      expect(s._turnCredits).toEqual({ clientMessageId: CMID, settled: "71", requests: 2, asOf: 90, receivedAt: 91 });
    } finally {
      sock.stop();
    }
  });

  test.each(["ws", "http"] as const)("%s delivery-only confirmation cannot revive a Stop settlement", async (via) => {
    const { sock, s, user } = deliverySession();
    try {
      const settlement = { clientMessageId: CMID, phase: "awaiting_receipt" as const };
      s._stopSettlement = settlement;
      s._sendingInFlight = false;
      s._activeClientMessageId = CMID;
      s._localTeardownAt = 42;
      s._turnCostCredits = "71";
      s._turnCredits = { clientMessageId: CMID, settled: "71", requests: 2, asOf: 90, receivedAt: 91 };
      await applyDeliverySnapshot(sock, openSnapshot({ lastFrameSeq: null, turnStatus: null }), via);
      expect(user._deliveryState).toBe("accepted");
      expect(s._sendingInFlight).toBe(false);
      expect(s._activeClientMessageId).toBe(CMID);
      expect(s._stopSettlement).toBe(settlement);
      expect(s._localTeardownAt).toBe(42);
      expect((sock as any).dispatchSlots.has("s1")).toBe(false);
      expect(s._turnCostCredits).toBe("71");
      expect(s._turnCredits).toEqual({ clientMessageId: CMID, settled: "71", requests: 2, asOf: 90, receivedAt: 91 });
    } finally {
      sock.stop();
    }
  });

  test.each(["ws", "http"] as const)("%s delivery-only confirmation cannot revive a completed user turn", async (via) => {
    const { sock, s, user } = deliverySession("replied");
    try {
      s._sendingInFlight = false;
      s._turnCostCredits = "71";
      s._turnCredits = { clientMessageId: CMID, settled: "71", requests: 2, asOf: 90, receivedAt: 91 };
      await applyDeliverySnapshot(sock, openSnapshot({ lastFrameSeq: null, turnStatus: null }), via);
      expect(user._deliveryState).toBe("accepted");
      expect(user.status).toBe("replied");
      expect(s._sendingInFlight).toBe(false);
      expect(s._activeClientMessageId).toBeUndefined();
      expect((sock as any).dispatchSlots.has("s1")).toBe(false);
      expect(s._turnCostCredits).toBe("71");
      expect(s._turnCredits).toEqual({ clientMessageId: CMID, settled: "71", requests: 2, asOf: 90, receivedAt: 91 });
    } finally {
      sock.stop();
    }
  });
});

describe("没有本地猜测：在飞回合只由快照裁定", () => {
  test("a cancelled unsent turn manually retried with the same cmid accepts the authoritative snapshot", async () => {
    const { sock, ws, s } = boot({}, false);
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "retry after cancellation" });
    await flush();
    const user = s.messages.find((m) => m.role === "user")!;
    sock.stopTurn("s1");
    expect(user.status).toBe("error");
    expect(s._cancelledAutomaticRecoveryIds?.[user.id]).toBe(true);
    const cmid = user.id;
    await sock.retryMessage({ sessId: "s1", msgId: cmid, agentId: "main" });
    ws.open();
    await flush();
    expect(user.id).toBe(cmid);
    pushSnapshot(ws, openSnapshot({
      dispatch: dispatchRow({ clientMessageId: cmid }),
      frames: [{ recordId: "1", frameSeq: 1, payload: { ...textFrame(1, "server accepted retry", cmid), ts: Date.now() + 1 } }],
      turnStatus: { ...detachedStatus("compacting"), clientMessageId: cmid },
    }));
    await flush();
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(cmid);
    expect(s._turnStatus).toBe("compacting");
    expect(assistantText(s.messages, cmid)).toBe("server accepted retry");
    sock.stop();
  });

  test("an IndexedDB-restored in-flight turn is decided by HTTP when no hello snapshot arrives in 8s", async () => {
    vi.useFakeTimers();
    const readSessionSnapshot = vi.fn(async () => openSnapshot({
      dispatch: dispatchRow({ status: "terminal", outcome: "completed" }), reconcile: "turn_completed", turnStatus: null,
    }));
    const syncSession = vi.fn(async () => true);
    const sock = makeSocket({ readSessionSnapshot, syncSession });
    sock.loadStored({
      id: "s1", agentId: "main", title: "", createdAt: 1, lastAt: 1,
      messages: [{ id: CMID, role: "user", text: "q", ts: 1, status: "sent" }],
      _sendingInFlight: true, _activeClientMessageId: CMID,
    });
    expect(syncSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledWith("s1", { afterSeq: 0, dispatch: CMID });
    expect(sock.sessions.get("s1")!._sendingInFlight).toBe(false);
    sock.stop();
  });

  test("the server has no dispatch for the turn the hello named: it is not running", async () => {
    const syncSession = vi.fn(async () => true);
    const { sock, s } = boot({ syncSession });
    pushSnapshot(FakeWS.instances.at(-1)!, openSnapshot());
    await flush();
    expect(s._sendingInFlight).toBe(true);
    // Reconnect with the turn in flight; the snapshot answers with no dispatch for it.
    const before = FakeWS.instances.length;
    FakeWS.instances.at(-1)!.close(1006, "");
    const ws = await waitForReconnectSocket(before);
    ws.open();
    expect(hellos(ws)[0]!.peers[0]).toMatchObject({ inFlightClientMessageId: CMID });
    syncSession.mockClear();
    pushSnapshot(ws, snapshot());
    await flush();
    expect(s._sendingInFlight).toBe(false);
    expect(syncSession).toHaveBeenCalledWith("s1", { clientMessageId: CMID });
    sock.stop();
  });

  test("forceSync reads history once and retries a failed read once", async () => {
    const syncSession = vi.fn(async () => false);
    const { sock, ws } = boot({ syncSession });
    ws.push({ type: "outbound.resume_failed", sessionKey: SK, channel: "webchat", peer, from: 9, to: 0, reason: "no_buffer" });
    await flush();
    expect(syncSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(syncSession).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncSession).toHaveBeenCalledTimes(2);
    sock.stop();
  });
});

describe("INC-20261115-CONTAINER-SWAP-FRAMESEQ: 跨容器游标归零与租约回调", () => {
  test("full online repro: idle cursor_reset unblocks cronOrigin lsc-* live frames and summarizes satisfied lease", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.loadStored({
      id: "s1", agentId: "main", title: "old", createdAt: 1, lastAt: 1,
      messages: [],
      _lastFrameSeqByKey: { [SK]: 500 },
      _lastFrameSeq: 500,
    });
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.();
    ws.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" });
    const s = sock.sessions.get("s1")!;
    expect(s._lastFrameSeqByKey?.[SK]).toBe(500);

    // Idle cross-container cursor_reset snapshot resets stale 500 -> 0.
    pushSnapshot(ws, snapshot({ gap: { reason: "cursor_reset" }, frames: [] }));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBeUndefined();

    // Server-injected lease callback turn arrives with fresh container frameSeq=1,2.
    const lscId = "lsc-lease-773";
    const lscText = "[系统通知 · 自进化租约列车结果]\n- 租约: tr-1\n- 结果: 已满足（survivor committed）\n- 代码已在线，无需重复处理。";
    ws.push({
      type: "outbound.ack", admitted: true, accepted: true, peer, clientMessageId: lscId,
      cronOrigin: { text: lscText, ts: Date.now(), agentId: "main" },
    });
    ws.push({
      type: "outbound.message", sessionKey: SK, channel: "webchat", peer, clientMessageId: lscId,
      blocks: [{ kind: "tool_use", blockId: "blk-1", name: "Bash", input: { command: "echo ok" } }],
      isFinal: false, frameSeq: 1, ts: Date.now(),
    });
    ws.push({
      type: "outbound.turn_status", sessionKey: SK, channel: "webchat", peer, clientMessageId: lscId,
      status: "working", frameSeq: 2, ts: Date.now(),
    });
    ws.push({
      type: "outbound.message", sessionKey: SK, channel: "webchat", peer, clientMessageId: lscId,
      blocks: [{ kind: "text", text: "已核验在线" }], isFinal: true, frameSeq: 3, ts: Date.now(),
    });
    await flush();

    expect(s._lastFrameSeqByKey?.[SK]).toBe(3);
    expect(s.messages.some((m) => m.role === "tool" && m.blockId === "blk-1")).toBe(true);
    expect(assistantText(s.messages, lscId)).toBe("已核验在线");
    const userRow = s.messages.find((m) => m.role === "user" && m.id === lscId)!;
    expect(summarizeSystemCallbackUserTurn(userRow)).toBe("发布已上线");
    sock.stop();
  });

  test("0-frame open dispatch cursor_reset resets cursor so live frameSeq=1 is accepted", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.loadStored({
      id: "s1", agentId: "main", title: "old", createdAt: 1, lastAt: 1,
      messages: [],
      _lastFrameSeqByKey: { [SK]: 500 },
    });
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    pushSnapshot(ws, openSnapshot({ frames: [], lastFrameSeq: null, nextAfterSeq: 0, gap: { reason: "cursor_reset" } }));
    await flush();

    const s = sock.sessions.get("s1")!;
    expect(s._lastFrameSeqByKey?.[SK]).toBe(0);
    ws.push(textFrame(1, "first live frame"));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(assistantText(s.messages)).toBe("first live frame");
    sock.stop();
  });

  test("late idle cursor_reset snapshot does not roll back cursor advanced by live frames after requestedAt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.ensureSession("s1", "main");
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    // helloSentAt for s1 was recorded at t=10_000.
    vi.setSystemTime(10_500);
    ws.push(textFrame(1, "already live on new container"));
    const s = sock.sessions.get("s1")!;
    expect(s._lastFrameAt).toBe(10_500);
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);

    // Late idle cursor_reset snapshot arrives at 10_600 for the hello sent at 10_000.
    vi.setSystemTime(10_600);
    pushSnapshot(ws, snapshot({ gap: { reason: "cursor_reset" }, frames: [] }));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);

    // Duplicate frameSeq=1 is still deduplicated; frameSeq=2 is accepted.
    ws.push(textFrame(1, "dup"));
    ws.push(textFrame(2, " + next"));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(2);
    expect(assistantText(s.messages)).toBe("already live on new container + next");
    sock.stop();
  });

  test("cursor_reset with oversize first frame recovers via follow-up byte_limit page and readLiveFramePayload", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const readLiveFramePayload = vi.fn(async () => ({ payload: textFrame(1, "oversize first") }));
    const readSessionSnapshot = vi.fn(async (_sessId: string, q: { afterSeq: number }) => {
      if (q.afterSeq === 0) {
        return openSnapshot({
          frames: [], nextAfterSeq: 0, hasMore: true,
          gap: { reason: "byte_limit", recordId: "rec-1", sha256: "sha-1", frameSeq: 1 },
        });
      }
      return openSnapshot({ frames: [record(2, " tail")], nextAfterSeq: 2, hasMore: false, gap: null });
    });
    const sock = makeSocket({ readLiveFramePayload, readSessionSnapshot });
    sock.loadStored({
      id: "s1", agentId: "main", title: "old", createdAt: 1, lastAt: 1,
      messages: [],
      _lastFrameSeqByKey: { [SK]: 500 },
    });
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();

    pushSnapshot(ws, openSnapshot({
      frames: [], nextAfterSeq: 0, hasMore: true, gap: { reason: "cursor_reset" },
    }));
    await flush();

    expect(readLiveFramePayload).toHaveBeenCalledWith("s1", { recordId: "rec-1", sha256: "sha-1" });
    expect(readSessionSnapshot).toHaveBeenNthCalledWith(1, "s1", { afterSeq: 0, streamKey: STREAM, limit: 500, dispatch: CMID });
    expect(readSessionSnapshot).toHaveBeenNthCalledWith(2, "s1", { afterSeq: 1, streamKey: STREAM, limit: 500, dispatch: CMID });
    const s = sock.sessions.get("s1")!;
    expect(s._lastFrameSeqByKey?.[SK]).toBe(2);
    expect(assistantText(s.messages)).toBe("oversize first tail");
    sock.stop();
  });

  test("sys.relay_ready container switch resets all sessions including 9th+ and late-loaded sessions; same container preserves cursors", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistSession = vi.fn();
    const sock = makeSocket({ persistSession });
    for (let i = 1; i <= 10; i++) {
      const id = `s${i}`;
      sock.loadStored({
        id, agentId: "main", title: id, createdAt: 1, lastAt: 1, messages: [],
        _lastFrameSeqByKey: { [`agent:main:webchat:dm:${id}`]: 500 },
        _frameSeqContainerId: 7246,
      });
    }
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.();
    persistSession.mockClear();

    ws.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    for (let i = 1; i <= 10; i++) {
      const id = `s${i}`;
      const sess = sock.sessions.get(id)!;
      expect(sess._frameSeqContainerId).toBe(7247);
      expect(sess._lastFrameSeqByKey?.[`agent:main:webchat:dm:${id}`]).toBeUndefined();
      expect(persistSession).toHaveBeenCalledWith(id);
      expect(sock.toStored(id)?._frameSeqContainerId).toBe(7247);
    }

    // Late IndexedDB load after sys.relay_ready also reconciles immediately.
    persistSession.mockClear();
    sock.loadStored({
      id: "s11", agentId: "main", title: "s11", createdAt: 1, lastAt: 1, messages: [],
      _lastFrameSeqByKey: { "agent:main:webchat:dm:s11": 500 },
      _frameSeqContainerId: 7246,
    });
    const s11 = sock.sessions.get("s11")!;
    expect(s11._frameSeqContainerId).toBe(7247);
    expect(s11._lastFrameSeqByKey?.["agent:main:webchat:dm:s11"]).toBeUndefined();
    expect(persistSession).toHaveBeenCalledWith("s11");

    // Reconnect on the same container 7247 preserves cursors.
    sock.sessions.get("s1")!._lastFrameSeqByKey!["agent:main:webchat:dm:s1"] = 12;
    persistSession.mockClear();
    const before = FakeWS.instances.length;
    ws.close(1006, "");
    const next = await waitForReconnectSocket(before);
    next.readyState = 1;
    next.onopen?.();
    next.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    expect(sock.sessions.get("s1")!._lastFrameSeqByKey?.["agent:main:webchat:dm:s1"]).toBe(12);
    expect(persistSession).not.toHaveBeenCalledWith("s1");
    sock.stop();
  });

  test("legacy cache without _frameSeqContainerId: resets 10 idle sessions on sys.relay_ready without hello snapshots", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    for (let i = 1; i <= 10; i++) {
      const id = `s${i}`;
      sock.loadStored({
        id, agentId: "main", title: id, createdAt: 1, lastAt: 1, messages: [],
        _lastFrameSeqByKey: { [`agent:main:webchat:dm:${id}`]: 500 },
      });
    }
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.();
    ws.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });

    for (let i = 1; i <= 10; i++) {
      const id = `s${i}`;
      const sess = sock.sessions.get(id)!;
      expect(sess._frameSeqContainerId).toBe(7247);
      expect(sess._lastFrameSeqByKey?.[`agent:main:webchat:dm:${id}`]).toBeUndefined();
    }

    const lscId = "lsc-10";
    ws.push({
      type: "outbound.ack", admitted: true, accepted: true, peer: { id: "s10", kind: "dm" }, clientMessageId: lscId,
      cronOrigin: { text: "[系统通知]\n- 结果: 已满足（survivor committed）", ts: Date.now(), agentId: "main" },
    });
    ws.push({
      type: "outbound.message", sessionKey: "agent:main:webchat:dm:s10", channel: "webchat",
      peer: { id: "s10", kind: "dm" }, clientMessageId: lscId,
      blocks: [{ kind: "text", text: "10th session healed" }], isFinal: true, frameSeq: 1, ts: Date.now(),
    });
    await flush();
    expect(sock.sessions.get("s10")!._lastFrameSeqByKey?.["agent:main:webchat:dm:s10"]).toBe(1);
    expect(assistantText(sock.sessions.get("s10")!.messages, lscId)).toBe("10th session healed");
    sock.stop();
  });

  test("legacy cache without _frameSeqContainerId: defers _frameSeqContainerId on in-flight session until snapshot settlement", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.loadStored({
      id: "s1", agentId: "main", title: "inflight-legacy", createdAt: 1, lastAt: 1,
      messages: [{ id: CMID, role: "user", text: "q", ts: 1, status: "sent" }],
      _sendingInFlight: true, _activeClientMessageId: CMID,
      _lastFrameSeqByKey: { [SK]: 500 },
    });
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.();
    ws.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });

    const s = sock.sessions.get("s1")!;
    expect(s._frameSeqContainerId).toBeUndefined();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(500);

    pushSnapshot(ws, openSnapshot({ frames: [record(1, "rebuilt")], lastFrameSeq: 1, gap: { reason: "cursor_reset" } }));
    await flush();
    expect(s._frameSeqContainerId).toBe(7247);
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(assistantText(s.messages)).toBe("rebuilt");
    sock.stop();

    // Same-container legacy in-flight session without hello snapshot reconciles via 8s HTTP watchdog and keeps 500 -> 501.
    const readSessionSnapshot = vi.fn(async () => openSnapshot({
      streamKey: STREAM, frames: [record(501, "cont")], lastFrameSeq: 501, nextAfterSeq: 500, gap: null,
    }));
    const sock2 = makeSocket({ readSessionSnapshot });
    sock2.loadStored({
      id: "s1", agentId: "main", title: "same-container", createdAt: 1, lastAt: 1,
      messages: [{ id: CMID, role: "user", text: "q", ts: 1, status: "sent" }],
      _sendingInFlight: true, _activeClientMessageId: CMID,
      _lastFrameSeqByKey: { [SK]: 500 },
    });
    sock2.setActiveSession("s1");
    sock2.setGateReady(true);
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.readyState = 1;
    ws2.onopen?.();
    ws2.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    expect(sock2.sessions.get("s1")!._frameSeqContainerId).toBeUndefined();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_ACK_TIMEOUT_MS);
    await flush();
    expect(readSessionSnapshot).toHaveBeenCalledWith("s1", { afterSeq: 500, dispatch: CMID });
    expect(sock2.sessions.get("s1")!._frameSeqContainerId).toBe(7247);
    expect(sock2.sessions.get("s1")!._lastFrameSeqByKey?.[SK]).toBe(501);
    sock2.stop();

    // Terminal tape snapshot settles legacy in-flight turn to idle -> resets stale 500 cursor and binds 7247.
    const sock3 = makeSocket({ syncSession: vi.fn(async () => true) });
    sock3.loadStored({
      id: "s1", agentId: "main", title: "terminal-tape-legacy", createdAt: 1, lastAt: 1,
      messages: [{ id: CMID, role: "user", text: "q", ts: 1, status: "sent" }],
      _sendingInFlight: true, _activeClientMessageId: CMID,
      _lastFrameSeqByKey: { [SK]: 500 },
    });
    sock3.setActiveSession("s1");
    sock3.setGateReady(true);
    const ws3 = FakeWS.instances.at(-1)!;
    ws3.readyState = 1;
    ws3.onopen?.();
    ws3.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    const s3 = sock3.sessions.get("s1")!;
    expect(s3._frameSeqContainerId).toBeUndefined();
    expect(s3._lastFrameSeqByKey?.[SK]).toBe(500);

    pushSnapshot(ws3, openSnapshot({
      dispatch: dispatchRow({ status: "terminal", outcome: "completed" }),
      lastFrameSeq: null,
      reconcile: "turn_completed",
      gap: { reason: "tape" },
      turnStatus: null,
    }));
    await flush();
    expect(s3._sendingInFlight).toBe(false);
    expect(s3._lastFrameSeqByKey?.[SK]).toBeUndefined();
    expect(s3._frameSeqContainerId).toBe(7247);

    ws3.push(textFrame(1, "next turn on new container", "m-run-2"));
    await flush();
    expect(s3._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(assistantText(s3.messages, "m-run-2")).toBe("next turn on new container");
    sock3.stop();
  });

  test("unsequenced outbound.turn_status before 0-frame cursor_reset snapshot does not block cursor reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    sock.loadStored({
      id: "s1", agentId: "main", title: "old", createdAt: 1, lastAt: 1,
      messages: [], _lastFrameSeqByKey: { [SK]: 500 },
    });
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    const s = sock.sessions.get("s1")!;

    vi.setSystemTime(10_100);
    ws.push(detachedStatus("working"));
    expect(s._lastFrameAt).toBe(10_100);
    expect(s._lastAcceptedFrameSeqAt).toBeUndefined();

    pushSnapshot(ws, openSnapshot({ frames: [], lastFrameSeq: null, nextAfterSeq: 0, gap: { reason: "cursor_reset" } }));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(0);

    ws.push(textFrame(1, "accepted after unsequenced turn_status"));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(assistantText(s.messages)).toBe("accepted after unsequenced turn_status");
    sock.stop();
  });

  test("Stop fence (isSnapshotFenced) preserves visible thinking/tool rows, cursor, and _frameSeqContainerId on cursor_reset snapshot", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const sock = makeSocket();
    const initialMessages: ChatMessage[] = [
      { id: CMID, role: "user", text: "q", ts: 1, status: "sent" },
      { id: "think-1", role: "thinking", text: "reasoning...", ts: 2, _clientMessageId: CMID, _turnOwnerId: CMID },
      { id: "tool-1", role: "tool", text: "", toolName: "Bash", inputJson: { command: "ls" }, blockId: "blk-1", ts: 3, _clientMessageId: CMID, _turnOwnerId: CMID },
    ];
    sock.loadStored({
      id: "s1", agentId: "main", title: "fenced", createdAt: 1, lastAt: 1,
      messages: initialMessages,
      _sendingInFlight: true, _activeClientMessageId: CMID,
      _lastFrameSeqByKey: { [SK]: 500 },
    });
    const s = sock.sessions.get("s1")!;
    s._stopSettlement = { clientMessageId: CMID, controlId: "ctrl-stop-1", phase: "awaiting_receipt" };
    sock.setActiveSession("s1");
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.();
    ws.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });

    pushSnapshot(ws, openSnapshot({ frames: [record(1, "x")], lastFrameSeq: 1, gap: { reason: "cursor_reset" } }));
    await flush();

    expect(s.messages.map((m) => [m.id, m.role])).toEqual([
      [CMID, "user"], ["think-1", "thinking"], ["tool-1", "tool"],
    ]);
    expect(s._lastFrameSeqByKey?.[SK]).toBe(500);
    expect(s._frameSeqContainerId).toBeUndefined();
    sock.stop();
  });

  test("dual-agent legacy cache clears both main & explorer on 0-frame main cursor_reset, preserves newer post-ready explorer frame, and rebuilds mismatched lead", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const explorerKey = "agent:explorer:webchat:dm:s1";

    // (a) main=500, explorer=500, legacy _frameSeqContainerId=undefined, main in-flight 0-frame cursor_reset -> resets both, binds 7247, live explorer=1 renders
    const sock1 = makeSocket();
    sock1.loadStored({
      id: "s1", agentId: "main", _activeAgentId: "main", title: "dual", createdAt: 1, lastAt: 1,
      messages: [], _sendingInFlight: true, _activeClientMessageId: CMID,
      _lastFrameSeqByKey: { [SK]: 500, [explorerKey]: 500 },
    });
    sock1.setActiveSession("s1");
    sock1.setGateReady(true);
    const ws1 = FakeWS.instances.at(-1)!;
    ws1.readyState = 1; ws1.onopen?.();
    ws1.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    await vi.waitFor(() => expect(sock1.sessions.get("s1")?._lastFrameSeqByKey).toBeDefined());
    const s1 = sock1.sessions.get("s1")!;
    pushSnapshot(ws1, openSnapshot({ frames: [], lastFrameSeq: null, nextAfterSeq: 0, gap: { reason: "cursor_reset" } }));
    await flush();
    expect(s1._lastFrameSeqByKey?.[SK]).toBe(0);
    expect(s1._lastFrameSeqByKey?.[explorerKey]).toBeUndefined();
    expect(s1._frameSeqContainerId).toBe(7247);
    ws1.push({ ...textFrame(1, "main done"), isFinal: true });
    await flush();
    expect(assistantText(s1.messages)).toBe("main done");
    ws1.push({ type: "outbound.message", sessionKey: explorerKey, channel: "webchat", peer, clientMessageId: "m-exp-1", blocks: [{ kind: "text", text: "explorer live 1" }], isFinal: false, frameSeq: 1, ts: 10_002 });
    await flush();
    expect(s1._lastFrameSeqByKey?.[explorerKey]).toBe(1);
    expect(assistantText(s1.messages, "m-exp-1")).toBe("explorer live 1");
    sock1.stop();

    // (b) causal order: live explorer=2 accepted AFTER sys.relay_ready(7247) before main cursor_reset snapshot -> explorer=2 preserved!
    const sock2 = makeSocket();
    sock2.loadStored({
      id: "s1", agentId: "main", _activeAgentId: "main", title: "causal", createdAt: 1, lastAt: 1,
      messages: [], _sendingInFlight: true, _activeClientMessageId: CMID,
      _lastFrameSeqByKey: { [SK]: 500, [explorerKey]: 500 },
    });
    sock2.setActiveSession("s1");
    sock2.setGateReady(true);
    const ws2 = FakeWS.instances.at(-1)!;
    ws2.readyState = 1; ws2.onopen?.();
    ws2.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    const s2 = sock2.sessions.get("s1")!;
    // Simulate new-container explorer frame=2 accepted after relay_ready (with lower seq than stale 500 -> reset explorer cursor first, then accept 2? wait: use 501 or pre-reset 1 -> 2)
    ws2.push({ type: "outbound.message", sessionKey: explorerKey, channel: "webchat", peer, clientMessageId: "m-exp-2", blocks: [{ kind: "text", text: "explorer live 501" }], isFinal: false, frameSeq: 501, ts: 10_501 });
    await flush();
    pushSnapshot(ws2, openSnapshot({ frames: [], lastFrameSeq: null, nextAfterSeq: 0, gap: { reason: "cursor_reset" } }));
    await flush();
    expect(s2._lastFrameSeqByKey?.[SK]).toBe(0);
    expect(s2._lastFrameSeqByKey?.[explorerKey]).toBe(501);
    expect(s2._frameSeqContainerId).toBe(7247);
    sock2.stop();

    // (c) mismatched lead on legacy cache: sess.agentId=explorer (explorer=0), main=500, server running main frame 1 gap:null -> rebuilds & binds 7247
    const sock3 = makeSocket();
    sock3.loadStored({
      id: "s1", agentId: "explorer", title: "mismatch", createdAt: 1, lastAt: 1,
      messages: [{ id: CMID, role: "user", text: "q", ts: 1, status: "sent" }],
      _sendingInFlight: true, _activeClientMessageId: CMID,
      _lastFrameSeqByKey: { [SK]: 500 },
    });
    sock3.setActiveSession("s1");
    sock3.setGateReady(true);
    const ws3 = FakeWS.instances.at(-1)!;
    ws3.readyState = 1; ws3.onopen?.();
    ws3.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    const s3 = sock3.sessions.get("s1")!;
    expect(s3._lastFrameSeqByKey?.[SK]).toBe(500);
    pushSnapshot(ws3, openSnapshot({ frames: [record(1, "main-after-restart")], lastFrameSeq: 1, gap: null }));
    await flush();
    expect(s3._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(s3._frameSeqContainerId).toBe(7247);
    expect(assistantText(s3.messages)).toBe("main-after-restart");
    sock3.stop();

    // (d) persisted same streamKey on legacy cache: _snapshotStream === STREAM, main=500, explorer=500, gap: cursor_reset with frame 1 -> rebuilds & accepts live frame 2
    const sock4 = makeSocket();
    sock4.loadStored({
      id: "s1", agentId: "main", title: "same-stream", createdAt: 1, lastAt: 1,
      messages: [{ id: CMID, role: "user", text: "q", ts: 1, status: "sent" }],
      _sendingInFlight: true, _activeClientMessageId: CMID,
      _snapshotStream: { streamKey: STREAM, agentId: "main" },
      _lastFrameSeqByKey: { [SK]: 500, [explorerKey]: 500 },
    });
    sock4.setActiveSession("s1");
    sock4.setGateReady(true);
    const ws4 = FakeWS.instances.at(-1)!;
    ws4.readyState = 1; ws4.onopen?.();
    ws4.push({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1", containerId: 7247 });
    const s4 = sock4.sessions.get("s1")!;
    expect(s4._lastFrameSeqByKey?.[SK]).toBe(500);
    const sameStreamResetSnap = openSnapshot({ streamKey: STREAM, frames: [record(1, "same-stream-reset")], lastFrameSeq: 1, gap: { reason: "cursor_reset" } });
    expect(snapshotNeedsRebuild(s4, sameStreamResetSnap)).toBe(true);
    pushSnapshot(ws4, sameStreamResetSnap);
    await flush();
    expect(s4._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(s4._lastFrameSeqByKey?.[explorerKey]).toBeUndefined();
    expect(s4._frameSeqContainerId).toBe(7247);
    expect(assistantText(s4.messages)).toBe("same-stream-reset");
    ws4.push(textFrame(2, " + live2"));
    await flush();
    expect(s4._lastFrameSeqByKey?.[SK]).toBe(2);
    expect(assistantText(s4.messages)).toBe("same-stream-reset + live2");
    sock4.stop();
  });

  test("late 0-frame open cursor_reset snapshot preserves live frameSeq=1 cursor and rendered body accepted after hello", async () => {
    const { sock, ws, s } = boot();
    ws.push(textFrame(1, "live after hello"));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(assistantText(s.messages)).toBe("live after hello");

    pushSnapshot(ws, openSnapshot({ frames: [], lastFrameSeq: null, nextAfterSeq: 0, gap: { reason: "cursor_reset" } }));
    await flush();
    expect(s._lastFrameSeqByKey?.[SK]).toBe(1);
    expect(assistantText(s.messages)).toBe("live after hello");
    sock.stop();

    const { sock: sock2, ws: ws2, s: s2 } = boot();
    s2._snapshotStream = { streamKey: STREAM, agentId: "main" };
    ws2.push(textFrame(1, "a"));
    ws2.push(textFrame(2, " + b"));
    await flush();
    expect(s2._lastFrameSeqByKey?.[SK]).toBe(2);
    expect(assistantText(s2.messages)).toBe("a + b");
    pushSnapshot(ws2, openSnapshot({ frames: [record(1, "a")], lastFrameSeq: 1, nextAfterSeq: 1, gap: { reason: "cursor_reset" } }));
    await flush();
    expect(s2._lastFrameSeqByKey?.[SK]).toBe(2);
    expect(assistantText(s2.messages)).toBe("a + b");
    sock2.stop();
  });

  test("OCV5-837: applyLiveUnits binds authoritative resume.streamKey without guessing legacy checkpoints or mixing old high watermarks", () => {
    const { sock, ws, s } = boot();
    const swarmUnit = {
      id: "tool:252:agy-swarm-7474cf40-t7",
      kind: "tool" as const,
      seqFirst: 252,
      seqLast: 2800,
      recordIdFirst: "100",
      recordIdLast: "2800",
      open: true,
      clientMessageId: CMID,
      sessionKey: SK,
      blockId: "agy-swarm-7474cf40-t7",
      toolName: "SwarmBoard",
      inputJson: {
        swarmId: "7474cf40-399d-415c-a951-6713ce671aef",
        title: "Wave 4",
        phase: "running",
        snapshot: {
          swarmId: "7474cf40-399d-415c-a951-6713ce671aef",
          title: "Wave 4",
          phase: "running",
          revision: 800,
          updatedAt: 1_700_000_000_000,
          members: [],
          channels: [],
          posts: [],
          totalPosts: 0,
        },
      },
      payloadRef: { recordId: "2800", streamKey: STREAM, frameSeq: 2800 },
    };

    // 1) Legacy backend omitting resume.streamKey must NOT guess _snapshotStream from unit payloadRef
    sock.applyLiveUnits(
      "s1",
      [swarmUnit],
      [CMID],
      { sessionKey: SK, frameSeq: 900, recordId: "900" },
      0,
    );
    expect(s._lastFrameSeqByKey?.[SK]).toBe(900);
    expect(s._snapshotStream).toBeUndefined();

    // 2) Authoritative resume.streamKey for a new stream must NOT inherit the unknown old stream's high watermark (900)
    sock.applyLiveUnits(
      "s1",
      [swarmUnit],
      [CMID],
      { sessionKey: SK, frameSeq: 12, recordId: "12", streamKey: STREAM },
      0,
    );
    expect(s._lastFrameSeqByKey?.[SK]).toBe(12);
    expect(s._snapshotStream).toEqual({ streamKey: STREAM, agentId: "main" });

    // 3) Same known stream advances monotonically and background reconnect sends BOTH lastFrameSeq & lastStreamKey
    sock.applyLiveUnits(
      "s1",
      [swarmUnit],
      [CMID],
      { sessionKey: SK, frameSeq: 2805, recordId: "2805", streamKey: STREAM },
      0,
    );
    ws.sent.length = 0;
    ws.onopen?.();
    const hello = ws.sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.hello");
    const peer = hello?.peers?.find((p: { peerId: string }) => p.peerId === "s1");
    expect(peer?.lastFrameSeq).toBe(2805);
    expect(peer?.lastStreamKey).toBe(STREAM);
    sock.stop();
  });

  test("OCV5-837: degraded cursor_reset rebuild self-heals via matching units, rejects post-completion empty/foreign units, and still merges fetched snapshot frames", async () => {
    const makeSwarmSnap = (rev: number) => ({
      swarmId: "7474cf40-399d-415c-a951-6713ce671aef",
      title: "Wave 4",
      phase: "running" as const,
      revision: rev,
      updatedAt: 1_700_000_000_000 + rev,
      members: [],
      channels: [],
      posts: [],
      totalPosts: 64,
    });
    const swarmUnit = (rev: number, cmid = CMID) => ({
      id: "tool:252:agy-swarm-7474cf40-t7",
      kind: "tool" as const,
      seqFirst: 252,
      seqLast: 2826,
      recordIdFirst: "100",
      recordIdLast: "2826",
      open: true,
      clientMessageId: cmid,
      sessionKey: SK,
      blockId: "agy-swarm-7474cf40-t7",
      toolName: "SwarmBoard",
      inputJson: {
        swarmId: "7474cf40-399d-415c-a951-6713ce671aef",
        title: "Wave 4",
        phase: "running",
        snapshot: makeSwarmSnap(rev),
      },
      payloadRef: { recordId: "2826", streamKey: STREAM, frameSeq: 2826 },
    });

    // 1) Self-heal via matching open readLiveUnits when snapshot rebuild hits page cap (degraded=true)
    const readLiveUnits = vi.fn(async () => ({
      view: "units" as const,
      units: [swarmUnit(810)],
      n: 20,
      hasMoreBefore: true,
      beforeCursor: "u:1167",
      streamClientMessageIds: [CMID],
      openDispatch: true,
      hasTapeProjection: false,
      tapeProjectionVersion: 0,
      reducerEpoch: "4",
      degraded: false as const,
      resume: { sessionKey: SK, frameSeq: 2826, recordId: "2826", streamKey: STREAM },
      streamGeneration: 0,
    }));
    const readSessionSnapshot = vi.fn(async () => {
      throw new Error("network aborted mid-rebuild");
    });
    const { sock, ws, s } = boot({ readSessionSnapshot, readLiveUnits });
    sock.applyLiveUnits("s1", [swarmUnit(700)], [CMID], { sessionKey: SK, frameSeq: 2500, recordId: "2500", streamKey: STREAM }, 0);
    s._snapshotStream = undefined; // force cursor_reset rebuild path

    pushSnapshot(
      ws,
      openSnapshot({
        frames: [record(1, "early truncated chunk")],
        lastFrameSeq: 2826,
        nextAfterSeq: 1,
        hasMore: true,
        gap: { reason: "cursor_reset" },
      }),
    );
    await flush();
    expect(readLiveUnits).toHaveBeenCalledTimes(1);
    const healedCard = s.messages.find((m) => m.role === "tool" && m.toolName === "SwarmBoard");
    expect(healedCard?._swarmSnapshot?.revision).toBe(810);
    expect(s._liveJournalDegraded).toBe(false);
    expect(s._snapshotStream).toEqual({ streamKey: STREAM, agentId: "main" });
    sock.stop();

    // 2) BLOCKER 2: turn settled while paging -> readLiveUnits legally returns empty openDispatch:false pack;
    //    must NEVER wipe existing SwarmBoard (1 -> 0) or clear _liveJournalDegraded
    const emptySettledUnits = vi.fn(async () => ({
      view: "units" as const,
      units: [],
      n: 20,
      hasMoreBefore: false,
      beforeCursor: null,
      streamClientMessageIds: [],
      openDispatch: false,
      hasTapeProjection: true,
      tapeProjectionVersion: 1,
      reducerEpoch: "4",
      degraded: false as const,
      streamGeneration: 0,
    }));
    const { sock: sock2, ws: ws2, s: s2 } = boot({ readSessionSnapshot, readLiveUnits: emptySettledUnits });
    sock2.applyLiveUnits("s1", [swarmUnit(750)], [CMID], { sessionKey: SK, frameSeq: 2600, recordId: "2600", streamKey: STREAM }, 0);
    s2._snapshotStream = undefined;

    pushSnapshot(
      ws2,
      openSnapshot({
        frames: [],
        lastFrameSeq: 2826,
        nextAfterSeq: 0,
        hasMore: true,
        gap: { reason: "cursor_reset" },
      }),
    );
    await flush();
    expect(emptySettledUnits).toHaveBeenCalledTimes(1);
    const preservedCard = s2.messages.find((m) => m.role === "tool" && m.toolName === "SwarmBoard");
    expect(preservedCard?._swarmSnapshot?.revision).toBe(750);
    expect(s2._liveJournalDegraded).toBe(true);
    sock2.stop();

    // 3) BLOCKER 3: local session has text row only; fetched snapshot page carries a new SwarmBoard
    //    above cursor before next page fails & readLiveUnits is unavailable -> must preserve text AND merge SwarmBoard
    const failingUnits = vi.fn(async () => {
      throw new Error("units unavailable");
    });
    const { sock: sock3, ws: ws3, s: s3 } = boot({ readSessionSnapshot, readLiveUnits: failingUnits });
    ws3.push(textFrame(10, "existing local text"));
    await flush();
    expect(s3.messages.filter((m) => m.toolName === "SwarmBoard")).toHaveLength(0);
    s3._snapshotStream = undefined;

    const swarmRecord = {
      recordId: "20",
      frameSeq: 20,
      payload: {
        type: "outbound.message",
        channel: "webchat",
        peer: { id: "s1", kind: "dm" },
        sessionKey: SK,
        clientMessageId: CMID,
        frameSeq: 20,
        isFinal: false,
        blocks: [{ kind: "swarm_snapshot", blockId: "agy-swarm-7474cf40-t7", snapshot: makeSwarmSnap(20) }],
        ts: 1_700_000_000_020,
      },
    };
    pushSnapshot(
      ws3,
      openSnapshot({
        frames: [swarmRecord],
        lastFrameSeq: 30,
        nextAfterSeq: 20,
        hasMore: true,
        gap: { reason: "cursor_reset" },
      }),
    );
    await flush();
    expect(assistantText(s3.messages)).toContain("existing local text");
    const mergedCards = s3.messages.filter((m) => m.role === "tool" && m.toolName === "SwarmBoard");
    expect(mergedCards).toHaveLength(1);
    expect(mergedCards[0]?._swarmSnapshot?.revision).toBe(20);
    expect(s3._liveJournalDegraded).toBe(true);
    sock3.stop();

    // 4) Cross-version rolling safety: legacy units pack omitting resume.streamKey (carrying old stream seq=900)
    //    must NOT be accepted for a known new stream B; subsequent live frame B:13 must render normally
    const STREAM_B = "dispatch:d1:2";
    const legacyCrossStreamUnits = vi.fn(async () => ({
      view: "units" as const,
      units: [swarmUnit(700)],
      n: 20,
      hasMoreBefore: false,
      beforeCursor: null,
      streamClientMessageIds: [CMID],
      openDispatch: true,
      hasTapeProjection: false,
      tapeProjectionVersion: 0,
      reducerEpoch: "4",
      degraded: false as const,
      resume: { sessionKey: SK, frameSeq: 900, recordId: "900" }, // no streamKey!
      streamGeneration: 1,
    }));
    const { sock: sock4, ws: ws4, s: s4 } = boot({ readSessionSnapshot, readLiveUnits: legacyCrossStreamUnits });
    s4._snapshotStream = { streamKey: STREAM, agentId: "main" };
    s4._lastFrameSeqByKey = { [SK]: 900 };
    pushSnapshot(
      ws4,
      openSnapshot({
        streamKey: STREAM_B,
        frames: [record(12, "stream-B-12")],
        lastFrameSeq: 12,
        nextAfterSeq: 12,
        hasMore: true,
        gap: { reason: "cursor_reset" },
      }),
    );
    await flush();
    expect(legacyCrossStreamUnits).toHaveBeenCalledTimes(1);
    expect(s4._lastFrameSeqByKey?.[SK]).toBe(12);
    expect(s4._snapshotStream).toEqual({ streamKey: STREAM_B, agentId: "main" });
    ws4.push(textFrame(13, " + stream-B-13"));
    await flush();
    expect(assistantText(s4.messages)).toContain("stream-B-13");
    sock4.stop();
  });

  test("P0-1: _liveJournalDegraded auto-clears on live WS frame, non-degraded snapshot, and turn final/tape cutover", async () => {
    vi.useFakeTimers();
    const readSessionSnapshot = vi.fn(async () => { throw new Error("page-2 failed"); });
    const syncSession = vi.fn(async () => false);
    const { sock, ws, s } = boot({ readSessionSnapshot, syncSession });
    s._snapshotStream = { streamKey: STREAM, agentId: "main" };

    // 1) Degraded snapshot sets _liveJournalDegraded = true
    pushSnapshot(
      ws,
      openSnapshot({
        frames: [record(1, "part-1")],
        lastFrameSeq: 10,
        nextAfterSeq: 1,
        hasMore: true,
        gap: { reason: "cursor_reset" },
      }),
    );
    await flush();
    expect(s._liveJournalDegraded).toBe(true);

    // 2) Normal live WS frame automatically clears _liveJournalDegraded
    ws.push(textFrame(2, " + live-2"));
    await flush();
    expect(s._liveJournalDegraded).toBe(false);

    // 3) Re-degrade, then non-degraded snapshot clears _liveJournalDegraded via else branch
    s._liveJournalDegraded = true;
    pushSnapshot(
      ws,
      openSnapshot({
        frames: [record(3, " + snap-3")],
        lastFrameSeq: 3,
        nextAfterSeq: 3,
        hasMore: false,
      }),
    );
    await flush();
    expect(s._liveJournalDegraded).toBe(false);

    // 4) Re-degrade, then isFinal clears _liveJournalDegraded
    s._liveJournalDegraded = true;
    ws.push({
      type: "outbound.message",
      sessionKey: SK,
      channel: "webchat",
      peer,
      clientMessageId: CMID,
      blocks: [{ kind: "text", text: "done" }],
      isFinal: true,
      frameSeq: 4,
      ts: 1_700_000_000_010,
    });
    await flush();
    expect(s._liveJournalDegraded).toBe(false);

    // 5) Authoritative tape applyServerMessages when idle also clears _liveJournalDegraded
    s._liveJournalDegraded = true;
    sock.applyServerMessages(s.id, "main", [
      { id: CMID, role: "user", text: "hi", ts: 1, _seq: 1 },
      { id: "srv-a1", role: "assistant", text: "done", ts: 2, _seq: 2, _clientMessageId: CMID },
    ], true, 2);
    expect(s._liveJournalDegraded).toBe(false);
    sock.stop();
  });

  test("P0-1: hydrateDurableLiveFrameJournal degraded fallback preserves existing local live rows (no resetOwnerIds wipe)", async () => {
    vi.useFakeTimers();
    const { sock, ws, s } = boot({});
    // Local live rows already received over WS for CMID
    ws.push(textFrame(10, "latest local progress"));
    await flush();
    expect(assistantText(s.messages)).toContain("latest local progress");

    // Cold hydrateDurableLiveFrameJournal falls back from view=units to raw frames and aborts on page 2 (degraded=true)
    const fetchUnits = vi.fn(async () => ({
      view: "units" as const,
      degraded: "fallback" as const,
      units: [],
      n: 20,
      hasMoreBefore: false,
      beforeCursor: null,
      streamClientMessageIds: [CMID],
      openDispatch: true,
      hasTapeProjection: false,
      tapeProjectionVersion: 0,
      reducerEpoch: "1",
      resume: null,
      streamGeneration: 1,
    }));
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    let pageCalls = 0;
    const fetchPage = vi.fn(async () => {
      pageCalls += 1;
      if (pageCalls === 1) {
        return {
          frames: [
            {
              recordId: "1",
              streamKey: STREAM,
              source: "gateway" as const,
              clientMessageId: CMID,
              payload: {
                type: "outbound.message",
                sessionKey: SK,
                channel: "webchat",
                peer,
                clientMessageId: CMID,
                blocks: [{ kind: "text", text: "older truncated frame" }],
                isFinal: false,
                frameSeq: 1,
                ts: 1_700_000_000_001,
              },
            },
          ],
          hasMore: true,
          nextCursor: "1",
          streamClientMessageIds: [CMID],
          hasTapeProjection: false,
        };
      }
      throw abortErr;
    });

    await sock.hydrateDurableLiveFrameJournal(s.id, fetchPage, async () => {}, fetchUnits);
    // Local live rows MUST NOT be wiped by degraded raw-frame fallback
    expect(assistantText(s.messages)).toContain("latest local progress");
    expect(s._liveJournalDegraded).toBe(true);
    sock.stop();
  });

  test("P0-1: degraded journal runs bounded silent background retry and cleans up timer on stop()", async () => {
    vi.useFakeTimers();
    const readSessionSnapshot = vi.fn(async () => { throw new Error("page-2 timeout"); });
    const syncSession = vi.fn(async () => false);
    const { sock, ws, s } = boot({ readSessionSnapshot, syncSession });
    s._snapshotStream = { streamKey: STREAM, agentId: "main" };

    pushSnapshot(
      ws,
      openSnapshot({
        frames: [record(1, "p1")],
        lastFrameSeq: 10,
        nextAfterSeq: 1,
        hasMore: true,
        gap: { reason: "cursor_reset" },
      }),
    );
    await flush();
    expect(s._liveJournalDegraded).toBe(true);
    syncSession.mockClear();

    // First backoff tick (5s) triggers silent syncSession
    await vi.advanceTimersByTimeAsync(5_000);
    expect(syncSession).toHaveBeenCalledTimes(1);

    // Stop cancels remaining backoff timers so no further syncSession fires
    sock.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(syncSession).toHaveBeenCalledTimes(1);
  });

  test("OCV5-867: missing_base delta swarm_snapshot self-heals via readLiveUnits and accepts subsequent deltas", async () => {
    const blockId = "agy-swarm-86700001-t1";
    const fullBaseSnap = {
      swarmId: "86700001-1111-1111-1111-111111111111",
      title: "AI 辅助科研蜂群",
      phase: "running" as const,
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_005_000,
      revision: 5,
      members: [
        { name: "coordinator", role: "coordinator" as const, model: "gemini-3.1-pro", status: "working" as const },
        { name: "worker-1", role: "worker" as const, model: "gemini-3.1-pro", status: "working" as const },
      ],
      channels: [{ name: "main", memberCount: 2, postCount: 2 }],
      posts: [
        { seq: 1, agent: "coordinator", channel: "main", text: "立项", mentions: ["worker-1"] },
        { seq: 2, agent: "worker-1", channel: "main", text: "初稿完成", mentions: ["coordinator"] },
      ],
      totalPosts: 2,
      postsMode: "full" as const,
    };
    const readLiveUnits = vi.fn(async () => ({
      view: "units" as const,
      units: [
        {
          id: `tool:5:${blockId}`,
          kind: "tool" as const,
          seqFirst: 1,
          seqLast: 5,
          recordIdFirst: "1",
          recordIdLast: "5",
          open: true,
          clientMessageId: CMID,
          blockId,
          toolName: "SwarmBoard",
          inputJson: { swarmId: fullBaseSnap.swarmId, title: fullBaseSnap.title, phase: "running", snapshot: fullBaseSnap },
        },
      ],
      n: 1,
      hasMoreBefore: false,
      beforeCursor: null,
      streamClientMessageIds: [CMID],
      openDispatch: true,
      hasTapeProjection: false,
      tapeProjectionVersion: 0,
      reducerEpoch: "4",
      degraded: false as const,
      resume: { sessionKey: SK, frameSeq: 5, recordId: "5", streamKey: STREAM },
      streamGeneration: 1,
    }));
    const syncSession = vi.fn(async () => true);
    const { sock, ws, s } = boot({ readLiveUnits, syncSession });
    s._sendingInFlight = true;
    s._activeClientMessageId = CMID;
    s.messages.push({ id: CMID, role: "user", text: "启动蜂群", ts: 1_700_000_000_000, _source: "server" });

    // Delta arrives when local SwarmBoard card is absent -> missing_base -> self-heals via readLiveUnits
    ws.push({
      type: "outbound.message",
      sessionKey: SK,
      channel: "webchat",
      peer,
      clientMessageId: CMID,
      frameSeq: 6,
      isFinal: false,
      ts: 1_700_000_006_000,
      blocks: [
        {
          kind: "swarm_snapshot",
          blockId,
          snapshot: {
            ...fullBaseSnap,
            revision: 6,
            updatedAt: 1_700_000_006_000,
            postsMode: "delta" as const,
            deltaBaseSeq: 2,
            posts: [{ seq: 3, agent: "coordinator", channel: "main", text: "进入评审", mentions: [] }],
            totalPosts: 3,
          },
        },
      ],
    });
    await flush();

    expect(readLiveUnits).toHaveBeenCalledTimes(1);
    expect(syncSession).not.toHaveBeenCalled();
    const userIdx = s.messages.findIndex((m) => m.id === CMID);
    const swarmIdx = s.messages.findIndex((m) => m.role === "tool" && m.toolName === "SwarmBoard");
    expect(swarmIdx).toBeGreaterThan(userIdx);
    expect(s.messages[swarmIdx]?._swarmSnapshot?.revision).toBe(5);
    expect(s.messages[swarmIdx]?._swarmSnapshot?.posts.map((p) => p.seq)).toEqual([1, 2]);
    expect(s._swarmSyncStale).toBe(false);

    // Subsequent delta merges cleanly onto the restored base without re-triggering readLiveUnits
    ws.push({
      type: "outbound.message",
      sessionKey: SK,
      channel: "webchat",
      peer,
      clientMessageId: CMID,
      frameSeq: 7,
      isFinal: false,
      ts: 1_700_000_007_000,
      blocks: [
        {
          kind: "swarm_snapshot",
          blockId,
          snapshot: {
            ...fullBaseSnap,
            revision: 7,
            updatedAt: 1_700_000_007_000,
            postsMode: "delta" as const,
            deltaBaseSeq: 2,
            posts: [{ seq: 3, agent: "coordinator", channel: "main", text: "进入评审", mentions: [] }],
            totalPosts: 3,
          },
        },
      ],
    });
    await flush();

    expect(readLiveUnits).toHaveBeenCalledTimes(1);
    expect(s.messages[swarmIdx]?._swarmSnapshot?.revision).toBe(7);
    expect(s.messages[swarmIdx]?._swarmSnapshot?.posts.map((p) => p.seq)).toEqual([1, 2, 3]);
    expect(s._swarmSyncStale).toBe(false);
    sock.stop();

    // Fallback: when openDispatch is false (swarm already finished), missing_base falls back to syncSession
    const closedUnits = vi.fn(async () => ({
      view: "units" as const,
      units: [],
      n: 0,
      hasMoreBefore: false,
      beforeCursor: null,
      streamClientMessageIds: [],
      openDispatch: false,
      hasTapeProjection: true,
      tapeProjectionVersion: 1,
      reducerEpoch: "4",
      degraded: false as const,
    }));
    const syncFallback = vi.fn(async () => true);
    const { sock: sock2, ws: ws2, s: s2 } = boot({ readLiveUnits: closedUnits, syncSession: syncFallback });
    s2._sendingInFlight = true;
    s2._activeClientMessageId = CMID;
    ws2.push({
      type: "outbound.message",
      sessionKey: SK,
      channel: "webchat",
      peer,
      clientMessageId: CMID,
      frameSeq: 10,
      isFinal: false,
      ts: 1_700_000_010_000,
      blocks: [
        {
          kind: "swarm_snapshot",
          blockId,
          snapshot: {
            ...fullBaseSnap,
            revision: 8,
            postsMode: "delta" as const,
            deltaBaseSeq: 2,
            posts: [{ seq: 3, agent: "coordinator", channel: "main", text: "收口", mentions: [] }],
            totalPosts: 3,
          },
        },
      ],
    });
    await flush();
    expect(closedUnits).toHaveBeenCalledTimes(1);
    expect(syncFallback).toHaveBeenCalledTimes(1);
    sock2.stop();
  });
});
