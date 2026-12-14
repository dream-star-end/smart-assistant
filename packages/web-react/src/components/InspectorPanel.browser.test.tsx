/**
 * OCV5-374 详情面板「浏览器」页:只在这一轮用过浏览器时出现;从浏览器卡点进来停在那一步;
 * 窗口显示地址 / 标题 / 截图,操作记录可切换、可进步骤详情;不在顶层轮里的浏览器步退回步骤页。
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../lib/chat/model";
import { loadBeforeAll } from "../test/moduleLoad";
import { InspectorPanelContent, PANE_TAB_STORAGE_KEY } from "./InspectorPanel";
import { ChatInteractionContext } from "./tool/context";
import { preloadToolBody } from "./tool/lazyToolBody";

// 「详情」进步骤页会渲染工具卡展开体(懒加载);先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(preloadToolBody);

afterEach(cleanup);
beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
});

const TS = 1_700_000_000_000;
const user = (id: string, text: string, ts = TS): ChatMessage => ({ id, role: "user", text, ts, status: "replied" });
const assistant = (id: string, text: string, ts = TS): ChatMessage => ({ id, role: "assistant", text, ts });
const bash = (id: string, command: string, output: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: "tool",
  text: "Bash",
  ts: TS,
  toolName: "Bash",
  inputJson: { command },
  _completed: true,
  output,
  ...extra,
});

const page = (url: string, title: string, shot?: string) =>
  [`- Page URL: ${url}`, `- Page Title: ${title}`, ...(shot ? [`- [Screenshot of viewport](${shot})`] : [])].join("\n");

function session(): ChatMessage[] {
  return [
    user("u1", "做个演示页并截图检查"),
    bash("srv", "python3 -m http.server 8765", "ok"),
    bash("b1", "oc-browser goto 'http://127.0.0.1:8765/demo.html' && oc-browser screenshot", page("http://127.0.0.1:8765/demo.html", "Demo", ".playwright-cli/one.png")),
    bash("b2", "oc-browser click e32 && oc-browser screenshot", page("http://127.0.0.1:8765/demo.html#saturn", "Demo · Saturn", ".playwright-cli/two.png")),
    bash("b3", "oc-browser open 'file:///tmp/x.html'", "### Error\nError: Access to \"file:\" protocol is blocked.\nexit 1", { error: true }),
    assistant("a1", "好了", TS + 60_000),
    user("u2", "再写个说明", TS + 70_000),
    bash("w", "echo hi > README.md", "ok"),
    assistant("a2", "写好了", TS + 80_000),
  ];
}

const browserReady = () => screen.findByTestId("browser-view");

describe("浏览器页", () => {
  test("最新一轮没用浏览器:没有「浏览器」分区;记着上次停在浏览器也退回产出", async () => {
    localStorage.setItem(PANE_TAB_STORAGE_KEY, "browser");
    render(<InspectorPanelContent messages={session()} onClose={() => {}} />);
    await screen.findByTestId(/^outputs-(view|empty)$/);
    expect(screen.queryByRole("tab", { name: /浏览器/ })).toBeNull();
  });

  test("从浏览器卡点进来:分区计数、停在那一步、地址 / 标题 / 截图", async () => {
    const messages = session();
    render(<InspectorPanelContent messages={messages} request={{ tab: "browser", message: messages[2], nonce: 1 }} onClose={() => {}} />);
    await browserReady();
    const tab = screen.getByRole("tab", { name: /浏览器/ });
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(tab).toHaveTextContent("3");
    const windowEl = screen.getByTestId("browser-window");
    expect(within(windowEl).getByTestId("browser-address")).toHaveAttribute("href", "http://127.0.0.1:8765/demo.html");
    expect(within(windowEl).getByTestId("browser-window-title")).toHaveTextContent("Demo");
    expect(within(windowEl).getByTestId("browser-window-shot")).toBeInTheDocument();
    const rows = screen.getAllByTestId("browser-log-row");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveAttribute("aria-current", "true");
    expect(rows[2]).toHaveTextContent("打开网页");
  });

  test("默认停在最后一张截图;点操作记录换窗口内容;失败的一步说明没有截图", async () => {
    const messages = session();
    render(<InspectorPanelContent messages={messages} request={{ tab: "browser", message: messages[1], nonce: 1 }} onClose={() => {}} />);
    await browserReady();
    // messages[1] 不是浏览器步:落到这一轮的默认(最后一张截图 = 第 2 步)。
    let rows = screen.getAllByTestId("browser-log-row");
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(screen.getByTestId("browser-window-title")).toHaveTextContent("Demo · Saturn");
    fireEvent.click(within(rows[2] as HTMLElement).getAllByRole("button")[0] as HTMLElement);
    rows = screen.getAllByTestId("browser-log-row");
    expect(rows[2]).toHaveAttribute("aria-current", "true");
    expect(screen.getByTestId("browser-window-noshot")).toHaveTextContent("没有成功");
  });

  test("操作记录里的「详情」下钻到 StepDetail 全文，点「返回浏览器」回到浏览器页", async () => {
    const messages = session();
    render(<InspectorPanelContent messages={messages} request={{ tab: "browser", message: messages[2], nonce: 1 }} onClose={() => {}} />);
    await browserReady();
    expect(screen.queryByTestId("outputs-open-steps")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "第 2 步的详情" }));
    expect(screen.queryByRole("tab", { name: /过程|步骤/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("pane-step-counter")).toHaveTextContent("3 / 5");
    expect(screen.getByRole("button", { name: /返回浏览器/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /返回浏览器/ }));
    await browserReady();
    expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveAttribute("aria-selected", "true");
  });

  test("大记录定位桩:用点击带来的完整消息,或页面缓存里的正文", async () => {
    const full = session();
    const stub: ChatMessage = {
      id: "b1",
      role: "tool",
      text: "",
      ts: TS,
      _payloadDeferred: true,
      _turnTapeId: "tape-1",
      _recordOrdinal: 3,
    } as ChatMessage;
    const messages = full.map((m) => (m.id === "b1" ? stub : m));
    const { unmount } = render(
      <InspectorPanelContent messages={messages} request={{ tab: "browser", message: full[2], nonce: 1 }} onClose={() => {}} />,
    );
    await browserReady();
    expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveTextContent("3");
    expect(screen.getAllByTestId("browser-log-row")[0]).toHaveAttribute("aria-current", "true");
    unmount();
    const peek = () => [full[2] as ChatMessage];
    render(
      <InspectorPanelContent
        messages={messages}
        deferredLoader={{ peek }}
        request={{ tab: "browser", message: stub, nonce: 1 }}
        onClose={() => {}}
      />,
    );
    await browserReady();
    expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveTextContent("3");
  });

  describe("大截图定位桩由面板自己补取(OCV5-629:收起的过程不再替面板预取)", () => {
    // 只留第一轮:浏览器步在最新一轮里。b1 / b2 是 >1 MiB 的定位桩(序号 3 / 4),b3 仍是普通行。
    const stub = (id: string, ordinal: number): ChatMessage =>
      ({ id, role: "tool", text: "", ts: TS, _payloadDeferred: true, _turnTapeId: "tape-1", _recordOrdinal: ordinal }) as ChatMessage;
    function stubbed(ids: Record<string, number> = { b1: 3, b2: 4 }) {
      const full = session().slice(0, 6);
      const messages = full.map((m) => (m.id in ids ? stub(m.id, ids[m.id] as number) : m));
      const fetch = vi.fn(async (_tape: string, ordinal: number) => {
        const hit = full.find((m) => ids[m.id] === ordinal);
        return hit ? [hit] : null;
      });
      return { messages, fetch };
    }
    const ordinals = (fetch: ReturnType<typeof stubbed>["fetch"]) => fetch.mock.calls.map((call) => call[1]).sort();

    test("冷加载停在「浏览器」页且这一轮浏览器步全是定位桩:先给读取态、不退回产出,补取后列出", async () => {
      localStorage.setItem(PANE_TAB_STORAGE_KEY, "browser");
      const { messages, fetch } = stubbed({ b1: 3, b2: 4, b3: 5 });
      render(<InspectorPanelContent messages={messages} deferredLoader={{ fetch }} onClose={() => {}} />);
      expect(screen.getByTestId("browser-hydrating")).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveAttribute("aria-selected", "true");
      await browserReady();
      expect(screen.queryByTestId("browser-hydrating")).toBeNull();
      expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveTextContent("3");
      expect(screen.getAllByTestId("browser-log-row")).toHaveLength(3);
      expect(ordinals(fetch)).toEqual([3, 4, 5]);
    });

    test("停在产出页:后台补取完成后「浏览器」分区计入大截图步", async () => {
      const { messages, fetch } = stubbed();
      render(<InspectorPanelContent messages={messages} deferredLoader={{ fetch }} onClose={() => {}} />);
      await screen.findByTestId(/^outputs-(view|empty)$/);
      await waitFor(() => expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveTextContent("3"));
      expect(screen.getByRole("tab", { name: /产出/ })).toHaveAttribute("aria-selected", "true");
      expect(ordinals(fetch)).toEqual([3, 4]);
    });

    test("补取失败:每条只取一次、重渲染不重取;取完仍没有浏览器步就退回产出", async () => {
      localStorage.setItem(PANE_TAB_STORAGE_KEY, "browser");
      const { messages } = stubbed({ b1: 3, b2: 4, b3: 5 });
      const fetch = vi.fn(async () => null);
      const { rerender } = render(<InspectorPanelContent messages={messages} deferredLoader={{ fetch }} onClose={() => {}} />);
      await screen.findByTestId(/^outputs-(view|empty)$/);
      expect(screen.queryByTestId("browser-hydrating")).toBeNull();
      expect(screen.queryByRole("tab", { name: /浏览器/ })).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(3);
      rerender(<InspectorPanelContent messages={[...messages]} deferredLoader={{ fetch }} onClose={() => {}} />);
      await screen.findByTestId(/^outputs-(view|empty)$/);
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    test("步骤页正在自取的那一条不重复发起,其余定位桩照常补取", async () => {
      const { messages, fetch } = stubbed();
      render(
        <InspectorPanelContent
          messages={messages}
          request={{ tab: "steps", message: messages[2], nonce: 1 }}
          deferredLoader={{ fetch }}
          onClose={() => {}}
        />,
      );
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(ordinals(fetch)).toEqual([3, 4]);
    });
  });

  test("不在顶层轮里的浏览器步(子任务等)退回按需步骤详情", async () => {
    const child = bash("child", "oc-browser open https://a.example", page("https://a.example/", "A"));
    render(<InspectorPanelContent messages={session()} request={{ tab: "browser", message: child, nonce: 1 }} onClose={() => {}} />);
    expect(screen.queryByRole("tab", { name: /过程|步骤/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("pane-stepper")).toBeInTheDocument();
    expect(screen.getByTestId("pane-step-body")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /返回产出/ }));
    expect(await screen.findByTestId(/^outputs-(view|empty)$/)).toBeInTheDocument();
  });

  test("常规态隐藏常驻说明书横幅，仅回看历史步骤时展示紧凑「回到最新」条", async () => {
    const messages = [
      user("u1", "先打开网页看看"),
      bash("b1", "oc-browser open https://github.com/login && oc-browser screenshot", page("https://github.com/login", "GitHub", ".playwright-cli/login.png")),
      bash("b2", "oc-browser click e1 && oc-browser screenshot", page("https://github.com/home", "GitHub Home", ".playwright-cli/home.png")),
      assistant("a1", "已打开页面", TS + 5_000),
    ];
    render(
      <InspectorPanelContent
        messages={messages}
        running={true}
        request={{ tab: "browser", message: messages[2], nonce: 1 }}
        onClose={() => {}}
      />,
    );
    await browserReady();
    // 常规停在最新一步时不展示说明书横幅
    expect(screen.queryByTestId("browser-status-banner")).toBeNull();

    // 切到历史第 1 步时展示紧凑单行「回到最新」条，点按后恢复最新并隐藏
    const rows = screen.getAllByTestId("browser-log-row");
    fireEvent.click(within(rows[0] as HTMLElement).getAllByRole("button")[0] as HTMLElement);
    const banner = screen.getByTestId("browser-status-banner");
    expect(banner).toHaveTextContent("正在查看历史步骤");
    fireEvent.click(screen.getByTestId("browser-back-latest"));
    expect(screen.queryByTestId("browser-status-banner")).toBeNull();
  });

  test("handoff 消费后切换「步骤记录」再切回「实时视口」不会重放全屏接管", async () => {
    const payload = JSON.stringify({
      available: true,
      active: true,
      agentBusy: false,
      url: "https://github.com/login",
      title: "Sign in to GitHub",
      viewport: { width: 1280, height: 720 },
      tabs: [{ index: 0, title: "Sign in to GitHub", url: "https://github.com/login", active: true }],
      imageBase64: "AAAA",
      mimeType: "image/jpeg",
      capturedAt: Date.now(),
    });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } }));
    try {
      const messages = [
        user("u1", "登录 GitHub"),
        bash("b1", "oc-browser open https://github.com/login && oc-browser screenshot", page("https://github.com/login", "GitHub", ".playwright-cli/login.png")),
        assistant("a1", "请接管登录", TS + 5_000),
      ];
      const mockAuth = {
        snapshot: () => ({ token: "tok", username: "u", role: "user" as const }),
        refresh: async () => "tok",
        logout: () => {},
      };
      render(
        <InspectorPanelContent
          messages={messages}
          liveBrowserAgentId="main"
          liveBrowserAuth={mockAuth as never}
          request={{
            tab: "browser",
            message: null,
            liveBrowser: { takeover: true, expand: true, url: "https://github.com/login" },
            nonce: 777,
          }}
          onClose={() => {}}
        />,
      );

      // Initial handoff enters fullscreen theater + takeover
      await screen.findByTestId("live-browser-theater-dialog");
      expect(await screen.findByTestId("live-browser-takeover-dock")).toBeInTheDocument();

      // Hand back -> closes fullscreen theater
      fireEvent.click(screen.getByTestId("live-browser-handback-btn"));
      await waitFor(() => expect(screen.queryByTestId("live-browser-theater-dialog")).toBeNull());

      // Switch to 步骤记录 then back to 实时视口 (hidden keep-alive preserves mount, does not replay handoff)
      fireEvent.click(screen.getByTestId("browser-mode-steps"));
      expect(await screen.findByTestId("browser-window")).toBeInTheDocument();
      expect(screen.getByTestId("browser-live-keepalive")).toHaveClass("hidden");
      fireEvent.click(screen.getByTestId("browser-mode-live"));
      expect(screen.getByTestId("browser-live-keepalive")).not.toHaveClass("hidden");
      await screen.findByTestId("live-browser-active");

      // Must NOT replay fullscreen theater or takeover
      expect(screen.queryByTestId("live-browser-theater-dialog")).toBeNull();
      expect(screen.queryByTestId("live-browser-takeover-dock")).toBeNull();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("浏览器 Tab 激活实时浏览器时隐藏外层重复全屏按钮，且跨会话 paneRequestForSession 精准命中目标会话", async () => {
    const { paneRequestForSession } = await import("./InspectorPanel");
    const req = { tab: "browser" as const, message: null, liveBrowser: { takeover: true, expand: true }, nonce: 99, sessionId: "sess-b" };
    expect(paneRequestForSession(req, "sess-a")).toBeNull();
    expect(paneRequestForSession(req, "sess-b")).toEqual(req);

    const mockAuth = {
      snapshot: () => ({ token: "tok", username: "u", role: "user" as const }),
      refresh: async () => "tok",
      logout: () => {},
    };
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ available: true, active: false }), { status: 200 }));
    try {
      render(
        <InspectorPanelContent
          messages={[]}
          liveBrowserAgentId="main"
          liveBrowserAuth={mockAuth as never}
          onToggleFullscreen={() => {}}
          onClose={() => {}}
        />,
      );
      await browserReady();
      // 零消息新会话默认直达浏览器 Tab，且不展示重复的外层全屏按钮
      expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveAttribute("aria-selected", "true");
      expect(screen.queryByTestId("pane-fullscreen-toggle")).toBeNull();

      // 切回产出 Tab 时恢复外层全屏阅读按钮
      fireEvent.click(screen.getByRole("tab", { name: /产出/ }));
      expect(screen.getByTestId("pane-fullscreen-toggle")).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("B-P0-4: 实时浏览器启用时，切换产出/计划 Tab 与下钻 StepDetail 隐藏保活 BrowserView 不卸载，仅切会话时卸载", async () => {
    const payload = JSON.stringify({
      available: true,
      active: true,
      agentBusy: false,
      url: "https://github.com/login",
      title: "Sign in to GitHub",
      viewport: { width: 1280, height: 720 },
      tabs: [{ index: 0, title: "Sign in to GitHub", url: "https://github.com/login", active: true }],
      imageBase64: "AAAA",
      mimeType: "image/jpeg",
      capturedAt: Date.now(),
    });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(payload, { status: 200, headers: { "Content-Type": "application/json" } }));
    const mockAuth = {
      snapshot: () => ({ token: "tok", username: "u", role: "user" as const }),
      refresh: async () => "tok",
      logout: () => {},
    };
    const messages: ChatMessage[] = [
      user("u1", "规划并打开登录页"),
      {
        id: "todo-1",
        role: "tool",
        text: "TodoWrite",
        ts: TS,
        toolName: "TodoWrite",
        inputJson: { todos: [{ content: "登录并检查", status: "in_progress" }] },
        _completed: true,
        output: "ok",
      },
      bash("b1", "oc-browser open https://github.com/login && oc-browser screenshot", page("https://github.com/login", "GitHub", ".playwright-cli/login.png")),
      assistant("a1", "已打开登录页", TS + 5_000),
    ];

    try {
      const { rerender } = render(
        <ChatInteractionContext.Provider value={{ sessionId: "sess-keepalive-a" }}>
          <InspectorPanelContent
            messages={messages}
            liveBrowserAgentId="main"
            liveBrowserAuth={mockAuth as never}
            request={{ tab: "browser", message: null, nonce: 10 }}
            onClose={() => {}}
          />
        </ChatInteractionContext.Provider>,
      );

      const browserViewBefore = await browserReady();
      await screen.findByTestId("live-browser-active");
      // 进入人工接管并在输入框写入草稿，用于验证实例与状态完全保留
      fireEvent.click(screen.getByTestId("live-browser-takeover-btn"));
      const typeInput = await screen.findByTestId("live-browser-type-input");
      fireEvent.change(typeInput, { target: { value: "keep-me-alive" } });
      const keepaliveWrapper = screen.getByTestId("pane-browser-keepalive");
      expect(keepaliveWrapper).not.toHaveClass("hidden");

      // 切去「产出」Tab：BrowserView 仅被 CSS hidden 隐藏，DOM 实例与输入草稿未卸载
      fireEvent.click(screen.getByRole("tab", { name: /产出/ }));
      await screen.findByTestId("outputs-view");
      expect(screen.getByTestId("pane-browser-keepalive")).toHaveClass("hidden");
      expect(screen.getByTestId("browser-view")).toBe(browserViewBefore);
      expect(screen.getByTestId("live-browser-type-input")).toHaveValue("keep-me-alive");

      // 切去「计划」Tab：仍保持同一 BrowserView 实例
      fireEvent.click(screen.getByRole("tab", { name: /计划/ }));
      expect(screen.getByTestId("pane-plan")).toBeInTheDocument();
      expect(screen.getByTestId("pane-browser-keepalive")).toHaveClass("hidden");
      expect(screen.getByTestId("browser-view")).toBe(browserViewBefore);

      // 下钻到 StepDetail：仍保持同一 BrowserView 实例
      rerender(
        <ChatInteractionContext.Provider value={{ sessionId: "sess-keepalive-a" }}>
          <InspectorPanelContent
            messages={messages}
            liveBrowserAgentId="main"
            liveBrowserAuth={mockAuth as never}
            request={{ tab: "steps", message: messages[2], nonce: 11 }}
            onClose={() => {}}
          />
        </ChatInteractionContext.Provider>,
      );
      expect(screen.getByTestId("pane-step-body")).toBeInTheDocument();
      expect(screen.getByTestId("pane-browser-keepalive")).toHaveClass("hidden");
      expect(screen.getByTestId("browser-view")).toBe(browserViewBefore);

      // 切回「浏览器」Tab：同一实例立刻恢复可见，草稿与接管状态毫发无损
      fireEvent.click(screen.getByRole("tab", { name: /浏览器/ }));
      expect(screen.getByTestId("pane-browser-keepalive")).not.toHaveClass("hidden");
      expect(screen.getByTestId("browser-view")).toBe(browserViewBefore);
      expect(screen.getByTestId("live-browser-type-input")).toHaveValue("keep-me-alive");

      // 切换会话（sessionId 变化）时通过 key={sessionId} 卸载旧实例并重新挂载干净实例
      rerender(
        <ChatInteractionContext.Provider value={{ sessionId: "sess-keepalive-b" }}>
          <InspectorPanelContent
            messages={messages}
            liveBrowserAgentId="main"
            liveBrowserAuth={mockAuth as never}
            request={{ tab: "browser", message: null, nonce: 12 }}
            onClose={() => {}}
          />
        </ChatInteractionContext.Provider>,
      );
      await waitFor(() => expect(screen.getByTestId("browser-view")).not.toBe(browserViewBefore));
      expect(screen.queryByTestId("live-browser-takeover-dock")).toBeNull();
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("B-P1-2: 最新轮无浏览器步骤但历史轮有记录时，保留模式切换条与翻轮条并可随时翻回前几轮查看截图", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ available: true, active: false }), { status: 200 }));
    const mockAuth = {
      snapshot: () => ({ token: "tok", username: "u", role: "user" as const }),
      refresh: async () => "tok",
      logout: () => {},
    };

    try {
      // session() 第 1 轮有 3 个浏览器步骤，第 2 轮（最新轮）无浏览器步骤
      render(
        <InspectorPanelContent
          messages={session()}
          liveBrowserAgentId="main"
          liveBrowserAuth={mockAuth as never}
          request={{ tab: "browser", message: null, nonce: 42 }}
          onClose={() => {}}
        />,
      );

      await browserReady();
      // 最新轮虽然 0 步，仍保留「实时视口 / 步骤记录」切换条（显示历史共 3 步）与翻轮条（第 2 / 2 轮）
      const switcher = screen.getByTestId("browser-mode-switcher");
      expect(within(switcher).getByTestId("browser-mode-steps")).toHaveTextContent("3");
      expect(screen.getByTestId("outputs-turn-counter")).toHaveTextContent("第 2 / 2 轮");

      // 在实时视口下直接点「上一轮」翻回第 1 轮：自动切到步骤记录并展示第 1 轮截图与 3 条操作记录
      fireEvent.click(screen.getByRole("button", { name: "上一轮" }));
      expect(screen.getByTestId("outputs-turn-counter")).toHaveTextContent("第 1 / 2 轮");
      expect(await screen.findByTestId("browser-window")).toBeInTheDocument();
      expect(screen.getAllByTestId("browser-log-row")).toHaveLength(3);

      // 翻回第 2 轮（无浏览器步骤）：保持在步骤记录视图且不隐藏翻轮条，提供直达第 1 轮记录按钮
      fireEvent.click(screen.getByRole("button", { name: "下一轮" }));
      expect(screen.getByTestId("outputs-turn-counter")).toHaveTextContent("第 2 / 2 轮");
      expect(screen.getByTestId("browser-empty")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("browser-jump-latest-steps"));
      expect(screen.getByTestId("outputs-turn-counter")).toHaveTextContent("第 1 / 2 轮");
      expect(screen.getAllByTestId("browser-log-row")).toHaveLength(3);

      // 回到第 2 轮并切到「实时视口」，再点「步骤记录」自动定位到含记录的第 1 轮
      fireEvent.click(screen.getByRole("button", { name: "下一轮" }));
      fireEvent.click(screen.getByTestId("browser-mode-live"));
      fireEvent.click(screen.getByTestId("browser-mode-steps"));
      expect(screen.getByTestId("outputs-turn-counter")).toHaveTextContent("第 1 / 2 轮");
      expect(screen.getAllByTestId("browser-log-row")).toHaveLength(3);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test("Shell-B-P2-1: 空会话打开工作区时优先尊重 localStorage 已记忆 Tab，仅无记忆时默认落入浏览器 Tab", async () => {
    const mockAuth = {
      snapshot: () => ({ token: "tok", username: "u", role: "user" as const }),
      refresh: async () => "tok",
      logout: () => {},
    };
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ available: true, active: false }), { status: 200 }));
    try {
      // 有用户记忆（outputs）时，即使空会话且浏览器可用，仍优先尊重记忆
      localStorage.setItem(PANE_TAB_STORAGE_KEY, "outputs");
      render(
        <InspectorPanelContent
          messages={[]}
          liveBrowserAgentId="main"
          liveBrowserAuth={mockAuth as never}
          onClose={() => {}}
        />,
      );
      expect(screen.getByRole("tab", { name: "产出" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveAttribute("aria-selected", "false");
      cleanup();

      // 无记忆时，空会话 + 浏览器可用默认落入浏览器 Tab
      localStorage.removeItem(PANE_TAB_STORAGE_KEY);
      render(
        <InspectorPanelContent
          messages={[]}
          liveBrowserAgentId="main"
          liveBrowserAuth={mockAuth as never}
          onClose={() => {}}
        />,
      );
      await browserReady();
      expect(screen.getByRole("tab", { name: /浏览器/ })).toHaveAttribute("aria-selected", "true");
    } finally {
      fetchMock.mockRestore();
    }
  });
});
