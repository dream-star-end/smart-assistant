import { USER_ERROR_CATALOG } from "@openclaude/protocol/browser";
import { describe, expect, test } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { EMPTY_COMPLETED_TURN_NOTICE } from "../../lib/chat/sanitizeChatMessages";
import { projectTimelineMessages, timelineMessagesFingerprint } from "./timelineProjection";

function mk(role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: Math.random().toString(36).slice(2), role, text: "", ts: 1000, ...extra };
}

describe("streaming projection prefix snapshots", () => {
  test("keeps the compact fingerprint deterministic and distinguishes same-length mid-text edits without message revision", () => {
    const row = mk("assistant", {
      id: "x", text: "Fix port 8081 in config", _errorCode: "oops", _turnTapeComplete: true, _turnTapeId: "t", _turnKey: "k",
      usage: { costCredits: "3", traceId: "request" },
    });
    const fp1 = timelineMessagesFingerprint([row]);
    expect(fp1).not.toContain("Fix port 8081");
    expect(timelineMessagesFingerprint([row])).toBe(fp1);

    const edited = { ...row, text: "Fix port 8082 in config" };
    expect(timelineMessagesFingerprint([edited])).not.toBe(fp1);
  });

  test("OCV5-1729: caches text stamps across 100x50KB re-renders while still catching single-char mid-text edits", () => {
    const bigBody = `${"a".repeat(25_000)}X${"b".repeat(25_000)}`;
    const rows = Array.from({ length: 100 }, (_, i) =>
      mk("assistant", { id: `m-${i}`, text: `${bigBody}-${i}` }),
    );
    // Warm the cache on first pass
    const first = timelineMessagesFingerprint(rows);
    // Repeated re-renders on unchanged 100x50KB messages must hit cache and stay fast
    const t0 = performance.now();
    for (let k = 0; k < 5; k += 1) {
      expect(timelineMessagesFingerprint(rows)).toBe(first);
    }
    const avgMs = (performance.now() - t0) / 5;
    expect(avgMs).toBeLessThan(10);

    // Mutating a single character in the middle of one 50KB message invalidates immediately
    rows[42]!.text = `${"a".repeat(25_000)}Y${"b".repeat(25_000)}-42`;
    expect(timelineMessagesFingerprint(rows)).not.toBe(first);
  });

  test("same-length prefix edits outside the three sampled characters update fingerprint and visibility", () => {
    const user = mk("user", { id: "u", text: "问题" });
    const notice = mk("system", {
      id: "compact", text: "已自动整理较早对话，可继续无缝聊下去", _contextCompaction: { engine: "ccb" },
    });
    const tail = mk("assistant", { id: "a", text: "回答", _clientMessageId: user.id });
    const rows = [user, notice, tail];
    const sampled = timelineMessagesFingerprint(rows);
    const first = projectTimelineMessages(rows, "prefix-edit");
    expect(first.renderableMessages.map((m) => m.id)).toEqual(["u", "a"]);

    notice.text = "已手动整理较早对话，可继续无缝聊下去";
    expect(timelineMessagesFingerprint(rows)).not.toBe(sampled);
    tail.text = "回答继续";
    const updated = projectTimelineMessages(rows, "prefix-edit");
    expect(updated.renderableMessages.map((m) => m.id)).toEqual(["u", "compact", "a"]);
    notice.text = "已自动整理较早对话，可继续无缝聊下去";
    expect(projectTimelineMessages(rows, "prefix-edit").renderableMessages.map((m) => m.id)).toEqual(["u", "a"]);
  });

  test("only the same session reuses a clean prefix; nested in-place changes invalidate it", () => {
    const user = mk("user", { id: "u", text: "question" });
    const usage = { costCredits: "1", traceId: "trace" };
    const previous = mk("assistant", { id: "prev", text: "history", usage, _clientMessageId: user.id });
    const next = mk("user", { id: "u2", text: "follow-up" });
    const tail = mk("assistant", { id: "a", text: "answer", _clientMessageId: next.id });
    const rows = [user, previous, next, tail];
    const first = projectTimelineMessages(rows, "prefix-one");
    const other = projectTimelineMessages(rows, "prefix-two");
    expect(other.failureIsPresentedBelow).not.toBe(first.failureIsPresentedBelow);
    tail.text = "answer delta";
    const delta = projectTimelineMessages(rows, "prefix-one");
    expect(delta.failureIsPresentedBelow).toBe(first.failureIsPresentedBelow);
    expect(delta.renderableMessages.at(-1)?.text).toBe("answer delta");
    usage.costCredits = "2";
    const updated = projectTimelineMessages(rows, "prefix-one");
    expect(updated.failureIsPresentedBelow).not.toBe(first.failureIsPresentedBelow);
    expect(projectTimelineMessages(rows, "prefix-two").failureIsPresentedBelow).not.toBe(other.failureIsPresentedBelow);
    expect(projectTimelineMessages(rows, "prefix-one").failureIsPresentedBelow).toBe(updated.failureIsPresentedBelow);
  });
});

