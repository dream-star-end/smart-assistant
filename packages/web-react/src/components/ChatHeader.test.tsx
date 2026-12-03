import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { type Agent, MAIN_AGENT } from "../lib/agents";
import type { PublicModel } from "../lib/types";
import { ChatHeader, type ChatHeaderProps, compactMobileModelLabel, modKeyLabel } from "./ChatHeader";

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

describe("ChatHeader 团队模式与顾问模式指示 chip", () => {
  it("teamModeActive=false 时不渲染 chip", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: "团队模式已开启" })).toBeNull();
  });

  it("teamModeActive=true 时渲染「团队模式」chip", () => {
    renderHeader({ teamModeActive: true, onDisableTeamMode: () => {} });
    const chip = screen.getByRole("button", { name: "团队模式已开启" });
    expect(chip.textContent).toContain("团队模式");
  });

  it("窄屏 chip 另有「团队」文案，桌面全称仍在 DOM", () => {
    renderHeader({ teamModeActive: true, onDisableTeamMode: () => {} });
    const chip = screen.getByRole("button", { name: "团队模式已开启" });
    expect(chip.textContent).toContain("团队");
    expect(chip.textContent).toContain("团队模式");
  });

  it("点击 chip 弹出说明（引擎 + 计费告知）与关闭按钮；点击关闭翻转 flag", async () => {
    const onDisableTeamMode = vi.fn();
    renderHeader({ teamModeActive: true, onDisableTeamMode });

    fireEvent.click(screen.getByRole("button", { name: "团队模式已开启" }));

    const note = await screen.findByText(/队长引擎为 GPT-6\.2-Astra/);
    expect(note.textContent).toContain("计费高于默认模型");

    fireEvent.click(screen.getByRole("button", { name: "关闭团队模式" }));
    expect(onDisableTeamMode).toHaveBeenCalledTimes(1);
  });

  it("advisorModeActive=true 时渲染顾问模式 chip", () => {
    renderHeader({ advisorModeActive: true, onDisableAdvisorMode: () => {} });
    expect(screen.getByRole("button", { name: "顾问模式已开启" }).textContent).toContain("顾问模式");
  });

  it("顾问 chip 展示冻结型号，顶栏不再重复渲染主模型选择器", () => {
    renderHeader({
      advisorModeActive: true,
      advisorModelLabel: "gpt-6-astra",
      onDisableAdvisorMode: () => {},
    });
    const chip = screen.getByRole("button", { name: "顾问模式已开启" });
    expect(chip.textContent).toContain("gpt-6-astra");
    fireEvent.click(chip);
    expect(screen.getByText(/本回合固定使用 gpt-6-astra/)).toBeInTheDocument();
    expect(screen.getByText(/不承诺更省/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择对话模型" })).toBeNull();
  });

  it("teamModeActive=true 时顶栏展示团队模式 chip 且与常驻智能体按钮同排", () => {
    renderHeader({ teamModeActive: true, onDisableTeamMode: () => {} });
    const row = screen.getByTestId("chat-agent-row");
    expect(row).toContainElement(screen.getByTestId("chat-agent-chip"));
    expect(row).toContainElement(screen.getByRole("button", { name: "团队模式已开启" }));
    expect(screen.queryByRole("button", { name: "选择对话模型" })).toBeNull();
  });

  it("常态下顶栏常驻智能体选择器，不渲染对话模型选择器", () => {
    renderHeader();
    expect(screen.getByTestId("chat-agent-chip")).toHaveTextContent(MAIN_AGENT.name);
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
  it("「···」菜单收敛项目、会话内查找与分享会话，不再重复放置切换智能体；无菜单项时不渲染空触发器", async () => {
    renderHeader();
    expect(screen.queryByTestId("header-overflow-trigger")).toBeNull();
    cleanup();

    const onOpenProjectScope = vi.fn();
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

    // 640-1023px 项目菜单项不再 sm:hidden，任何宽度均可直达项目
    const projectItem = await screen.findByTestId("overflow-project-item");
    expect(projectItem).toHaveTextContent("项目：前端重构");
    expect(projectItem).not.toHaveClass("sm:hidden");

    const findItem = screen.getByTestId("overflow-find-item");
    expect(findItem).toHaveTextContent("会话内查找");
    const shareItem = screen.getByTestId("overflow-share-item");
    expect(shareItem).toHaveTextContent("分享会话");

    fireEvent.click(shareItem);
    expect(onShare).toHaveBeenCalledTimes(1);

    openOverflowMenu();
    fireEvent.click(await screen.findByTestId("overflow-find-item"));
    expect(onOpenFind).toHaveBeenCalledTimes(1);

    openOverflowMenu();
    fireEvent.click(await screen.findByTestId("overflow-project-item"));
    expect(onOpenProjectScope).toHaveBeenCalledTimes(1);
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

    const headerRow = screen.getByTestId("chat-agent-row").parentElement;
    expect(headerRow).toHaveClass("flex-nowrap", "min-h-12");
    expect(screen.getByTestId("chat-agent-row")).toHaveClass("justify-center", "sm:justify-start");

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

  it("未传 onOpenSubscription 时不渲染订阅入口；传入后未付费态展示「订阅」胶囊且位于工作台按钮左侧", () => {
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
    // OCV5-997: 移动端右上角未付费皇冠按钮使用极简柔和胶囊/圆形描边，去除突兀亮蓝硬方框，保留触屏热区与焦点环
    expect(subBtn.className).toContain("rounded-full");
    expect(subBtn.className).toContain("border-border/70");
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

  it("已付费态展示克制中性编辑风套餐胶囊（套餐名，无刺眼琥珀描边）并在 title/aria-label 呈现到期日与本期剩余积分", () => {
    const onOpenSubscription = vi.fn();
    renderHeader({
      onOpenSubscription,
      onTogglePane: vi.fn(),
      subscriptionSummary: {
        paid: true,
        planName: "Pro",
        planCode: "pro",
        periodEnd: "2026-12-22T00:00:00Z",
        periodCredits: 12000,
        status: "active",
      },
    });

    const subBtn = screen.getByTestId("header-subscription-btn");
    expect(subBtn).toHaveAttribute("data-paid", "true");
    expect(subBtn).toHaveTextContent("Pro");
    expect(subBtn.className).toContain("border-border/70");
    expect(subBtn.className).toContain("bg-surface");
    expect(subBtn.className).toContain("sm:rounded-lg");
    expect(subBtn.className).not.toContain("border-warning/25");
    expect(subBtn.className).not.toContain("bg-warning-soft/75");
    expect(screen.getByTestId("header-actions-divider")).toHaveClass("hidden", "sm:block", "bg-border/60");
    expect(subBtn).toHaveAttribute(
      "title",
      "当前订阅：Pro · 到期 2026-12-22 · 本期剩余 12,000 积分",
    );
    expect(subBtn).toHaveAttribute(
      "aria-label",
      "当前订阅：Pro · 到期 2026-12-22 · 本期剩余 12,000 积分",
    );

    fireEvent.click(subBtn);
    expect(onOpenSubscription).toHaveBeenCalledTimes(1);
  });

  it("默认全能助手与专职智能体均在顶栏主位常驻可点（桌面与移动均可一键切换）", () => {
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
    const mainChip = screen.getByTestId("chat-agent-chip");
    expect(mainChip).not.toHaveClass("hidden");
    expect(mainChip).toHaveTextContent(MAIN_AGENT.name);
    fireEvent.click(mainChip);
    expect(onAgentClick).toHaveBeenCalledTimes(1);

    rerender(
      <ChatHeader
        agent={CODER_AGENT}
        onAgentClick={onAgentClick}
        models={MODELS}
        selectedModelId="glm-5.2"
        onSelectModel={() => {}}
      />,
    );
    const chip = screen.getByTestId("chat-agent-chip");
    expect(chip).not.toHaveClass("hidden");
    expect(chip).toHaveTextContent("代码专家");
    fireEvent.click(chip);
    expect(onAgentClick).toHaveBeenCalledTimes(2);
  });

  it("项目面包屑按容器宽度 @[720px] 内联展示，不再被锁死在 lg+", () => {
    renderHeader({
      projectBreadcrumb: { chatName: "设计系统" },
      onOpenProjectScope: vi.fn(),
    });
    expect(screen.getByTestId("chat-project-breadcrumb")).toHaveClass("hidden", "@[720px]:inline-flex");
    expect(screen.getByTestId("chat-agent-chip")).toHaveTextContent(MAIN_AGENT.name);
  });
});

describe("ChatHeader 顶栏精简（无全宽版本通栏、无未分类推荐胶囊、无纯展示运行徽章）", () => {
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

  it("未分类会话不再渲染顶栏猜测推荐胶囊，已归属项目仍保留项目面包屑", () => {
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
    expect(screen.getByTestId("chat-project-breadcrumb")).toHaveTextContent("别的项目");
  });

  it("展示可选会话标题与常驻智能体选择器，不再渲染纯展示型运行中胶囊", () => {
    renderHeader({
      sessionTitle: "性能回归排查",
      running: true,
      onOpenFind: vi.fn(),
      onToggleQuickAsk: vi.fn(),
      onTogglePane: vi.fn(),
      paneOpen: true,
    });
    expect(screen.getByTestId("chat-session-title")).toHaveTextContent("性能回归排查");
    expect(screen.queryByTestId("header-running-badge")).toBeNull();
    expect(screen.getByTestId("chat-agent-row")).toContainElement(
      screen.getByTestId("chat-agent-chip"),
    );
    expect(screen.getByTestId("header-workspace-toggles")).toContainElement(
      screen.getByTestId("detail-pane-toggle"),
    );
  });

  it("默认标题「新对话」与 running=false 时不额外渲染噪声标题", () => {
    renderHeader({ sessionTitle: "新对话", running: false });
    expect(screen.queryByTestId("chat-session-title")).toBeNull();
    expect(screen.queryByTestId("header-running-badge")).toBeNull();
  });
});

describe("OCV5-831 / OCV5-998 ChatHeader 顶栏暖纸视觉统一与手机模型名去括号", () => {
  it("顶栏具备暖纸毛砂遮挡、克制发丝底线与克制智能体头像（OCV5-998）", () => {
    const { container } = renderHeader({
      projectBreadcrumb: { chatName: "前端重构" },
      onOpenProjectScope: vi.fn(),
    });
    const header = container.querySelector("header");
    expect(header).toHaveClass("bg-bg/92", "backdrop-blur-md", "border-b", "border-border/50");
    expect(header).not.toHaveClass("shadow-xs");

    const agentChip = screen.getByTestId("chat-agent-chip");
    const avatar = agentChip.querySelector("[data-avatar-tone]");
    expect(avatar).toHaveAttribute("data-avatar-tone", "subtle");
    expect(avatar?.className).not.toContain("from-emerald-500");

    const projectBtn = screen.getByTestId("chat-project-breadcrumb");
    expect(projectBtn).toHaveClass("h-7", "rounded-md", "border-border/60", "bg-surface/75");
  });

  it("compactMobileModelLabel 去除末尾括号平台后缀并保留核心名，纯括号文案兜底返回原串", () => {
    expect(compactMobileModelLabel("Gemini 4 Neon (Antigravity)")).toBe("Gemini 4 Neon");
    expect(compactMobileModelLabel("GPT-5.6-Sol (Codex)")).toBe("GPT-5.6-Sol");
    expect(compactMobileModelLabel("Claude Opus 4（Cursor）")).toBe("Claude Opus 4");
    expect(compactMobileModelLabel("GLM-5.2")).toBe("GLM-5.2");
    expect(compactMobileModelLabel("(Antigravity)")).toBe("(Antigravity)");
  });
});

describe("ChatHeader compact navigation (INC-20260908-CHAT-NAVIGATION)", () => {
  it("keeps the agent directly accessible in the primary slot and independent of actions", async () => {
    const onAgentClick = vi.fn();
    renderHeader({ onOpenMobileNav: vi.fn(), onOpenFind: vi.fn(), onAgentClick });
    const row = screen.getByTestId("chat-agent-row");
    const chip = screen.getByTestId("chat-agent-chip");
    expect(row).toContainElement(chip);
    expect(row).not.toContainElement(screen.getByTestId("header-overflow-trigger"));
    expect(row).not.toHaveClass("bg-hover/50");
    expect(row).not.toHaveClass("rounded-xl");
    expect(chip).toHaveTextContent(MAIN_AGENT.name);
    fireEvent.click(chip);
    expect(onAgentClick).toHaveBeenCalledTimes(1);
  });
});
