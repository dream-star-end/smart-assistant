import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { type Agent, MAIN_AGENT } from "../lib/agents";
import {
  publishSessionWorkbenchEmpty,
  publishSessionWorkbenchMessages,
  resetSessionWorkbenchContentStore,
} from "../lib/chat/inspectorState";
import type { PublicModel } from "../lib/types";
import {
  ChatHeader,
  type ChatHeaderProps,
  chatHeaderNavigation,
  compactMobileModelLabel,
  modKeyLabel,
} from "./ChatHeader";

// 本仓 vitest 未开 globals 自动 cleanup,显式隔离每个用例的 DOM。
afterEach(cleanup);

const MODELS: PublicModel[] = [
  { id: "glm-5.2", display_name: "GLM-5.2" },
  { id: "gpt-5.6-sol", display_name: "GPT-5.6-Sol" },
  { id: "gpt-6.2-astra", display_name: "GPT-6.2-Astra" },
];

const CODER_AGENT: Agent = {
  id: "coder",
  name: "代码专家",
  description: "资深全栈工程师",
};

function renderHeader(extra: Partial<ChatHeaderProps> = {}) {
  return render(
    <ChatHeader
      agent={MAIN_AGENT}
      onAgentClick={() => {}}
      models={MODELS}
      selectedModelId="glm-5.2"
      onSelectModel={() => {}}
      {...extra}
    />,
  );
}

function openOverflowMenu() {
  const more = screen.getByTestId("header-overflow-trigger");
  fireEvent.pointerDown(more, { button: 0, pointerType: "mouse" });
  fireEvent.click(more);
  return more;
}

describe("ChatHeader 协作模式去重（仅在输入区展示）", () => {
  it("即使传入 teamModeActive / advisorModeActive，顶栏不再重复渲染协作模式胶囊", () => {
    renderHeader({
      teamModeActive: true,
      onDisableTeamMode: () => {},
      advisorModeActive: true,
      advisorModelLabel: "gpt-6-astra",
      onDisableAdvisorMode: () => {},
      sessionTitle: "多专家调研",
    });
    expect(screen.queryByRole("button", { name: "圆桌模式已开启" })).toBeNull();
    expect(screen.queryByRole("button", { name: "顾问模式已开启" })).toBeNull();
    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();
    expect(screen.getByTestId("chat-session-title")).toHaveTextContent("多专家调研");
    expect(screen.queryByRole("button", { name: "选择对话模型" })).toBeNull();
  });

  it("常态下顶栏不渲染专家选择按钮与对话模型选择器，新对话时主位干净留白", () => {
    renderHeader();
    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();
    expect(screen.queryByTestId("chat-session-title")).toBeNull();
    expect(screen.queryByRole("button", { name: "选择对话模型" })).toBeNull();
  });
});

