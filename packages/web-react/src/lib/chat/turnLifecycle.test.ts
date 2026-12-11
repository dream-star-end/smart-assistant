import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSocket } from "./socket";
import { createSession } from "./model";
import { detectClientDeviceClass } from "./socket/outboundSendAndRetry";
import {
  canEmitTerminalErrorCard,
  deriveTurnLifecyclePhase,
  IDLE_TURN_PHASE,
  isTurnPhaseActive,
  isTurnPhaseInFlight,
  selectTurnActivitySnapshot,
  transitionTurnPhase,
} from "./turnLifecycle";

describe("TurnLifecyclePhase state machine (OCV5-1150)", () => {
  it("transitions cleanly through queued -> awaiting_admission -> admitted -> streaming -> terminal", () => {
    let phase = IDLE_TURN_PHASE;
    expect(isTurnPhaseActive(phase)).toBe(false);

    phase = transitionTurnPhase(phase, {
      type: "enqueue",
      clientMessageId: "u-1",
      enqueuedAt: 1000,
    });
    expect(phase).toEqual({ kind: "queued", clientMessageId: "u-1", enqueuedAt: 1000 });
    expect(isTurnPhaseActive(phase)).toBe(true);
    expect(isTurnPhaseInFlight(phase)).toBe(false);

    // OCV5-1157 awaiting_admission watchdog substate
    phase = transitionTurnPhase(phase, {
      type: "await_admission",
      clientMessageId: "u-1",
      enqueuedAt: 1000,
    });
    expect(phase).toEqual({
      kind: "queued",
      clientMessageId: "u-1",
      enqueuedAt: 1000,
      awaitingAdmission: true,
    });
    expect(isTurnPhaseInFlight(phase)).toBe(true);

    phase = transitionTurnPhase(phase, {
      type: "admit",
      clientMessageId: "u-1",
      startedAt: 1200,
    });
    expect(phase).toEqual({ kind: "admitted", clientMessageId: "u-1", startedAt: 1200 });

    phase = transitionTurnPhase(phase, {
      type: "frame",
      clientMessageId: "u-1",
      now: 1500,
      hasPlated: false,
    });
    expect(phase).toEqual({
      kind: "streaming",
      clientMessageId: "u-1",
      startedAt: 1200,
      lastFrameAt: 1500,
      hasPlated: false,
    });

    phase = transitionTurnPhase(phase, {
      type: "frame",
      clientMessageId: "u-1",
      now: 1800,
      hasPlated: true,
    });
    expect(phase).toEqual({
      kind: "streaming",
      clientMessageId: "u-1",
      startedAt: 1200,
      lastFrameAt: 1800,
      hasPlated: true,
    });

    phase = transitionTurnPhase(phase, {
      type: "finish",
      clientMessageId: "u-1",
      outcome: "completed",
      settledAt: 2200,
    });
    expect(phase).toEqual({
      kind: "terminal",
      clientMessageId: "u-1",
      outcome: "completed",
      settledAt: 2200,
    });
    expect(isTurnPhaseActive(phase)).toBe(false);
    expect(isTurnPhaseInFlight(phase)).toBe(false);
  });

  it("prevents dual failure cards across recovering grace window and late errors (OCV5-696/OCV5-688)", () => {
    const candidateError = {
      rootCmid: "u-2",
      code: "upstream_502",
      outcome: "failed" as const,
      path: "decision_timeout" as const,
      presentation: "red" as const,
    };
    let phase = transitionTurnPhase(IDLE_TURN_PHASE, {
      type: "admit",
      clientMessageId: "u-2",
      startedAt: 1000,
    });
    phase = transitionTurnPhase(phase, {
      type: "defer_recovery",
      clientMessageId: "u-2",
      graceDeadlineAt: 21000,
      now: 1500,
      candidateError,
    });
    expect(phase.kind).toBe("recovering");
    expect(isTurnPhaseInFlight(phase)).toBe(true);

    // Adopted before grace deadline -> back to admitted, candidateError dropped
    const adopted = transitionTurnPhase(phase, {
      type: "recovery_adopted",
      clientMessageId: "u-2-retry",
      startedAt: 2000,
    });
    expect(adopted).toEqual({ kind: "admitted", clientMessageId: "u-2-retry", startedAt: 2000 });

    // Or new streaming frame arrives during recovery -> immediately back to streaming
    const resumed = transitionTurnPhase(phase, {
      type: "frame",
      clientMessageId: "u-2",
      now: 2500,
      hasPlated: true,
    });
    expect(resumed).toEqual({
      kind: "streaming",
      clientMessageId: "u-2",
      startedAt: 1000,
      lastFrameAt: 2500,
      hasPlated: true,
    });

    // Declined / timeout -> atomic transition to terminal(error); subsequent error is idempotent
    const settled = transitionTurnPhase(phase, {
      type: "recovery_settled_error",
      clientMessageId: "u-2",
      settledAt: 22000,
    });
    expect(settled).toEqual({
      kind: "terminal",
      clientMessageId: "u-2",
      outcome: "error",
      settledAt: 22000,
      error: candidateError,
    });
    expect(canEmitTerminalErrorCard(settled, "u-2")).toBe(false);
    const secondError = transitionTurnPhase(settled, {
      type: "finish",
      clientMessageId: "u-2",
      outcome: "error",
      settledAt: 23000,
    });
    expect(secondError).toBe(settled);
  });

  it("selectTurnActivitySnapshot converges immediately when phase reaches terminal", () => {
    const sess = createSession({ id: "s-snap", agentId: "main" });
    sess._sendingInFlight = true;
    sess._activeClientMessageId = "u-snap";
    sess._turnStartedAt = 1000;
    sess._lastFrameAt = 2500;
    sess._turnStatus = "compacting";
    sess._turnProgressHint = "正在读取文件";
    sess._turnPhase = {
      kind: "streaming",
      clientMessageId: "u-snap",
      startedAt: 1000,
      lastFrameAt: 2500,
      hasPlated: true,
    };

    const liveSnap = selectTurnActivitySnapshot(sess);
    expect(liveSnap.active).toBe(true);
    expect(liveSnap.running).toBe(true);
    expect(liveSnap.terminal).toBe(false);
    expect(liveSnap.turnStatus).toBe("compacting");
    expect(liveSnap.progressHint).toBe("正在读取文件");

    // Atomic convergence on terminal even before legacy fields finish clearing
    sess._turnPhase = {
      kind: "terminal",
      clientMessageId: "u-snap",
      outcome: "completed",
      settledAt: 3100,
    };
    const termSnap = selectTurnActivitySnapshot(sess);
    expect(termSnap.active).toBe(false);
    expect(termSnap.running).toBe(false);
    expect(termSnap.terminal).toBe(true);
    expect(termSnap.settledAt).toBe(3100);
    expect(termSnap.turnStatus).toBeNull();
    expect(termSnap.recoveryStatus).toBeNull();
    expect(termSnap.progressHint).toBeUndefined();
    expect(deriveTurnLifecyclePhase(sess)).toEqual(sess._turnPhase);
  });
});

