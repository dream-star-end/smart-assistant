import { afterEach, describe, expect, test, vi } from "vitest";
import { applyAutomaticRecoverySnapshot } from "@openclaude/client-core/chat/automaticRecoverySnapshot";
import type { ChatMessage } from "../model";
import { convergeTerminalTurnsInSession } from "./serverHistoryMerge";
import { ChatSocket } from "../socket";

function makeSocket(persistSession?: (id: string) => void): ChatSocket {
  return new ChatSocket({
    getToken: () => "tok",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    persistSession,
    defaultAgentId: "main",
  });
}

function buildTailPage(startTurn: number, turnCount: number): ChatMessage[] {
  const rows: ChatMessage[] = [];
  for (let i = 0; i < turnCount; i++) {
    const turn = startTurn + i;
    const cmid = `m-turn-${turn}`;
    const userOrderSeq = turn * 2;
    const answerOrderSeq = turn * 2 + 1;
    const baseTs = turn * 1000;
    rows.push(
      {
        id: cmid,
        role: "user",
        text: `第 ${turn} 轮提问`,
        ts: baseTs,
        status: "replied",
        _source: "server",
        _seq: userOrderSeq,
        _orderSeq: userOrderSeq,
        _timelineRecord: true,
        _timelineUnitKey: `outer:${userOrderSeq}:${cmid}`,
      },
      {
        id: `srv-turn-${turn}-s0`,
        role: "assistant",
        text: `第 ${turn} 轮终态回复`,
        ts: baseTs + 100,
        _source: "server",
        _seq: answerOrderSeq,
        _orderSeq: answerOrderSeq,
        _turnTapeId: `tape-${turn}`,
        _turnTapeOrdinal: 0,
        _turnTapeComplete: true,
        _dispatchOutcome: "completed",
        _clientMessageId: cmid,
        _timelineRecord: true,
        _timelineUnitKey: `tape:tape-${turn}:0:0:srv-turn-${turn}-s0`,
      },
    );
  }
  return rows;
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("批量恢复已完成的历史轮次", () => {
  test("快照仅检查一次各行的错误归属，保留缺失快照与同轮迟到错误的区别", () => {
    const sock = makeSocket();
    const sess = sock.ensureSession("batch-snapshot", "main");
    const incoming = buildTailPage(1, 160);
    incoming.push({
      id: "srv-late-error", role: "tool", text: "失败", ts: 200_000,
      _clientMessageId: "m-turn-2", _errorCode: "internal", _source: "server",
    });
    sess.messages = incoming;
    let reads = 0;
    for (const row of incoming) {
      const owner = row._clientMessageId;
      Object.defineProperty(row, "_clientMessageId", { get() { reads++; return owner; } });
    }
    const settle = vi.fn();
    const effects = { settle, defer: () => false };
    applyAutomaticRecoverySnapshot(sess, incoming, undefined, effects);
    expect(settle).not.toHaveBeenCalled();
    applyAutomaticRecoverySnapshot(sess, incoming, [], effects);
    expect(settle).toHaveBeenCalledTimes(159);
    expect(settle).not.toHaveBeenCalledWith("m-turn-2", "adopted");
    expect(settle).toHaveBeenLastCalledWith("m-turn-160", "adopted");
    expect(reads).toBeLessThan(incoming.length * 8);
    sock.stop();
  });

  test("多轮终态查找与行数线性相关；重复 ID 首条优先，延迟错误暂不收敛", () => {
    const sock = makeSocket();
    const sess = sock.ensureSession("batch-terminal", "main");
    const rows = buildTailPage(1, 180);
    const duplicate = { ...rows[0]!, status: "sent" as const };
    sess.messages = [...rows, duplicate];
    const terminal = new Map<string, "completed">();
    let reads = 0;
    for (const row of rows) {
      if (row.role !== "user") continue;
      row.status = "sent";
      const id = row.id;
      terminal.set(id, "completed");
      Object.defineProperty(row, "id", { get() { reads++; return id; } });
    }
    sess._deferredTerminalErrorClientMessageId = "m-turn-3";
    const finish = vi.spyOn(sock, "finishDispatch");
    convergeTerminalTurnsInSession(sock, sess, terminal);
    expect(reads).toBeLessThan(rows.length * 4);
    expect(rows[0]?.status).toBe("replied");
    expect(duplicate.status).toBe("sent");
    expect(rows[4]?.status).toBe("sent");
    expect(finish.mock.calls.map(([, id]) => id)).toEqual([...terminal.keys()].filter((id) => id !== "m-turn-3"));
    sock.stop();
  });

  test("批量派发清理沿用首条的 attempt，异常退出后同一数组再编辑不读取旧索引", () => {
    const clear = vi.fn(async () => {});
    const sock = new ChatSocket({
      getToken: () => "tok",
      getAuthEpoch: () => 0,
      silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
      onAuthExpired: () => {},
      deletePendingDispatch: clear,
      defaultAgentId: "main",
    });
    const session = sock.ensureSession("attempts", "main");
    const [first, reply] = buildTailPage(1, 1);
    session.messages = [
      { ...first!, _sendAttempt: 3 }, reply!, { ...first!, _sendAttempt: 6 },
    ];
    const turns = new Map([["m-turn-1", "completed"], ["missing", "completed"]] as const);
    convergeTerminalTurnsInSession(sock, session, turns);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith("attempts", "m-turn-1", expect.objectContaining({ attempt: 3 }));
    const failure = vi.spyOn(sock, "finishDispatch").mockImplementationOnce(() => { throw new Error("stop batch"); });
    expect(() => convergeTerminalTurnsInSession(sock, session, turns)).toThrow("stop batch");
    failure.mockRestore();
    session.messages[0] = { ...first!, _sendAttempt: 7 };
    sock.finishDispatch(session.id, "m-turn-1");
    expect(clear).toHaveBeenLastCalledWith("attempts", "m-turn-1", expect.objectContaining({ attempt: 7 }));
    sock.stop();
  });

  test("真实首屏 100 单元仍保留所有正文、顺序及最后一轮终态", () => {
    const sock = makeSocket();
    const batch = buildTailPage(851, 50);
    const expected = batch.map(({ id, text }) => [id, text]);
    for (const row of batch) if (row.role === "user") row.status = "sent";
    sock.applyServerMessages("bulk-tail", "main", batch, true, 1801, {
      historyRevision: 9, timelineGeneration: 1, timelineCursor: "page-850",
      timelineHasMore: true, timelineSnapshotMaxSeq: 1801, automaticRecoveries: [],
    });
    const sess = sock.sessions.get("bulk-tail")!;
    expect(sess.messages.map(({ id, text }) => [id, text])).toEqual(expected);
    expect(sess.messages.filter((m) => m.role === "user").every((m) => m.status === "replied")).toBe(true);
    expect(sess._timelineHasMore).toBe(true);
    sock.stop();
  });
});

describe("OCV5-969: serverHistoryMerge 截断尾页与过期 _sendingInFlight 收敛", () => {
  test("精确复现：移动端旧缓存含早期 _sendingInFlight 用户消息（无 _orderSeq），服务端返回 100 单元截断尾页且 openDispatch 为空 → 收敛过期发送态且绝不倒挂到更新响应之后", () => {
    const persistSession = vi.fn();
    const sock = makeSocket(persistSession);
    const oldCmid = "m-mobile-old-1";

    // 1) 手机端旧 IndexedDB 缓存：早期一轮仍标记 _sendingInFlight=true，无 _orderSeq
    sock.loadStored({
      id: "s-mobile-ocv5-969",
      agentId: "main",
      title: "多端长会话",
      createdAt: 1000,
      lastAt: 1000,
      messages: [
        { id: oldCmid, role: "user", text: "很久以前发的旧消息", ts: 1000, status: "sending" },
        {
          id: "live-old-tool",
          role: "tool",
          toolName: "Read",
          text: "旧工具过程卡",
          ts: 1010,
          _turnOwnerId: oldCmid,
          _clientMessageId: oldCmid,
        },
      ],
      _sendingInFlight: true,
      _activeClientMessageId: oldCmid,
      _turnStartedAt: 1000,
    });

    const sess = sock.sessions.get("s-mobile-ocv5-969")!;
    expect(sess._sendingInFlight).toBe(true);
    expect(sess._activeClientMessageId).toBe(oldCmid);

    // 2) 服务端拉回最新 100 单元截断尾页（Turn 51..100，共 100 条），不含 oldCmid，openDispatch 为空
    const tail100 = buildTailPage(51, 50);
    expect(tail100).toHaveLength(100);
    sock.applyServerMessages("s-mobile-ocv5-969", "main", tail100, true, 201, {
      serverUpdatedAt: 100_200,
      historyRevision: 50,
      timelineGeneration: 1,
      timelineCursor: "cursor-before-51",
      timelineHasMore: true,
      timelineSnapshotMaxSeq: 201,
    });

    // 过期 _sendingInFlight 被收敛，无旧消息倒挂在尾页末尾
    expect(sess._sendingInFlight).toBe(false);
    expect(sess._activeClientMessageId).toBeUndefined();
    expect(sess.messages.map((m) => m.id)).toEqual(tail100.map((m) => m.id));
    expect(sess.messages.at(-1)?.id).toBe("srv-turn-100-s0");
    expect(sess.messages.some((m) => m.id === oldCmid || m.id === "live-old-tool")).toBe(false);

    // 落盘后重新加载并再次同步保持干净与幂等
    const stored = sock.toStored("s-mobile-ocv5-969")!;
    expect(stored._sendingInFlight).toBeUndefined();
    expect(stored._activeClientMessageId).toBeUndefined();
    expect(stored.messages.some((m) => m.id === oldCmid)).toBe(false);

    const reloaded = makeSocket();
    reloaded.loadStored(stored);
    reloaded.applyServerMessages("s-mobile-ocv5-969", "main", tail100, true, 201, {
      serverUpdatedAt: 100_300,
      historyRevision: 50,
      timelineGeneration: 1,
      timelineCursor: "cursor-before-51",
      timelineHasMore: true,
      timelineSnapshotMaxSeq: 201,
    });
    const reloadedSess = reloaded.sessions.get("s-mobile-ocv5-969")!;
    expect(reloadedSess._sendingInFlight).toBe(false);
    expect(reloadedSess.messages.map((m) => m.id)).toEqual(tail100.map((m) => m.id));
    sock.stop();
    reloaded.stop();
  });

  test("非截断/非 timelineGeneration 历史同步时：过期 _sendingInFlight 同样收敛，且保留的旧消息按时间轴排在更新轮之前不倒挂", () => {
    const sock = makeSocket();
    const oldCmid = "m-legacy-old-1";

    sock.loadStored({
      id: "s-legacy",
      agentId: "main",
      title: "旧协议会话",
      createdAt: 1000,
      lastAt: 1000,
      messages: [
        { id: oldCmid, role: "user", text: "旧发送", ts: 1000, status: "sending" },
      ],
      _sendingInFlight: true,
      _activeClientMessageId: oldCmid,
      _turnStartedAt: 1000,
    });

    const newerServer: ChatMessage[] = [
      { id: "m-turn-2", role: "user", text: "新提问", ts: 50_000, status: "replied", _source: "server", _seq: 10, _orderSeq: 10 },
      {
        id: "srv-turn-2-s0",
        role: "assistant",
        text: "新终态回复",
        ts: 50_100,
        _source: "server",
        _seq: 11,
        _orderSeq: 11,
        _turnTapeId: "tape-2",
        _turnTapeOrdinal: 0,
        _turnTapeComplete: true,
        _dispatchOutcome: "completed",
        _clientMessageId: "m-turn-2",
      },
    ];

    sock.applyServerMessages("s-legacy", "main", newerServer, true, 11, {
      serverUpdatedAt: 50_200,
    });

    const sess = sock.sessions.get("s-legacy")!;
    expect(sess._sendingInFlight).toBe(false);
    expect(sess._activeClientMessageId).toBeUndefined();
    expect(sess.messages.map((m) => m.id)).toEqual([oldCmid, "m-turn-2", "srv-turn-2-s0"]);
    expect(sess.messages[0]?.status).toBe("sent");
    sock.stop();
  });

  test("本地缓存已落入旧版倒挂污染（旧用户消息被焊死在最新回复之后）时，再次拉回权威服务端历史自动自愈", () => {
    const sock = makeSocket();
    const oldCmid = "m-poisoned-old";
    const u50: ChatMessage = {
      id: "m-turn-50",
      role: "user",
      text: "更新提问",
      ts: 50_000,
      status: "replied",
      _source: "server",
      _seq: 100,
      _orderSeq: 100,
    };
    const a50: ChatMessage = {
      id: "srv-turn-50-s0",
      role: "assistant",
      text: "更新回复",
      ts: 50_100,
      _source: "server",
      _seq: 101,
      _orderSeq: 101,
      _turnTapeId: "tape-50",
      _turnTapeOrdinal: 0,
      _turnTapeComplete: true,
      _dispatchOutcome: "completed",
      _clientMessageId: "m-turn-50",
    };

    // 旧版 bug 写进 IndexedDB 的倒挂顺序：[u50, a50, oldCmid]
    sock.loadStored({
      id: "s-poisoned",
      agentId: "main",
      title: "已污染缓存",
      createdAt: 1000,
      lastAt: 50_100,
      messages: [
        u50,
        a50,
        { id: oldCmid, role: "user", text: "被焊死在末尾的旧消息", ts: 1000, status: "sent" },
      ],
      _sendingInFlight: true,
      _activeClientMessageId: oldCmid,
      _turnStartedAt: 1000,
    });

    sock.applyServerMessages("s-poisoned", "main", [u50, a50], true, 101, {
      serverUpdatedAt: 50_200,
    });

    const sess = sock.sessions.get("s-poisoned")!;
    expect(sess._sendingInFlight).toBe(false);
    expect(sess.messages.map((m) => m.id)).toEqual([oldCmid, "m-turn-50", "srv-turn-50-s0"]);

    // 再来一轮服务端历史同步，顺序稳定不回弹
    const u51: ChatMessage = {
      id: "m-turn-51",
      role: "user",
      text: "下一轮",
      ts: 60_000,
      status: "replied",
      _source: "server",
      _seq: 102,
      _orderSeq: 102,
    };
    sock.applyServerMessages("s-poisoned", "main", [u50, a50, u51], true, 102, {
      serverUpdatedAt: 60_100,
    });
    expect(sess.messages.map((m) => m.id)).toEqual([oldCmid, "m-turn-50", "srv-turn-50-s0", "m-turn-51"]);
    sock.stop();
  });

  test("服务端 openDispatch 指向更新活跃轮时，收敛陈旧缓存的 _sendingInFlight 并切换到真实 openDispatch", () => {
    const sock = makeSocket();
    const oldCmid = "m-stale-1";
    const activeCmid = "m-live-52";

    sock.loadStored({
      id: "s-switch-dispatch",
      agentId: "main",
      title: "切换活跃轮",
      createdAt: 1000,
      lastAt: 1000,
      messages: [
        { id: oldCmid, role: "user", text: "早期消息", ts: 1000, status: "sending" },
      ],
      _sendingInFlight: true,
      _activeClientMessageId: oldCmid,
      _turnStartedAt: 1000,
    });

    const serverMsgs: ChatMessage[] = [
      ...buildTailPage(50, 2),
      {
        id: activeCmid,
        role: "user",
        text: "桌面端正在跑的新轮",
        ts: 52_000,
        status: "sent",
        _source: "server",
        _seq: 104,
        _orderSeq: 104,
        _timelineRecord: true,
        _timelineUnitKey: `outer:104:${activeCmid}`,
      },
    ];

    sock.applyServerMessages("s-switch-dispatch", "main", serverMsgs, true, 104, {
      serverUpdatedAt: 52_100,
      timelineGeneration: 1,
      timelineCursor: "cursor-before-50",
      timelineHasMore: true,
      openDispatch: {
        dispatchId: "disp-52",
        clientMessageId: activeCmid,
        status: "accepted",
        acceptedAt: 52_005,
      },
    });

    const sess = sock.sessions.get("s-switch-dispatch")!;
    expect(sess._sendingInFlight).toBe(true);
    expect(sess._activeClientMessageId).toBe(activeCmid);
    expect(sess.messages.at(-1)?.id).toBe(activeCmid);
    expect(sess.messages.some((m) => m.id === oldCmid)).toBe(false);
    sock.stop();
  });

  test("正向保护：真实活跃发送中（带 openDispatch 或本 tab 新发乐观消息且时间戳晚于服务端尾行）保持活跃态与流式顺序", () => {
    const sock = makeSocket();
    const tail = buildTailPage(50, 3); // ts 50_000 .. 52_100
    const activeCmid = "m-tab-new-53";
    const sess = sock.ensureSession("s-active-protect", "main");
    sess._sendingInFlight = true;
    sess._activeClientMessageId = activeCmid;
    sess._turnStartedAt = 60_000;
    sess.messages = [
      { id: activeCmid, role: "user", text: "本 tab 刚发的新消息", ts: 60_000, status: "sending" },
      {
        id: "live-tool-53",
        role: "tool",
        toolName: "oc_bash",
        text: "执行中",
        ts: 60_050,
        _turnOwnerId: activeCmid,
        _clientMessageId: activeCmid,
      },
    ];

    // 情况 1：服务端尾页尚未包含新消息（openDispatch 为空，但服务端尾行全部早于 60_000）
    sock.applyServerMessages("s-active-protect", "main", tail, true, 105, {
      serverUpdatedAt: 52_200,
      timelineGeneration: 1,
      timelineCursor: "cursor-before-50",
      timelineHasMore: true,
    });

    expect(sess._sendingInFlight).toBe(true);
    expect(sess._activeClientMessageId).toBe(activeCmid);
    expect(sess.messages.map((m) => m.id)).toEqual([
      ...tail.map((m) => m.id),
      activeCmid,
      "live-tool-53",
    ]);

    // 情况 2：服务端带回 openDispatch + user echo，流式行仍紧跟 owner 之后
    const serverWithActive: ChatMessage[] = [
      ...tail,
      {
        id: activeCmid,
        role: "user",
        text: "本 tab 刚发的新消息",
        ts: 60_000,
        status: "sent",
        _source: "server",
        _seq: 106,
        _orderSeq: 106,
        _timelineRecord: true,
        _timelineUnitKey: `outer:106:${activeCmid}`,
      },
    ];
    sock.applyServerMessages("s-active-protect", "main", serverWithActive, true, 106, {
      serverUpdatedAt: 60_100,
      timelineGeneration: 1,
      timelineCursor: "cursor-before-50",
      timelineHasMore: true,
      openDispatch: {
        dispatchId: "disp-53",
        clientMessageId: activeCmid,
        status: "accepted",
        acceptedAt: 60_005,
      },
    });

    expect(sess._sendingInFlight).toBe(true);
    expect(sess._activeClientMessageId).toBe(activeCmid);
    expect(sess.messages.map((m) => m.id)).toEqual([
      ...tail.map((m) => m.id),
      activeCmid,
      "live-tool-53",
    ]);
    sock.stop();
  });

  test("正向保护：失败待重试（status='error'）的旧本地用户消息在截断尾页下不被误删，也不倒挂在更新回复之后", () => {
    const sock = makeSocket();
    const failedCmid = "m-failed-old";
    sock.loadStored({
      id: "s-failed-protect",
      agentId: "main",
      title: "失败重试保护",
      createdAt: 1000,
      lastAt: 1000,
      messages: [
        { id: failedCmid, role: "user", text: "离线发送失败的消息", ts: 1000, status: "error" },
      ],
    });

    const tail = buildTailPage(50, 2);
    sock.applyServerMessages("s-failed-protect", "main", tail, true, 103, {
      serverUpdatedAt: 51_200,
      timelineGeneration: 1,
      timelineCursor: "cursor-before-50",
      timelineHasMore: true,
    });

    const sess = sock.sessions.get("s-failed-protect")!;
    expect(sess.messages.map((m) => m.id)).toEqual([failedCmid, ...tail.map((m) => m.id)]);
    sock.stop();
  });
});
