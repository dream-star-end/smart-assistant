/**
 * 轮次分段抽象单测:currentTurnStartIndex(活跃段起点)+ turnFinalAssistantFlags(每轮末条
 * assistant 正文 = 评价反馈行唯一可见位)+ currentTurnSettled(当前轮收口的消息层证据判据,
 * PinnedTaskTracker HUD 隐藏门)。三者共用「user 消息开启新轮」这一轮边界权威。
 */
import { describe, expect, test } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { currentTurnSettled, currentTurnStartIndex, deduplicateUserStopRows, projectVisibleAssistantRows, splitStoppedNarration, turnFinalAssistantFlags } from "../../lib/chat/turnSegment";

function mk(role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: Math.random().toString(36), role, text: "", ts: 1000, ...extra };
}
/** 从布尔数组取被标记为「轮末条」的下标,便于断言。 */
const finals = (msgs: ChatMessage[]): number[] =>
  turnFinalAssistantFlags(msgs).flatMap((f, i) => (f ? [i] : []));

describe("currentTurnStartIndex", () => {
  test("最后一条 user 之后为活跃段起点;无 user → 0", () => {
    expect(currentTurnStartIndex([mk("user"), mk("assistant", { text: "a" })])).toBe(1);
    expect(currentTurnStartIndex([mk("assistant", { text: "a" }), mk("tool")])).toBe(0);
  });
});

