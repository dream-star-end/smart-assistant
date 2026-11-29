import { describe, expect, test } from "vitest";
import { EMPTY_COMPLETED_TURN_NOTICE, sanitizeChatMessages } from "./sanitizeChatMessages";

describe("sanitizeChatMessages", () => {
  test("missing id becomes a stable placeholder and neighbors stay intact", () => {
    const out = sanitizeChatMessages([
      { id: "ok-1", role: "user", text: "before", ts: 1 },
      { role: "assistant", text: "broken", ts: 2 },
      { id: "ok-2", role: "assistant", text: "after", ts: 3 },
    ], "sess-1");
    expect(out).toHaveLength(3);
    expect(out[0]?.id).toBe("ok-1");
    expect(out[0]?.text).toBe("before");
    expect(out[1]?.id).toMatch(/^corrupt:sess-1:/);
    expect(out[1]?.role).toBe("system");
    expect(out[1]?._corruptPlaceholder).toBe(true);
    expect(out[1]?.text).toBe("该条内容暂时无法显示");
    expect(out[1]?.text).not.toMatch(/id|数据结构/i);
    expect(out[2]?.id).toBe("ok-2");
    expect(out[2]?.text).toBe("after");
  });

  test("deep-malformed plan steps:[null] becomes a placeholder and neighbors stay intact", () => {
    const out = sanitizeChatMessages([
      { id: "ok-1", role: "user", text: "before", ts: 1 },
      { id: "plan-bad", role: "plan", text: "计划", ts: 2, steps: [null] },
      { id: "ok-2", role: "assistant", text: "after", ts: 3 },
    ], "sess-deep");
    expect(out).toHaveLength(3);
    expect(out[0]?.id).toBe("ok-1");
    expect(out[1]?.role).toBe("system");
    expect(out[1]?._corruptPlaceholder).toBe(true);
    expect(out[1]?.text).toBe("该条内容暂时无法显示");
    expect(out[1]?.text).not.toMatch(/id|数据结构/i);
    expect(out[2]?.id).toBe("ok-2");
    expect(out[2]?.text).toBe("after");
  });

  test("normalizes legacy visible-fallback interrupted and completed placeholders", () => {
    const out = sanitizeChatMessages([
      {
        id: "visible-fallback:c5bc6b8b-8de6-495b-a8fe-219bb68eb083",
        role: "assistant",
        text: "turn interrupted (visible fallback)",
        ts: 1795903903961,
        _clientMessageId: "m-mx0lwp28-39-6gxp",
      },
      {
        id: "visible-fallback:done-uuid",
        role: "assistant",
        text: "turn completed (visible fallback)",
      },
      {
        id: "visible-fallback:partial-uuid",
        role: "assistant",
        text: "已保留的部分文本",
        _errorCode: "LIVENESS_TIMEOUT",
        ts: 3,
      },
    ], "webmx01t0vlaqnqkp");

    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({
      id: "visible-fallback:c5bc6b8b-8de6-495b-a8fe-219bb68eb083",
      role: "assistant",
      text: "",
      _errorCode: "TURN_LIMIT",
      _clientMessageId: "m-mx0lwp28-39-6gxp",
    });
    expect(out[1]).toMatchObject({
      id: "visible-fallback:done-uuid",
      role: "assistant",
      text: EMPTY_COMPLETED_TURN_NOTICE,
      ts: 0,
    });
    expect(out[1]?._errorCode).toBeUndefined();
    expect(out[2]).toMatchObject({
      id: "visible-fallback:partial-uuid",
      role: "assistant",
      text: "已保留的部分文本",
      _errorCode: "LIVENESS_TIMEOUT",
    });
  });
});
