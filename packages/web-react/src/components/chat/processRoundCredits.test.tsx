import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { ProcessDisclosure, processRoundCredits, type ProcessSection } from "./ProcessDisclosure";

afterEach(cleanup);

function assistant(id: string, credits?: string): ChatMessage {
  return {
    id,
    role: "assistant",
    text: "done",
    ts: 1_700_000_000_000,
    ...(credits ? { usage: { costCredits: credits } } : {}),
  };
}

const section: ProcessSection<string> = {
  key: "s",
  narrative: false,
  goal: false,
  items: ["tool"],
  messages: [{ id: "tool", role: "tool", text: "figcheck", ts: 1_700_000_000_000 }],
};

describe("processRoundCredits", () => {
  test("a finished turn shows the answer label", () => {
    expect(processRoundCredits({
      active: false,
      sectionMessages: section.messages,
      following: [assistant("answer", "132")],
    })).toBe("132");
  });

  test("a live turn shows the settled total and hides zero", () => {
    expect(processRoundCredits({
      active: true,
      settledCredits: "132",
      sectionMessages: section.messages,
      following: [assistant("answer", "97")],
    })).toBe("132");
    expect(processRoundCredits({
      active: true,
      settledCredits: "0",
      sectionMessages: [],
    })).toBeNull();
  });

  test("does not add the answer total on top of the same figure inside the section", () => {
    expect(processRoundCredits({
      active: false,
      sectionMessages: [assistant("inside", "132")],
      following: [assistant("answer", "132")],
    })).toBe("132");
  });
});

describe("ProcessDisclosure round header", () => {
  test("shows 本轮 132 积分 after refresh and while the turn is live", () => {
    const { rerender } = render(
      <ProcessDisclosure
        sections={[section]}
        active={false}
        open={false}
        setOpen={() => {}}
        detailOpen={() => false}
        setDetailOpen={() => {}}
        renderItem={() => null}
        keyOf={(item) => item}
        messagesOf={() => section.messages}
        bounds={{ startedAt: 1, endedAt: 2, following: [assistant("answer", "132")] }}
      />,
    );
    expect(screen.getByTestId("process-round-credits").textContent).toBe("本轮 132 积分");
    rerender(
      <ProcessDisclosure
        sections={[section]}
        active
        open={false}
        setOpen={() => {}}
        detailOpen={() => false}
        setDetailOpen={() => {}}
        renderItem={() => null}
        keyOf={(item) => item}
        messagesOf={() => section.messages}
        activity={{ startedAt: 1, agentName: "助手", settledCredits: "132" }}
      />,
    );
    expect(screen.getByTestId("process-round-credits").textContent).toBe("本轮 132 积分");
  });
});

describe("assistant receipts are not task results", () => {
  test.each([
    ["mcp__openclaude-memory__assistant_dispatch_async", { ok: true, jobId: "job", status: "running" }, "已转交后台"],
    ["assistant_dispatch_async", { ok: true, status: "needs_user", requiresConfirmation: true }, "待确认"],
    ["assistant_dispatch_async", { ok: true, status: "direct_reply" }, "完成"],
    ["assistant_session_send_async", { ok: true, status: "queued", jobId: "as-1" }, "消息已送达"],
    ["assistant_dispatch_async", {}, "后台安排"],
    ["mcp__openclaude_memory__send_to_agent", { jobId: "job", status: "running" }, "已转交后台"],
    ["assistant_dispatch_async", { ok: false }, "未能转交"],
    ["assistant_dispatch_async", { ok: true, status: "needs_user" }, "待补充信息"],
    ["codex:mcpToolCall", {
      type: "mcpToolCall", server: "openclaude_memory", tool: "assistant_dispatch_async",
      result: { content: [{ type: "text", text: JSON.stringify({ ok: true, status: "queued", jobId: "task" }) }] },
    }, "已转交后台"],
    ["Read", { ok: true, status: "running" }, "完成"],
  ] as const)("%s: %j → %s", (toolName, receipt, label) => {
    const messages: ChatMessage[] = [{ ...section.messages[0]!, toolName, output: JSON.stringify(receipt), _completed: true }];
    render(<ProcessDisclosure
      sections={[{ ...section, messages }]} active={false} open={false}
      setOpen={() => {}} detailOpen={() => false} setDetailOpen={() => {}}
      renderItem={() => null} keyOf={item => item} messagesOf={() => messages}
      bounds={{ startedAt: 1, endedAt: 19001, following: [assistant("answer", "5")] }}
    />);
    expect(screen.getByTestId("process-title").textContent).toContain(label);
    if (label !== "完成") {
      expect(screen.getByTestId("process-title").textContent).not.toContain("完成");
      expect(screen.queryByTestId("process-glyph-done")).toBeNull();
    }
    expect(screen.getByTestId("process-round-credits").textContent).toContain("5 积分");
  });
});