describe("ChatHeader 未读状态点与零双红点（OCV5-843）", () => {
  it("无 sessionUnreadCount 时不渲染占位，打开菜单按钮仍在", () => {
    renderHeader({ onOpenMobileNav: () => {} });
    expect(screen.queryByTestId("session-unread-badge")).toBeNull();
    expect(screen.getByRole("button", { name: "打开菜单" })).toBeInTheDocument();
  });

  it("左上角汉堡钮与折叠展开钮保留 6px 会话未读呼吸点；即使传入历史站内信/余额 prop，顶栏与右上角「···」彻底零红点、零全局杂项", async () => {
    renderHeader({
      onOpenMobileNav: () => {},
      sidebarCollapsed: true,
      onExpandSidebar: () => {},
      sessionUnreadCount: 128,
      onOpenInbox: () => {},
      unreadCount: 86,
      credits: "1696777",
      onOpenBilling: () => {},
      onOpenFind: () => {},
    });

    const menu = screen.getByRole("button", { name: "打开菜单,128 条未读会话" });
    expect(menu).toHaveAttribute("title", "打开菜单（128 条未读会话）");
    const sessionDot = menu.parentElement?.querySelector("[data-testid=session-unread-badge]");
    expect(sessionDot).toBeTruthy();
    expect(sessionDot).toHaveTextContent("");
    expect(sessionDot).toHaveAttribute("data-unread-count", "128");
    expect(sessionDot).toHaveClass("size-1.5", "rounded-full", "bg-success");
    expect(sessionDot).not.toHaveClass("oc-alive-dot");

    const expand = screen.getByRole("button", { name: "展开侧栏,128 条未读会话" });
    expect(expand.parentElement?.querySelector("[data-testid=session-unread-badge]")).toHaveAttribute(
      "data-unread-count",
      "128",
    );

    // 顶栏彻底不再渲染站内信铃铛、钱包余额胶囊与「···」红点
    expect(screen.queryByTestId("inbox-unread-badge")).toBeNull();
    expect(screen.queryByTestId("overflow-inbox-dot")).toBeNull();
    expect(screen.queryByRole("button", { name: /站内信/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "账户与计费" })).toBeNull();

    openOverflowMenu();
    await screen.findByTestId("overflow-find-item");
    expect(screen.queryByTestId("overflow-agent-item")).toBeNull();
    expect(screen.queryByTestId("overflow-inbox-item")).toBeNull();
    expect(screen.queryByTestId("overflow-billing-item")).toBeNull();
    expect(screen.queryByTestId("overflow-update-item")).toBeNull();
  });
});

describe("ChatHeader 快问小窗按钮与移动端菜单发送态（OCV5-843）", () => {
  it("无 onToggleQuickAsk 时不渲染；有回调时桌面展示按钮、按下态与后台旋转图标", () => {
    renderHeader();
    expect(screen.queryByTestId("quick-ask-toggle")).toBeNull();
    cleanup();
    const onToggleQuickAsk = vi.fn();
    renderHeader({ onToggleQuickAsk, quickAskOpen: false, quickAskSending: true });
    const btn = screen.getByTestId("quick-ask-toggle");
    expect(btn).toHaveClass("hidden", "sm:flex");
    expect(btn).toHaveAttribute("aria-pressed", "false");
    expect(btn.querySelector(".animate-spin")).not.toBeNull();
    fireEvent.click(btn);
    expect(onToggleQuickAsk).toHaveBeenCalledTimes(1);
    cleanup();
    renderHeader({ onToggleQuickAsk, quickAskOpen: true, quickAskSending: true });
    expect(screen.getByTestId("quick-ask-toggle")).toHaveAttribute("aria-pressed", "true");
  });

  it("移动端「···」菜单里的快问小窗保留 quickAskSending 后台回答中微指示", async () => {
    const onToggleQuickAsk = vi.fn();
    renderHeader({ onToggleQuickAsk, quickAskOpen: false, quickAskSending: true });
    openOverflowMenu();
    const item = await screen.findByTestId("overflow-quick-ask-item");
    expect(item).toHaveClass("sm:hidden");
    expect(item).toHaveTextContent("快问小窗");
    expect(screen.getByTestId("overflow-quick-ask-sending")).toHaveTextContent("回答中");
    expect(item.querySelector(".animate-spin")).not.toBeNull();
    fireEvent.click(item);
    expect(onToggleQuickAsk).toHaveBeenCalledTimes(1);
  });
});

