import { afterEach, describe, expect, test, vi } from "vitest";
import { addMessage, type ChatMessage, createSession } from "./model";
import { applyResumeFailed, type FrameEffects } from "./reducer";
import { ChatSocket } from "./socket";
import type { OutboundResumeFailedWire } from "./frames";
import type { StoredSession } from "../persist";

// ---------------------------------------------------------------------------
// P6 socket 侧持久 / 历史装载：toStored / loadStored / applyServerMessages，
// 以及 resume_failed 的 dbPut 写点（effects.persistSession）。
// ---------------------------------------------------------------------------

function socket(persistSession?: (id: string) => void): ChatSocket {
  return new ChatSocket({
    getToken: () => "tok",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    persistSession,
    defaultAgentId: "main",
  });
}

function msg(id: string, text = "", over: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: "assistant", text, ts: 1, ...over };
}

function storedFix(id: string, over: Partial<StoredSession> = {}): StoredSession {
  return { id, agentId: "main", title: id, messages: [], createdAt: 1, lastAt: 1, ...over };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("socket — loadStored 注水（reload 不丢）", () => {
  test("注水消息 + 游标 + 重建 block 索引 + 无 pending 时 reset in-flight", () => {
    const s = socket();
    s.loadStored(
      storedFix("s1", {
        title: "续聊",
        messages: [msg("m1", "hi", { blockId: "blk-1", role: "tool", toolName: "Bash" })],
        _lastFrameSeq: 7,
        _lastFrameSeqByKey: { "agent:main:webchat:dm:s1": 7 },
        _maxSeq: 12,
        _trackerResetAt: 1000,
        _localTeardownAt: 1050,
        _agentSwitchedAt: 1100,
      }),
    );
    const sess = s.sessions.get("s1")!;
    expect(sess.title).toBe("续聊");
    expect(sess.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(sess._lastFrameSeq).toBe(7);
    expect(sess._maxSeq).toBe(12);
    expect(sess._trackerResetAt).toBe(1000);
    expect(sess._localTeardownAt).toBe(1050);
    expect(sess._agentSwitchedAt).toBe(1100);
    // rebuildIndexes 重建 blockId→msgId（否则 subagent live 块会回退主流）。
    expect(sess._blockIdToMsgId?.get("blk-1")).toBe("m1");
    // 无 pending 标记的旧快照仍复位，避免 reload 后长期卡 loading。
    expect(sess._sendingInFlight).toBe(false);
  });

  test("注水近期 in-flight 标记：reload 后保留生成中状态供 hello 恢复", () => {
    const now = Date.now();
    const s = socket();
    s.loadStored(
      storedFix("s1", {
        messages: [msg("u1", "hi", { role: "user", status: "sent", ts: now - 2000 })],
        _sendingInFlight: true,
        _activeClientMessageId: "u1",
        _turnStartedAt: now - 2000,
        _lastFrameAt: now - 1000,
      }),
    );
    const sess = s.sessions.get("s1")!;
    expect(sess._sendingInFlight).toBe(true);
    expect(sess._turnStartedAt).toBe(now - 2000);
    expect(sess._lastFrameAt).toBe(now - 1000);
    s.stop();
  });

  test("注水任意年龄 exact in-flight：保留身份，等快照裁定", () => {
    const now = Date.now();
    const s = socket();
    s.loadStored(
      storedFix("s1", {
        messages: [msg("u1", "hi", { role: "user", status: "sent", ts: now - 20 * 60_000 })],
        _sendingInFlight: true,
        _activeClientMessageId: "u1",
        _turnStartedAt: now - 20 * 60_000,
        _lastFrameAt: now - 20 * 60_000,
      }),
    );
    const sess = s.sessions.get("s1")!;
    expect(sess._sendingInFlight).toBe(true);
    expect(sess._activeClientMessageId).toBe("u1");
    expect(sess._recoveryStatus).toBeUndefined();
    expect(sess._turnStartedAt).toBe(now - 20 * 60_000);
    expect(sess._lastFrameAt).toBe(now - 20 * 60_000);
  });

  test("已存在的 live 会话不被磁盘快照覆盖（live 优先）", () => {
    const s = socket();
    const live = s.ensureSession("s1", "main", "live");
    live.messages.push(msg("live1", "live-msg")); // 直接 push，避免 addMessage 改标题
    s.loadStored(storedFix("s1", { title: "disk", messages: [msg("d1")] }));
    const sess = s.sessions.get("s1")!;
    expect(sess.title).toBe("live"); // 未被磁盘 "disk" 覆盖
    expect(sess.messages.map((m) => m.text)).toEqual(["live-msg"]); // 未被磁盘 d1 覆盖
  });

  test("旧 IDB poison 注水即修复并只写回一次，第二次注水零迁移写", () => {
    const persist = vi.fn();
    const first = socket(persist);
    first.loadStored(
      storedFix("s-poison", {
        _maxSeq: 2,
        _historyRevision: 7,
        messages: [
          msg("u1", "问", { role: "user", _orderSeq: 1, _source: "server" }),
          msg("a1", "最终答复", {
            _orderSeq: 2,
            _source: "server",
            _clientMessageId: "u1",
          }),
          msg("g1", "团队协作", { role: "agent-group" }),
          msg("p1", "用户问答", { role: "permission", requestId: "req-1", _resolved: true }),
        ],
      }),
    );

    expect(first.sessions.get("s-poison")!.messages.map((message) => message.id)).toEqual([
      "u1",
      "g1",
      "p1",
      "a1",
    ]);
    expect(persist).toHaveBeenCalledTimes(1);
    const repairedSnapshot = first.toStored("s-poison")!;
    expect(repairedSnapshot._maxSeq).toBe(2);
    expect(repairedSnapshot._historyRevision).toBe(7);

    const secondPersist = vi.fn();
    const second = socket(secondPersist);
    second.loadStored(repairedSnapshot);
    expect(second.sessions.get("s-poison")!.messages.map((message) => message.id)).toEqual([
      "u1",
      "g1",
      "p1",
      "a1",
    ]);
    expect(secondPersist).not.toHaveBeenCalled();
  });
});

describe("socket — toStored 序列化", () => {
  test("取稳定字段 + 游标，剥离流式指针", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main", "t");
    addMessage(sess, "user", "hello");
    sess._lastFrameSeq = 3;
    sess._maxSeq = 9;
    sess._trackerResetAt = 100;
    sess._localTeardownAt = 150;
    sess._agentSwitchedAt = 200;
    sess._sendingInFlight = true;
    sess._turnStartedAt = 111;
    sess._lastFrameAt = 222;
    sess._streamingAssistant = msg("stream"); // 瞬态：不应进 StoredSession
    const out = s.toStored("s1")!;
    expect(out.id).toBe("s1");
    expect(out.messages.map((m) => m.text)).toEqual(["hello"]);
    expect(out._lastFrameSeq).toBe(3);
    expect(out._maxSeq).toBe(9);
    expect(out._trackerResetAt).toBe(100);
    expect(out._localTeardownAt).toBe(150);
    expect(out._agentSwitchedAt).toBe(200);
    expect(out._sendingInFlight).toBe(true);
    expect(out._turnStartedAt).toBe(111);
    expect(out._lastFrameAt).toBe(222);
    expect(Object.keys(out)).not.toContain("_streamingAssistant");
  });

  test("序列化记录仍在响应的 turn（_sendingInFlight），用于 reload 恢复发送态", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main", "t");
    sess._sendingInFlight = true;
    sess._turnStartedAt = 1_700_000_000_000;
    const out = s.toStored("s1")!;
    expect(out._sendingInFlight).toBe(true);
    expect(out._turnStartedAt).toBe(1_700_000_000_000);
  });

  test("归档水位/计数随 toStored 落盘、loadStored 复原(reload 保住归档感知)", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main", "t");
    addMessage(sess, "user", "hi");
    sess._archivedThroughSeq = 42;
    sess._archivedCount = 7;
    sess._historyRevision = 3;
    const out = s.toStored("s1")!;
    expect(out._archivedThroughSeq).toBe(42);
    expect(out._archivedCount).toBe(7);
    expect(out._historyRevision).toBe(3);
    // 复原到一个新 socket 实例。
    const s2 = socket();
    s2.loadStored(out);
    const restored = s2.sessions.get("s1")!;
    expect(restored._archivedThroughSeq).toBe(42);
    expect(restored._archivedCount).toBe(7);
    expect(restored._historyRevision).toBe(3);
  });

  test("未知会话 toStored → null", () => {
    expect(socket().toStored("nope")).toBeNull();
  });
});