describe("ChatSocket slice shallow-copy immutable snapshots & Object.freeze in DEV/test", () => {
  it("clones only the changed message and shallow-copies messages while preserving unchanged refs", async () => {
    const sock = new ChatSocket({
      getToken: () => "tok",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
    });
    const s1 = sock.ensureSession("s1", "main");
    sock.ensureSession("s2", "main");
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "hello" });
    sock.scheduleNotify({ immediate: true });

    const snap1 = sock.getSnapshot();
    const s1Before = snap1.sessions.get("s1")!;
    const s2Before = snap1.sessions.get("s2")!;
    const userMsgBefore = s1Before.messages[0]!;
    expect(Object.isFrozen(s1Before.messages)).toBe(true);
    expect(() => {
      (s1Before.messages as unknown[]).push({ id: "illegal" });
    }).toThrow(TypeError);

    // Stream two text deltas into s1
    sock.beginTurn(s1, userMsgBefore.id, "main");
    sock.dispatch({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      channel: "webchat",
      sessionKey: "s1",
      clientMessageId: userMsgBefore.id,
      frameSeq: 1,
      blocks: [{ kind: "text", text: "Hello", messageId: "asst-1" }],
      isFinal: false,
      ts: Date.now(),
    });
    sock.scheduleNotify({ immediate: true });

    const snap2 = sock.getSnapshot();
    const s1Mid = snap2.sessions.get("s1")!;
    const s2Mid = snap2.sessions.get("s2")!;
    expect(s1Mid).not.toBe(s1Before);
    expect(s2Mid).toBe(s2Before); // untouched session reference identical!
    expect(s1Mid.messages).not.toBe(s1Before.messages);
    expect(s1Mid.messages[0]).toBe(userMsgBefore); // untouched user message reference identical!
    const asstMid = s1Mid.messages[1]!;
    expect(asstMid.text).toBe("Hello");
    expect(Object.isFrozen(s1Mid.messages)).toBe(true);

    sock.dispatch({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      channel: "webchat",
      sessionKey: "s1",
      clientMessageId: userMsgBefore.id,
      frameSeq: 2,
      blocks: [{ kind: "text", text: " world", messageId: "asst-1" }],
      isFinal: false,
      ts: Date.now(),
    });
    sock.scheduleNotify({ immediate: true });

    const snap3 = sock.getSnapshot();
    const s1After = snap3.sessions.get("s1")!;
    expect(s1After.messages).not.toBe(s1Mid.messages);
    expect(s1After.messages[0]).toBe(userMsgBefore); // still identical!
    expect(s1After.messages[1]).not.toBe(asstMid); // changed assistant message cloned!
    expect(s1After.messages[1]!.text).toBe("Hello world");
    expect(asstMid.text).toBe("Hello"); // previous snapshot was NOT mutated!
    expect(Object.isFrozen(s1After.messages)).toBe(true);
  });

  it("pre-admission outbound.error settles awaitingAdmission _turnPhase so session is no longer busy", async () => {
    const sock = new ChatSocket({
      getToken: () => "tok",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
    });
    const s = sock.ensureSession("s-preadmit", "main");
    await sock.sendMessage({ sessId: "s-preadmit", agentId: "main", text: "retry me" });
    const cmid = s.messages[0]!.id;
    s._turnPhase = { kind: "queued", clientMessageId: cmid, enqueuedAt: Date.now(), awaitingAdmission: true };
    expect(sock.isSessionBusy("s-preadmit")).toBe(true);

    sock.dispatch({
      type: "outbound.error",
      peer: { id: "s-preadmit", kind: "dm" },
      channel: "webchat",
      sessionKey: "s-preadmit",
      clientMessageId: cmid,
      code: "model_config_changed_retry_turn",
      message: "model configuration changed",
      isFinal: false,
      ts: Date.now(),
    });
    expect(s._turnPhase?.kind).toBe("terminal");
    expect(sock.isSessionBusy("s-preadmit")).toBe(false);
  });
});