test("paint-window lookups reuse the projected failure owners until the next publication", () => {
  const user = mk("user", { id: "u", text: "task" });
  const retry = mk("user", {
    id: "retry", text: "continue", _automaticRecovery: true, _recoveryOfClientMessageId: user.id,
  });
  const failure = mk("assistant", {
    id: "error", _clientMessageId: retry.id, _errorCode: "RUNNER_CRASHED",
    _errorHeldForRecovery: true, _errorCardSnapshot: { disposition: "silent" },
  });
  const messages = [user, retry, failure];
  const first = projectTimelineMessages(messages, "s");
  expect(first.failureIsPresentedBelow(user)).toBe(false);
  expect(first.failureIsPresentedBelow(failure)).toBe(false);
  let reads = 0;
  Object.defineProperty(failure, "_errorCode", {
    enumerable: true,
    get() { reads++; return "RUNNER_CRASHED"; },
  });
  for (let i = 0; i < 20; i++) expect(first.failureIsPresentedBelow(user)).toBe(false);
  expect(reads).toBe(0);
  failure._errorHeldForRecovery = undefined;
  failure._errorCardSnapshot = { disposition: "card", tone: "red", title: "失败", message: "重试失败" };
  expect(projectTimelineMessages(messages, "s").failureIsPresentedBelow(user)).toBe(true);
});

describe("projectTimelineMessages OCV5-940 empty-turn notice & visible-fallback reconciliation", () => {
  test("reproduces webmx01t0vlaqnqkp: hides unkeyed t18 empty notice when visible-fallback interrupted follows in same user turn", () => {
    const messages: ChatMessage[] = [
      mk("user", {
        id: "m-mx0lwp28-39-6gxp",
        text: "要宣传这个网站，请制作文案和介绍图片，将内容通过微博插件发布到微博上。",
        ts: 1795882290737,
        _source: "server",
        _seq: 61,
        _orderSeq: 35,
      }),
      mk("assistant", {
        id: "srv-webmx01t0vlaqnqkp-main-t18",
        text: EMPTY_COMPLETED_TURN_NOTICE,
        ts: 1795882301405,
        _source: "server",
        _turnTapeId: "7f022bcc4620984adba3b526114290356a3689c472400b40e909326c43344308",
        _turnTapeComplete: true,
        _seq: 63,
        _orderSeq: 36,
      }),
      mk("assistant", {
        id: "visible-fallback:c5bc6b8b-8de6-495b-a8fe-219bb68eb083",
        text: "turn interrupted (visible fallback)",
        ts: 1795903903961,
        _source: "server",
        _clientMessageId: "m-mx0lwp28-39-6gxp",
      }),
    ];

    const { renderableMessages } = projectTimelineMessages(messages, "webmx01t0vlaqnqkp");
    expect(renderableMessages.map((m) => m.id)).toEqual([
      "m-mx0lwp28-39-6gxp",
      "visible-fallback:c5bc6b8b-8de6-495b-a8fe-219bb68eb083",
    ]);
    expect(renderableMessages[1]).toMatchObject({
      text: "",
      _errorCode: "TURN_LIMIT",
    });
  });

  test("suppresses synthetic empty notice and _emptyTurn across recovery lineage when substantive reply or status record exists", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u-root", text: "继续长任务" }),
      mk("assistant", { id: "empty-1", text: EMPTY_COMPLETED_TURN_NOTICE, _clientMessageId: "u-root" }),
      mk("user", {
        id: "m-recover-1",
        text: "continue",
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "u-root",
      }),
      mk("assistant", { id: "empty-2", text: "空轮", _emptyTurn: true, _clientMessageId: "m-recover-1" }),
      mk("assistant", { id: "real-answer", text: "最终可见总结", _clientMessageId: "m-recover-1" }),
    ];

    const { renderableMessages } = projectTimelineMessages(messages, "sess-rec");
    expect(renderableMessages.map((m) => m.id)).toEqual(["u-root", "real-answer"]);
  });

  test("retains standalone synthetic empty notice (including alongside tool/thinking steps) when no reply or error card exists", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u-only-empty", text: "执行脚本" }),
      mk("thinking", { id: "th-1", text: "检查状态", _clientMessageId: "u-only-empty" }),
      mk("tool", { id: "tool-1", toolName: "Bash", _completed: true, _clientMessageId: "u-only-empty" }),
      mk("assistant", { id: "srv-empty", text: EMPTY_COMPLETED_TURN_NOTICE, _clientMessageId: "u-only-empty" }),
    ];

    const { renderableMessages } = projectTimelineMessages(messages, "sess-standalone");
    expect(renderableMessages.map((m) => m.id)).toEqual([
      "u-only-empty",
      "th-1",
      "tool-1",
      "srv-empty",
    ]);
  });
});