describe("turnFinalAssistantFlags(评价行轮末条判定)", () => {
  test("错序数组仍按 _clientMessageId 分组，为每个真实 turn 各锚一条评分卡", () => {
    const u1 = mk("user", { id: "m-u1", text: "轮1", _orderSeq: 1 });
    const u2 = mk("user", { id: "m-u2", text: "轮2", _orderSeq: 3 });
    const a1 = mk("assistant", {
      id: "srv-a1",
      text: "答1",
      _clientMessageId: u1.id,
      _orderSeq: 2,
    });
    const a2 = mk("assistant", {
      id: "srv-a2",
      text: "答2",
      _clientMessageId: u2.id,
      _orderSeq: 4,
    });
    expect(finals([u1, u2, a1, a2])).toEqual([2, 3]);
  });

  test("同一 _clientMessageId 的多段正文按 _orderSeq 选择末段而非数组末项", () => {
    const msgs = [
      mk("user", { id: "m-u1", text: "问", _orderSeq: 1 }),
      mk("assistant", { text: "末段", _clientMessageId: "m-u1", _orderSeq: 3 }),
      mk("assistant", { text: "中段", _clientMessageId: "m-u1", _orderSeq: 2 }),
    ];
    expect(finals(msgs)).toEqual([1]);
  });

  test("一轮多段正文 + 穿插工具卡 → 只标最后一段正文,中间段不标", () => {
    const msgs = [
      mk("user", { text: "问" }),
      mk("assistant", { text: "第一段" }), // idx1 中间
      mk("tool", { toolName: "Bash", _completed: true }),
      mk("assistant", { text: "第二段" }), // idx3 末条
    ];
    expect(finals(msgs)).toEqual([3]);
  });

  test("历史多轮 → 每轮末条各自被标(不是全会话末条)", () => {
    const msgs = [
      mk("user", { text: "轮1" }),
      mk("assistant", { text: "轮1中间" }), // idx1
      mk("assistant", { text: "轮1末尾" }), // idx2 轮1末条
      mk("user", { text: "轮2" }),
      mk("assistant", { text: "轮2末尾" }), // idx4 轮2末条
    ];
    expect(finals(msgs)).toEqual([2, 4]);
  });

  test("团队模式:委派卡(agent-group)/思考卡不算正文,末条仍落在队长最后一段文本上", () => {
    const msgs = [
      mk("user", { text: "组队" }),
      mk("assistant", { text: "队长文本回答" }), // idx1 = 唯一正文 → 末条
      mk("thinking", { text: "思考" }),
      mk("agent-group", { text: "委派A", _delegate: true }),
      mk("agent-group", { text: "委派B", _delegate: true }),
    ];
    // 末条正文是队长文本(idx1),其后的思考/委派卡不影响判定。
    expect(finals(msgs)).toEqual([1]);
  });

  test("末条为 error 的轮 → error 不算正文,退回该轮上一条真正正文", () => {
    const msgs = [
      mk("user", { text: "问" }),
      mk("assistant", { text: "好的答复" }), // idx1
      mk("assistant", { text: "服务重启", _errorCode: "service_restart" }), // 非正文
    ];
    expect(finals(msgs)).toEqual([1]);
  });

  test("空正文 / 纯空白 assistant 不算正文", () => {
    const msgs = [
      mk("user", { text: "问" }),
      mk("assistant", { text: "   " }), // 纯空白 → 非正文
      mk("assistant", { text: "真答复" }), // idx2 末条
    ];
    expect(finals(msgs)).toEqual([2]);
  });

  test("无 user(如 cron 推送流)整体视为一段,仍标其末条正文", () => {
    const msgs = [
      mk("assistant", { text: "推送A" }), // idx0
      mk("tool", { _completed: true }),
      mk("assistant", { text: "推送B" }), // idx2 末条
    ];
    expect(finals(msgs)).toEqual([2]);
  });

  test("整轮无正文(只工具/委派)→ 无末条标记(无可评内容)", () => {
    const msgs = [
      mk("user", { text: "问" }),
      mk("tool", { _completed: true }),
      mk("agent-group", { text: "委派", _delegate: true }),
    ];
    // 整轮无正文(只工具/委派)→ 无末条标记(无可评内容)
    expect(finals(msgs)).toEqual([]);
  });

  test("OCV5-940: 合成空轮提示、_emptyTurn 与裸英文 visible-fallback 占位绝不抢占 turnFinalAssistant", () => {
    expect(
      finals([
        mk("user", { id: "u1", text: "提问" }),
        mk("assistant", { id: "a1", text: "真正回答", _clientMessageId: "u1", _orderSeq: 2 }),
        mk("assistant", {
          id: "srv-t18",
          text: "本轮未能产出可见回复，已结束，可重试或继续",
          _clientMessageId: "u1",
          _orderSeq: 3,
        }),
        mk("assistant", {
          id: "empty-local",
          text: "本地空轮说明",
          _emptyTurn: true,
          _clientMessageId: "u1",
          _orderSeq: 4,
        }),
        mk("assistant", {
          id: "visible-fallback:c5bc6b8b",
          text: "turn interrupted (visible fallback)",
          _clientMessageId: "u1",
          _orderSeq: 5,
        }),
      ]),
    ).toEqual([1]);

    expect(
      finals([
        mk("user", { id: "u2", text: "仅空轮或中断兜底" }),
        mk("assistant", { id: "srv-t18", text: "本轮未能产出可见回复，已结束，可重试或继续" }),
        mk("assistant", {
          id: "visible-fallback:c5bc6b8b",
          text: "turn interrupted (visible fallback)",
          _clientMessageId: "u2",
        }),
        mk("assistant", {
          id: "visible-fallback:done",
          text: "turn completed (visible fallback)",
          _clientMessageId: "u2",
        }),
      ]),
    ).toEqual([]);
  });
});

