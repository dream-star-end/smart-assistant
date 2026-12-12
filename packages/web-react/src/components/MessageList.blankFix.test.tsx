import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../lib/chat/model";
import { createStickToBottomController } from "../lib/chat/stickToBottom";
import { PAINT_MIN_ITEMS } from "../lib/chat/timelinePaint";
import { loadBeforeAll } from "../test/moduleLoad";
import { prefetchMarkdownImpl } from "./Markdown";
import { MessageList } from "./MessageRenderer";
import { preloadToolBody } from "./tool/lazyToolBody";

loadBeforeAll(preloadToolBody);
loadBeforeAll(prefetchMarkdownImpl);

afterEach(cleanup);

function mk(role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: extra.id ?? `${role}-${Math.random().toString(36).slice(2, 8)}`,
    role,
    text: extra.text ?? "",
    ts: extra.ts ?? 1_700_000_000_000,
    ...extra,
  };
}

describe("WebChat timeline blank-screen root-cause fixes", () => {
  test("P1: idle TimelineFooter renders null (zero 96px placeholder) and list root has compact small-viewport padding", () => {
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    const view = render(
      <MessageList
        messages={[
          mk("user", { id: "u-1", text: "你好", status: "sent" }),
          mk("assistant", { id: "a-1", text: "最后一条回复正文", _clientMessageId: "u-1" }),
        ]}
        sending={false}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
      { container: scroller },
    );

    const list = screen.getByTestId("timeline-short-list");
    expect(list).toHaveClass("pb-3", "sm:pb-8", "[@media(max-height:500px)]:pb-2");
    expect(screen.queryByTestId("timeline-footer")).toBeNull();
    expect(screen.queryByTestId("turn-activity-footer")).toBeNull();

    // Active turn with visible work keeps turn-activity-footer contract while remaining hidden/zero-height
    view.rerender(
      <MessageList
        messages={[
          mk("user", { id: "u-1", text: "你好", status: "sent" }),
          mk("assistant", { id: "a-1", text: "正在生成回复", _clientMessageId: "u-1" }),
        ]}
        sending
        turnActivity={{ startedAt: Date.now(), agentName: "助手" }}
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
      />,
    );
    const emptyActiveFooter = screen.getByTestId("timeline-footer");
    expect(emptyActiveFooter).toHaveAttribute("data-empty", "true");
    expect(emptyActiveFooter).toHaveClass("hidden", "h-0", "!mt-0");
    expect(screen.getByTestId("turn-activity-footer")).toBeInTheDocument();

    scroller.remove();
  });

  test("P1: suppressed rows (active/cleared goal, auto-compaction system, empty system, active TodoWrite/plan, hidden fallback) never mount 0-height virtual shells", () => {
    const messages: ChatMessage[] = [
      mk("user", { id: "u-keep", text: "正常提问", status: "sent" }),
      mk("goal", { id: "g-active", text: "进行中的目标", goalStatus: "active", cleared: false, _clientMessageId: "u-keep" }),
      mk("goal", { id: "g-cleared", text: "已清除目标", goalStatus: "cleared", cleared: true, _clientMessageId: "u-keep" }),
      mk("system", {
        id: "sys-auto-compact",
        text: "已自动整理较早对话，可继续无缝聊下去",
        _contextCompaction: {
          engine: "ccb",
          strategy: "checkpoint_reset",
          beforeTokens: 150_000,
          afterTokens: 60_000,
        },
      }),
      mk("system", { id: "sys-empty", text: "" }),
      mk("system", {
        id: "sys-ctxcompact-s1-rcompact:1",
        text: "已整理较早对话，原始记录完整保留",
        _contextCompaction: {
          engine: "ccb",
          strategy: "checkpoint_reset",
          beforeTokens: 150_000,
          afterTokens: 60_000,
        },
      }),
      mk("tool", {
        id: "todo-active",
        toolName: "TodoWrite",
        inputJson: { todos: [{ content: "step 1", status: "in_progress" }] },
        _completed: true,
        _clientMessageId: "u-keep",
      }),
      mk("plan", {
        id: "plan-active",
        text: "执行计划",
        steps: [{ step: "步骤 1", status: "inProgress" }],
        _clientMessageId: "u-keep",
      }),
      mk("assistant", {
        id: "a-hidden-fallback",
        text: "未发布兜底",
        _hideUnpublishedFallback: true,
        _clientMessageId: "u-keep",
      }),
      mk("assistant", {
        id: "a-keep",
        text: "可见回答正文",
        _clientMessageId: "u-keep",
      }),
    ];

    // Check raw timeline mode (processDisclosure=false)
    const view = render(
      <MessageList
        messages={messages}
        sending
        processDisclosure={false}
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const keysRaw = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"))
      .map((el) => el.getAttribute("data-chat-virtual-key"));
    expect(keysRaw).toEqual(["u-keep", "sys-ctxcompact-s1-rcompact:1", "a-keep"]);

    // Check processDisclosure=true mode as well
    view.rerender(
      <MessageList
        messages={messages}
        sending={false}
        processDisclosure
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    const keysDisclosed = Array.from(document.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"))
      .map((el) => el.getAttribute("data-chat-virtual-key"));
    expect(keysDisclosed).not.toContain("g-active");
    expect(keysDisclosed).not.toContain("g-cleared");
    expect(keysDisclosed).not.toContain("sys-auto-compact");
    expect(keysDisclosed).not.toContain("sys-empty");
    expect(keysDisclosed).not.toContain("a-hidden-fallback");
    expect(keysDisclosed).toContain("u-keep");
    expect(keysDisclosed).toContain("sys-ctxcompact-s1-rcompact:1");
    expect(keysDisclosed).toContain("a-keep");
  });

  test("P0: collapsing a 15,000px ProcessDisclosure on turn end re-measures cache and prevents spacer height inflation", async () => {
    const stick = createStickToBottomController();
    stick.following.current = false;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    scroller.scrollTop = 0;

    // 85 top-level rows before the active turn so virtual paint window is enabled (>= 80)
    const history: ChatMessage[] = [];
    for (let i = 0; i < 85; i += 1) {
      history.push(mk("user", { id: `hist-u-${i}`, text: `历史问题 ${i}`, status: "sent" }));
    }
    const turnUser = mk("user", { id: "turn-u", text: "跑长任务", status: "sent" });
    const turnTool = mk("tool", {
      id: "turn-tool-1",
      toolName: "Bash",
      inputJson: { command: "echo step" },
      _completed: true,
      output: "ok",
      _clientMessageId: "turn-u",
    });
    const turnAnswer = mk("assistant", {
      id: "turn-a",
      text: "长任务完成",
      _clientMessageId: "turn-u",
    });

    // Mount at bottom with sending=true so the process disclosure starts expanded
    scroller.scrollTop = 18_000;
    const view = render(
      <MessageList
        processDisclosure
        messages={[...history, turnUser, turnTool]}
        sending
        sessionId="sess-collapse-15k"
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
      { container: scroller },
    );

    // Reveal all 85+ items by expanding the local tail window once
    const loadOlderBtn = screen.queryByRole("button", { name: /查看更早历史记录/ });
    if (loadOlderBtn) {
      fireEvent.click(loadOlderBtn);
      await act(async () => {});
    }

    // Scroll to bottom so the process disclosure row is mounted, then mock its expanded height = 15,000px
    scroller.scrollTop = 25_000;
    fireEvent.scroll(scroller);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const processRow = scroller.querySelector<HTMLElement>('[data-chat-virtual-key^="process:"]');
    expect(processRow).not.toBeNull();
    let simulatedHeight = 15_000;
    Object.defineProperty(processRow!, "offsetHeight", {
      configurable: true,
      get: () => simulatedHeight,
    });

    // Trigger a toggle/remeasure while expanded so 15,000px enters rowHeightCacheRef
    const toggle = screen.getByTestId("process-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // Re-render still sending to write 15,000px via useRowMeasureAndSpanAnchorLayoutEffect
    view.rerender(
      <MessageList
        processDisclosure
        messages={[...history, turnUser, turnTool, turnAnswer]}
        sending
        sessionId="sess-collapse-15k"
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
    );

    // Now turn ends: sending flips true -> false, ProcessDisclosure auto-collapses to 48px!
    simulatedHeight = 48;
    view.rerender(
      <MessageList
        processDisclosure
        messages={[...history, turnUser, turnTool, turnAnswer]}
        sending={false}
        sessionId="sess-collapse-15k"
        cb={{}}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
    );

    expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");

    // Scroll back to top (scrollTop = 0) so the collapsed process row moves into bottom spacer.
    // If cache stayed stale at 15,000px, bottomSpacerPx would be inflated by +14,952px!
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const bottomSpacer = scroller.querySelector<HTMLElement>("[data-testid='timeline-paint-spacer-bottom']");
    expect(bottomSpacer).not.toBeNull();
    const bottomSpacerPx = parseFloat(bottomSpacer!.style.height);
    // 88 total items, ~15 painted -> ~73 items in bottom spacer * (200+16) ≈ 15,700px max.
    // If the 15,000px stale height had remained cached, bottomSpacerPx would be ~30,000px+!
    expect(bottomSpacerPx).toBeLessThan(20_000);

    scroller.remove();
  });

  test("P0: DOM desync in bottom spacer bypasses hysteresis on scroll and advances paintRange", async () => {
    const stick = createStickToBottomController();
    stick.following.current = false;
    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    scroller.scrollTop = 0;

    const rows = Array.from({ length: 120 }, (_, i) =>
      mk("user", { id: `desync-${i}`, text: `消息 ${i}`, status: "sent" }),
    );
    const onTimelineBlank = vi.fn();

    render(
      <MessageList
        messages={rows}
        sending={false}
        sessionId="sess-desync-heal"
        cb={{ onTimelineBlank }}
        onRespondPermission={() => {}}
        scrollParent={scroller}
        followBottomRef={stick.canRestick}
      />,
      { container: scroller },
    );

    // Expand local window so all 120 rows are in visibleItems
    const loadOlder = screen.queryByRole("button", { name: /查看更早历史记录/ });
    if (loadOlder) {
      fireEvent.click(loadOlder);
      await act(async () => {});
    }

    const initialFirstKey = scroller.querySelector<HTMLElement>("[data-chat-virtual-key]")?.getAttribute("data-chat-virtual-key");
    const bottomSpacer = scroller.querySelector<HTMLElement>("[data-testid='timeline-paint-spacer-bottom']");
    expect(bottomSpacer).not.toBeNull();

    // Simulate bottom spacer visibly intruding into viewport (e.g. viewport sits 4,000px inside bottom spacer)
    bottomSpacer!.getBoundingClientRect = () =>
      ({ top: -4000, bottom: 16000, left: 0, right: 800, width: 800, height: 20000, x: 0, y: -4000, toJSON: () => ({}) }) as DOMRect;

    // Trigger scroll without even moving scrollTop (pure stale-cache lockout simulation)
    await act(async () => {
      fireEvent.scroll(scroller);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });

    await vi.waitFor(() => {
      const healedFirstKey = scroller
        .querySelector<HTMLElement>("[data-chat-virtual-key]")
        ?.getAttribute("data-chat-virtual-key");
      expect(healedFirstKey).not.toBe(initialFirstKey);
    });
    const paintedCount = Number(screen.getByTestId("timeline-short-list").getAttribute("data-timeline-paint-count"));
    expect(paintedCount).toBeGreaterThanOrEqual(PAINT_MIN_ITEMS);

    scroller.remove();
  });
});