describe("socket — applyServerMessages 合并 server canonical", () => {
  test("full：server-wins 重叠 + 保留本地未同步尾 + 推进 _maxSeq", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    addMessage(sess, "user", "L-a"); // 本地 a（无 server id，作为本地尾保留）
    const localA = sess.messages[0];
    const server = [msg("srv1", "S-1"), msg("srv2", "S-2")];
    s.applyServerMessages("s1", "main", server, true, 20);
    const ids = sess.messages.map((m) => m.id);
    expect(ids).toEqual(["srv1", "srv2", localA.id]); // server 在前，本地尾追加
    expect(sess._maxSeq).toBe(20);
  });

  test("full：丢弃历史中段 local-only 陈旧消息（server-wins，不复活脏数据）", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    // 本地：[stale(中段,server 不认识), srv1(server 认识)]，stale 不在尾部 → 应被丢弃。
    sess.messages.push(msg("stale", "脏"), msg("srv1", "L-1"));
    s.applyServerMessages("s1", "main", [msg("srv1", "S-1")], true, 9);
    expect(sess.messages.map((m) => m.id)).toEqual(["srv1"]); // stale 丢弃
    expect(sess.messages[0].text).toBe("S-1"); // server-wins
  });

  test("incremental：按 id 覆盖 + 追加新增", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    sess.messages.push(msg("a", "L-a"), msg("b", "L-b"));
    s.applyServerMessages("s1", "main", [msg("b", "S-b"), msg("c", "S-c")], false, 5);
    expect(sess.messages.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(sess.messages.find((m) => m.id === "b")!.text).toBe("S-b");
  });

  test("empty partial reconcile：即使 messages=[] 也修复已污染的过程卡尾", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    sess.messages = [
      msg("u1", "问", { role: "user", _orderSeq: 1, _source: "server" }),
      msg("a1", "最终答复", {
        _orderSeq: 2,
        _source: "server",
        _clientMessageId: "u1",
      }),
      msg("g1", "团队协作", { role: "agent-group" }),
      msg("p1", "用户问答", { role: "permission", requestId: "req-1" }),
    ];

    s.applyServerMessages("s1", "main", [], false, 2, { historyRevision: 7 });

    expect(sess.messages.map((message) => message.id)).toEqual(["u1", "g1", "p1", "a1"]);
    expect(sess._maxSeq).toBe(2);
    expect(sess._historyRevision).toBe(7);
  });

  test("_maxSeq 单调不回退", () => {
    const s = socket();
    s.ensureSession("s1", "main");
    s.applyServerMessages("s1", "main", [], false, 30);
    s.applyServerMessages("s1", "main", [], false, 10);
    expect(s.sessions.get("s1")!._maxSeq).toBe(30);
  });

  test("热尾巴：透传 archivedThroughSeq → 本地已归档旧行无条件保留 + 记录归档计数", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    const srv = (id: string, seq: number, text = ""): ChatMessage =>
      ({ id, role: "assistant", text, ts: seq, _source: "server", _seq: seq }) as ChatMessage;
    // 本地缓存全量 [1..4];server 归档 1、2,full 只回热尾巴 [3,4]。
    sess.messages.push(srv("a1", 1), srv("a2", 2), srv("a3", 3), srv("a4", 4));
    s.applyServerMessages("s1", "main", [srv("a3", 3, "S-3"), srv("a4", 4, "S-4")], true, 4, {
      archivedThroughSeq: 2,
      archivedCount: 2,
    });
    expect(sess.messages.map((m) => m.id)).toEqual(["a1", "a2", "a3", "a4"]); // 旧归档行不丢
    expect(sess._archivedThroughSeq).toBe(2);
    expect(sess._archivedCount).toBe(2);
  });

  test("history revision 变化不驱逐同 timeline generation 已加载的真实记录", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    const srv = (id: string, seq: number): ChatMessage =>
      ({
        id, role: "assistant", text: id, ts: seq, _source: "server", _seq: seq,
        _orderSeq: seq, _timelineRecord: true, _timelineUnitKey: `outer:${seq}:${id}`,
      }) as ChatMessage;
    sess.messages.push(srv("a1", 1), srv("a2", 2), srv("a3", 3), srv("a4", 4));
    sess._historyRevision = 0;
    sess._timelineGeneration = 1;
    sess._historyPageSerial = 1;
    sess._timelineCursor = "older-cursor";
    s.applyServerMessages("s1", "main", [srv("a3", 3), srv("a4", 4)], true, 4, {
      archivedThroughSeq: 2,
      archivedCount: 2,
      historyRevision: 1,
      timelineGeneration: 1,
      timelineCursor: "latest-cursor",
      timelineHasMore: true,
      serverUpdatedAt: 10,
    });
    expect(sess.messages.map((message) => message.id)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(sess._historyRevision).toBe(1);
    expect(sess._timelineCursor).toBe("older-cursor");
  });

  test("legacy full fallback：每次丢弃无 revision 保护的已水合归档缓存", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    const srv = (id: string, seq: number): ChatMessage =>
      ({ id, role: "assistant", text: id, ts: seq, _source: "server", _seq: seq, _orderSeq: seq }) as ChatMessage;
    sess.messages.push(srv("a1", 1), srv("a2", 2), srv("a3", 3));
    s.applyServerMessages("s1", "main", [srv("a3", 3)], true, 3, {
      archivedThroughSeq: 2,
      archivedCount: 2,
      serverUpdatedAt: 10,
      invalidateHistoryCache: true,
    });
    expect(sess.messages.map((message) => message.id)).toEqual(["a3"]);
  });

  test("timeline generation 变化：full 缺席删除旧代次行，但保留未同步行", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    sess.messages.push(
      ({
        id: "persisted-user", role: "user", text: "old", ts: 1, _seq: 1, _orderSeq: 1,
        _source: "server", _timelineRecord: true, _timelineUnitKey: "outer:1:persisted-user",
      }) as ChatMessage,
      ({
        id: "srv-answer", role: "assistant", text: "answer", ts: 2, _source: "server", _seq: 2,
        _orderSeq: 2, _timelineRecord: true, _timelineUnitKey: "outer:2:srv-answer",
      }) as ChatMessage,
      ({ id: "optimistic-user", role: "user", text: "new", ts: 3 }) as ChatMessage,
    );
    sess._historyRevision = 0;
    sess._timelineGeneration = 1;
    s.applyServerMessages("s1", "main", [
      ({
        id: "srv-answer", role: "assistant", text: "answer", ts: 2, _source: "server", _seq: 2,
        _orderSeq: 2, _timelineRecord: true, _timelineUnitKey: "outer:2:srv-answer",
      }) as ChatMessage,
    ], true, 2, { historyRevision: 1, timelineGeneration: 2, serverUpdatedAt: 10 });
    expect(sess.messages.map((message) => message.id)).toEqual(["srv-answer", "optimistic-user"]);
  });
});