describe("ChatHeader 当前会话「···」溢出菜单与快捷键标签", () => {
  it("「···」菜单收敛会话内查找与分享会话，不再放置项目入口或切换智能体；无菜单项时不渲染空触发器", async () => {
    renderHeader();
    expect(screen.queryByTestId("header-overflow-trigger")).toBeNull();
    cleanup();

    const onOpenProjectScope = vi.fn();
    renderHeader({
      projectBreadcrumb: { chatName: "前端重构" },
      onOpenProjectScope,
    });
    // 仅传入已废弃的项目 prop 时，不渲染空溢出菜单也不渲染面包屑
    expect(screen.queryByTestId("header-overflow-trigger")).toBeNull();
    expect(screen.queryByTestId("chat-project-breadcrumb")).toBeNull();
    cleanup();

    const onOpenFind = vi.fn();
    const onShare = vi.fn();
    renderHeader({
      projectBreadcrumb: { chatName: "前端重构" },
      onOpenProjectScope,
      onOpenFind,
      onShare,
    });

    // 右侧不常驻独立查找/分享按钮，统一收敛在「···」菜单
    expect(screen.queryByRole("button", { name: "会话内查找" })).toBeNull();
    expect(screen.queryByRole("button", { name: "分享会话" })).toBeNull();

    const more = openOverflowMenu();
    expect(more.parentElement).not.toHaveClass("sm:hidden");
    expect(more.parentElement).not.toHaveClass("@[720px]:hidden");

    expect(screen.queryByTestId("overflow-agent-item")).toBeNull();
    expect(screen.queryByTestId("overflow-project-item")).toBeNull();

    const findItem = await screen.findByTestId("overflow-find-item");
    expect(findItem).toHaveTextContent("会话内查找");
    const shareItem = screen.getByTestId("overflow-share-item");
    expect(shareItem).toHaveTextContent("分享会话");

    fireEvent.click(shareItem);
    expect(onShare).toHaveBeenCalledTimes(1);

    openOverflowMenu();
    fireEvent.click(await screen.findByTestId("overflow-find-item"));
    expect(onOpenFind).toHaveBeenCalledTimes(1);
    expect(onOpenProjectScope).not.toHaveBeenCalled();
  });

  it("非 Mac 平台显示 Ctrl+F，Mac 显示 ⌘F", async () => {
    const original = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
    Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Windows NT 10.0)", configurable: true });
    expect(modKeyLabel()).toBe("Ctrl+");
    const { unmount } = renderHeader({ onOpenFind: vi.fn() });
    openOverflowMenu();
    expect(await screen.findByTestId("overflow-find-shortcut")).toHaveTextContent("Ctrl+F");
    unmount();

    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    expect(modKeyLabel()).toBe("⌘");
    renderHeader({ onOpenFind: vi.fn() });
    openOverflowMenu();
    expect(await screen.findByTestId("overflow-find-shortcut")).toHaveTextContent("⌘F");

    if (original) Object.defineProperty(Navigator.prototype, "platform", original);
    Reflect.deleteProperty(navigator, "platform");
    Reflect.deleteProperty(navigator, "userAgent");
  });
});

