import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, test } from "vitest";
import type { ChatMessage } from "../lib/chat/model";
import { MessageList } from "./MessageRenderer";
import { prefetchMarkdownImpl } from "./Markdown";
import { loadBeforeAll } from "../test/moduleLoad";
import { preloadToolBody } from "./tool/lazyToolBody";

// 渲染工具卡展开体的断言要等懒加载的 tool bodies;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(preloadToolBody);

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl);

afterEach(cleanup);

const rows: ChatMessage[] = [{
  id: "hook-order-user",
  role: "user",
  text: "HOOK_ORDER_VISIBLE_USER",
  ts: 1,
  status: "sent",
}];
const common = {
  cb: {},
  onRespondPermission: () => {},
  historyGeneration: "hook-order-session",
};

describe("MessageList preserves hooks across production mount branches", () => {
  test("a streamed answer keeps its open code and mounted DOM when the matching history row arrives", () => {
    const text = "```js\n" + "const x = 1;\n".repeat(45) + "```";
    const answer: ChatMessage = {
      id: "reply", _clientMessageId: rows[0]!.id, role: "assistant", _source: "local", text, ts: 2,
    };
    const scroller = document.createElement("div");
    const view = (m: ChatMessage, sending = false) =>
      <MessageList {...common} sessionId="s1" messages={[...rows, m]} sending={sending} scrollParent={scroller} />;
    const { container, rerender } = render(view(answer, true));
    const keyword = container.querySelector("pre .hljs-keyword");
    expect(keyword).toHaveTextContent("const");
    rerender(view(answer));
    expect(screen.getByLabelText("收起代码块")).toBeInTheDocument();
    const saved: ChatMessage = { ...answer, _source: "server", _timelineRecord: true, _timelineUnitKey: "unit:1" };
    rerender(view(saved));
    const row = container.querySelector('[data-chat-virtual-key="unit:1"]');
    expect(row).toBeInTheDocument();
    expect(row?.querySelector("pre .hljs-keyword")).toBe(keyword);
    expect(screen.getByLabelText("收起代码块")).toBeInTheDocument();
    rerender(view({ ...saved, ts: 3 }));
    expect(container.querySelector("pre .hljs-keyword")).toBe(keyword);
    rerender(view({ ...saved, _timelineUnitKey: "unit:2" }));
    expect(container.querySelector("pre .hljs-keyword")).not.toBe(keyword);
  });

  test("callback-ref first commit binds null to the real scroll element", () => {
    function CallbackRefMount() {
      const [scrollParent, setScrollParent] = useState<HTMLDivElement | null>(null);
      return (
        <div ref={setScrollParent} data-testid="hook-order-scroller">
          <MessageList {...common} messages={rows} sending={false} scrollParent={scrollParent} />
        </div>
      );
    }
    render(<StrictMode><CallbackRefMount /></StrictMode>);
    expect(screen.getByText("HOOK_ORDER_VISIBLE_USER")).toBeInTheDocument();
    expect(screen.getByTestId("hook-order-scroller")).toContainElement(
      screen.getByTestId("timeline-short-list"),
    );
    expect(screen.queryByText("正在准备会话…")).toBeNull();
  });

  test("explicit scroll ref can bind, detach and rebind without changing hook order", () => {
    const scroller = document.createElement("div");
    const view = render(
      <MessageList {...common} messages={rows} sending={false} scrollParent={null} />,
    );
    expect(screen.queryByText("正在准备会话…")).toBeNull();
    expect(screen.queryByText("HOOK_ORDER_VISIBLE_USER")).toBeNull();
    view.rerender(
      <MessageList {...common} messages={rows} sending={false} scrollParent={scroller} />,
    );
    expect(screen.getByText("HOOK_ORDER_VISIBLE_USER")).toBeInTheDocument();
    view.rerender(
      <MessageList {...common} messages={rows} sending={false} scrollParent={null} />,
    );
    expect(screen.queryByText("正在准备会话…")).toBeNull();
    expect(screen.queryByText("HOOK_ORDER_VISIBLE_USER")).toBeNull();
    view.rerender(
      <MessageList {...common} messages={rows} sending={false} scrollParent={scroller} readOnly />,
    );
    expect(screen.getByText("HOOK_ORDER_VISIBLE_USER")).toBeInTheDocument();
  });

  test("empty loading/activity chrome can enter and leave the transcript branch", () => {
    const scroller = document.createElement("div");
    const view = render(
      <MessageList {...common} messages={[]} sending historyLoading scrollParent={scroller} />,
    );
    expect(screen.getByLabelText("生成中")).toBeInTheDocument();
    expect(screen.queryByLabelText("正在加载会话内容")).toBeNull();
    view.rerender(
      <MessageList {...common} messages={rows} sending scrollParent={scroller} />,
    );
    expect(screen.getByText("HOOK_ORDER_VISIBLE_USER")).toBeInTheDocument();
    expect(screen.getByLabelText("生成中")).toBeInTheDocument();
    expect(screen.queryByLabelText("正在加载会话内容")).toBeNull();
    view.rerender(
      <MessageList {...common} messages={[]} sending historyLoading scrollParent={scroller} />,
    );
    expect(screen.queryByText("HOOK_ORDER_VISIBLE_USER")).toBeNull();
    expect(screen.getByLabelText("生成中")).toBeInTheDocument();
    view.rerender(
      <MessageList {...common} messages={rows} sending={false} scrollParent={scroller} />,
    );
    expect(screen.getByText("HOOK_ORDER_VISIBLE_USER")).toBeInTheDocument();
    expect(screen.queryByLabelText("生成中")).toBeNull();
  });
});