describe("currentTurnSettled(HUD 收口判据,消息层证据)", () => {
  test("user 行 status=replied → 收口", () => {
    expect(
      currentTurnSettled([
        mk("user", { text: "问", status: "replied" }),
        mk("tool", { toolName: "TodoWrite" }),
      ]),
    ).toBe(true);
  });

  test("user 行 status=error → 收口", () => {
    expect(currentTurnSettled([mk("user", { text: "问", status: "error" })])).toBe(true);
  });

  test("段内 _turnTapeComplete=true → 收口", () => {
    expect(
      currentTurnSettled([
        mk("user", { text: "问", status: "sent" }),
        mk("assistant", { text: "答", _turnTapeComplete: true }),
      ]),
    ).toBe(true);
  });

  test("段内 _turnStatusRecord / _dispatchTerminal / 非空 _errorCode → 收口", () => {
    expect(
      currentTurnSettled([mk("user", { status: "sent" }), mk("assistant", { _turnStatusRecord: true })]),
    ).toBe(true);
    expect(
      currentTurnSettled([mk("user", { status: "sent" }), mk("assistant", { _dispatchTerminal: true })]),
    ).toBe(true);
    expect(
      currentTurnSettled([mk("user", { status: "sent" }), mk("assistant", { _errorCode: "service_restart" })]),
    ).toBe(true);
    // 空串 errorCode 不算证据
    expect(currentTurnSettled([mk("user", { status: "sent" }), mk("assistant", { _errorCode: "" })])).toBe(false);
  });

  test("段内过程控制折叠锚终态证据(_turnTapeProcess + 终态 outcome)→ 收口;非终态 outcome 不算", () => {
    expect(
      currentTurnSettled([
        mk("user", { status: "sent" }),
        mk("assistant", { _turnTapeProcess: true, _dispatchOutcome: "completed" }),
      ]),
    ).toBe(true);
    expect(
      currentTurnSettled([
        mk("user", { status: "sent" }),
        mk("assistant", { _turnTapeProcess: true, _dispatchOutcome: "working" }),
      ]),
    ).toBe(false);
  });

  test("无任何终态证据(user 行 sent、段内无标记)→ 未收口(刷新后仍在飞,HUD 继续钉住)", () => {
    expect(
      currentTurnSettled([
        mk("user", { text: "问", status: "sent" }),
        mk("tool", { toolName: "TodoWrite", _completed: true }),
        mk("assistant", { text: "部分产出" }),
      ]),
    ).toBe(false);
  });

  test("无 user 行(cron 推送流)→ 只看段内证据", () => {
    expect(currentTurnSettled([mk("assistant", { text: "推送", _turnTapeComplete: true })])).toBe(true);
    expect(currentTurnSettled([mk("assistant", { text: "推送" }), mk("tool", { _completed: true })])).toBe(false);
  });

  test("旧轮的终态证据不污染当前轮:上一轮 replied,当前轮无证据 → 未收口", () => {
    expect(
      currentTurnSettled([
        mk("user", { id: "u1", text: "旧问", status: "replied" }),
        mk("assistant", { text: "旧答", _turnTapeComplete: true }),
        mk("user", { id: "u2", text: "新问", status: "sent" }),
        mk("tool", { toolName: "TodoWrite", _completed: true }),
      ]),
    ).toBe(false);
  });
});