describe("ChatHeader 极简左侧与顶栏订阅入口（OCV5-844）", () => {
  it("空会话与活跃会话态均不再渲染顶栏独立新建按钮（桌面折叠与移动抽屉左区仅留侧栏切换键）", () => {
    const onNew = vi.fn();
    const onTogglePane = vi.fn();
    renderHeader({
      onOpenMobileNav: vi.fn(),
      sidebarCollapsed: true,
      onExpandSidebar: vi.fn(),
      onNew,
      onTogglePane,
      sessionTitle: "性能回归排查",
    });

    const headerRow = screen.getByTestId("chat-header-primary").parentElement;
    expect(headerRow).toHaveClass("flex-nowrap", "min-h-12");
    expect(screen.getByTestId("chat-header-primary")).toHaveClass("justify-center", "sm:justify-start");

    const mobileLeft = screen.getByTestId("shell-mobile-left");
    const collapsedLeft = screen.getByTestId("shell-collapsed-left");
    expect(mobileLeft).toHaveClass("md:hidden");
    expect(collapsedLeft).toHaveClass("hidden", "md:flex");
    expect(screen.queryByTestId("mobile-new-chat-btn")).toBeNull();
    expect(screen.queryByTestId("desktop-collapsed-new-chat-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "新建会话" })).toBeNull();
    expect(screen.getByRole("button", { name: "打开菜单" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "展开侧栏" })).toBeInTheDocument();

    const paneBtn = screen.getByTestId("detail-pane-toggle");
    expect(paneBtn).not.toHaveClass("hidden");
    fireEvent.click(paneBtn);
    expect(onTogglePane).toHaveBeenCalledTimes(1);
    expect(onNew).not.toHaveBeenCalled();
  });

  it("未传 onOpenSubscription 时不渲染订阅入口；传入后未付费态展示「订阅」入口且位于工作台按钮左侧", () => {
    renderHeader({ onTogglePane: vi.fn() });
    expect(screen.queryByTestId("header-subscription-btn")).toBeNull();
    cleanup();

    const onOpenSubscription = vi.fn();
    renderHeader({
      onOpenSubscription,
      onTogglePane: vi.fn(),
      subscriptionSummary: { paid: false, planName: "免费版" },
    });

    const subBtn = screen.getByTestId("header-subscription-btn");
    expect(subBtn).toHaveAttribute("data-product-feature", "billing-usage");
    expect(subBtn).toHaveAttribute("data-paid", "false");
    expect(subBtn).toHaveAttribute("aria-label", "查看订阅套餐与积分");
    expect(subBtn).toHaveAttribute("title", "查看订阅套餐与积分");
    expect(subBtn).toHaveTextContent("订阅");
    expect(subBtn).toHaveClass("rounded-lg", "min-w-11", "text-muted");
    expect(subBtn).not.toHaveClass("border");
    expect(subBtn).not.toHaveClass("bg-surface");
    expect(subBtn.className).toContain("min-h-11");
    expect(subBtn.className).toContain("focus-visible:ring-2");
    expect(subBtn.className).not.toContain("border-accent/20");
    expect(subBtn.className).not.toContain("bg-accent-soft/80");

    // 位于右侧工作台按钮左侧
    const rightGroup = subBtn.parentElement!;
    const children = Array.from(rightGroup.children);
    const subIdx = children.indexOf(subBtn);
    const togglesIdx = children.indexOf(screen.getByTestId("header-workspace-toggles"));
    expect(subIdx).toBeGreaterThanOrEqual(0);
    expect(subIdx).toBeLessThan(togglesIdx);

    fireEvent.click(subBtn);
    expect(onOpenSubscription).toHaveBeenCalledTimes(1);
  });

  it("已付费且状态正常、余额充足且未临期时隐藏顶栏常驻订阅入口；临期或低余额时展示引导", () => {
    const onOpenSubscription = vi.fn();
    renderHeader({
      onOpenSubscription,
      onTogglePane: vi.fn(),
      subscriptionSummary: {
        paid: true,
        planName: "Pro",
        planCode: "pro",
        periodEnd: "2099-12-22T00:00:00Z",
        periodCredits: 12000,
        status: "active",
      },
    });
    expect(screen.queryByTestId("header-subscription-btn")).toBeNull();
    expect(screen.queryByTestId("header-actions-divider")).toBeNull();
    cleanup();

    // 临期或低余额时仍显示引导按钮
    renderHeader({
      onOpenSubscription,
      onTogglePane: vi.fn(),
      subscriptionSummary: {
        paid: true,
        planName: "Pro",
        planCode: "pro",
        periodEnd: "2099-12-22T00:00:00Z",
        periodCredits: 100,
        status: "active",
      },
    });

    const subBtn = screen.getByTestId("header-subscription-btn");
    expect(subBtn).toHaveAttribute("data-paid", "true");
    expect(subBtn).toHaveTextContent("Pro");
    expect(subBtn).toHaveClass("rounded-lg", "min-h-11", "min-w-11");
    expect(screen.getByTestId("header-actions-divider")).toHaveClass("hidden", "sm:block", "bg-border/60");
    expect(subBtn).toHaveAttribute(
      "title",
      "当前订阅：Pro · 到期 2099-12-22 · 本期剩余 100 积分",
    );

    fireEvent.click(subBtn);
    expect(onOpenSubscription).toHaveBeenCalledTimes(1);
  });

  it("无论传入默认全能助手还是专职智能体与旧 onAgentClick，顶栏均不再展示专家选择按钮（OCV5-1068）", () => {
    const onAgentClick = vi.fn();
    const { rerender } = render(
      <ChatHeader
        agent={MAIN_AGENT}
        onAgentClick={onAgentClick}
        models={MODELS}
        selectedModelId="glm-5.2"
        onSelectModel={() => {}}
      />,
    );
    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();

    rerender(
      <ChatHeader
        agent={CODER_AGENT}
        onAgentClick={onAgentClick}
        models={MODELS}
        selectedModelId="glm-5.2"
        onSelectModel={() => {}}
      />,
    );
    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();
    expect(onAgentClick).not.toHaveBeenCalled();
  });

  it("即使传入已废弃的 projectBreadcrumb / onOpenProjectScope，顶栏不再渲染项目面包屑胶囊与专家选择按钮（OCV5-1001 / OCV5-1068）", () => {
    renderHeader({
      projectBreadcrumb: { chatName: "设计系统" },
      onOpenProjectScope: vi.fn(),
      sessionTitle: "架构设计评审",
    });
    expect(screen.queryByTestId("chat-project-breadcrumb")).toBeNull();
    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();
    expect(screen.getByTestId("chat-session-title")).toHaveTextContent("架构设计评审");
  });
});

describe("ChatHeader 顶栏精简（无全宽版本通栏、无项目胶囊、无纯展示运行徽章）", () => {
  it("updateAvailable + onReloadForUpdate 不渲染全宽新版本通栏", () => {
    render(
      <ChatHeader
        agent={MAIN_AGENT}
        onAgentClick={() => {}}
        updateAvailable
        onReloadForUpdate={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("shell-update-banner")).toBeNull();
    expect(screen.queryByTestId("update-pill")).toBeNull();
  });

  it("未分类会话与已归属项目均不再在顶栏渲染项目推荐或项目面包屑胶囊", () => {
    const onAccept = vi.fn();
    const onDismiss = vi.fn();
    renderHeader({ projectSuggestion: { name: "论文综述", onAccept, onDismiss } });
    expect(screen.queryByTestId("chat-project-suggestion")).toBeNull();
    cleanup();
    renderHeader({
      projectBreadcrumb: { chatName: "别的项目" },
      projectSuggestion: { name: "论文综述", onAccept, onDismiss },
    });
    expect(screen.queryByTestId("chat-project-suggestion")).toBeNull();
    expect(screen.queryByTestId("chat-project-breadcrumb")).toBeNull();
  });

  it("会话标题扶正到顶栏主位（无前导斜杠、支持截断），不再渲染专家选择与运行中胶囊", () => {
    renderHeader({
      sessionTitle: "性能回归排查",
      running: true,
      onOpenFind: vi.fn(),
      onToggleQuickAsk: vi.fn(),
      onTogglePane: vi.fn(),
      paneOpen: true,
    });
    const title = screen.getByTestId("chat-session-title");
    expect(title).toHaveTextContent("性能回归排查");
    expect(title.textContent).toBe("性能回归排查");
    expect(title).toHaveClass("truncate");
    expect(title).not.toHaveClass("hidden");
    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();
    expect(screen.queryByTestId("header-running-badge")).toBeNull();
    expect(screen.getByTestId("chat-header-primary")).toContainElement(title);
    expect(screen.getByTestId("header-workspace-toggles")).toContainElement(
      screen.getByTestId("detail-pane-toggle"),
    );
  });

  it("默认标题「新对话」、空串或纯空白时不额外渲染占位标题（干净留白）", () => {
    const { rerender } = renderHeader({ sessionTitle: "新对话", running: false });
    expect(screen.queryByTestId("chat-session-title")).toBeNull();
    expect(screen.queryByTestId("header-running-badge")).toBeNull();

    rerender(<ChatHeader sessionTitle="   " />);
    expect(screen.queryByTestId("chat-session-title")).toBeNull();

    rerender(<ChatHeader sessionTitle="" />);
    expect(screen.queryByTestId("chat-session-title")).toBeNull();
  });
});

describe("OCV5-831 / OCV5-998 / OCV5-1068 ChatHeader 顶栏暖纸视觉统一与手机模型名去括号", () => {
  it("顶栏具备暖纸毛砂遮挡、克制发丝底线，且彻底移除顶栏专家芯片与项目面包屑", () => {
    const { container } = renderHeader({
      projectBreadcrumb: { chatName: "前端重构" },
      onOpenProjectScope: vi.fn(),
      sessionTitle: "视觉走查",
    });
    const header = container.querySelector("header");
    expect(header).toHaveClass("bg-bg/92", "backdrop-blur-md", "border-b", "border-border/50");
    expect(header).not.toHaveClass("shadow-xs");

    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();
    expect(screen.queryByTestId("chat-project-breadcrumb")).toBeNull();
    expect(screen.getByTestId("chat-session-title")).toHaveTextContent("视觉走查");
  });

  it("compactMobileModelLabel 去除末尾括号平台后缀并保留核心名，纯括号文案兜底返回原串", () => {
    expect(compactMobileModelLabel("Gemini 4 Neon (Antigravity)")).toBe("Gemini 4 Neon");
    expect(compactMobileModelLabel("GPT-5.6-Sol (Codex)")).toBe("GPT-5.6-Sol");
    expect(compactMobileModelLabel("Claude Opus 4（Cursor）")).toBe("Claude Opus 4");
    expect(compactMobileModelLabel("GLM-5.2")).toBe("GLM-5.2");
    expect(compactMobileModelLabel("(Antigravity)")).toBe("(Antigravity)");
  });
});

describe("ChatHeader compact navigation (INC-20260908-CHAT-NAVIGATION / OCV5-1068)", () => {
  it("keeps the session title and collaboration chips in the primary slot independent of right actions", async () => {
    renderHeader({
      onOpenMobileNav: vi.fn(),
      onOpenFind: vi.fn(),
      sessionTitle: "移动端适配排查",
      advisorModeActive: true,
      onDisableAdvisorMode: vi.fn(),
    });
    const row = screen.getByTestId("chat-header-primary");
    const title = screen.getByTestId("chat-session-title");
    expect(row).toHaveClass("min-w-0", "flex-1", "justify-center", "sm:justify-start");
    expect(row).toContainElement(title);
    expect(screen.queryByRole("button", { name: "顾问模式已开启" })).toBeNull();
    expect(row).not.toContainElement(screen.getByTestId("header-overflow-trigger"));
    expect(row).not.toHaveClass("bg-hover/50");
    expect(row).not.toHaveClass("rounded-xl");
    expect(screen.queryByTestId("chat-agent-chip")).toBeNull();
  });

  it("OCV5-1086: 顶栏订阅（免费态）、快问、工作台统一渲染 Solar 双色图标", () => {
    renderHeader({
      onOpenSubscription: vi.fn(),
      subscriptionSummary: { paid: false, planName: "免费版" },
      onToggleQuickAsk: vi.fn(),
      quickAskOpen: false,
      onTogglePane: vi.fn(),
      paneOpen: true,
    });

    const subIcon = screen.getByTestId("header-subscription-btn").querySelector("svg[data-solar-icon='subscription']");
    expect(subIcon).toHaveClass("oc-solar-icon");
    expect(subIcon).not.toHaveClass("oc-solar-subscription");

    const quickAskIcon = screen.getByTestId("quick-ask-toggle").querySelector("svg[data-solar-icon='quickAsk']");
    expect(quickAskIcon).toHaveClass("oc-solar-icon", "oc-solar-quickAsk");

    const workbenchIcon = screen.getByTestId("detail-pane-toggle").querySelector("svg[data-solar-icon='workbench']");
    expect(workbenchIcon).toHaveClass("oc-solar-icon");
    expect(workbenchIcon).not.toHaveClass("oc-solar-workbench");
  });
});

describe("ChatHeader Web ↔ Desktop 跨端协同入口", () => {
  const originalUa = navigator.userAgent;

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(navigator, "userAgent", {
      value: originalUa,
      configurable: true,
    });
    window.history.replaceState({}, "", "/");
  });

  it("网页桌面浏览器在更多菜单提供「在桌面端打开」，点击构造 openclaude://chat/<sessionId>", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
      configurable: true,
    });
    const openDesktopSpy = vi
      .spyOn(chatHeaderNavigation, "openDesktopUrl")
      .mockImplementation(() => {});

    renderHeader({ sessionId: "sess_demo_1", onOpenFind: vi.fn() });
    openOverflowMenu();

    const item = await screen.findByTestId("overflow-open-in-desktop-item");
    expect(item).toHaveTextContent("在桌面版打开");
    expect(item).toHaveClass("hidden", "sm:flex");
    expect(screen.queryByTestId("overflow-open-in-browser-item")).toBeNull();
    expect(screen.queryByTestId("overflow-desktop-pilot-item")).toBeNull();

    fireEvent.click(item);
    expect(openDesktopSpy).toHaveBeenCalledWith("openclaude://chat/sess_demo_1");
  });

  it("移动端浏览器隐藏「在桌面端打开」入口", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      configurable: true,
    });
    renderHeader({ sessionId: "sess_mobile_1", onOpenFind: vi.fn() });
    openOverflowMenu();
    await screen.findByTestId("overflow-find-item");
    expect(screen.queryByTestId("overflow-open-in-desktop-item")).toBeNull();
  });

  it("未接入原生入口的旧客户端不展示桌面助手", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    renderHeader({});
    openOverflowMenu();
    await screen.findByTestId("overflow-open-in-browser-item");
    expect(screen.queryByTestId("overflow-desktop-pilot-item")).toBeNull();
  });

  it("新版电脑入口明确进入本机对话，旧版仍标注原有助手", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "ClarvyDesktop/0.7.0 (win32; x64) ClarvyLocal/1",
      configurable: true,
    });
    renderHeader({ sessionId: "sess_local_07" });
    openOverflowMenu();
    expect(await screen.findByTestId("overflow-desktop-pilot-item")).toHaveTextContent("用语音或文字继续本机对话");
  });

  it("桌面端更多菜单可直接唤起桌面助手或打开当前网页，不再跳转本机工作区", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 Electron/43.0.0 ClarvyDesktop/0.6.1 (win32; x64)",
      configurable: true,
    });
    window.history.replaceState({}, "", "/s/sess_desk_9?panel=files");
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    renderHeader({ sessionId: "sess_desk_9", onOpenFind: vi.fn() });
    openOverflowMenu();

    expect(screen.queryByTestId("overflow-open-in-desktop-item")).toBeNull();
    const browserItem = await screen.findByTestId("overflow-open-in-browser-item");
    expect(browserItem).toHaveTextContent("在浏览器中打开");
    fireEvent.click(browserItem);
    expect(openSpy).toHaveBeenLastCalledWith(
      "/__desktop/open-in-browser?path=%2Fs%2Fsess_desk_9%3Fpanel%3Dfiles",
      "_blank",
    );

    openOverflowMenu();
    const pilotItem = await screen.findByTestId("overflow-desktop-pilot-item");
    expect(screen.queryByText("本机工作区")).toBeNull();
    expect(pilotItem).toHaveTextContent("桌面助手");
    expect(pilotItem).toHaveTextContent("指引");
    expect(pilotItem).toHaveTextContent("Ctrl+Shift+空格");
    fireEvent.click(pilotItem);
    expect(openSpy).toHaveBeenLastCalledWith("/__desktop/pilot", "_blank");
  });
});

