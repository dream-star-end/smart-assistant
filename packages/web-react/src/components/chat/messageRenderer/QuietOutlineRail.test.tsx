import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../../lib/chat/model";
import { createStickToBottomController } from "../../../lib/chat/stickToBottom";
import { MessageList } from "../../MessageRenderer";
import {
  extractOutlineAnchors,
  hasEnoughRoomForOutlineRail,
  OUTLINE_RAIL_MIN_SCROLLER_WIDTH,
  QuietOutlineRail,
  summarizeOutlineSentence,
  useStableOutlineAnchors,
  type OutlineAnchor,
} from "./QuietOutlineRail";
import type { RenderItem } from "./types";

afterEach(cleanup);

function makeMsg(id: string, role: ChatMessage["role"], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, text, ts: 1_700_000_000_000, ...extra };
}

function makeSingleItem(m: ChatMessage, idx: number): RenderItem {
  return { kind: "single", m, isLast: false, idx };
}

function mockScrollerWidth(el: HTMLElement, width: number) {
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 2400 });
}

describe("U5: QuietOutlineRail 锚点提取与空间判定", () => {
  it("summarizeOutlineSentence 剥离 Markdown 语法与围栏代码，截取清晰首句", () => {
    expect(summarizeOutlineSentence("```ts\nconst a = 1\n```\n## 第一节：架构设计。后续细节")).toBe(
      "第一节：架构设计。",
    );
    expect(summarizeOutlineSentence("- 查看 [发布文档](https://example.com) 的说明")).toBe(
      "查看 发布文档 的说明",
    );
  });

  it("不足 3 轮且不足 3 个标题锚点时返回空；≥3 轮按轮提取；单轮长文按标题补足", () => {
    const shortItems: RenderItem[] = [
      makeSingleItem(makeMsg("u1", "user", "你好"), 0),
      makeSingleItem(makeMsg("a1", "assistant", "你好，有什么可以帮你？"), 1),
      makeSingleItem(makeMsg("u2", "user", "帮我看看日志"), 2),
      makeSingleItem(makeMsg("a2", "assistant", "已查看"), 3),
    ];
    expect(extractOutlineAnchors(shortItems)).toEqual([]);

    const multiTurn: RenderItem[] = [
      makeSingleItem(makeMsg("u1", "user", "第一轮：分析性能瓶颈"), 0),
      makeSingleItem(makeMsg("a1", "assistant", "收到"), 1),
      makeSingleItem(makeMsg("u2", "user", "第二轮：给出优化方案"), 2),
      makeSingleItem(makeMsg("a2", "assistant", "好的"), 3),
      makeSingleItem(makeMsg("u3", "user", "第三轮：验证回归指标"), 4),
    ];
    const turnAnchors = extractOutlineAnchors(multiTurn);
    expect(turnAnchors).toHaveLength(3);
    expect(turnAnchors.map((a) => `${a.ordinal}:${a.label}`)).toEqual([
      "1:第一轮：分析性能瓶颈",
      "2:第二轮：给出优化方案",
      "3:第三轮：验证回归指标",
    ]);

    // 单轮长报告含 3 个标题 → 合并生成 4 个目录锚点
    const reportItems: RenderItem[] = [
      makeSingleItem(makeMsg("u1", "user", "输出完整架构评审报告"), 0),
      makeSingleItem(
        makeMsg(
          "a1",
          "assistant",
          "## 背景与目标\n说明\n```md\n# 代码块内井号忽略\n```\n## 关键瓶颈\n说明\n### 落地路线图\n说明",
        ),
        1,
      ),
    ];
    const reportAnchors = extractOutlineAnchors(reportItems);
    expect(reportAnchors.map((a) => `${a.kind}:${a.label}`)).toEqual([
      "turn:输出完整架构评审报告",
      "heading:背景与目标",
      "heading:关键瓶颈",
      "heading:落地路线图",
    ]);
  });

  it("助手增量不重复提炼历史提问；用户原文、顺序、行键和可见轮数改变时重算", () => {
    const raw = "**历史提问**\n正文一";
    const first = makeMsg("u1", "user", raw);
    const second = makeMsg("u2", "user", "问题二");
    const third = makeMsg("u3", "user", "问题三");
    const reply = makeMsg("a3", "assistant", "## 标题");
    const seen: Array<readonly OutlineAnchor[]> = [];
    function Probe({ rows }: { rows: ChatMessage[] }) {
      seen.push(useStableOutlineAnchors(rows.map(makeSingleItem)));
      return null;
    }

    const rows = [first, second, third, reply];
    const split = vi.spyOn(String.prototype, "split");
    try {
      const { rerender } = render(<Probe rows={rows} />);
      const count = (text: string) => split.mock.contexts.filter((value) => String(value) === text).length;
      const initial = count(raw);
      expect(initial).toBeGreaterThan(0);
      reply.text += "\n追加正文";
      rerender(<Probe rows={rows} />);
      expect(count(raw)).toBe(initial);
      expect(seen.at(-1)).toBe(seen[0]);

      first.text = "**历史提问**\n正文二";
      rerender(<Probe rows={rows} />);
      const afterEdit = count(first.text);
      expect(afterEdit).toBeGreaterThan(0);
      expect(seen.at(-1)).toBe(seen[0]);
      rerender(<Probe rows={rows} />);
      expect(count(first.text)).toBe(afterEdit);

      first.text = "更新提问";
      rerender(<Probe rows={rows} />);
      expect(seen.at(-1)?.[0]?.label).toBe("更新提问");
      first._timelineUnitKey = "unit:u1";
      rerender(<Probe rows={rows} />);
      expect(seen.at(-1)?.[0]?.renderKey).toBe("unit:u1");
      rerender(<Probe rows={[second, first, third, reply]} />);
      expect(seen.at(-1)?.map((a) => a.renderKey)).toEqual(["u2", "unit:u1", "u3"]);
      rerender(<Probe rows={[second, reply, first, third]} />);
      expect(seen.at(-1)?.map((a) => a.renderIndex)).toEqual([0, 2, 3]);
      rerender(<Probe rows={[second, reply, first, third, makeMsg("u4", "user", "问题四")]} />);
      expect(seen.at(-1)).toHaveLength(4);
      rerender(<Probe rows={[second, reply, first, third]} />);
      expect(seen.at(-1)).toHaveLength(3);
      third.status = "queued";
      rerender(<Probe rows={[second, reply, first, third]} />);
      expect(seen.at(-1)?.map((a) => a.label)).toEqual(["问题二", "标题", "更新提问"]);
      reply.text += "\n## 新标题";
      rerender(<Probe rows={[second, reply, first, third]} />);
      expect(seen.at(-1)?.map((a) => a.kind)).toEqual(["turn", "heading", "heading", "turn"]);
    } finally {
      split.mockRestore();
    }
  });

  it("仅当滚动容器宽 ≥ 880px 时显示右缘刻度条，窄屏与紧凑三栏自动隐藏", () => {
    expect(OUTLINE_RAIL_MIN_SCROLLER_WIDTH).toBe(880);
    expect(hasEnoughRoomForOutlineRail(1172)).toBe(true); // 1440 - 268
    expect(hasEnoughRoomForOutlineRail(1012)).toBe(true); // 1280 - 268
    expect(hasEnoughRoomForOutlineRail(732)).toBe(false); // 1440 - 268 - 440（三栏紧）
    expect(hasEnoughRoomForOutlineRail(572)).toBe(false); // 1280 三栏紧
    expect(hasEnoughRoomForOutlineRail(390)).toBe(false); // 手机窄屏
  });
});