// OCV5-459: session webmvawsvz2zkzoxm (Grok, stopped after 86 steps). The tape stamped USER_CANCELLED on
// the last narration (s4); 29 tool/thinking rows ran after it. s3 became the "answer" with a timestamp and
// s4 sat below it with 已停止生成.
describe("stopped turn narration (OCV5-459)", () => {
  const tapeStop = (): ChatMessage[] => [
    mk("user", { id: "u", text: "问", _orderSeq: 1 }),
    mk("assistant", { id: "s3", text: "请求在平台说明处被截断了。", _clientMessageId: "u", _orderSeq: 2, ts: 2000 }),
    mk("tool", { id: "t1", toolName: "Bash", _completed: true, _clientMessageId: "u", _orderSeq: 3, ts: 3000 }),
    mk("assistant", {
      id: "s4",
      text: "原始提示还在临时文件里，我直接看结尾。",
      _clientMessageId: "u",
      _orderSeq: 4,
      ts: 4000,
      _errorCode: "USER_CANCELLED",
      _errorDetail: "本轮已由用户停止。",
      _timelineUnitKey: "unit-s4",
      usage: { traceId: "trace-s4" },
    }),
    mk("thinking", { id: "k1", text: "看结尾", _clientMessageId: "u", _orderSeq: 5, ts: 5000 }),
    mk("tool", { id: "t2", toolName: "Bash", _completed: true, cancelled: true, _clientMessageId: "u", _orderSeq: 6, ts: 6000 }),
  ];

  test("tape stamp on narration splits into a plain narration row and a trailing stop row", () => {
    const out = splitStoppedNarration(tapeStop());
    expect(out.map((m) => m.id)).toEqual(["u", "s3", "t1", "s4", "k1", "t2", "s4:stopped"]);
    const narration = out[3]!;
    expect(narration.text).toBe("原始提示还在临时文件里，我直接看结尾。");
    expect(narration._errorCode).toBeUndefined();
    expect(narration.usage).toBeUndefined();
    expect(narration._timelineUnitKey).toBe("unit-s4");
    const stop = out[6]!;
    expect(stop.text).toBe("");
    expect(stop._errorCode).toBe("USER_CANCELLED");
    expect(stop.usage?.traceId).toBe("trace-s4");
    expect(stop._timelineUnitKey).toBe("unit-s4:stopped");
    expect(stop.ts).toBe(6000);
    // r2: the stop row keeps copy / more; copy takes the stamped narration.
    expect(stop._stopCopyText).toBe("原始提示还在临时文件里，我直接看结尾。");
    expect(narration._stopCopyText).toBeUndefined();
  });

  test("after the split the stopped turn has no answer, so no narration leaves the steps", () => {
    expect(finals(splitStoppedNarration(tapeStop()))).toEqual([]);
    // Unsplit (useResponseRatings reads raw rows): s3 is not promoted either.
    expect(finals(tapeStop())).toEqual([]);
  });

  test("live stop row: the last narration followed by steps is not the answer", () => {
    const msgs = [
      mk("user", { id: "u", text: "问" }),
      mk("assistant", { id: "n1", text: "我先读请求", _clientMessageId: "u" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, _clientMessageId: "u" }),
      mk("assistant", { id: "n2", text: "再看结尾", _clientMessageId: "u" }),
      mk("tool", { id: "t2", toolName: "Bash", _completed: true, cancelled: true, _clientMessageId: "u" }),
      mk("assistant", { id: "stop", text: "本轮已取消。", _clientMessageId: "u", _errorCode: "user_cancelled" }),
    ];
    expect(finals(msgs)).toEqual([]);
  });

  test("live stop row keeps copy / more: copy takes the turn's last text, rows stay in place", () => {
    const msgs = [
      mk("user", { id: "u", text: "问" }),
      mk("assistant", { id: "n1", text: "我先读请求", _clientMessageId: "u" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, _clientMessageId: "u" }),
      mk("assistant", { id: "n2", text: "再看结尾", _clientMessageId: "u" }),
      mk("tool", { id: "t2", toolName: "Bash", _completed: true, cancelled: true, _clientMessageId: "u" }),
      mk("assistant", { id: "stop", text: "本轮已取消。", _clientMessageId: "u", _errorCode: "user_cancelled" }),
    ];
    const out = splitStoppedNarration(msgs);
    expect(out.map((m) => m.id)).toEqual(["u", "n1", "t1", "n2", "t2", "stop"]);
    expect(out[5]!._stopCopyText).toBe("再看结尾");
    expect(out[5]!.text).toBe("本轮已取消。");
    expect(msgs[5]!._stopCopyText).toBeUndefined();
  });

  test("a stop before any text has nothing to copy", () => {
    const msgs = [
      mk("user", { id: "u", text: "问" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, cancelled: true, _clientMessageId: "u" }),
      mk("assistant", { id: "stop", text: "本轮已取消。", _clientMessageId: "u", _errorCode: "user_cancelled" }),
    ];
    expect(splitStoppedNarration(msgs)).toBe(msgs);
  });

  test("stopped mid-answer: text with no step after it stays the answer, stamp is not split", () => {
    const tape = [
      mk("user", { id: "u", text: "问" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, _clientMessageId: "u" }),
      mk("assistant", { id: "a", text: "答案的前半段", _clientMessageId: "u", _errorCode: "USER_CANCELLED" }),
    ];
    expect(splitStoppedNarration(tape)).toBe(tape);
    const live = [
      mk("user", { id: "u", text: "问" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, _clientMessageId: "u" }),
      mk("assistant", { id: "a", text: "答案的前半段", _clientMessageId: "u" }),
      mk("assistant", { id: "stop", text: "本轮已取消。", _clientMessageId: "u", _errorCode: "user_cancelled" }),
    ];
    expect(finals(live)).toEqual([2]);
  });

  test("a turn that was not stopped keeps its last text as the answer even with a late step", () => {
    const msgs = [
      mk("user", { id: "u", text: "问" }),
      mk("assistant", { id: "a", text: "答", _clientMessageId: "u" }),
      mk("plan", { id: "p", _clientMessageId: "u" }),
    ];
    expect(finals(msgs)).toEqual([1]);
  });

  test("a stop in another turn does not touch this turn", () => {
    const msgs = [
      mk("user", { id: "u1", text: "问1" }),
      mk("assistant", { id: "a1", text: "答1", _clientMessageId: "u1" }),
      mk("plan", { id: "p1", _clientMessageId: "u1" }),
      mk("user", { id: "u2", text: "问2" }),
      mk("assistant", { id: "n2", text: "先看看", _clientMessageId: "u2" }),
      mk("tool", { id: "t2", toolName: "Bash", _completed: true, _clientMessageId: "u2" }),
      mk("assistant", { id: "stop", text: "", _clientMessageId: "u2", _errorCode: "user_cancelled" }),
    ];
    expect(finals(msgs)).toEqual([1]);
  });

  test("OCV5-1020: deduplicateUserStopRows collapses duplicate stop rows in one turn, keeping authoritative tape row and preserving separate turns", () => {
    const msgs = [
      mk("user", { id: "u1", text: "问1" }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, _clientMessageId: "u1" }),
      mk("assistant", {
        id: "srv-u1-stop",
        text: "本轮已由用户停止。",
        _errorDetail: "本轮已由用户停止。",
        _clientMessageId: "u1",
        _source: "server",
        _turnTapeId: "tape-1",
        _turnTapeComplete: true,
        _errorCode: "USER_CANCELLED",
        usage: { traceId: "trace-1", totalTokens: 100 },
      }),
      mk("assistant", {
        id: "local-u1-stop-dup",
        text: "本轮已取消。",
        _clientMessageId: "u1",
        _errorCode: "user_cancelled",
        _stopCopyText: "之前的部分旁白",
      }),
      mk("user", { id: "u2", text: "问2" }),
      mk("assistant", { id: "u2-mid", text: "答案前半段", _clientMessageId: "u2", _errorCode: "USER_CANCELLED" }),
      mk("assistant", { id: "u2-dup", text: "本轮已取消。", _clientMessageId: "u2", _errorCode: "user_cancelled" }),
      mk("user", { id: "u3", text: "问3" }),
      mk("assistant", { id: "u3-stop", text: "本轮已取消。", _clientMessageId: "u3", _errorCode: "stopped" }),
    ];
    const out = deduplicateUserStopRows(msgs);
    expect(out.map((m) => m.id)).toEqual(["u1", "t1", "srv-u1-stop", "u2", "u2-mid", "u3", "u3-stop"]);
    expect(out.find((m) => m.id === "srv-u1-stop")?._stopCopyText).toBe("之前的部分旁白");
  });
});