describe("socket — 归档分页并入 / 游标", () => {
  const srv = (id: string, seq: number, text = ""): ChatMessage =>
    ({ id, role: "assistant", text, ts: seq, _source: "server", _seq: seq }) as ChatMessage;

  test("prependArchivedMessages：前插 + 按 id 去重 + _seq 归位", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    sess.messages.push(srv("a5", 5), srv("a6", 6));
    s.prependArchivedMessages("s1", [srv("a3", 3), srv("a4", 4), srv("a5", 5)]); // a5 重叠去重
    expect(sess.messages.map((m) => m.id)).toEqual(["a3", "a4", "a5", "a6"]);
  });

  test("prependArchivedMessages：全部已存在 → 不改数组引用(零副作用)", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    sess.messages.push(srv("a5", 5));
    const before = sess.messages;
    s.prependArchivedMessages("s1", [srv("a5", 5)]);
    expect(sess.messages).toBe(before);
  });

  test("archiveBeforeSeq：= 当前已加载的最老 server _seq(下一页 before 游标)", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    sess.messages.push(srv("a3", 3), srv("a4", 4));
    expect(s.archiveBeforeSeq("s1")).toBe(3);
  });

  test("archiveBeforeSeq：优先冻结 _orderSeq，不受 patch 后高 _seq 干扰", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    sess.messages.push(
      { ...srv("patched", 99), _orderSeq: 3 },
      { ...srv("later", 4), _orderSeq: 4 },
    );
    expect(s.archiveBeforeSeq("s1")).toBe(3);
  });

  test("archiveBeforeSeq：无任何 server _seq 行 → 回退 archivedThroughSeq+1(取最新归档页)", () => {
    const s = socket();
    const sess = s.ensureSession("s1", "main");
    addMessage(sess, "user", "乐观行无 _seq");
    sess._archivedThroughSeq = 10;
    expect(s.archiveBeforeSeq("s1")).toBe(11);
  });
});

