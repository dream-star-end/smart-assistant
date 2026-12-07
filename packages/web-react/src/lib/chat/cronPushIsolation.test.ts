import { afterEach, describe, expect, test, vi } from "vitest";
import { buildTimelineRenderPipeline } from "../../components/chat/messageRenderer/processCoalesce";
import { coalesceTeam } from "../../components/chat/messageRenderer/teamCoalesce";
import { isProcessMessage } from "../../components/chat/ProcessDisclosure";
import { turnFinalAssistantFlags } from "./turnSegment";
import type { OutboundMessageWire } from "./frames";
import { addMessage, createSession, type ChatMessage } from "./model";
import { repairPostFinalProcessOrder, returnStrayRowsToOwnerTurn } from "./order";
import { MODEL_THINKING_WORKING_DETAIL } from "./pure";
import { applyOutboundMessage, resetFrameSeqCursor, type FrameEffects } from "./reducer";
import { isLive } from "./render";
import { ChatSocket, type ChatSocketDeps } from "./socket";

function makeSession(id = "s1", agentId = "main") {
  return createSession({ id, agentId });
}

function msgFrame(over: Partial<OutboundMessageWire> = {}): OutboundMessageWire {
  return {
    type: "outbound.message",
    sessionKey: "agent:main:webchat:dm:s1",
    channel: "webchat",
    peer: { id: "s1", kind: "dm" },
    blocks: [],
    isFinal: false,
    ts: Date.now(),
    ...over,
  };
}

class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    FakeWS.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = FakeWS.OPEN;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready" }) });
  }
}

function makeSocket(over: Partial<ChatSocketDeps> = {}) {
  return new ChatSocket({
    getToken: () => "test-token",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: "main",
    ...over,
  });
}

