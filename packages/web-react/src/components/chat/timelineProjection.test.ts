import { describe, expect, test } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { EMPTY_COMPLETED_TURN_NOTICE } from "../../lib/chat/sanitizeChatMessages";
import { projectTimelineMessages } from "./timelineProjection";

function mk(role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: Math.random().toString(36).slice(2), role, text: "", ts: 1000, ...extra };
}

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