describe("U5: MessageList 右缘静默目录导览与单 Writer 跳转", () => {
  const fourTurnMessages: ChatMessage[] = [
    makeMsg("u1", "user", "第一轮：设计工作台投射模型", { status: "replied" }),
    makeMsg("a1", "assistant", "第一轮回复正文", { _clientMessageId: "u1" }),
    makeMsg("u2", "user", "第二轮：实现笔记本三栏避让", { status: "replied" }),
    makeMsg("a2", "assistant", "第二轮回复正文", { _clientMessageId: "u2" }),
    makeMsg("u3", "user", "第三轮：实现 Sticky 代码顶栏", { status: "replied" }),
    makeMsg("a3", "assistant", "第三轮回复正文", { _clientMessageId: "u3" }),
    makeMsg("u4", "user", "第四轮：实现超 25 行表格折叠", { status: "replied" }),
    makeMsg("a4", "assistant", "第四轮回复正文", { _clientMessageId: "u4" }),
  ];

  it("宽屏 ≥3 轮显示静默刻度条，悬停展开 240px 哑光目录浮层，点击经 followBottomRef.correctTo 单 Writer 跳转", () => {
    const scroller = document.createElement("div");
    mockScrollerWidth(scroller, 1080);
    document.body.appendChild(scroller);

    const stick = createStickToBottomController();
    const correctToSpy = vi.spyOn(stick.canRestick, "correctTo");

    try {
      render(
        <MessageList
          messages={fourTurnMessages}
          sending={false}
          sessionId="sess-outline-wide"
          scrollParent={scroller}
          followBottomRef={stick.canRestick}
          cb={{}}
          onRespondPermission={() => {}}
        />,
        { container: scroller },
      );

      const rail = screen.getByTestId("quiet-outline-rail");
      expect(rail).toHaveAttribute("data-expanded", "false");
      expect(screen.queryByTestId("quiet-outline-popover")).toBeNull();

      // 悬停展开 240px (w-60) 哑光目录浮层
      fireEvent.mouseEnter(rail);
      const popover = screen.getByTestId("quiet-outline-popover");
      expect(popover).toHaveClass("w-60", "oc-surface-popover");
      const items = screen.getAllByTestId("quiet-outline-item");
      expect(items).toHaveLength(4);
      expect(items[0]).toHaveTextContent("01");
      expect(items[0]).toHaveTextContent("第一轮：设计工作台投射模型");
      expect(items[3]).toHaveTextContent("04");

      // 模拟第一轮行在视口上方，点击目录项应严格通过 single-writer correctTo 跳转
      const firstRow = scroller.querySelector('[data-chat-virtual-key="u1"]') as HTMLElement;
      expect(firstRow).not.toBeNull();
      vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
        top: 0,
        bottom: 800,
        left: 0,
        right: 1080,
        width: 1080,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => {},
      });
      vi.spyOn(firstRow, "getBoundingClientRect").mockReturnValue({
        top: 120,
        bottom: 200,
        left: 156,
        right: 924,
        width: 768,
        height: 80,
        x: 156,
        y: 120,
        toJSON: () => {},
      });

      scroller.scrollTop = 0;
      fireEvent.click(items[0]!);
      expect(stick.following.current).toBe(false);
      expect(correctToSpy).toHaveBeenCalledWith(scroller, 104); // 120 - 16px breathing offset
    } finally {
      scroller.remove();
    }
  });

  it("窄屏或三栏空间不足（clientWidth < 880）时自动隐藏右缘目录导览", () => {
    const scroller = document.createElement("div");
    mockScrollerWidth(scroller, 720);
    document.body.appendChild(scroller);
    const stick = createStickToBottomController();

    try {
      render(
        <MessageList
          messages={fourTurnMessages}
          sending={false}
          sessionId="sess-outline-narrow"
          scrollParent={scroller}
          followBottomRef={stick.canRestick}
          cb={{}}
          onRespondPermission={() => {}}
        />,
        { container: scroller },
      );

      expect(screen.queryByTestId("quiet-outline-rail")).toBeNull();
    } finally {
      scroller.remove();
    }
  });

  it("长会话每帧只查一次已挂载行，窗口切换后重新定位，不遍历历史逐条查询 DOM", () => {
    const scroller = document.createElement("div");
    mockScrollerWidth(scroller, 1080);
    const mounted = document.createElement("div");
    mounted.dataset.chatVirtualKey = "u48";
    scroller.appendChild(mounted);
    const items = Array.from({ length: 60 }, (_, i) =>
      makeSingleItem(makeMsg(`u${i}`, "user", `提问 ${i}`), i),
    );
    const queued: FrameRequestCallback[] = [];
    const raf = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(cb => queued.push(cb));
    const query = vi.spyOn(scroller, "querySelector");
    const scan = vi.spyOn(scroller, "querySelectorAll");
    try {
      render(<QuietOutlineRail renderItems={items} scrollParent={scroller} onJumpToAnchor={() => {}} />);
      fireEvent.mouseEnter(screen.getByTestId("quiet-outline-rail"));
      const buttons = screen.getAllByTestId("quiet-outline-item");
      act(() => { queued.shift()?.(16); });
      expect(buttons[48]).toHaveAttribute("aria-current", "location");
      expect(query).not.toHaveBeenCalled();
      expect(scan).toHaveBeenCalledTimes(1);

      mounted.dataset.chatVirtualKey = "u21";
      fireEvent.scroll(scroller);
      fireEvent.scroll(scroller);
      act(() => { queued.shift()?.(32); });
      expect(buttons[21]).toHaveAttribute("aria-current", "location");
      expect(buttons[48]).not.toHaveAttribute("aria-current");
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      raf.mockRestore();
    }
  });

  it("流式追加正文（无新标题/新回合）时稳定 anchors 引用、不反复拆装 scroll 监听，且首次同步经 rAF 合并避免强制回流", () => {
    const queued: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queued.push(cb);
      return queued.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    const scroller = document.createElement("div");
    mockScrollerWidth(scroller, 1080);
    document.body.appendChild(scroller);

    const addSpy = vi.spyOn(scroller, "addEventListener");
    const removeSpy = vi.spyOn(scroller, "removeEventListener");
    const rectSpy = vi.spyOn(scroller, "getBoundingClientRect");

    const seenAnchors: Array<readonly OutlineAnchor[]> = [];
    function AnchorProbe({ renderItems }: { renderItems: readonly RenderItem[] }) {
      const anchors = useStableOutlineAnchors(renderItems);
      seenAnchors.push(anchors);
      return (
        <QuietOutlineRail
          renderItems={renderItems}
          scrollParent={scroller}
          onJumpToAnchor={() => {}}
        />
      );
    }

    const buildItems = (assistantText: string): RenderItem[] => [
      makeSingleItem(makeMsg("u1", "user", "输出完整架构报告"), 0),
      makeSingleItem(makeMsg("a1", "assistant", assistantText), 1),
    ];

    try {
      const baseText = "## 背景\n第一段\n## 方案\n第二段\n## 验证\n第三段";
      const { rerender } = render(<AnchorProbe renderItems={buildItems(baseText)} />);

      // 首次挂载仅注册一次 scroll 监听，且不在 useEffect 内同步读 getBoundingClientRect
      const scrollAdds = () => addSpy.mock.calls.filter(([evt]) => evt === "scroll").length;
      const scrollRemoves = () => removeSpy.mock.calls.filter(([evt]) => evt === "scroll").length;
      expect(scrollAdds()).toBe(1);
      expect(scrollRemoves()).toBe(0);
      expect(rectSpy).not.toHaveBeenCalled();

      // 连续流式追加正文（无新标题）：anchors 引用保持完全一致，不拆装 scroll 监听
      rerender(<AnchorProbe renderItems={buildItems(`${baseText}\n继续流式输出正文 token 1`)} />);
      rerender(<AnchorProbe renderItems={buildItems(`${baseText}\n继续流式输出正文 token 1 token 2`)} />);
      expect(seenAnchors).toHaveLength(3);
      expect(seenAnchors[1]).toBe(seenAnchors[0]);
      expect(seenAnchors[2]).toBe(seenAnchors[0]);
      expect(scrollAdds()).toBe(1);
      expect(scrollRemoves()).toBe(0);

      // 当真正出现新标题时，anchors 引用才更新
      rerender(<AnchorProbe renderItems={buildItems(`${baseText}\n## 新章节\n补充说明`)} />);
      expect(seenAnchors[3]).not.toBe(seenAnchors[0]);
      expect(seenAnchors[3]).toHaveLength(5);

      // rAF 触发后才执行布局读取
      expect(queued.length).toBeGreaterThan(0);
      queued.shift()?.(16);
      expect(rectSpy).toHaveBeenCalled();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
      scroller.remove();
    }
  });
});