describe("OCV5-525 visible final answer", () => {
  test("standalone input prediction never displaces the completed task summary", () => {
    const messages = [
      mk("user", { id: "u525", text: "接手任务" }),
      mk("assistant", { text: "方案已复核，修改已推送。", _clientMessageId: "u525", _orderSeq: 203 }),
      mk("tool", { toolName: "Bash", _completed: true, _clientMessageId: "u525", _orderSeq: 206 }),
      mk("assistant", { text: '```ui\n{"type":"next","text":"通过"}\n```', _clientMessageId: "u525", _orderSeq: 208 }),
    ];
    expect(finals(messages)).toEqual([1]);
    expect(finals([messages[0]!, messages[3]!, messages[1]!, messages[2]!])).toEqual([2]);
  });
  test("legacy prediction-only tail is not an answer; mixed prose and visible UI still are", () => {
    const hidden = '```ui\n{"type":"prediction","text":"通过"}\n```';
    expect(finals([mk("user"), mk("assistant", { text: "总结" }), mk("assistant", { text: hidden })])).toEqual([1]);
    expect(finals([mk("user"), mk("assistant", { text: hidden })])).toEqual([]);
    for (const text of [`总结\n${hidden}`, '```ui\n{"type":"suggestions","items":["继续"]}\n```', '```json\n{"type":"next","text":"示例"}\n```']) {
      expect(finals([mk("user"), mk("assistant", { text })])).toEqual([1]);
    }
  });
});