describe("reducer — resume_failed 落地 dbPut 写点", () => {
  test("advance 游标后调用 effects.persistSession（防 reload 死循环）", () => {
    const sess = createSession({ id: "s1", agentId: "main" });
    const persistSession = vi.fn();
    const forceSync = vi.fn();
    const effects: FrameEffects = { persistSession, forceSync };
    const frame = {
      type: "outbound.resume_failed",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      to: 15,
    } as unknown as OutboundResumeFailedWire;
    applyResumeFailed(sess, frame, effects);
    // 游标推进到 server currentLast。
    expect(sess._lastFrameSeq).toBe(15);
    // 关键：推进后立即落盘（否则 reload 后 hello 发旧游标 → server 反复 resume 失败）。
    expect(persistSession).toHaveBeenCalledWith("s1");
    expect(forceSync).toHaveBeenCalledWith("s1");
  });
});

describe("socket — OCV5-969 倒挂缓存跨重启自愈与持久化闭环", () => {
  test("已污染 IndexedDB（旧 user 倒挂在最新回复之后 + 过期 _sendingInFlight）→ 权威历史合并 → toStored → 新 socket 重载完全自愈", () => {
    const persist = vi.fn();
    const first = socket(persist);
    const oldUser: ChatMessage = {
      id: "m-mobile-stale-1",
      role: "user",
      text: "早期手机发送",
      ts: 1000,
      status: "sending",
    };
    const serverU50: ChatMessage = {
      id: "m-turn-50",
      role: "user",
      text: "更新提问",
      ts: 50_000,
      status: "replied",
      _source: "server",
      _seq: 100,
      _orderSeq: 100,
    };
    const serverA50: ChatMessage = {
      id: "srv-turn-50-s0",
      role: "assistant",
      text: "更新终态回复",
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

    first.loadStored(
      storedFix("s-heal", {
        messages: [serverU50, serverA50, oldUser],
        _sendingInFlight: true,
        _activeClientMessageId: oldUser.id,
        _turnStartedAt: 1000,
      }),
    );

    first.applyServerMessages("s-heal", "main", [serverU50, serverA50], true, 101, {
      serverUpdatedAt: 50_200,
    });

    const healedSess = first.sessions.get("s-heal")!;
    expect(healedSess._sendingInFlight).toBe(false);
    expect(healedSess._activeClientMessageId).toBeUndefined();
    expect(healedSess.messages.map((m) => m.id)).toEqual([oldUser.id, "m-turn-50", "srv-turn-50-s0"]);

    const saved = first.toStored("s-heal")!;
    expect(saved._sendingInFlight).toBeUndefined();
    expect(saved.messages.map((m) => m.id)).toEqual([oldUser.id, "m-turn-50", "srv-turn-50-s0"]);

    const second = socket();
    second.loadStored(saved);
    second.applyServerMessages("s-heal", "main", [serverU50, serverA50], true, 101, {
      serverUpdatedAt: 50_300,
    });
    const reloadedSess = second.sessions.get("s-heal")!;
    expect(reloadedSess._sendingInFlight).toBe(false);
    expect(reloadedSess.messages.map((m) => m.id)).toEqual([oldUser.id, "m-turn-50", "srv-turn-50-s0"]);
    first.stop();
    second.stop();
  });
});