describe("projectTimelineMessages OCV5-1132 recovery give-up & context-rebuilt reconciliation", () => {
  test("reproduces webmxe3y84gt372ga 7-message topology: 0 ctxrebuild dividers + 1 merged give-up card retaining errorCode & requestId", () => {
    const traceId = "7fdcb6a90123456789abcdef01234567";
    const messages: ChatMessage[] = [
      mk("user", {
        id: "m-mxe3zar6-4n-6osu",
        text: "帮我检查远端执行环境状态",
        ts: 1000,
        status: "error",
      }),
      mk("user", {
        id: "m-recover-3sbfz0u520jbl",
        text: "continue",
        ts: 2000,
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "m-mxe3zar6-4n-6osu",
        _automaticRecoveryRootClientMessageId: "m-mxe3zar6-4n-6osu",
        _automaticRecoveryAttempt: 1,
      }),
      mk("system", {
        id: "sys-ctxrebuild-webmxe3y84gt372ga-nm-recover-3sbfz0u520jbl:main",
        text: "原会话没能直接续上，已用最近 1 条对话重建上下文。更早的细节助手可能记不全，如需引用旧内容可直接粘贴。",
        ts: 2010,
        _source: "local",
      }),
      mk("user", {
        id: "m-recover-2t9gvxy3jsnhf",
        text: "continue",
        ts: 3000,
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "m-recover-3sbfz0u520jbl",
        _automaticRecoveryRootClientMessageId: "m-mxe3zar6-4n-6osu",
        _automaticRecoveryAttempt: 2,
      }),
      mk("system", {
        id: "sys-ctxrebuild-webmxe3y84gt372ga-nm-recover-2t9gvxy3jsnhf:main",
        text: "原会话没能直接续上，已用最近 2 条对话重建上下文。更早的细节助手可能记不全，如需引用旧内容可直接粘贴。",
        ts: 3010,
        _source: "local",
      }),
      mk("assistant", {
        id: "srv-webmxe3y84gt372ga-main-t3",
        text: "",
        ts: 3100,
        _source: "server",
        _clientMessageId: "m-recover-2t9gvxy3jsnhf",
        _errorCode: "RUNNER_CRASHED",
        _errorDetail: "REMOTE_TOOL_SOCKET_EXIT_UNKNOWN",
        usage: { traceId },
      }),
      mk("assistant", {
        id: "m-recovery-giveup-m-mxe3zar6-4n-6osu",
        text: "自动恢复已停止：连续多次从断点恢复都没有取得进展，为避免重复执行已暂停。请直接再发一条消息继续，或新开一个会话。",
        ts: 3200,
        _source: "server",
        _clientMessageId: "m-mxe3zar6-4n-6osu",
        _userError: USER_ERROR_CATALOG.automatic_retry_paused,
      }),
    ];

    const projection = projectTimelineMessages(messages, "webmxe3y84gt372ga");
    expect(projection.renderableMessages.map((m) => m.id)).toEqual([
      "m-mxe3zar6-4n-6osu",
      "m-recovery-giveup-m-mxe3zar6-4n-6osu",
    ]);
    const giveUp = projection.renderableMessages[1]!;
    expect(giveUp.usage?.traceId).toBe(traceId);
    expect(giveUp._mergedFailureCause).toMatchObject({
      errorCode: "RUNNER_CRASHED",
      requestId: traceId,
      attemptClientMessageId: "m-recover-2t9gvxy3jsnhf",
    });
    expect(projection.failureIsPresentedBelow(messages[0]!)).toBe(true);
  });

  test("preserves tool output and partial assistant prose while collapsing duplicate error card into m-recovery-giveup", () => {
    const traceId = "abcdef0123456789abcdef0123456789";
    const messages: ChatMessage[] = [
      mk("user", { id: "u-root", text: "分析日志" }),
      mk("user", {
        id: "m-recover-1",
        text: "continue",
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "u-root",
        _automaticRecoveryRootClientMessageId: "u-root",
      }),
      mk("tool", { id: "tool-1", toolName: "Read", _completed: true, _clientMessageId: "m-recover-1" }),
      mk("assistant", {
        id: "srv-partial-err",
        text: "我先检查了日志，定位到并发槽位占满。",
        _source: "server",
        _clientMessageId: "m-recover-1",
        _errorCode: "REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED",
        usage: { traceId },
      }),
      mk("assistant", {
        id: "m-recovery-giveup-u-root",
        text: "自动恢复已停止",
        _source: "server",
        _clientMessageId: "u-root",
        _userError: USER_ERROR_CATALOG.automatic_retry_paused,
      }),
    ];

    const { renderableMessages } = projectTimelineMessages(messages, "sess-partial");
    expect(renderableMessages.map((m) => m.id)).toEqual([
      "u-root",
      "tool-1",
      "srv-partial-err",
      "m-recovery-giveup-u-root",
    ]);
    expect(renderableMessages[2]).toMatchObject({
      _errorHeldForRecovery: true,
      _errorCardSnapshot: { disposition: "silent" },
    });
    expect(renderableMessages[3]!._mergedFailureCause).toMatchObject({
      errorCode: "REMOTE_NODE_PROFILE_CAPACITY_EXHAUSTED",
      requestId: traceId,
      attemptClientMessageId: "m-recover-1",
    });
  });

  test("does not suppress an error from a later manual continuation after m-recovery-giveup", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u-root", text: "初始任务" }),
      mk("user", {
        id: "m-recover-auto",
        text: "continue",
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "u-root",
      }),
      mk("assistant", {
        id: "srv-auto-err",
        text: "",
        _clientMessageId: "m-recover-auto",
        _errorCode: "RUNNER_CRASHED",
      }),
      mk("assistant", {
        id: "m-recovery-giveup-u-root",
        text: "自动恢复已停止",
        _clientMessageId: "u-root",
        _userError: USER_ERROR_CATALOG.automatic_retry_paused,
      }),
      mk("user", {
        id: "u-manual-continue",
        text: "请继续",
        _recoveryOfClientMessageId: "u-root",
      }),
      mk("assistant", {
        id: "srv-manual-err",
        text: "",
        _clientMessageId: "u-manual-continue",
        _errorCode: "UPSTREAM_TIMEOUT",
      }),
    ];

    const { renderableMessages } = projectTimelineMessages(messages, "sess-manual");
    expect(renderableMessages.map((m) => m.id)).toEqual([
      "u-root",
      "m-recovery-giveup-u-root",
      "srv-manual-err",
    ]);
  });

  test("deduplicates adjacent context-rebuilt dividers, hides first-turn empty rebuilds, and keeps productive recovery rebuilds", () => {
    // 1. Adjacent dividers with no visible content between them collapse to 1 (preferring engine-switch).
    const adjacent: ChatMessage[] = [
      mk("user", { id: "u1", text: "第一轮" }),
      mk("assistant", { id: "a1", text: "第一轮回答", _clientMessageId: "u1" }),
      mk("user", { id: "u2", text: "第二轮" }),
      mk("system", {
        id: "sys-ctxrebuild-s1-f1",
        text: "换了模型引擎，已用最近 4 条对话重建上下文。",
      }),
      mk("system", {
        id: "sys-ctxrebuild-s1-f2",
        text: "原会话没能直接续上，已用最近 4 条对话重建上下文。",
      }),
      mk("assistant", { id: "a2", text: "第二轮回答", _clientMessageId: "u2" }),
    ];
    expect(projectTimelineMessages(adjacent, "s1").renderableMessages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "sys-ctxrebuild-s1-f1",
      "a2",
    ]);

    // 2. Brand-new first turn with messageCount <= 1 never displays a misleading rebuild divider.
    const firstTurn: ChatMessage[] = [
      mk("user", { id: "u1", text: "你好" }),
      mk("system", {
        id: "sys-ctxrebuild-s2-f1",
        text: "原会话没能直接续上，已用最近 1 条对话重建上下文。",
      }),
      mk("assistant", { id: "a1", text: "你好！", _clientMessageId: "u1" }),
    ];
    expect(projectTimelineMessages(firstTurn, "s2").renderableMessages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
    ]);

    // 3. Multi-turn session: failed retry 1 divider is suppressed; succeeding retry 2 divider is kept.
    const recovered: ChatMessage[] = [
      mk("user", { id: "u1", text: "第一轮" }),
      mk("assistant", { id: "a1", text: "第一轮回答", _clientMessageId: "u1" }),
      mk("user", { id: "u2", text: "第二轮" }),
      mk("user", {
        id: "m-recover-1",
        text: "continue",
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "u2",
      }),
      mk("system", {
        id: "sys-ctxrebuild-s3-nm-recover-1:main",
        text: "原会话没能直接续上，已用最近 4 条对话重建上下文。",
      }),
      mk("assistant", {
        id: "e1",
        text: "",
        _clientMessageId: "m-recover-1",
        _errorCode: "RUNNER_CRASHED",
      }),
      mk("user", {
        id: "m-recover-2",
        text: "continue",
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "m-recover-1",
        _automaticRecoveryRootClientMessageId: "u2",
      }),
      mk("system", {
        id: "sys-ctxrebuild-s3-nm-recover-2:main",
        text: "原会话没能直接续上，已用最近 4 条对话重建上下文。",
      }),
      mk("assistant", { id: "a2", text: "恢复成功", _clientMessageId: "m-recover-2" }),
    ];
    expect(projectTimelineMessages(recovered, "s3").renderableMessages.map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "sys-ctxrebuild-s3-nm-recover-2:main",
      "a2",
    ]);
  });

  test("reproduces webmxeo7pnfpwg1gf (OCV5-1143): hides context-rebuilt divider on first-turn recovery even when messageCount > 1 and tool steps ran", () => {
    const messages: ChatMessage[] = [
      mk("user", {
        id: "m-mxeo8a0l-d-37zs",
        text: "商业版用户4是要圆桌模式好像有些问题，去看看有啥问题",
        ts: 1000,
      }),
      mk("tool", {
        id: "agy-4efc752d-3",
        toolName: "Bash",
        _completed: true,
        _clientMessageId: "m-mxeo8a0l-d-37zs",
        ts: 1100,
      }),
      mk("assistant", {
        id: "srv-err-1",
        text: "",
        _clientMessageId: "m-mxeo8a0l-d-37zs",
        _errorCode: "UPSTREAM_FAILED",
        _errorHeldForRecovery: true,
        ts: 1200,
      }),
      mk("user", {
        id: "m-recover-2l1ibffj6ts8m",
        text: "↻ 自动从断点继续",
        _automaticRecovery: true,
        _recoveryOfClientMessageId: "m-mxeo8a0l-d-37zs",
        ts: 1300,
      }),
      mk("system", {
        id: "sys-ctxrebuild-webmxeo7pnfpwg1gf-nm-recover-2l1ibffj6ts8m:main",
        text: "原会话没能直接续上，已用最近 4 条对话重建上下文。更早的细节助手可能记不全，如需引用旧内容可直接粘贴。",
        _source: "local",
        _clientMessageId: "m-recover-2l1ibffj6ts8m",
        ts: 1310,
      }),
      mk("tool", {
        id: "agy-ec3e1680-5",
        toolName: "Bash",
        _completed: true,
        _clientMessageId: "m-recover-2l1ibffj6ts8m",
        ts: 1400,
      }),
      mk("assistant", {
        id: "a1-final",
        text: "已排查完毕",
        _clientMessageId: "m-recover-2l1ibffj6ts8m",
        ts: 1500,
      }),
    ];

    const ids = projectTimelineMessages(messages, "webmxeo7pnfpwg1gf").renderableMessages.map(
      (m) => m.id,
    );
    expect(ids).not.toContain("sys-ctxrebuild-webmxeo7pnfpwg1gf-nm-recover-2l1ibffj6ts8m:main");
    expect(ids).toEqual(["m-mxeo8a0l-d-37zs", "agy-4efc752d-3", "agy-ec3e1680-5", "a1-final"]);
  });

  test("OCV5-1143: hides first-turn recovery divider even before the synthetic m-recover user row is present in messages", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u1", text: "帮我查一下状态", ts: 1000 }),
      mk("tool", { id: "t1", toolName: "Bash", _completed: true, _clientMessageId: "u1", ts: 1100 }),
      mk("system", {
        id: "sys-ctxrebuild-s-live-nm-recover-live1:main",
        text: "原会话没能直接续上，已用最近 4 条对话重建上下文。",
        _source: "local",
        _clientMessageId: "m-recover-live1",
        ts: 1200,
      }),
      mk("tool", {
        id: "t2",
        toolName: "Bash",
        _completed: true,
        _clientMessageId: "m-recover-live1",
        ts: 1300,
      }),
    ];

    const ids = projectTimelineMessages(messages, "s-live").renderableMessages.map((m) => m.id);
    expect(ids).toEqual(["u1", "t1", "t2"]);
  });

  test("tail streaming delta and tool append fast path stay exact and invalidate on prefix replacement", () => {
    const u1 = mk("user", { id: "u1", text: "你好", ts: 1000 });
    const a1 = mk("assistant", { id: "a1", text: "首字", _clientMessageId: "u1", ts: 1100 });
    const messages: ChatMessage[] = [u1, a1];

    const p1 = projectTimelineMessages(messages, "sess-fast-path");
    expect(p1.renderableMessages.map((m) => `${m.id}:${m.text}`)).toEqual(["u1:你好", "a1:首字"]);

    // In-place tail delta hits fast path
    a1.text = "首字+续写";
    const p2 = projectTimelineMessages(messages, "sess-fast-path");
    expect(p2.renderableMessages.map((m) => `${m.id}:${m.text}`)).toEqual(["u1:你好", "a1:首字+续写"]);

    // Tail tool append hits fast path
    const t1 = mk("tool", { id: "t1", toolName: "Read", _clientMessageId: "u1", ts: 1200 });
    messages.push(t1);
    const p3 = projectTimelineMessages(messages, "sess-fast-path");
    expect(p3.renderableMessages.map((m) => m.id)).toEqual(["u1", "a1", "t1"]);

    // Replacing prefix object with different inputJson invalidates fast path cleanly
    const a1Replaced = mk("assistant", { id: "a1", text: "首字+续写", _clientMessageId: "u1", ts: 1100, inputJson: { changed: true } });
    const p4 = projectTimelineMessages([u1, a1Replaced, t1], "sess-fast-path");
    expect(p4.renderableMessages[1]).toBe(a1Replaced);
  });
});