test("mixed legacy and owned bodies share a single rating; a hidden control cannot take it", () => {
  const messages = [
    mk("user", { id: "u1" }),
    mk("assistant", { text: "legacy" }),
    mk("assistant", { text: "answer", _clientMessageId: "u1" }),
    mk("assistant", { text: "later legacy" }),
    mk("user", { id: "u2" }),
    mk("assistant", { text: "visible" }),
    mk("assistant", { text: '~~~ui\n{"type":"next"}\n~~~', _clientMessageId: "u2" }),
  ];
  expect(finals(messages)).toEqual([2, 5]);
  expect(projectVisibleAssistantRows(messages)).toEqual(messages.slice(0, -1));
});

test("OCV5-525: view projection preserves total charge, trace, delegates and truncation without changing call usage", () => {
  const usage = { costCredits: "583", traceId: "trace525", delegates: [{ agentId: "reviewer", costCredits: "560" }] };
  const ownCall = { callId: "call203", targetIds: ["answer525"], usage: { inputTokens: 2, outputTokens: 800, totalTokens: 802 } };
  const messages = [
    mk("user", { id: "u525" }),
    mk("assistant", { id: "answer525", text: "完整总结", _clientMessageId: "u525", _callUsage: ownCall }),
    mk("assistant", { text: '```ui\n{"type":"next","text":"通过"}\n```', _clientMessageId: "u525", usage, _truncated: "pause_turn" }),
  ];
  const before = JSON.stringify(messages);
  const projected = projectVisibleAssistantRows(messages);
  expect(projected).toHaveLength(2);
  expect(projected[1]?.usage).toEqual(usage);
  expect(projected[1]?._callUsage).toBe(ownCall);
  expect(projected[1]?._truncated).toBe("pause_turn");
  expect(projected[1]?.id).toBe("answer525");
  expect(JSON.stringify(messages)).toBe(before);
});

test("OCV5-525: projection never replaces a newer final snapshot with an older prediction", () => {
  const control = (seq: number, costCredits: string) => mk("assistant", { text: '```ui\n{"type":"next","text":"通过"}\n```', _clientMessageId: "u525", _orderSeq: seq, usage: { costCredits } });
  const user = mk("user", { id: "u525" });
  const answer = mk("assistant", { text: "总结", _clientMessageId: "u525", _orderSeq: 10, usage: { costCredits: "100" } });
  expect(projectVisibleAssistantRows([user, control(2, "20"), answer])[1]?.usage?.costCredits).toBe("100");
  expect(projectVisibleAssistantRows([user, control(30, "300"), answer, control(20, "200")])[1]?.usage?.costCredits).toBe("300");
  const onlyControl = [user, control(2, "20")];
  expect(projectVisibleAssistantRows(onlyControl)).toEqual(onlyControl);
});

test("OCV5-525: shared tape order uses record ordinal even when timestamps run backwards", () => {
  const shared = { _clientMessageId: "u525", _turnTapeId: "tape525", _orderSeq: 9 };
  const messages = [
    mk("user", { id: "u525" }),
    mk("assistant", { ...shared, text: "总结", _turnTapeOrdinal: 203, ts: 3000, usage: { costCredits: "100" } }),
    mk("assistant", { ...shared, text: '```ui\n{"type":"next","text":"通过"}\n```', _turnTapeOrdinal: 208, ts: 2000, usage: { costCredits: "583" } }),
  ];
  expect(projectVisibleAssistantRows(messages)[1]?.usage?.costCredits).toBe("583");
});

test("OCV5-525: recovery lineage keeps one visible answer and the child's terminal usage", () => {
  const rows = [
    mk("user", { id: "source525" }),
    mk("assistant", { text: "完整总结", _clientMessageId: "source525" }),
    mk("user", { id: "child525", _automaticRecovery: true, _recoveryOfClientMessageId: "source525" }),
    mk("assistant", { text: '```ui\n{"type":"next","text":"通过"}\n```', _clientMessageId: "child525", usage: { costCredits: "583" } }),
  ];
  const projected = projectVisibleAssistantRows(rows);
  expect(projected.filter((m) => m.role === "assistant")).toHaveLength(1);
  expect(projected[1]?.usage?.costCredits).toBe("583");
});

