import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { ArtifactInspectContext } from "../tool/context";
import {
  ProcessDisclosure,
  processRoundCredits,
  type ProcessSection,
} from "./ProcessDisclosure";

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

describe("ProcessDisclosure sealedPrefixSig", () => {
  test("前序段非末条并行工具晚完成或补齐输出/错误时，刷新改动文件数与步骤耗时", () => {
    const openPane = vi.fn();

    const baseTs = 1_700_000_000_000;
    const earlyToolRunning: ChatMessage = {
      id: "tool-early",
      role: "tool",
      toolName: "Write",
      text: "Write",
      ts: baseTs,
      _completed: false,
      partialJson: "",
    };
    const lateToolDone: ChatMessage = {
      id: "tool-last",
      role: "tool",
      toolName: "Read",
      text: "Read",
      ts: baseTs + 100,
      _completed: true,
      completedAt: baseTs + 500,
      output: "ok",
    };
    const tailNarrative: ChatMessage = {
      id: "narr-tail",
      role: "assistant",
      text: "正在汇总结果",
      ts: baseTs + 600,
    };

    const buildSections = (early: ChatMessage): ProcessSection<ChatMessage>[] => [
      {
        key: "sec-tools",
        narrative: false,
        goal: false,
        items: [early, lateToolDone],
        messages: [early, lateToolDone],
      },
      {
        key: "sec-tail",
        narrative: true,
        goal: false,
        items: [tailNarrative],
        messages: [tailNarrative],
      },
    ];

    const renderView = (early: ChatMessage) => (
      <ArtifactInspectContext.Provider value={{ openPane }}>
        <ProcessDisclosure
          sections={buildSections(early)}
          active
          open
          setOpen={() => {}}
          detailOpen={() => true}
          setDetailOpen={() => {}}
          renderItem={() => null}
          keyOf={(item) => item.id}
          messagesOf={(item) => [item]}
          activity={{ startedAt: baseTs, agentName: "助手" }}
        />
      </ArtifactInspectContext.Provider>
    );

    const { rerender } = render(renderView(earlyToolRunning));
    expect(screen.queryByTestId("process-pane-changes")).toBeNull();
    expect(screen.queryByTestId("process-group-duration")).toBeNull();

    // 前序段首条工具晚完成（末条 tool-last 保持不变）：改动文件数与步骤耗时必须刷新
    const earlyToolFinished: ChatMessage = {
      ...earlyToolRunning,
      _completed: true,
      completedAt: baseTs + 2_500,
      output: "written",
      partialJson: JSON.stringify({ file_path: "/home/agent/demo.ts", content: "export const x = 1;\n" }),
    };
    rerender(renderView(earlyToolFinished));
    expect(screen.getByTestId("process-pane-changes").textContent).toMatch(/改动\s*1 个文件/);
    expect(screen.getByTestId("process-group-duration").textContent).toBe("2.9 秒");

    // 若该前序工具后续转为 error，改动文件数也随之回退刷新
    const earlyToolFailed: ChatMessage = {
      ...earlyToolFinished,
      error: true,
    };
    rerender(renderView(earlyToolFailed));
    expect(screen.queryByTestId("process-pane-changes")).toBeNull();
  });
});