describe("ChatHeader 运行位置", () => {
  const device = {
    id: "dev-1", public_name: "MacBook-Pro", platform: "macos", online: true, routing_mode: "desktop" as const,
    cert_expires_at: null, last_enrolled_at: null, last_seen_at: null, project_roots: [],
  };
  const execution = (over: Record<string, unknown>) =>
    ({ deviceId: null, devices: [device], awaitingConfirmation: false, ...over }) as unknown as ChatHeaderProps["execution"];

  it("云端对话不占位", () => {
    renderHeader({ sessionTitle: "周报", execution: execution({}) });
    expect(screen.queryByTestId("chat-header-execution")).toBeNull();
  });

  it("本机对话直接显示设备名，杜绝「本机 · 本机 · 离线」，区分连接中 / 已暂停 / 离线", () => {
    const view = renderHeader({
      sessionTitle: "周报",
      execution: execution({ deviceId: "dev-1", loaded: true }),
    });
    const chip = screen.getByTestId("chat-header-execution");
    expect(chip).toHaveTextContent("MacBook-Pro");
    expect(chip.textContent).not.toContain("本机 · 本机");
    expect(chip).not.toHaveTextContent("离线");

    // 加载未完成时不乱标离线，显示连接中且设备未命中时回落为「我的电脑」
    view.rerender(
      <ChatHeader
        agent={MAIN_AGENT}
        onAgentClick={() => {}}
        models={MODELS}
        selectedModelId="glm-5.2"
        onSelectModel={() => {}}
        sessionTitle="周报"
        execution={execution({ deviceId: "dev-unknown", devices: [], loaded: false, awaitingConfirmation: true })}
      />,
    );
    const loadingChip = screen.getByTestId("chat-header-execution");
    expect(loadingChip).toHaveTextContent("我的电脑");
    expect(loadingChip).toHaveTextContent("连接中");
    expect(loadingChip).not.toHaveTextContent("离线");
    expect(loadingChip.textContent).not.toContain("本机 · 本机");

    // 已暂停态区分显示「已暂停」
    view.rerender(
      <ChatHeader
        agent={MAIN_AGENT}
        onAgentClick={() => {}}
        models={MODELS}
        selectedModelId="glm-5.2"
        onSelectModel={() => {}}
        sessionTitle="周报"
        execution={execution({
          deviceId: "dev-1",
          devices: [{ ...device, routing_mode: "cloud" as const }],
          loaded: true,
          awaitingConfirmation: true,
        })}
      />,
    );
    expect(screen.getByTestId("chat-header-execution")).toHaveTextContent("已暂停");

    // 真实离线态标出离线
    view.rerender(
      <ChatHeader
        agent={MAIN_AGENT}
        onAgentClick={() => {}}
        models={MODELS}
        selectedModelId="glm-5.2"
        onSelectModel={() => {}}
        sessionTitle="周报"
        execution={execution({ deviceId: "dev-1", loaded: true, awaitingConfirmation: true })}
      />,
    );
    expect(screen.getByTestId("chat-header-execution")).toHaveTextContent("离线");
  });
});

describe("U3: ChatHeader 工作台按钮空态静默弱化", () => {
  afterEach(() => {
    resetSessionWorkbenchContentStore();
  });

  it("当前会话无产出且未展开时工作台按钮呈静默弱化态；出现产出后恢复清晰可见态", () => {
    publishSessionWorkbenchEmpty("sess-empty");
    renderHeader({
      sessionId: "sess-empty",
      onTogglePane: vi.fn(),
      paneOpen: false,
    });
    const btn = screen.getByTestId("detail-pane-toggle");
    expect(btn).toHaveAttribute("data-pane-empty", "true");
    expect(btn).toHaveClass("text-faint", "opacity-55");

    // 会话出现工具产出后自动切为清晰态
    act(() => {
      publishSessionWorkbenchMessages("sess-empty", [
        { id: "t1", role: "tool", text: "Write", toolName: "Write", ts: 1, _completed: true },
      ]);
    });
    expect(btn).toHaveAttribute("data-pane-empty", "false");
    expect(btn).toHaveClass("text-muted");
    expect(btn).not.toHaveClass("opacity-55");
  });
});