describe("detectClientDeviceClass & chat.send clientDeviceClass wiring (OCV5-1154)", () => {
  const originalMatchMedia = typeof window !== "undefined" ? window.matchMedia : undefined;

  afterEach(() => {
    if (typeof window !== "undefined") {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  function stubMatchMedia(matcher: (query: string) => boolean) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: matcher(query),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  }

  it("classifies <640px mobile, <1024px tablet, else desktop, and omits when matchMedia absent", () => {
    stubMatchMedia((q) => q.includes("639"));
    expect(detectClientDeviceClass()).toBe("mobile");

    stubMatchMedia((q) => q.includes("1023"));
    expect(detectClientDeviceClass()).toBe("tablet");

    stubMatchMedia(() => false);
    expect(detectClientDeviceClass()).toBe("desktop");

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    expect(detectClientDeviceClass()).toBeUndefined();
  });

  it("attaches clientDeviceClass onto inbound.message payload and omits when unavailable", async () => {
    stubMatchMedia((q) => q.includes("639"));
    const sock = new ChatSocket({
      getToken: () => "tok",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
    });
    await sock.sendMessage({ sessId: "s-dev", agentId: "main", text: "hi mobile" });
    const mobilePayload = sock.offlineQueue[0]!.payload as unknown as {
      clientDeviceClass?: string;
    };
    expect(mobilePayload.clientDeviceClass).toBe("mobile");

    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    await sock.sendMessage({ sessId: "s-dev2", agentId: "main", text: "hi no-mm" });
    const noMmPayload = sock.offlineQueue[1]!.payload as unknown as Record<string, unknown>;
    expect("clientDeviceClass" in noMmPayload).toBe(false);
  });

  it("captures turn-start clientDeviceClass on user row, inbound.hello, retry, and _firstTextPaintProbe across viewport resize", async () => {
    stubMatchMedia((q) => q.includes("1023"));
    const sock = new ChatSocket({
      getToken: () => "tok",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
    });
    const sent: string[] = [];
    sock.ws = {
      readyState: 1,
      send: (data: string) => {
        sent.push(data);
      },
      close: () => {},
    } as unknown as WebSocket;
    sock.relayReady = true;
    await sock.sendMessage({ sessId: "s-resize", agentId: "main", text: "narrow desktop turn" });

    const sess = sock.sessions.get("s-resize")!;
    const userMsg = sess.messages.find((m) => m.role === "user")!;
    expect(userMsg._clientDeviceClass).toBe("tablet");
    const sentInbound = sent.map((raw) => JSON.parse(raw)).find((f) => f.type === "inbound.message");
    expect(sentInbound?.clientDeviceClass).toBe("tablet");

    // Simulate window widen to desktop BEFORE outbound first text frame arrives.
    stubMatchMedia(() => false);
    expect(detectClientDeviceClass()).toBe("desktop");
    const { composeHelloFramePayload } = await import("@openclaude/client-core/chat/socket/snapshotSync");
    const sentHello = JSON.parse(composeHelloFramePayload(sock, false).data) as {
      type: string;
      clientDeviceClass?: string;
    };
    expect(sentHello.type).toBe("inbound.hello");
    expect(sentHello.clientDeviceClass).toBe("desktop");

    // First text frame for the in-flight tablet turn still carries turn-start deviceClass="tablet".
    sess._activeClientMessageId = userMsg.id;
    const { prepareFirstTextPaint } = await import("./socket/pureHelpers");
    const probe = prepareFirstTextPaint(sock.sessions, sock.firstTextPaintTraceIds, {
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:s-resize",
      channel: "webchat",
      peer: { id: "s-resize", kind: "dm" },
      traceId: "a".repeat(32),
      clientMessageId: userMsg.id,
      blocks: [{ kind: "text", text: "first text" }],
      isFinal: false,
    });
    expect(probe?.deviceClass).toBe("tablet");

    // Retry under widened desktop viewport refreshes clientDeviceClass to "desktop".
    sock.offlineQueue.length = 0;
    sock.dispatchSlots.delete("s-resize");
    sess._sendingInFlight = false;
    userMsg.status = "error";
    await sock.retryMessage({ sessId: "s-resize", msgId: userMsg.id, agentId: "main" });
    const retryInbound = sent
      .map((raw) => JSON.parse(raw))
      .filter((f) => f.type === "inbound.message")
      .at(-1);
    expect(retryInbound?.clientDeviceClass).toBe("desktop");
    expect(userMsg._clientDeviceClass).toBe("desktop");
  });
});