afterEach(() => {
  FakeWS.instances = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OCV5-1012: cron sideband push isolation & idempotent replay", () => {
  test("cron isFinal push during active streaming + running tool/plan/agent-group does not interrupt main turn, and main turn finishes cleanly afterwards", () => {
    const s = makeSession();
    const turnId = "cm-active-1";
    addMessage(s, "user", "帮我排查线上问题", { id: turnId, status: "sent", ts: 1000 });
    s._sendingInFlight = true;
    s._activeClientMessageId = turnId;
    s._turnStartedAt = 1000;
    s._lastFrameAt = 1100;
    const retryingStatus = { kind: "retrying" as const, attempt: 1, max: 3, retryAt: 2000 };
    s._turnStatus = retryingStatus;
    s._turnProgressHint = MODEL_THINKING_WORKING_DETAIL;
    s._pendingCostCredits = "42";

    const onFinal = vi.fn();
    const onLiveFrame = vi.fn();
    const forceSync = vi.fn();
    const effects: FrameEffects = { onFinal, onLiveFrame, forceSync };

    // Main turn starts: thinking -> tool -> agent-group -> plan -> streaming assistant text
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        clientMessageId: turnId,
        blocks: [{ kind: "thinking", text: "先查日志", messageId: "srv-think-1" }],
      }),
      effects,
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        clientMessageId: turnId,
        blocks: [
          { kind: "tool_use", blockId: "tool-1", toolName: "Bash", inputPreview: "ls", partial: false },
          {
            kind: "tool_use",
            blockId: "ag-1",
            toolName: "Agent",
            inputJson: { description: "检查日志" },
            partial: false,
          },
          {
            kind: "plan",
            explanation: "排查步骤",
            steps: [{ step: "检查日志", status: "in_progress" }],
            partial: true,
          } as unknown as OutboundMessageWire["blocks"][number],
        ],
      }),
      effects,
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        clientMessageId: turnId,
        blocks: [{ kind: "text", text: "正在查看结果，", messageId: "srv-asst-1" }],
      }),
      effects,
    );

    // Re-arm hints right before cron push to prove cron does not clear them
    s._turnStatus = retryingStatus;
    s._turnProgressHint = MODEL_THINKING_WORKING_DETAIL;
    const streamingPtrBefore = s._streamingAssistant;
    const lastFrameAtBefore = s._lastFrameAt;
    onLiveFrame.mockClear();

    // Sideband cron push arrives mid-turn with isFinal: true and NO clientMessageId
    const cronFrame = msgFrame({
      frameSeq: 4,
      isFinal: true,
      cronJob: { id: "daily-check", heartbeat: false, label: "每日巡检" },
      blocks: [
        {
          kind: "text",
          text: "🪞 每日巡检\n\n一切正常",
          messageId: "cron:deliv-001",
        },
      ],
    });
    applyOutboundMessage(s, cronFrame, effects);

    // Active turn lifecycle completely untouched
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(turnId);
    expect(s._turnStartedAt).toBe(1000);
    expect(s._lastFrameAt).toBe(lastFrameAtBefore);
    expect(s._turnStatus).toEqual(retryingStatus);
    expect(s._turnProgressHint).toBe(MODEL_THINKING_WORKING_DETAIL);
    expect(s._pendingCostCredits).toBe("42");
    expect(s._replyingToMsgId).toBe(turnId);
    expect(s._streamingAssistant).toBe(streamingPtrBefore);
    expect(s._streamingAssistant?.text).toBe("正在查看结果，");
    expect(onLiveFrame).not.toHaveBeenCalled();
    expect(forceSync).not.toHaveBeenCalled();
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onFinal).toHaveBeenCalledWith(s, cronFrame, true, undefined);

    // Running tool, agent-group, and plan were NOT prematurely finalized
    const toolRow = s.messages.find((m) => m.role === "tool" && m.blockId === "tool-1")!;
    const agRow = s.messages.find((m) => m.role === "agent-group" && m.blockId === "ag-1")!;
    const planRow = s.messages.find((m) => m.role === "plan")!;
    expect(toolRow._completed).toBe(false);
    expect(agRow._completed).toBeFalsy();
    expect(planRow._partial).toBe(true);

    // Cron push created as standalone row without _turnOwnerId
    const cronRow = s.messages.find((m) => m.id === "cron:deliv-001")!;
    expect(cronRow).toBeDefined();
    expect(cronRow.role).toBe("assistant");
    expect(cronRow.cronPush).toBe(true);
    expect(cronRow.cronLabel).toBe("每日巡检");
    expect(cronRow.completedAt).toBeTypeOf("number");
    expect(cronRow._turnOwnerId).toBeUndefined();
    expect(cronRow.usage?.costCredits).toBeUndefined();

    // Main turn continues streaming and finishes normally
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 5,
        clientMessageId: turnId,
        blocks: [{ kind: "text", text: "已经定位到根因。", messageId: "srv-asst-1" }],
      }),
      effects,
    );
    expect(s._streamingAssistant?.text).toBe("正在查看结果，已经定位到根因。");

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 6,
        clientMessageId: turnId,
        isFinal: true,
        blocks: [],
        meta: { stopReason: "end_turn" },
      }),
      effects,
    );

    expect(s._sendingInFlight).toBe(false);
    expect(s._activeClientMessageId).toBeUndefined();
    expect(s._streamingAssistant).toBeNull();
    expect(toolRow._completed).toBe(true);
    expect(agRow._completed).toBe(true);
    expect(planRow._partial).toBe(false);
    expect(s._pendingCostCredits).toBe("0");
    // Credits flushed onto main assistant row, NOT cron row
    const mainAsst = s.messages.find((m) => m.id === "srv-asst-1")!;
    expect(mainAsst.usage?.costCredits).toBe("42");
    expect(cronRow.usage?.costCredits).toBeUndefined();
    expect(onFinal).toHaveBeenCalledTimes(2);
    expect(onFinal).toHaveBeenLastCalledWith(s, expect.objectContaining({ isFinal: true }), false, turnId);
  });

  test("cron push without messageId preserves active _streamingAssistant and _streamingThinking", () => {
    const s = makeSession();
    const turnId = "cm-stream-no-mid";
    addMessage(s, "user", "继续写", { id: turnId, status: "sent" });
    s._sendingInFlight = true;
    s._activeClientMessageId = turnId;

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        clientMessageId: turnId,
        blocks: [{ kind: "text", text: "主回合正文第一段", messageId: "srv-main-1" }],
      }),
    );
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        clientMessageId: turnId,
        blocks: [{ kind: "thinking", text: "主回合思考中", messageId: "srv-think-2" }],
      }),
    );
    const asstBefore = s._streamingAssistant;
    const thinkBefore = s._streamingThinking;
    expect(asstBefore).not.toBeNull();
    expect(thinkBefore).not.toBeNull();

    // Legacy cron frame without messageId
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 3,
        isFinal: true,
        cronJob: { id: "remind-1", heartbeat: false, label: "喝水提醒" },
        blocks: [{ kind: "text", text: "⏰ 喝水提醒\n\n记得喝水" }],
      }),
    );

    expect(s._streamingAssistant).toBe(asstBefore);
    expect(s._streamingThinking).toBe(thinkBefore);
    expect(asstBefore?.text).toBe("主回合正文第一段");
    expect(thinkBefore?.text).toBe("主回合思考中");

    const cronRows = s.messages.filter((m) => m.cronPush);
    expect(cronRows).toHaveLength(1);
    expect(cronRows[0]!.text).toBe("⏰ 喝水提醒\n\n记得喝水");
    expect(cronRows[0]!._turnOwnerId).toBeUndefined();
  });

  test("legacy cron frame with mismatched clientMessageId neither triggers forceSync nor drops push", () => {
    const s = makeSession();
    s._sendingInFlight = true;
    s._activeClientMessageId = "cm-active";
    const forceSync = vi.fn();

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 2,
        clientMessageId: "cm-stale-other",
        isFinal: true,
        cronJob: { id: "j1", heartbeat: false, label: "状态通知" },
        blocks: [{ kind: "text", text: "通知内容", messageId: "cron:deliv-legacy-cmid" }],
      }),
      { forceSync },
    );

    expect(forceSync).not.toHaveBeenCalled();
    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe("cm-active");
    const row = s.messages.find((m) => m.id === "cron:deliv-legacy-cmid");
    expect(row?.text).toBe("通知内容");
    expect(row?.cronPush).toBe(true);
    expect(row?._turnOwnerId).toBeUndefined();
  });

  test("idempotent deduplication across same messageId, missing frameSeq, cursor reset, and legacy frameSeq", () => {
    const s = makeSession();

    // 1) Initial delivery with deterministic messageId + frameSeq
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 10,
        isFinal: true,
        cronJob: { id: "job-1", heartbeat: false, label: "早报" },
        blocks: [{ kind: "text", text: "早报正文", messageId: "cron:deliv-dup-1" }],
      }),
    );
    // 2) Duplicate via broadcast path (no frameSeq)
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: undefined,
        isFinal: true,
        cronJob: { id: "job-1", heartbeat: false, label: "早报" },
        blocks: [{ kind: "text", text: "早报正文", messageId: "cron:deliv-dup-1" }],
      }),
    );
    // 3) Duplicate after cursor reset with a new frameSeq
    resetFrameSeqCursor(s, { sessionKey: "agent:main:webchat:dm:s1" });
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 11,
        isFinal: true,
        cronJob: { id: "job-1", heartbeat: false, label: "早报" },
        blocks: [{ kind: "text", text: "早报正文", messageId: "cron:deliv-dup-1" }],
      }),
    );

    const matchingById = s.messages.filter((m) => m.id === "cron:deliv-dup-1");
    expect(matchingById).toHaveLength(1);
    expect(matchingById[0]!.text).toBe("早报正文");
    expect(matchingById[0]!._appliedFrameSeqs?.[10]).toBe(true);
    expect(matchingById[0]!._appliedFrameSeqs?.[11]).toBe(true);

    // 4) Legacy cron push without messageId: deduplicated by frameSeq even after cursor reset
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 20,
        isFinal: true,
        cronJob: { id: "job-legacy", heartbeat: false, label: "旧推送" },
        blocks: [{ kind: "text", text: "旧推送内容" }],
      }),
    );
    // Same frameSeq dropped by acceptFrameSeq
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 20,
        isFinal: true,
        cronJob: { id: "job-legacy", heartbeat: false, label: "旧推送" },
        blocks: [{ kind: "text", text: "旧推送内容" }],
      }),
    );
    // Same frameSeq after cursor reset dropped by per-row frameSeqAlreadyApplied
    resetFrameSeqCursor(s, { sessionKey: "agent:main:webchat:dm:s1" });
    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 20,
        isFinal: true,
        cronJob: { id: "job-legacy", heartbeat: false, label: "旧推送" },
        blocks: [{ kind: "text", text: "旧推送内容" }],
      }),
    );

    const legacyRows = s.messages.filter((m) => m.text === "旧推送内容");
    expect(legacyRows).toHaveLength(1);
  });

  test("heartbeat cron frame stays isolated and does not set cronPush", () => {
    const s = makeSession();
    s._sendingInFlight = true;
    s._activeClientMessageId = "cm-hb";

    applyOutboundMessage(
      s,
      msgFrame({
        frameSeq: 1,
        isFinal: true,
        cronJob: { id: "heartbeat", heartbeat: true, label: "心跳" },
        blocks: [{ kind: "text", text: "💓 心跳", messageId: "cron:hb-1" }],
      }),
    );

    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe("cm-hb");
    const row = s.messages.find((m) => m.id === "cron:hb-1")!;
    expect(row.cronPush).toBeUndefined();
    expect(row._turnOwnerId).toBeUndefined();
  });

  test("ChatSocket handleFinalFrameEffect preserves transientNotice and reconnectInFlightSet during active turn, clears when idle, never triggers syncSession", async () => {
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
    const persistSession = vi.fn();
    const syncSession = vi.fn();
    const sock = makeSocket({ persistSession, syncSession });
    sock.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.open();
    sock.ensureSession("s1", "main");

    // Active turn with transient notice and reconnect tracking
    await sock.sendMessage({ sessId: "s1", agentId: "main", text: "长任务" });
    const s = sock.sessions.get("s1")!;
    expect(s._sendingInFlight).toBe(true);
    const activeId = s._activeClientMessageId!;

    const internals = sock as unknown as {
      transientNotices: Map<string, { text: string; ts: number }>;
      reconnectInFlightSet: Set<string> | null;
    };
    internals.transientNotices.set("s1", { text: "重连中，正在同步进度…", ts: Date.now() });
    internals.reconnectInFlightSet = new Set(["s1"]);
    persistSession.mockClear();

    ws.onmessage?.({
      data: JSON.stringify(
        msgFrame({
          frameSeq: 1,
          isFinal: true,
          cronJob: { id: "daily", heartbeat: false, label: "日报" },
          blocks: [{ kind: "text", text: "日报已生成", messageId: "cron:sock-1" }],
        }),
      ),
    });

    expect(s._sendingInFlight).toBe(true);
    expect(s._activeClientMessageId).toBe(activeId);
    expect(internals.transientNotices.has("s1")).toBe(true);
    expect(internals.reconnectInFlightSet?.has("s1")).toBe(true);
    expect(persistSession).toHaveBeenCalledWith("s1");
    expect(syncSession).not.toHaveBeenCalled();

    // Finish active turn so session becomes idle
    ws.onmessage?.({
      data: JSON.stringify(
        msgFrame({
          frameSeq: 2,
          clientMessageId: activeId,
          blocks: [{ kind: "text", text: "长任务完成", messageId: "srv-final-1" }],
        }),
      ),
    });
    ws.onmessage?.({
      data: JSON.stringify(
        msgFrame({
          frameSeq: 3,
          clientMessageId: activeId,
          isFinal: true,
          blocks: [],
          meta: { stopReason: "end_turn" },
        }),
      ),
    });
    expect(s._sendingInFlight).toBe(false);
    syncSession.mockClear();
    persistSession.mockClear();

    // Idle state cron push (even when arriving in the same ms as the preceding turn's isFinal):
    // clears transientNotice & reconnectInFlightSet, persists, still no syncSession
    const sameMsTs = s._trackerResetServerTs ?? Date.now();
    internals.transientNotices.set("s1", { text: "旧提示", ts: Date.now() });
    internals.reconnectInFlightSet = new Set(["s1"]);
    ws.onmessage?.({
      data: JSON.stringify(
        msgFrame({
          frameSeq: 4,
          ts: sameMsTs,
          isFinal: true,
          cronJob: { id: "daily-2", heartbeat: false, label: "晚报" },
          blocks: [{ kind: "text", text: "晚报已生成", messageId: "cron:sock-2" }],
        }),
      ),
    });

    expect(internals.transientNotices.has("s1")).toBe(false);
    expect(internals.reconnectInFlightSet?.has("s1") ?? false).toBe(false);
    expect(persistSession).toHaveBeenCalledWith("s1");
    expect(syncSession).not.toHaveBeenCalled();
    sock.stop();
  });

  test("order.ts, render.ts, turnSegment.ts, and ProcessDisclosure never mis-own or swallow cronPush into the active or completed tool drawer", () => {
    const userRow: ChatMessage = { id: "u1", role: "user", text: "开始执行", ts: 1000 };
    const tool1: ChatMessage = {
      id: "t1",
      role: "tool",
      toolName: "Bash",
      blockId: "b1",
      text: "Bash",
      _completed: false,
      _turnOwnerId: "u1",
      ts: 1100,
    };
    const cronRow: ChatMessage = {
      id: "cron:deliv-mid",
      role: "assistant",
      text: "🪞 定时巡检\n\n巡检摘要",
      cronPush: true,
      cronLabel: "定时巡检",
      completedAt: 1200,
      ts: 1200,
    };
    const ag1: ChatMessage = {
      id: "ag1",
      role: "agent-group",
      text: "子任务1",
      _delegate: true,
      _delegateAgentId: "worker-a",
      _completed: false,
      _turnOwnerId: "u1",
      ts: 1300,
    };
    const ag2: ChatMessage = {
      id: "ag2",
      role: "agent-group",
      text: "子任务2",
      _delegate: true,
      _delegateAgentId: "worker-b",
      _completed: false,
      _turnOwnerId: "u1",
      ts: 1350,
    };
    const tool2: ChatMessage = {
      id: "t2",
      role: "tool",
      toolName: "Read",
      blockId: "b2",
      text: "Read",
      _completed: false,
      _turnOwnerId: "u1",
      ts: 1400,
    };

    const activeMessages = [userRow, tool1, cronRow, ag1, ag2, tool2];

    // 1) order.ts must neither stamp _turnOwnerId on cronRow nor move ag1/ag2 ahead of cronRow
    const repaired = repairPostFinalProcessOrder(activeMessages);
    expect(repaired.map((m) => m.id)).toEqual(["u1", "t1", "cron:deliv-mid", "ag1", "ag2", "t2"]);
    expect(repaired.find((m) => m.id === "cron:deliv-mid")?._turnOwnerId).toBeUndefined();
    expect(returnStrayRowsToOwnerTurn(repaired).map((m) => m.id)).toEqual([
      "u1",
      "t1",
      "cron:deliv-mid",
      "ag1",
      "ag2",
      "t2",
    ]);

    // 2) render.ts isLive & ProcessDisclosure isProcessMessage
    expect(isLive(cronRow, { isLast: true, sending: true })).toBe(false);
    expect(isProcessMessage(cronRow, false)).toBe(false);

    // 3) teamCoalesce does not split parallel agent-groups across cronRow
    const leaf = coalesceTeam([userRow, ag1, cronRow, ag2], 0, true);
    expect(leaf.some((item) => item.kind === "team" && item.members.length === 2)).toBe(true);

    // 4) Active turn process disclosure keeps cronRow top-level, outside the active process drawer
    const activePipe = buildTimelineRenderPipeline(activeMessages, new Map(), true, undefined, true);
    const activeProcess = activePipe.renderItems.find((item) => item.kind === "process");
    expect(activeProcess).toBeDefined();
    expect(activeProcess?.kind === "process" && activeProcess.active).toBe(true);
    expect(
      activeProcess?.kind === "process" &&
        activeProcess.members.some((m) => m.id === "cron:deliv-mid"),
    ).toBe(false);
    expect(
      activePipe.renderItems.some(
        (item) => item.kind === "single" && item.m.id === "cron:deliv-mid",
      ),
    ).toBe(true);

    // 5) After turn completes (even when main answer has no _clientMessageId and cronRow trails it),
    //    cronRow neither steals turnFinalAssistant nor gets swallowed into the completed drawer
    const mainAnswer: ChatMessage = {
      id: "srv-ans-1",
      role: "assistant",
      text: "主回合最终答复",
      _turnOwnerId: "u1",
      completedAt: 1500,
      ts: 1500,
    };
    const doneMessages = [
      userRow,
      { ...tool1, _completed: true },
      mainAnswer,
      cronRow,
    ];
    const finals = turnFinalAssistantFlags(doneMessages);
    expect(finals[2]).toBe(true); // mainAnswer
    expect(finals[3]).toBe(false); // cronRow

    const donePipe = buildTimelineRenderPipeline(doneMessages, new Map(), false, undefined, true);
    const doneProcess = donePipe.renderItems.find((item) => item.kind === "process");
    expect(
      doneProcess?.kind === "process" &&
        doneProcess.members.some((m) => m.id === "cron:deliv-mid" || m.id === "srv-ans-1"),
    ).toBe(false);
    expect(
      donePipe.renderItems.some((item) => item.kind === "single" && item.m.id === "srv-ans-1"),
    ).toBe(true);
    expect(
      donePipe.renderItems.some((item) => item.kind === "single" && item.m.id === "cron:deliv-mid"),
    ).toBe(true);
  });
});
