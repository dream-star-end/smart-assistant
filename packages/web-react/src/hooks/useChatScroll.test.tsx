import { act, renderHook } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import type { Message } from "../lib/types";
import type { ChatMessage } from "../lib/chat/model";
import { useChatScroll } from "./useChatScroll";
import type { UseChatSocket } from "./useChatSocket";

function makeScroller(initial: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  const el = document.createElement("div");
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = initial.scrollTop;
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
    set: (v: number) => {
      scrollHeight = v;
    },
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
    set: (v: number) => {
      clientHeight = v;
    },
  });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  return el as HTMLDivElement & {
    scrollHeight: number;
    clientHeight: number;
    scrollTop: number;
  };
}

function makeFakeChat(version: number, rows: ChatMessage[] = []): UseChatSocket {
  return {
    version,
    getMessages: () => rows,
    loadOlderHistory: vi.fn(async () => ({ ok: true as const, loaded: 0 })),
    getSession: vi.fn(() => undefined),
  } as unknown as UseChatSocket;
}

function makeStableDeps() {
  return {
    archiveRequestTokenRef: { current: 0 },
    archiveScrollAnchorRef: { current: null },
    setArchiveError: vi.fn(),
    setArchiveLoading: vi.fn(),
    settleArchiveAnchor: vi.fn(),
    sockRef: { current: null },
  };
}