test("OCV5-525: late truncation and earlier charge snapshots transfer independently in shuffled history", () => {
  const owner = { _clientMessageId: "u525" };
  const user = mk("user", { id: "u525" });
  const answer = mk("assistant", { ...owner, text: "总结", _orderSeq: 1 });
  const truncation = mk("assistant", { ...owner, text: '```ui\n{"type":"next","text":"通过"}\n```', _orderSeq: 3, _truncated: "pause_turn" });
  const charge = mk("assistant", { ...owner, text: '```ui\n{"type":"next","text":"通过"}\n```', _orderSeq: 2, usage: { costCredits: "583", traceId: "t" } });
  for (const controls of [[truncation, charge], [charge, truncation]]) {
    const projected = projectVisibleAssistantRows([user, answer, ...controls]);
    expect(projected[1]?.usage).toEqual(charge.usage);
    expect(projected[1]?._truncated).toBe("pause_turn");
  }
});

describe("OCV5-1602: a settled prediction is not an answer", () => {
  const hint = '~~~ui\n{"type":"next","text":"再试一次"}\n~~~';
  const user = mk("user", { id: "prompt-1602", status: "replied" });
  const control = mk("assistant", {
    id: "control-1602", _clientMessageId: user.id, text: hint,
    _turnTapeComplete: true, _turnTapeOrdinal: 3, _turnTapeId: "tape-1602",
    usage: { costCredits: "3", traceId: "test-1602" },
  });
  const notice = "本轮未能产出可见回复，已结束，可重试或继续";
  test("history: only the projection gets a notice, never the stored text or usage", () => {
    const before = JSON.stringify(control);
    const rows = projectVisibleAssistantRows([user, control]);
    expect(rows[1]).toEqual({ ...control, text: notice });
    expect(rows[1]?.usage).toBe(control.usage);
    expect(finals(rows)).toEqual([]);
    expect(JSON.stringify(control)).toBe(before);
  });
  test("a sealed live row is eligible, a streaming row and a pending recovery are not", () => {
    const stream = mk("assistant", { text: hint, _clientMessageId: user.id });
    expect(projectVisibleAssistantRows([user, stream])[1]).toBe(stream);
    expect(projectVisibleAssistantRows([user, { ...stream, completedAt: 1001 }])[1]?.text).toBe(notice);
    for (const patch of [
      { _automaticRecoveryDecisionPending: true }, { _payloadDeferred: true },
      { _truncated: "max_tokens" }, { _errorCode: "USER_CANCELLED" },
      { _dispatchOutcome: "interrupted" }, { cronPush: true },
    ]) {
      const row = { ...control, ...patch };
      expect(projectVisibleAssistantRows([user, row])[1]).toBe(row);
    }
  });
  test("an earlier answer, a later real answer or an existing error never gains an empty notice", () => {
    const answer = mk("assistant", { text: "2", _clientMessageId: user.id });
    for (const rows of [[user, answer, control], [user, control, answer]]) {
      expect(projectVisibleAssistantRows(rows).map(m => m.text)).toEqual(["", "2"]);
    }
    for (const sibling of [
      mk("assistant", { _errorCode: "USER_CANCELLED" }),
      mk("assistant", { _payloadDeferred: true }),
      mk("assistant", { text: notice }),
    ]) {
      const rows = [user, sibling, control];
      expect(projectVisibleAssistantRows(rows)).toEqual(rows);
    }
    const valid = { ...control, text: "2\n\n" + hint };
    expect(projectVisibleAssistantRows([user, valid])[1]).toBe(valid);
  });
  test("at most one notice per owner and never confuse a previous turn with this one", () => {
    const older = { ...control, id: "older", _turnTapeOrdinal: 1, ts: 2000 };
    const prev = mk("user", { id: "previous" });
    const rows = projectVisibleAssistantRows([prev, mk("assistant", { text: "前一轮" }), user, older, control]);
    expect(rows.filter(r => r.text === notice).map(r => r.id)).toEqual([control.id]);
    expect(rows[1]?.text).toBe("前一轮");
  });
});