describe("useChatScroll (U4)", () => {
  test("用户上滑离开底部后发送新消息：立刻恢复粘滞并跳到新消息底部", () => {
    const el = makeScroller({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollRef = { current: el };
    const deps = makeStableDeps();
    const msg1: Message = { id: "m1", role: "user", content: "hi", createdAt: "10:00" };

    const { result, rerender } = renderHook(
      (props: { version: number; wsSending: boolean; messages: Message[] }) =>
        useChatScroll({
          activeId: "s1",
          archiveLoading: false,
          ...deps,
          chat: makeFakeChat(props.version, props.messages.map(({ id, role, content }) => ({ id, role, text: content, ts: 1 }))),
          chatScrollParent: el,
          demo: false,
          inWorkspace: false,
          messages: props.messages,
          scrollRef,
          sending: false,
          streamText: "",
          wsSending: props.wsSending,
        }),
      { initialProps: { version: 1, wsSending: false, messages: [msg1] } },
    );

    act(() => {
      result.current.markUserChatScroll();
      el.scrollTop = 120;
      result.current.onChatScroll();
    });
    expect(result.current.stickToBottomRef.current).toBe(false);

    act(() => {
      result.current.scrollToBottomOnSend("m2");
    });
    expect(el.scrollTop).toBe(120);
    rerender({ version: 2, wsSending: true, messages: [msg1] });
    expect(el.scrollTop).toBe(120);
    el.scrollHeight = 1180;
    const msg2: Message = { id: "m2", role: "user", content: "follow up", createdAt: "10:01" };
    rerender({ version: 3, wsSending: true, messages: [msg1, msg2] });

    expect(result.current.stickToBottomRef.current).toBe(true);
    expect(el.scrollTop).toBe(780);
  });

  test.each(["publish", "wheel", "touch", "session", "discard"] as const)(
    "本次消息入队不抢滚动，只有匹配的上屏行可恢复跟随：%s",
    (action) => {
      const el = makeScroller({ scrollHeight: 1400, clientHeight: 400, scrollTop: 1000 });
      const deps = makeStableDeps();
      const scrollRef = { current: el };
      const messages: Message[] = [];
      const previous: ChatMessage = { id: "old", role: "user", text: "same", ts: 1 };
      const next: ChatMessage = { ...previous, id: "new", ts: 2, status: "queued" };
      const { result, rerender } = renderHook(
        ({ id, version, rows }: { id: string; version: number; rows: ChatMessage[] }) =>
          useChatScroll({
            ...deps, activeId: id, archiveLoading: false, chat: makeFakeChat(version, rows),
            chatScrollParent: el, demo: false, inWorkspace: false, messages, scrollRef,
            sending: false, streamText: "", wsSending: true,
          }),
        { initialProps: { id: "s1", version: 1, rows: [previous] } },
      );
      const leave = () => {
        el.scrollTop = 200;
        result.current.onChatScroll();
      };
      act(() => {
        leave();
        result.current.scrollToBottomOnSend(next.id);
      });
      expect(el.scrollTop).toBe(200);
      rerender({ id: "s1", version: 2, rows: [previous, { ...previous, id: "other" }] });
      expect(el.scrollTop).toBe(200);
      rerender({ id: "s1", version: 3, rows: [previous, next] });
      expect(result.current.stickToBottomRef.current).toBe(false);
      expect(el.scrollTop).toBe(200);
      if (action === "discard") rerender({ id: "s1", version: 4, rows: [previous] });
      if (action === "wheel") result.current.markUserChatScroll();
      if (action === "touch") {
        result.current.beginDirectUserChatScroll();
        result.current.endDirectUserChatScroll();
      }
      const id = action === "session" ? "s2" : "s1";
      if (action === "session") {
        rerender({ id, version: 4, rows: [previous] });
        act(leave);
      }
      el.scrollHeight = 1560;
      const rows: ChatMessage[] = [previous, { ...next, status: "sending" }];
      rerender({ id, version: 5, rows });
      expect(el.scrollTop).toBe(action === "publish" ? 1160 : 200);
      el.scrollHeight = 1720;
      rerender({ id, version: 6, rows });
      expect(el.scrollTop).toBe(action === "publish" ? 1320 : 200);
    },
  );

  test("非滚动按键（Ctrl+C 复制、按钮上按 Space）不会冻结流式与回合结束自动贴底", () => {
    const el = makeScroller({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const scrollRef = { current: el };
    const deps = makeStableDeps();
    const emptyMessages: Message[] = [];
    const btn = document.createElement("button");
    el.appendChild(btn);

    const { result, rerender } = renderHook(
      (props: { version: number; wsSending: boolean }) =>
        useChatScroll({
          activeId: "s1",
          archiveLoading: false,
          ...deps,
          chat: makeFakeChat(props.version),
          chatScrollParent: el,
          demo: false,
          inWorkspace: false,
          messages: emptyMessages,
          scrollRef,
          sending: false,
          streamText: "",
          wsSending: props.wsSending,
        }),
      { initialProps: { version: 1, wsSending: true } },
    );

    act(() => {
      result.current.markUserChatScroll({ key: "c", ctrlKey: true, target: el });
      result.current.markUserChatScroll({ key: " ", target: btn });
    });

    el.scrollHeight = 1320;
    rerender({ version: 2, wsSending: true });
    expect(el.scrollTop).toBe(920);
    expect(result.current.stickToBottomRef.current).toBe(true);
  });

  test("用户在流式期间主动上滑阅读：流式帧与回合完成都不抢滚动；在底部时回合完成补帧贴底", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    try {
      const el = makeScroller({ scrollHeight: 1200, clientHeight: 400, scrollTop: 800 });
      const scrollRef = { current: el };
      const deps = makeStableDeps();
      const emptyMessages: Message[] = [];

      const { result, rerender } = renderHook(
        (props: { version: number; wsSending: boolean }) =>
          useChatScroll({
            activeId: "s1",
            archiveLoading: false,
            ...deps,
            chat: makeFakeChat(props.version),
            chatScrollParent: el,
            demo: false,
            inWorkspace: false,
            messages: emptyMessages,
            scrollRef,
            sending: false,
            streamText: "",
            wsSending: props.wsSending,
          }),
        { initialProps: { version: 1, wsSending: true } },
      );

      // 主动上滑阅读：不抢滚动
      act(() => {
        result.current.markUserChatScroll({ key: "PageUp", target: el });
        el.scrollTop = 240;
        result.current.onChatScroll();
      });
      expect(result.current.stickToBottomRef.current).toBe(false);

      el.scrollHeight = 1500;
      rerender({ version: 2, wsSending: true });
      expect(el.scrollTop).toBe(240);

      el.scrollHeight = 1600;
      rerender({ version: 3, wsSending: false });
      while (rafCallbacks.length > 0) {
        const cb = rafCallbacks.shift();
        cb?.(16);
      }
      expect(el.scrollTop).toBe(240);

      // 回到底部开始下一轮：回合完成过程折叠/新交付挂载后 rAF 补齐贴底
      act(() => {
        el.scrollTop = 1200;
        result.current.markUserChatScroll();
        result.current.onChatScroll();
      });
      expect(result.current.stickToBottomRef.current).toBe(true);

      rerender({ version: 4, wsSending: true });
      el.scrollHeight = 1750;
      rerender({ version: 5, wsSending: false });
      expect(el.scrollTop).toBe(1350);

      // 模拟回合完成提交后下一帧内交付卡高度继续撑高
      el.scrollHeight = 1880;
      while (rafCallbacks.length > 0) {
        const cb = rafCallbacks.shift();
        cb?.(32);
      }
      expect(el.scrollTop).toBe(1480);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  test("移动端视口锁定（OCV5-1063）：非键盘态忽略残留 offsetTop 并归零 scrollY；软键盘弹起时才跟随 offsetTop", () => {
    const vvListeners = new Map<string, Set<EventListener>>();
    const mockVv = {
      height: 760,
      offsetTop: 72,
      scale: 1,
      addEventListener: vi.fn((type: string, cb: EventListener) => {
        const set = vvListeners.get(type) ?? new Set();
        set.add(cb);
        vvListeners.set(type, set);
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        vvListeners.get(type)?.delete(cb);
      }),
    };
    const emitVv = (type: string) => {
      for (const cb of vvListeners.get(type) ?? []) cb(new Event(type));
    };

    const origVv = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
    const origScrollY = Object.getOwnPropertyDescriptor(window, "scrollY");
    let scrollY = 72;
    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation((() => {
      scrollY = 0;
    }) as typeof window.scrollTo);

    Object.defineProperty(window, "visualViewport", { configurable: true, value: mockVv });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    Object.defineProperty(window, "scrollY", { configurable: true, get: () => scrollY });

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);

    try {
      const el = makeScroller({ scrollHeight: 400, clientHeight: 400, scrollTop: 0 });
      const scrollRef = { current: el };
      const deps = makeStableDeps();

      const { unmount } = renderHook(() =>
        useChatScroll({
          activeId: undefined,
          archiveLoading: false,
          ...deps,
          chat: makeFakeChat(1),
          chatScrollParent: el,
          demo: false,
          inWorkspace: true,
          messages: [],
          scrollRef,
          sending: false,
          streamText: "",
          wsSending: false,
        }),
      );

      // 1. 新建会话页非键盘态：即使浏览器报 offsetTop=72 / scrollY=72，也强制 --oc-visual-offset-top=0px 并复位 scrollTo(0, 0)
      expect(document.documentElement.style.getPropertyValue("--oc-visual-height")).toBe("760px");
      expect(document.documentElement.style.getPropertyValue("--oc-visual-offset-top")).toBe("0px");
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);

      // 2. 聚焦输入框且软键盘弹起（高度从 800 收缩到 460，差值 340 >= 100）：正常跟随 offsetTop 防止顶栏飞出可视区
      scrollToSpy.mockClear();
      textarea.focus();
      mockVv.height = 460;
      mockVv.offsetTop = 64;
      act(() => {
        emitVv("resize");
      });
      expect(document.documentElement.style.getPropertyValue("--oc-visual-height")).toBe("460px");
      expect(document.documentElement.style.getPropertyValue("--oc-visual-offset-top")).toBe("64px");
      expect(scrollToSpy).not.toHaveBeenCalled();

      // 3. 收起键盘失焦后残留 scrollY/offsetTop：立即归零并拉回顶部
      textarea.blur();
      scrollY = 64;
      mockVv.height = 760;
      mockVv.offsetTop = 64;
      act(() => {
        document.dispatchEvent(new FocusEvent("focusout"));
      });
      expect(document.documentElement.style.getPropertyValue("--oc-visual-offset-top")).toBe("0px");
      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);

      unmount();
    } finally {
      textarea.remove();
      scrollToSpy.mockRestore();
      if (origVv) Object.defineProperty(window, "visualViewport", origVv);
      else delete (window as { visualViewport?: unknown }).visualViewport;
      if (origInnerHeight) Object.defineProperty(window, "innerHeight", origInnerHeight);
      if (origScrollY) Object.defineProperty(window, "scrollY", origScrollY);
    }
  });
});
