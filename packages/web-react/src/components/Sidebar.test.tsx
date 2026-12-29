import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import type { ChatProject, Session, User } from "../lib/types";
import { ProjectScopeProvider } from "../hooks/useProjectScope";
import { loadBeforeAll } from "../test/moduleLoad";
import {
  Sidebar,
  type SidebarAccountProps,
  type SidebarLayoutProps,
  type SidebarLiveStatus,
  type SidebarProjectActions,
  type SidebarProjectData,
  type SidebarProps,
  type SidebarSessionActions,
  type SidebarSessionData,
  type SidebarWorkspaceNav,
  preloadAccountMenu,
} from "./Sidebar";
import { SESSION_ROW_HEIGHT, DEFAULT_PROJECT_ID, PROJECT_ROW_HEIGHT } from "./sidebar/constants";
import { flattenSidebarItems } from "./sidebar/flattenItems";
import { HighlightedText } from "./sidebar/highlight";
import { DesktopSidebar } from "./sidebar/DesktopSidebar";

loadBeforeAll(preloadAccountMenu);

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const user: User = {
  id: "u1",
  displayName: "测试用户",
  roles: ["user"],
  role: "admin",
};

const sessions: Session[] = [];

type FlatSidebarTestProps = Partial<
  SidebarSessionData &
    SidebarSessionActions &
    SidebarLiveStatus &
    SidebarProjectData &
    SidebarProjectActions &
    SidebarWorkspaceNav &
    SidebarAccountProps &
    SidebarLayoutProps & {
      onNewWithAgent?: () => void;
      onOpenAutomation?: () => void;
      isAutomationsActive?: boolean;
      onOpenMemory?: () => void;
      isMemoryActive?: boolean;
      onOpenBlog?: () => void;
      onOpenApiAccess?: () => void;
    }
>;

function makeTestSidebarProps(extra: FlatSidebarTestProps = {}): SidebarProps {
  return {
    sessionData: {
      sessions: extra.sessions ?? sessions,
      activeId: extra.activeId,
      initialListStatus: extra.initialListStatus,
      hasMore: extra.hasMore,
      loadingMore: extra.loadingMore,
      loadMoreError: extra.loadMoreError,
      loadingArchived: extra.loadingArchived,
      searchProjectId: extra.searchProjectId,
      virtualizeThreshold: extra.virtualizeThreshold,
    },
    sessionActions: {
      onSelect: extra.onSelect ?? (() => {}),
      onNew: extra.onNew ?? (() => {}),
      onRename: extra.onRename ?? (() => {}),
      onDelete: extra.onDelete ?? (() => {}),
      onTogglePin: extra.onTogglePin,
      onMoveToProject: extra.onMoveToProject,
      onCreateProjectFromSession: extra.onCreateProjectFromSession,
      onArchive: extra.onArchive,
      onBatch: extra.onBatch,
      onLoadMore: extra.onLoadMore,
      onLoadArchived: extra.onLoadArchived,
      onRetryInitialList: extra.onRetryInitialList,
      onSearchMessages: extra.onSearchMessages,
      onMarkRead: extra.onMarkRead,
    },
    liveStatus: {
      isSending: extra.isSending,
      liveTerminal: extra.liveTerminal,
      sessionNeedsYou: extra.sessionNeedsYou,
      socketVersion: extra.socketVersion,
      unreadIds: extra.unreadIds,
      swarmSessionIds: extra.swarmSessionIds,
      showLiveActivityStrip: extra.showLiveActivityStrip,
      onOpenLiveBrowser: extra.onOpenLiveBrowser,
    },
    projectData: {
      projects: extra.projects,
      collapsedProjectIds: extra.collapsedProjectIds,
      activeProjectId: extra.activeProjectId,
      defaultViewMode: extra.defaultViewMode,
    },
    projectActions: {
      onToggleProjectCollapsed: extra.onToggleProjectCollapsed,
      onCreateProject: extra.onCreateProject,
      onRenameProject: extra.onRenameProject,
      onDeleteProject: extra.onDeleteProject,
      onNewInProject: extra.onNewInProject,
      onToggleProjectPin: extra.onToggleProjectPin,
      onArchiveProject: extra.onArchiveProject,
      onOpenProjectArchive: extra.onOpenProjectArchive,
      onOpenProjectSettings: extra.onOpenProjectSettings,
      onOpenProject: extra.onOpenProject,
      onOpenProjectAssets: extra.onOpenProjectAssets,
      onReorderProjects: extra.onReorderProjects,
    },
    workspaceNav: {
      onOpenManage: extra.onOpenManage,
      onOpenExperts: extra.onOpenExperts,
      isExpertsActive: extra.isExpertsActive,
      onOpenSkills: extra.onOpenSkills,
      isSkillsActive: extra.isSkillsActive,
      onOpenPlugins: extra.onOpenPlugins,
      isPluginsActive: extra.isPluginsActive,
      isPluginsSkillsActive: extra.isPluginsSkillsActive,
      onOpenLibrary: extra.onOpenLibrary,
      isLibraryActive: extra.isLibraryActive,
      onOpenBoard: extra.onOpenBoard,
      boardActive: extra.boardActive,
      tasksBadgeCount: extra.tasksBadgeCount,
      pluginsBadgeCount: extra.pluginsBadgeCount,
      onOpenSites: extra.onOpenSites,
      sitesActive: extra.sitesActive,
      onOpenPalette: extra.onOpenPalette,
    },
    account: {
      user: "user" in extra ? (extra.user ?? null) : user,
      credits: extra.credits,
      theme: extra.theme,
      onSetTheme: extra.onSetTheme,
      onCycleTheme: extra.onCycleTheme,
      showAdmin: extra.showAdmin,
      unreadCount: extra.unreadCount,
      inboxUnreadByCategory: extra.inboxUnreadByCategory,
      onOpenInbox: extra.onOpenInbox,
      onLogout: extra.onLogout,
      onOpenAccount: extra.onOpenAccount,
      onOpenPreferences: extra.onOpenPreferences,
      onOpenFeedback: extra.onOpenFeedback,
      onOpenTutorial: extra.onOpenTutorial,
      onOpenOrg: extra.onOpenOrg,
      onOpenMediaTasks: extra.onOpenMediaTasks,
      onOpenChatApps: extra.onOpenChatApps,
      onOpenStudio: extra.onOpenStudio,
      onOpenChangelog: extra.onOpenChangelog,
      onCheckChangelog: extra.onCheckChangelog,
      changelogVersion: extra.changelogVersion,
      changelogHasUnread: extra.changelogHasUnread,
    },
    layout: {
      mobile: extra.mobile,
      onCollapse: extra.onCollapse,
      collapseLabel: extra.collapseLabel,
      width: extra.width,
      onResizeStart: extra.onResizeStart,
      onResizeKeyDown: extra.onResizeKeyDown,
      resizing: extra.resizing,
    },
  };
}

function sidebarEl(extra: FlatSidebarTestProps = {}) {
  return <Sidebar {...makeTestSidebarProps(extra)} />;
}

function renderSidebar(extra: FlatSidebarTestProps = {}) {
  return render(sidebarEl(extra));
}

/** 点击顶栏放大镜展开内联搜索框并返回输入框元素（OCV5-1052 Manus 极简顶栏）。 */
function openSidebarSearch(): HTMLInputElement {
  const existing = screen.queryByPlaceholderText("搜索标题或消息") as HTMLInputElement | null;
  if (existing) return existing;
  fireEvent.click(screen.getByTestId("sidebar-search-toggle"));
  return screen.getByPlaceholderText("搜索标题或消息") as HTMLInputElement;
}

/** radix DropdownMenu Trigger 在 pointerdown 开启(click 不够),jsdom 里直接发。 */
function openAccountMenu() {
  fireEvent.pointerDown(screen.getByRole("button", { name: "账号菜单" }), {
    button: 0,
    ctrlKey: false,
    pointerType: "mouse",
  });
}

function openSessionMenu(title: string) {
  const row = screen.getByRole("button", { name: title }).closest("div");
  const more = Array.from(row!.querySelectorAll("button")).find(
    (b) => b.getAttribute("aria-label") === "更多",
  );
  expect(more).toBeTruthy();
  fireEvent.pointerDown(more!, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

describe("Sidebar 账号菜单（平台超管 / 反馈）", () => {
  it("showAdmin=true 时账号菜单里渲染指向 /admin.html 的管理后台入口", () => {
    renderSidebar({ showAdmin: true });
    expect(screen.queryByRole("link", { name: /管理后台/ })).toBeNull();
    openAccountMenu();
    const link = screen.getByRole("menuitem", { name: /管理后台/ });
    expect(link).toHaveAttribute("href", "/admin.html");
  });

  it("showAdmin 缺省时账号菜单不出现管理后台入口（非 admin / demo 一律隐藏）", () => {
    renderSidebar({ onOpenAccount: () => {} });
    openAccountMenu();
    expect(screen.queryByRole("menuitem", { name: /管理后台/ })).toBeNull();
  });

  it("showAdmin=false 时账号菜单不出现管理后台入口", () => {
    renderSidebar({ onOpenAccount: () => {}, showAdmin: false });
    openAccountMenu();
    expect(screen.queryByRole("menuitem", { name: /管理后台/ })).toBeNull();
  });

  it("提供反馈回调时在账号菜单里触发打开，底栏不再放反馈图标", () => {
    const onOpenFeedback = vi.fn();
    renderSidebar({ onOpenFeedback });
    expect(screen.queryByRole("button", { name: "反馈与帮助" })).toBeNull();
    openAccountMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "意见反馈" }));
    expect(onOpenFeedback).toHaveBeenCalledTimes(1);
  });

  it("未提供反馈回调时账号菜单不显示反馈入口", () => {
    renderSidebar({ onOpenAccount: () => {} });
    openAccountMenu();
    expect(screen.queryByRole("menuitem", { name: "意见反馈" })).toBeNull();
  });
});

describe("Sidebar 专家/插件/技能单列轻分组（OCV5-1052 / OCV5-1064）", () => {
  it("低频入口默认收起在「更多工具」轻分组，展开后单列分别展示插件、技能与专家", () => {
    const onOpenExperts = vi.fn();
    const onOpenSkills = vi.fn();
    const onOpenPlugins = vi.fn();
    renderSidebar({ onOpenExperts, onOpenSkills, onOpenPlugins, onOpenAccount: () => {} });
    const primary = document.querySelector("[data-product-entry-scope='sidebar-primary']")!;
    const toggle = screen.getByTestId("workspace-section-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("experts-nav")).toBeNull();
    expect(screen.queryByTestId("plugins-nav")).toBeNull();
    expect(screen.queryByTestId("skills-nav")).toBeNull();
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();

    fireEvent.click(toggle);
    const expertsBtn = screen.getByTestId("experts-nav");
    const pluginsBtn = screen.getByTestId("plugins-nav");
    const skillsBtn = screen.getByTestId("skills-nav");
    expect(primary.contains(expertsBtn)).toBe(true);
    expect(primary.contains(pluginsBtn)).toBe(true);
    expect(primary.contains(skillsBtn)).toBe(true);
    expect(expertsBtn).toHaveTextContent("专家");
    expect(pluginsBtn).toHaveTextContent("插件");
    expect(skillsBtn).toHaveTextContent("技能");
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();
    expect(screen.queryByTestId("manage-nav")).toBeNull();
    expect(screen.queryByTestId("marketplace-nav")).toBeNull();
    expect(screen.queryByTestId("sidebar-group-explore")).toBeNull();
    expect(screen.queryByTestId("automation-nav")).toBeNull();
    expect(screen.queryByTestId("memory-nav")).toBeNull();

    fireEvent.click(expertsBtn);
    fireEvent.click(pluginsBtn);
    fireEvent.click(skillsBtn);
    expect(onOpenExperts).toHaveBeenCalledTimes(1);
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);
    expect(onOpenSkills).toHaveBeenCalledTimes(1);

    openAccountMenu();
    expect(screen.queryByRole("menuitem", { name: /管理中心/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /^能力市场/ })).toBeNull();
  });

  it("一级导航不再渲染低频重复的「经验分享」（即使传入兼容 prop onOpenBlog）", () => {
    renderSidebar({ onOpenBoard: () => {}, onOpenSites: () => {}, onOpenBlog: () => {} });
    expect(screen.queryByTestId("blog-nav")).toBeNull();
    expect(screen.queryByRole("button", { name: "经验分享" })).toBeNull();
  });
});

// ── 会话列表本体 ───────────────────────────────────────────────────────────────
// 之前本文件的 5 条用例全跑在 sessions: [] 上:列表渲染、选中态、改名/删除入口、
// 搜索过滤**一条都没被覆盖**,而这些是侧栏唯一的日常用途,删除还是不可逆动作
// (useSessionList 的确认文案:「本地与云端记录都将删除，不可恢复」)。
// 断言的是用户可见事实,不锁 class/DOM 排列。
function session(over: Partial<Session> & { id: string }): Session {
  return {
    title: `会话 ${over.id}`,
    ownerUserId: "u1",
    updatedAt: new Date().toISOString(),
    messageCount: 2,
    ...over,
  };
}

const listSessions: Session[] = [
  session({ id: "s-alpha", title: "季度复盘 Alpha" }),
  session({ id: "s-beta", title: "Beta 上线检查" }),
  session({ id: "s-empty", title: "" }),
];

describe("Sidebar 会话列表", () => {
  it("渲染每条会话标题，空标题回退为「新对话」而不是空白行", () => {
    renderSidebar({ sessions: listSessions });
    expect(screen.getByRole("button", { name: "季度复盘 Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Beta 上线检查" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新对话" })).toBeInTheDocument();
    expect(screen.queryByText("暂无会话")).toBeNull();
  });

  it("当前会话以 aria-current 暴露选中态（读屏/键盘用户与视觉一致），其他会话不带", () => {
    renderSidebar({ sessions: listSessions, activeId: "s-beta" });
    expect(screen.getByRole("button", { name: "Beta 上线检查" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(screen.getByRole("button", { name: "季度复盘 Alpha" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  // SIDEBAR-R1：选中态由「左侧 accent 竖条 + 灰底」改为浮起卡片（选中面 + 发丝描边阴影），
  // 与「新建会话」卡片同一视觉语言；非颜色线索 = 卡片投影 + 标题加粗，读屏走 aria-current。
  it("活跃会话行是浮起卡片（选中面 + 描边阴影 + 标题加粗）；非活跃行无卡片、圆角一致", () => {
    renderSidebar({ sessions: listSessions, activeId: "s-beta" });
    const activeBtn = screen.getByRole("button", { name: "Beta 上线检查" });
    const activeRow = activeBtn.closest("div");
    expect(activeRow).toHaveClass("rounded-sm", "bg-sidebar-active", "shadow-sidebar-active");
    expect(activeRow).toHaveAttribute("data-active", "true");
    expect(activeBtn.querySelector(".font-medium")).not.toBeNull();

    const idleBtn = screen.getByRole("button", { name: "季度复盘 Alpha" });
    const idleRow = idleBtn.closest("div");
    expect(idleRow).toHaveClass("rounded-sm");
    expect(idleRow).not.toHaveClass("bg-sidebar-active");
    expect(idleRow).not.toHaveAttribute("data-active");
  });

  it("账号菜单精简分组：管理/市场在一级导航，底栏去案例与主题按钮、改放全局站内信，菜单含计费卡/内联主题/帮助与案例/管理与接入", () => {
    const onOpenAccount = vi.fn();
    const onOpenPreferences = vi.fn();
    const onOpenTutorial = vi.fn();
    const onLogout = vi.fn();
    const onOpenMediaTasks = vi.fn();
    const onOpenStudio = vi.fn();
    const onOpenInbox = vi.fn();
    const onSetTheme = vi.fn();
    renderSidebar({
      credits: "1696777",
      onOpenExperts: () => {},
      onOpenManage: () => {},
      onOpenTutorial,
      onOpenOrg: () => {},
      onOpenStudio,
      onOpenMediaTasks,
      onOpenAccount,
      onOpenPreferences,
      onOpenInbox,
      unreadCount: 86,
      onLogout,
      showAdmin: true,
      theme: "light",
      onSetTheme,
    });
    // 顶部「新建会话」+ 空态 CTA 均匹配 /新建会话/, 取 DOM 序第一个(顶部按钮)锁 Manus 无框扁平契约。
    const create = screen.getAllByRole("button", { name: /^新建会话$/ })[0];
    const createRow = create.closest("[data-sidebar-new]");
    expect(createRow).not.toBeNull();
    expect(createRow).toHaveClass("text-section");
    expect(createRow!.className).not.toMatch(/border-border/);
    expect(createRow!.className).not.toMatch(/bg-surface/);

    // 专家/插件/技能默认收进「更多工具」轻分组，展开后可见；组织/后台/退出不在主导航区
    fireEvent.click(screen.getByTestId("workspace-section-toggle"));
    expect(screen.getByTestId("experts-nav")).toBeInTheDocument();
    expect(screen.getByTestId("plugins-nav")).toBeInTheDocument();
    expect(screen.getByTestId("skills-nav")).toBeInTheDocument();
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();
    expect(screen.queryByTestId("manage-nav")).toBeNull();
    expect(screen.queryByTestId("marketplace-nav")).toBeNull();
    expect(screen.queryByRole("button", { name: /^组织/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /管理后台/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "退出登录" })).toBeNull();
    expect(screen.queryByRole("button", { name: "反馈与帮助" })).toBeNull();

    // 底栏移除旧「案例展厅」和「主题切换」按钮，改放全局消息通知铃铛与未读状态点
    expect(screen.queryByRole("button", { name: "打开案例展厅" })).toBeNull();
    expect(screen.queryByRole("button", { name: /切换主题/ })).toBeNull();
    const inboxBtn = screen.getByTestId("sidebar-inbox-btn");
    expect(inboxBtn).toHaveAttribute("aria-label", "有 86 条未读消息");
    expect(inboxBtn).toHaveAttribute("title", "有 86 条未读消息");
    expect(screen.getByTestId("sidebar-inbox-badge")).toHaveAttribute("data-unread-count", "86");
    fireEvent.click(inboxBtn);
    expect(onOpenInbox).toHaveBeenCalledTimes(1);

    openAccountMenu();
    // 顶部计费卡可点击直达账户，并展示完整千分位积分
    const billingCard = screen.getByTestId("account-menu-billing-card");
    expect(billingCard.tagName).toBe("BUTTON");
    expect(billingCard).toHaveTextContent("1,696,777 积分");

    // 内联三段主题切换控件（浅色 / 深色 / 跟随系统，点击不关闭菜单）
    const themeGroup = screen.getByTestId("account-menu-theme-control");
    expect(themeGroup).toHaveAttribute("role", "radiogroup");
    expect(within(themeGroup).getByRole("radio", { name: "浅色" })).toHaveAttribute("aria-checked", "true");
    expect(within(themeGroup).getByRole("radio", { name: "跟随系统" })).toBeInTheDocument();
    fireEvent.click(within(themeGroup).getByRole("radio", { name: "深色" }));
    expect(onSetTheme).toHaveBeenCalledWith("dark");
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // 管理中心 / 市场 / 媒体工坊 / 视频任务 / 聊天应用均不再堆在账号菜单
    expect(screen.queryByRole("menuitem", { name: /管理中心/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /^市场/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "媒体工坊" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "视频任务" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "聊天应用" })).toBeNull();

    expect(screen.getByRole("menuitem", { name: /^组织/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /管理后台/ })).toHaveAttribute("href", "/admin.html");

    // 点顶部计费卡直达账户并关闭菜单
    fireEvent.click(billingCard);
    expect(onOpenAccount).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();

    openAccountMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "设置" }));
    expect(onOpenPreferences).toHaveBeenCalledTimes(1);

    openAccountMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "帮助与案例" }));
    expect(onOpenTutorial).toHaveBeenCalledTimes(1);

    openAccountMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "退出登录" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("聊天应用已迁入设置「消息渠道」，账号菜单不再重复展示", () => {
    const onOpenChatApps = vi.fn();
    renderSidebar({ onOpenAccount: () => {}, onOpenChatApps, showAdmin: false, user: { ...user, role: "user" } });
    openAccountMenu();
    expect(screen.queryByText("管理与接入")).toBeNull();
    expect(screen.queryByText("管理后台")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "聊天应用" })).toBeNull();
  });

  it("未传 onOpenPreferences 时点「设置」回退触发 onOpenAccount；普通用户不显示「管理与接入」标题", () => {
    const onOpenAccount = vi.fn();
    renderSidebar({ onOpenAccount, onOpenTutorial: () => {}, onLogout: () => {} });
    openAccountMenu();
    expect(screen.queryByText("管理与接入")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "设置" }));
    expect(onOpenAccount).toHaveBeenCalledTimes(1);
  });

  it("消息通知无未读（unreadCount=0 或缺省）时不渲染未读状态点", () => {
    const { rerender } = renderSidebar({ onOpenInbox: () => {}, unreadCount: 0 });
    expect(screen.getByTestId("sidebar-inbox-btn")).toHaveAttribute("aria-label", "消息通知");
    expect(screen.queryByTestId("sidebar-inbox-badge")).toBeNull();
    rerender(
      sidebarEl({
        sessions,
        onOpenInbox: () => {},
        unreadCount: 3,
      }),
    );
    expect(screen.getByTestId("sidebar-inbox-badge")).toHaveAttribute("data-unread-count", "3");
    expect(screen.getByTestId("sidebar-inbox-btn")).toHaveAttribute("aria-label", "有 3 条未读消息");
  });

  it("普通用户禁止暴露运维告警文案，仅管理员展示运维告警未读", () => {
    const { rerender } = renderSidebar({
      user: { id: "u-normal", displayName: "普通用户", roles: ["user"], role: "user" },
      showAdmin: false,
      onOpenInbox: () => {},
      unreadCount: 12,
      inboxUnreadByCategory: { operations: 12 },
    });
    const normalBtn = screen.getByTestId("sidebar-inbox-btn");
    expect(normalBtn).toHaveAttribute("aria-label", "有 12 条未读消息");
    expect(normalBtn).not.toHaveAttribute("title", expect.stringContaining("运维告警"));

    rerender(
      sidebarEl({
        sessions,
        user: { id: "u-admin", displayName: "管理员", roles: ["admin"], role: "admin" },
        showAdmin: true,
        onOpenInbox: () => {},
        unreadCount: 12,
        inboxUnreadByCategory: { operations: 12 },
      }),
    );
    const adminBtn = screen.getByTestId("sidebar-inbox-btn");
    const badge = screen.getByTestId("sidebar-inbox-badge");
    expect(adminBtn).toHaveAttribute("aria-label", "消息通知（12 条运维告警未读）");
    expect(adminBtn).toHaveAttribute("title", "消息通知（12 条运维告警未读）");
    expect(badge).toHaveAttribute("data-tone", "idle");
    expect(badge).toHaveAttribute("data-unread-scope", "operations");

    rerender(
      sidebarEl({
        sessions,
        user: { id: "u-admin", displayName: "管理员", roles: ["admin"], role: "admin" },
        showAdmin: true,
        onOpenInbox: () => {},
        unreadCount: 14,
        inboxUnreadByCategory: { operations: 12, user: 2 },
      }),
    );
    const updatedBtn = screen.getByTestId("sidebar-inbox-btn");
    const updatedBadge = screen.getByTestId("sidebar-inbox-badge");
    expect(updatedBtn).toHaveAttribute("aria-label", "有 14 条未读消息");
    expect(updatedBtn).toHaveAttribute("title", "有 14 条未读消息");
    expect(updatedBadge).toHaveAttribute("data-status", "unread");
    expect(updatedBadge).toHaveAttribute("data-tone", "done");
    expect(updatedBadge).not.toHaveAttribute("data-unread-scope");
  });

  it("账号菜单将帮助/反馈/更新日志收敛为「帮助与反馈」入口（带未读提示），且不再含代理直连入口", () => {
    const onOpenChangelog = vi.fn();
    const onCheckChangelog = vi.fn();
    renderSidebar({
      onOpenAccount: () => {},
      onOpenFeedback: () => {},
      onOpenChangelog,
      onCheckChangelog,
      changelogVersion: "1.0.0.1",
      changelogHasUnread: true,
    });
    openAccountMenu();
    expect(onCheckChangelog).toHaveBeenCalledTimes(1);
    expect(onOpenChangelog).not.toHaveBeenCalled();
    expect(screen.queryByRole("menuitem", { name: /直连/ })).toBeNull();
    expect(screen.queryByText("管理与接入")).toBeNull();

    const helpTrigger = screen.getByTestId("account-menu-help-feedback");
    expect(helpTrigger).toHaveTextContent("帮助与反馈");
    expect(within(helpTrigger).getByRole("img", { name: "有新版本更新" })).toBeInTheDocument();
  });

  it("移动端（<640px）点击「帮助与反馈」在账号菜单内联展开，不再向右弹出裁切，且可正常触发子项（OCV5-1565）", () => {
    const originalMatchMedia = window.matchMedia;
    const onOpenTutorial = vi.fn();
    const onOpenFeedback = vi.fn();
    const onOpenChangelog = vi.fn();
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === "(max-width: 639px)" || query === "(max-width: 639.98px)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      renderSidebar({
        onOpenAccount: () => {},
        onOpenTutorial,
        onOpenFeedback,
        onOpenChangelog,
        changelogVersion: "1.0.0.1",
        changelogHasUnread: true,
      });
      openAccountMenu();

      const accountMenu = screen.getByRole("menu");
      const helpTrigger = screen.getByTestId("account-menu-help-feedback");
      expect(helpTrigger).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("menuitem", { name: /帮助与案例/ })).toBeNull();

      fireEvent.click(helpTrigger);
      expect(helpTrigger).toHaveAttribute("aria-expanded", "true");

      const tutorialItem = screen.getByRole("menuitem", { name: /帮助与案例/ });
      const feedbackItem = screen.getByRole("menuitem", { name: /意见反馈/ });
      const changelogItem = screen.getByRole("menuitem", { name: /更新日志/ });
      expect(accountMenu.contains(tutorialItem)).toBe(true);
      expect(accountMenu.contains(feedbackItem)).toBe(true);
      expect(accountMenu.contains(changelogItem)).toBe(true);
      expect(within(changelogItem).getByTestId("account-menu-changelog-version")).toHaveTextContent(
        "v1.0.0.1",
      );

      fireEvent.click(changelogItem);
      expect(onOpenChangelog).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("「API 接入」已收敛至设置中心，账号菜单不再重复外置（即使传入兼容 prop onOpenApiAccess）", () => {
    const onOpenApiAccess = vi.fn();
    renderSidebar({ onOpenAccount: () => {}, onOpenApiAccess });
    openAccountMenu();
    expect(screen.queryByRole("menuitem", { name: /API 接入/ })).toBeNull();
  });

  it("仅传 onCycleTheme 未传 onSetTheme 时，内联主题切换仍可向后兼容回退触发", () => {
    const onCycleTheme = vi.fn();
    renderSidebar({ theme: "light", onCycleTheme });
    openAccountMenu();
    const themeGroup = screen.getByTestId("account-menu-theme-control");
    fireEvent.click(within(themeGroup).getByRole("radio", { name: "浅色" }));
    expect(onCycleTheme).not.toHaveBeenCalled();
    fireEvent.click(within(themeGroup).getByRole("radio", { name: "深色" }));
    expect(onCycleTheme).toHaveBeenCalledTimes(1);
  });

  it("点击用户区先弹出账号菜单，而不是直接进入设置", () => {
    const onOpenAccount = vi.fn();
    renderSidebar({ onOpenAccount });
    openAccountMenu();
    expect(onOpenAccount).not.toHaveBeenCalled();
    expect(screen.getByRole("menuitem", { name: "设置" })).toBeInTheDocument();
  });

  it("点击会话行把该会话 id 上抛（核心导航）", () => {
    const onSelect = vi.fn();
    renderSidebar({ sessions: listSessions, onSelect });
    fireEvent.click(screen.getByRole("button", { name: "季度复盘 Alpha" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("s-alpha");
  });

  it("改名入口只对被点的那一条生效，且不顺带切换会话", () => {
    const onRename = vi.fn();
    const onSelect = vi.fn();
    renderSidebar({ sessions: listSessions, onRename, onSelect });
    openSessionMenu("Beta 上线检查");
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename.mock.calls[0][0].id).toBe("s-beta");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("删除入口只对被点的那一条生效，且不顺带切换会话（不可逆操作）", () => {
    const onDelete = vi.fn();
    const onSelect = vi.fn();
    renderSidebar({ sessions: listSessions, onDelete, onSelect });
    openSessionMenu("季度复盘 Alpha");
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete.mock.calls[0][0].id).toBe("s-alpha");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("搜索按标题过滤（大小写不敏感），清空后全部恢复", () => {
    renderSidebar({ sessions: listSessions });
    const search = openSidebarSearch();

    fireEvent.change(search, { target: { value: "beta" } });
    expect(screen.getByRole("button", { name: "Beta 上线检查" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "季度复盘 Alpha" })).toBeNull();

    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "季度复盘 Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Beta 上线检查" })).toBeInTheDocument();
  });

  it("过滤无命中时给出空态提示，而不是一片空白", () => {
    renderSidebar({ sessions: listSessions });
    fireEvent.change(openSidebarSearch(), {
      target: { value: "不存在的关键词" },
    });
    expect(screen.getByText("没有匹配的会话")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Beta 上线检查" })).toBeNull();
  });

  it("无项目会话落入 default，组内按时间倒序平铺（不再套今天/昨天）", () => {
    const old = new Date(Date.now() - 90 * 86400000).toISOString();
    renderSidebar({
      sessions: [
        session({ id: "s-today", title: "今天的会话" }),
        session({ id: "s-old", title: "很久以前的会话", updatedAt: old }),
      ],
    });
    expect(screen.getByRole("button", { name: /未分类/ })).toBeInTheDocument();
    expect(screen.queryByText("今天")).toBeNull();
    expect(screen.queryByText("更早")).toBeNull();
    expect(
      screen.getByRole("button", { name: "今天的会话" }).compareDocumentPosition(
        screen.getByRole("button", { name: "很久以前的会话" }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("Sidebar 搜索与跳转 (Ctrl/⌘K)", () => {
  it("clicking the top-right search icon reveals inline search with Ctrl K palette button", () => {
    const onOpenPalette = vi.fn();
    renderSidebar({ onOpenPalette });
    expect(screen.queryByPlaceholderText("搜索标题或消息")).toBeNull();
    const input = openSidebarSearch();
    const btn = screen.getByRole("button", { name: "搜索与跳转（项目、会话、文件）" });
    expect(btn).toHaveTextContent("Ctrl K");
    fireEvent.click(btn);
    expect(onOpenPalette).toHaveBeenCalledTimes(1);
    expect(input).not.toHaveFocus();
    // Typing inline hides the hint (the clear button takes its place).
    fireEvent.change(input, { target: { value: "x" } });
    expect(screen.queryByRole("button", { name: "搜索与跳转（项目、会话、文件）" })).toBeNull();
    expect(screen.getByRole("button", { name: "清除搜索" })).toBeInTheDocument();
  });

  it("no button without onOpenPalette", () => {
    renderSidebar();
    openSidebarSearch();
    expect(screen.queryByRole("button", { name: "搜索与跳转（项目、会话、文件）" })).toBeNull();
  });
});

describe("Sidebar 我的任务入口", () => {
  it("传入 onOpenBoard 时渲染「我的任务」入口，并保留 data-testid=taskboard-nav 与 data-product-feature=taskboard", () => {
    const onOpenBoard = vi.fn();
    renderSidebar({ onOpenBoard, boardActive: true });
    const btn = screen.getByRole("button", { name: "我的任务" });
    expect(btn).toHaveAttribute("data-testid", "taskboard-nav");
    expect(btn).toHaveAttribute("data-product-feature", "taskboard");
    expect(btn).not.toHaveAttribute("data-product-control");
    expect(btn).toHaveAttribute("aria-current", "page");
    expect(btn).not.toHaveTextContent("看板");
    fireEvent.click(btn);
    expect(onOpenBoard).toHaveBeenCalled();
  });

  it("省略 onOpenBoard 时不渲染入口（demo）", () => {
    renderSidebar();
    expect(screen.queryByTestId("taskboard-nav")).toBeNull();
    expect(screen.queryByRole("button", { name: "我的任务" })).toBeNull();
  });
});

function project(over: Partial<ChatProject> & { id: string; name: string }): ChatProject {
  return {
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    sessionCount: 0,
    ...over,
  };
}

function dragData() {
  const store: Record<string, string> = {};
  const types: string[] = [];
  return {
    types,
    dropEffect: "move",
    effectAllowed: "move",
    setData(type: string, value: string) {
      store[type] = value;
      if (!types.includes(type)) types.push(type);
    },
    getData(type: string) {
      return store[type] ?? "";
    },
  };
}

describe("Sidebar 项目分组", () => {
  const projects = [project({ id: "p-work", name: "工作", sessionCount: 1 })];
  const projectSessions: Session[] = [
    session({ id: "s-in", title: "项目里的会话", projectId: "p-work" }),
    session({ id: "s-out", title: "未分组会话" }),
  ];

  it("真实项目在前、default 固定在后；未分组会话在 default 下且不套时间分组", () => {
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    expect(screen.getByText("工作")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "项目里的会话" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "未分组会话" })).toBeInTheDocument();
    expect(screen.queryByText("今天")).toBeNull();
    const workBtn = screen.getByRole("button", { name: /工作/ });
    const defaultBtn = screen.getByRole("button", { name: /未分类/ });
    expect(workBtn).toHaveAttribute("aria-expanded", "true");
    expect(
      workBtn.compareDocumentPosition(defaultBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("折叠项目后隐藏其下会话，并回调 toggle", () => {
    const onToggle = vi.fn();
    const { rerender } = renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: onToggle,
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    fireEvent.click(screen.getByRole("button", { name: /工作/ }));
    expect(onToggle).toHaveBeenCalledWith("p-work");

    rerender(
      sidebarEl({
        sessions: projectSessions,
        projects,
        collapsedProjectIds: new Set(["p-work"]),
        onToggleProjectCollapsed: onToggle,
        onCreateProject: () => {},
        defaultViewMode: "projects",
      }),
    );
    expect(screen.queryByRole("button", { name: "项目里的会话" })).toBeNull();
    expect(screen.getByRole("button", { name: /工作/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("搜索时跨项目平铺匹配，不显示项目层级", () => {
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    fireEvent.change(openSidebarSearch(), { target: { value: "项目里" } });
    expect(screen.getByRole("button", { name: "项目里的会话" })).toBeInTheDocument();
    expect(screen.queryByText("项目")).toBeNull();
    expect(screen.queryByRole("button", { name: /工作/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /未分类/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "未分组会话" })).toBeNull();
  });

  it("把会话拖到项目行上放下即归属该项目", () => {
    const onMoveToProject = vi.fn();
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onMoveToProject,
      defaultViewMode: "projects",
    });
    const dt = dragData();
    const row = screen.getByRole("button", { name: "未分组会话" }).closest("div")!;
    fireEvent.dragStart(row, { dataTransfer: dt });
    const projectRow = screen.getByRole("button", { name: /工作/ }).closest("div")!;
    fireEvent.dragOver(projectRow, { dataTransfer: dt });
    fireEvent.drop(projectRow, { dataTransfer: dt });
    expect(onMoveToProject).toHaveBeenCalledTimes(1);
    expect(onMoveToProject.mock.calls[0][0].id).toBe("s-out");
    expect(onMoveToProject.mock.calls[0][1]).toBe("p-work");
  });

  it("会话更多菜单可以把会话移到项目", async () => {
    const onMoveToProject = vi.fn();
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onMoveToProject,
      defaultViewMode: "projects",
    });
    openSessionMenu("未分组会话");
    const sub = screen.getByRole("menuitem", { name: "移动到项目" });
    fireEvent.focus(sub);
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "工作" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "工作" }));
    expect(onMoveToProject).toHaveBeenCalledTimes(1);
    expect(onMoveToProject.mock.calls[0][0].id).toBe("s-out");
    expect(onMoveToProject.mock.calls[0][1]).toBe("p-work");
  });

  it("会话更多菜单可以从这条会话新建项目并移入", async () => {
    const onCreateProjectFromSession = vi.fn();
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onMoveToProject: () => {},
      onCreateProjectFromSession,
      defaultViewMode: "projects",
    });
    openSessionMenu("未分组会话");
    const sub = screen.getByRole("menuitem", { name: "移动到项目" });
    fireEvent.focus(sub);
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "新建项目并移入…" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "新建项目并移入…" }));
    expect(onCreateProjectFromSession).toHaveBeenCalledTimes(1);
    expect(onCreateProjectFromSession.mock.calls[0][0].id).toBe("s-out");
  });

  it("移动端（<640px）会话更多菜单点击「移动到项目」改为内联展开并正常移动会话（OCV5-1565）", () => {
    const originalMatchMedia = window.matchMedia;
    const onMoveToProject = vi.fn();
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === "(max-width: 639px)" || query === "(max-width: 639.98px)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      renderSidebar({
        sessions: projectSessions,
        projects,
        collapsedProjectIds: new Set(),
        onToggleProjectCollapsed: () => {},
        onCreateProject: () => {},
        onMoveToProject,
        defaultViewMode: "projects",
      });
      openSessionMenu("未分组会话");
      const rowMenu = screen.getByRole("menu");
      const sub = screen.getByRole("menuitem", { name: "移动到项目" });
      expect(sub).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(sub);
      expect(sub).toHaveAttribute("aria-expanded", "true");
      const workItem = screen.getByRole("menuitem", { name: "工作" });
      expect(rowMenu.contains(workItem)).toBe(true);
      fireEvent.click(workItem);
      expect(onMoveToProject).toHaveBeenCalledTimes(1);
      expect(onMoveToProject.mock.calls[0][0].id).toBe("s-out");
      expect(onMoveToProject.mock.calls[0][1]).toBe("p-work");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("传入 onOpenProject 时：点项目名打开主页，箭头只展开/折叠；未分类组仍整行折叠", () => {
    const onOpenProject = vi.fn();
    const onToggle = vi.fn();
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: onToggle,
      onCreateProject: () => {},
      onOpenProject,
      activeProjectId: "p-work",
      defaultViewMode: "projects",
    });
    const open = screen.getByRole("button", { name: "工作" });
    expect(open).toHaveAttribute("aria-current", "page");
    expect(open).not.toHaveAttribute("aria-expanded");
    fireEvent.click(open);
    expect(onOpenProject).toHaveBeenCalledWith("p-work");
    expect(onToggle).not.toHaveBeenCalled();

    const chevron = screen.getByRole("button", { name: "收起 工作 的会话" });
    expect(chevron).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(chevron);
    expect(onToggle).toHaveBeenCalledWith("p-work");
    expect(onOpenProject).toHaveBeenCalledTimes(1);

    // 计数一侧的留白也算打开主页。
    fireEvent.click(within(open.closest("[data-project-row]") as HTMLElement).getByText("1"));
    expect(onOpenProject).toHaveBeenCalledTimes(2);

    // default 未分类没有主页：整行仍是折叠开关。
    fireEvent.click(screen.getByRole("button", { name: /未分类/ }));
    expect(onToggle).toHaveBeenLastCalledWith(DEFAULT_PROJECT_ID);
    expect(onOpenProject).toHaveBeenCalledTimes(2);
  });

  it("折叠时箭头读作展开", () => {
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(["p-work"]),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onOpenProject: () => {},
      defaultViewMode: "projects",
    });
    expect(screen.getByRole("button", { name: "展开 工作 的会话" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("项目行提供在项目内新建会话入口，点击以项目 id 回调", () => {
    const onNewInProject = vi.fn();
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onNewInProject,
      defaultViewMode: "projects",
    });
    fireEvent.click(screen.getByRole("button", { name: "在 工作 新建会话" }));
    expect(onNewInProject).toHaveBeenCalledTimes(1);
    expect(onNewInProject).toHaveBeenCalledWith("p-work");
  });

  it("项目菜单第一项为新建会话，点击同样以项目 id 回调", async () => {
    const onNewInProject = vi.fn();
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onRenameProject: () => {},
      onNewInProject,
      defaultViewMode: "projects",
    });
    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 工作 更多" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const item = await screen.findByRole("menuitem", { name: "新建会话" });
    fireEvent.click(item);
    expect(onNewInProject).toHaveBeenCalledWith("p-work");
  });

  it("default 未分类组不提供项目内新建入口（顶部「新建会话」已覆盖）", () => {
    const onNewInProject = vi.fn();
    renderSidebar({
      sessions: [session({ id: "s-out", title: "未分组会话" })],
      projects: [],
      onCreateProject: () => {},
      onNewInProject,
      defaultViewMode: "projects",
    });
    expect(screen.queryByRole("button", { name: "在 未分类 新建会话" })).toBeNull();
  });

  it("无真实项目时仍渲染 default；default 不可重命名、删除、改色或排序", () => {
    // 零会话零项目走引导空态（S-13）；放一条未分组会话，default 组照常渲染。
    renderSidebar({
      sessions: [session({ id: "s-loose", title: "未分组会话" })],
      projects: [],
      onCreateProject: () => {},
      onRenameProject: () => {},
      onDeleteProject: () => {},
      onOpenProjectSettings: () => {},
      onReorderProjects: () => {},
      defaultViewMode: "projects",
    });
    expect(screen.queryByText("还没有项目")).toBeNull();
    expect(screen.getByRole("button", { name: /未分类/ })).toBeInTheDocument();
    expect(screen.getByText("未分组会话")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "项目 未分类 更多" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "重命名" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "删除" })).toBeNull();
  });

  it("default 组菜单只有「未分类的文件」一项", async () => {
    const onOpenProjectAssets = vi.fn();
    renderSidebar({
      sessions: [session({ id: "s-loose", title: "未分组会话" })],
      projects: [],
      onCreateProject: () => {},
      onRenameProject: () => {},
      onDeleteProject: () => {},
      onOpenProjectSettings: () => {},
      onOpenProjectAssets,
      onReorderProjects: () => {},
      defaultViewMode: "projects",
    });
    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 未分类 更多" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "未分类的文件" })).toBeInTheDocument());
    expect(screen.queryByRole("menuitem", { name: "项目设置" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "重命名" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "删除" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "上移" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "下移" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "未分类的文件" }));
    expect(onOpenProjectAssets).toHaveBeenCalledWith(null);
  });

  it("default 可折叠，toggle 走与真实项目相同的 collapsedProjectIds 通道", () => {
    const onToggle = vi.fn();
    renderSidebar({
      sessions: [session({ id: "s-out", title: "未分组会话" })],
      projects: [],
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: onToggle,
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    fireEvent.click(screen.getByRole("button", { name: /未分类/ }));
    expect(onToggle).toHaveBeenCalledWith(DEFAULT_PROJECT_ID);
  });

  it("拖到 default 行即移出项目（projectId 为 null）", () => {
    const onMoveToProject = vi.fn();
    renderSidebar({
      sessions: projectSessions,
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onMoveToProject,
      defaultViewMode: "projects",
    });
    const dt = dragData();
    const row = screen.getByRole("button", { name: "项目里的会话" }).closest("div")!;
    fireEvent.dragStart(row, { dataTransfer: dt });
    const defaultRow = screen.getByRole("button", { name: /未分类/ }).closest("div")!;
    fireEvent.dragOver(defaultRow, { dataTransfer: dt });
    fireEvent.drop(defaultRow, { dataTransfer: dt });
    expect(onMoveToProject).toHaveBeenCalledTimes(1);
    expect(onMoveToProject.mock.calls[0][0].id).toBe("s-in");
    expect(onMoveToProject.mock.calls[0][1]).toBeNull();
  });
});

function leadImgs(title: string): HTMLElement[] {
  const btn = screen.getByRole("button", { name: title });
  const row = btn.closest("div")!;
  return Array.from(row.querySelectorAll("[role=img]"));
}

describe("Sidebar 会话状态点", () => {
  it("本轮明确清空错误码后，未读点不沿用上轮的重启或停止标记", () => {
    renderSidebar({
      sessions: [
        session({ id: "a", title: "本轮完成", lastOutcome: "crashed", lastErrorCode: "SERVICE_RESTART" }),
        session({ id: "b", title: "本轮中断", lastOutcome: "interrupted", lastErrorCode: "USER_CANCELLED" }),
      ],
      unreadIds: new Set(["a", "b"]),
      liveTerminal: (id) => ({ lastOutcome: id === "a" ? "completed" : "interrupted", lastErrorCode: null }),
    });
    expect(leadImgs("本轮完成")[0]).toHaveAccessibleName("未读");
    expect(leadImgs("本轮中断")[0]).toHaveAccessibleName("未读");
  });

  it("四种状态各自渲染唯一一个点且位置在标题左；已读完成不占可见点", () => {
    renderSidebar({
      sessions: [
        session({ id: "s-run", title: "正在跑", runState: "running" }),
        session({ id: "s-ok", title: "已跑完", lastOutcome: "completed" }),
        session({ id: "s-unread", title: "未读完成", lastOutcome: "completed" }),
        session({ id: "s-err", title: "崩了", lastOutcome: "crashed" }),
        session({ id: "s-rst", title: "被重启", lastOutcome: "crashed", lastErrorCode: "SERVICE_RESTART" }),
        session({ id: "s-new", title: "从没跑过", lastOutcome: null }),
      ],
      unreadIds: new Set(["s-unread", "s-err"]),
      isSending: (id) => id === "s-run",
    });

    const runImgs = leadImgs("正在跑");
    expect(runImgs).toHaveLength(1);
    // 运行中 = 细线旋转环（形状与实心点可辨，不只靠颜色，SIDEBAR-R1）；颜色走 --status-running 别名（UI-0 状态表）。
    expect(runImgs[0]).toHaveClass("border-status-running", "border-r-transparent", "oc-session-running");
    expect(runImgs[0]).toHaveAttribute("data-dot-kind", "running");
    expect(runImgs[0]).toHaveAccessibleName("运行中");
    expect(
      runImgs[0]!.compareDocumentPosition(screen.getByRole("button", { name: "正在跑" })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(leadImgs("已跑完")).toHaveLength(0);
    expect(screen.queryByRole("img", { name: "已完成" })).toBeNull();
    expect(screen.queryByRole("img", { name: "已中断" })).toBeNull();

    const unreadImgs = leadImgs("未读完成");
    expect(unreadImgs).toHaveLength(1);
    // 未读完成 = 语义绿点（与运行中暖陶土色区分，「只在未读时出绿点」，OCV5-920）。
    expect(unreadImgs[0]).toHaveClass("bg-status-done");
    expect(unreadImgs[0]).toHaveAttribute("data-dot-kind", "unread");
    expect(unreadImgs[0]).toHaveAccessibleName("未读");
    expect(screen.getAllByRole("img", { name: "未读" })).toHaveLength(1);

    const errImgs = leadImgs("崩了");
    expect(errImgs).toHaveLength(1);
    expect(errImgs[0]).toHaveClass("bg-status-failed");
    expect(errImgs[0]).toHaveAccessibleName("出错");

    const rstImgs = leadImgs("被重启");
    expect(rstImgs).toHaveLength(1);
    expect(rstImgs[0]).toHaveClass("bg-status-attention");
    expect(rstImgs[0]).toHaveAccessibleName("服务重启中断，可继续");

    const idleRow = screen.getByRole("button", { name: "从没跑过" }).closest("div")!;
    expect(idleRow.querySelector("[data-session-lead]")).not.toBeNull();
    expect(idleRow.querySelector("[role=img]")).toBeNull();
  });

  it("已读后绿点立即消失；红点不因已读消失", () => {
    const sessions = [
      session({ id: "s-unread", title: "未读完成", lastOutcome: "completed" }),
      session({ id: "s-err", title: "崩了", lastOutcome: "crashed" }),
    ];
    const { rerender } = renderSidebar({
      sessions,
      unreadIds: new Set(["s-unread", "s-err"]),
    });
    expect(screen.getByRole("img", { name: "未读" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "出错" })).toBeInTheDocument();
    rerender(
      sidebarEl({
        sessions,
        unreadIds: new Set(),
      }),
    );
    expect(screen.queryByRole("img", { name: "未读" })).toBeNull();
    expect(screen.getByRole("img", { name: "出错" })).toBeInTheDocument();
  });

  it("本 tab isSending 立刻覆盖列表 idle，显示运行中", () => {
    renderSidebar({
      sessions: [session({ id: "s1", title: "刚发出去", runState: "idle", lastOutcome: "completed" })],
      isSending: () => true,
    });
    expect(screen.getByRole("img", { name: "运行中" })).toBeInTheDocument();
  });
});

describe("Sidebar 置顶", () => {
  it("置顶会话集中显示在最上方「置顶」分组，不进入 default", () => {
    const old = new Date(Date.now() - 90 * 86400000).toISOString();
    renderSidebar({
      sessions: [
        session({ id: "s-pin", title: "钉住的", pinned: true, updatedAt: old }),
        session({ id: "s-today", title: "今天的" }),
      ],
      onTogglePin: () => {},
    });
    expect(screen.getByText("置顶")).toBeInTheDocument();
    const pinHeading = screen.getByText("置顶");
    const defaultBtn = screen.getByRole("button", { name: /未分类/ });
    expect(
      pinHeading.compareDocumentPosition(screen.getByRole("button", { name: "钉住的" })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(pinHeading.compareDocumentPosition(defaultBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    openSessionMenu("钉住的");
    expect(screen.getByRole("menuitem", { name: /取消置顶/ })).toBeInTheDocument();
  });
});

describe("Sidebar 虚拟列表拍平", () => {
  it("折叠项目后拍平结果不含其下会话，展开则含且带 indent", () => {
    const proj = project({ id: "p-work", name: "工作" });
    const inProj = session({ id: "s-in", title: "项目里的会话", projectId: "p-work" });
    const out = session({ id: "s-out", title: "未分组会话" });
    const collapsed = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [proj],
      projectSessions: new Map([["p-work", [inProj]]]),
      sessions: [inProj, out],
      ungroupedGroups: [["今天", [out]]],
      collapsedProjectIds: new Set(["p-work"]),
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
    });
    expect(collapsed.some((i) => i.kind === "session" && i.session.id === "s-in")).toBe(false);
    expect(collapsed.some((i) => i.kind === "project" && i.collapsed && i.project.id === "p-work")).toBe(
      true,
    );
    expect(collapsed.some((i) => i.kind === "project" && i.project.id === DEFAULT_PROJECT_ID)).toBe(true);
    expect(collapsed.some((i) => i.kind === "header" && i.label === "今天")).toBe(false);
    expect(collapsed.some((i) => i.kind === "session" && i.session.id === "s-out")).toBe(true);

    const defaultClosed = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [proj],
      projectSessions: new Map([["p-work", [inProj]]]),
      sessions: [inProj, out],
      ungroupedGroups: [["今天", [out]]],
      collapsedProjectIds: new Set([DEFAULT_PROJECT_ID]),
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
    });
    expect(defaultClosed.some((i) => i.kind === "session" && i.session.id === "s-out")).toBe(false);
    expect(defaultClosed.some((i) => i.kind === "session" && i.session.id === "s-in")).toBe(true);

    const open = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [proj],
      projectSessions: new Map([["p-work", [inProj]]]),
      sessions: [inProj, out],
      ungroupedGroups: [["今天", [out]]],
      collapsedProjectIds: new Set(),
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
    });
    const child = open.find((i) => i.kind === "session" && i.session.id === "s-in");
    expect(child).toMatchObject({ kind: "session", indent: true, height: SESSION_ROW_HEIGHT });
    expect(open[0]?.kind).not.toBe("session");
    const projectIds = open.filter((i) => i.kind === "project").map((i) =>
      i.kind === "project" ? i.project.id : "",
    );
    expect(projectIds).toEqual(["p-work", DEFAULT_PROJECT_ID]);
  });

  it("折叠项目行带 runningCount，行高仍是项目行高；展开会话不重复出现", () => {
    const proj = project({ id: "p-work", name: "工作" });
    const runA = session({ id: "s-run-a", title: "跑着 A", projectId: "p-work", runState: "running" });
    const runB = session({ id: "s-run-b", title: "跑着 B", projectId: "p-work", runState: "running" });
    const idle = session({ id: "s-idle", title: "空闲", projectId: "p-work" });
    const isRunning = (s: Session) => s.runState === "running";
    const collapsed = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [proj],
      projectSessions: new Map([["p-work", [runA, runB, idle]]]),
      sessions: [runA, runB, idle],
      ungroupedGroups: [],
      collapsedProjectIds: new Set(["p-work"]),
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
      isRunning,
    });
    const row = collapsed.find((i) => i.kind === "project" && i.project.id === "p-work");
    expect(row).toMatchObject({
      kind: "project",
      collapsed: true,
      runningCount: 2,
      height: PROJECT_ROW_HEIGHT,
    });
    expect(collapsed.some((i) => i.kind === "session")).toBe(false);

    const expanded = flattenSidebarItems({
      searching: false,
      showProjects: true,
      pinned: [],
      projects: [proj],
      projectSessions: new Map([["p-work", [runA, runB, idle]]]),
      sessions: [runA, runB, idle],
      ungroupedGroups: [],
      collapsedProjectIds: new Set(),
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
      isRunning,
    });
    const openRow = expanded.find((i) => i.kind === "project" && i.project.id === "p-work");
    expect(openRow).toMatchObject({ kind: "project", collapsed: false, runningCount: 2 });
    const sessionIds = expanded.filter((i) => i.kind === "session").map((i) =>
      i.kind === "session" ? i.session.id : "",
    );
    expect(sessionIds).toEqual(["s-run-a", "s-run-b", "s-idle"]);
  });


  it("置顶分组在项目与时间分组之前；搜索时不拍项目行", () => {
    const pin = session({ id: "s-pin", title: "钉住的", pinned: true });
    const items = flattenSidebarItems({
      searching: true,
      showProjects: true,
      pinned: [],
      projects: [project({ id: "p-work", name: "工作" })],
      projectSessions: new Map(),
      sessions: [pin],
      ungroupedGroups: [["搜索结果", [pin]]],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
    });
    expect(items.some((i) => i.kind === "project")).toBe(false);
    expect(items.find((i) => i.kind === "header")?.label).toBe("搜索结果");
  });

  it("后端即使带摘要，会话行仍保持单行高度", () => {
    const s = session({ id: "s1", title: "有摘要", lastMessagePreview: "hello" });
    const items = flattenSidebarItems({
      searching: false,
      showProjects: false,
      pinned: [],
      projects: [],
      projectSessions: new Map(),
      sessions: [s],
      ungroupedGroups: [["今天", [s]]],
      archived: [],
      archivedExpanded: false,
      searchHits: [],
      searchRemote: "idle",
      localEmpty: false,
    });
    const rows = items.filter((i) => i.kind === "session");
    expect(rows.every((r) => r.height === SESSION_ROW_HEIGHT)).toBe(true);
  });

  it("超过阈值且能读到视口高度时只挂载窗口内的会话", () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      session({ id: `s-${i}`, title: `长列表会话 ${i}` }),
    );
    const proto = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return 180;
      },
    });
    try {
      renderSidebar({ sessions: many, virtualizeThreshold: 8 });
      const list = document.querySelector("[data-sidebar-list]");
      expect(list).toHaveAttribute("data-virtualized", "true");
      const mounted = screen.queryAllByRole("button", { name: /^长列表会话 / });
      expect(mounted.length).toBeGreaterThan(0);
      expect(mounted.length).toBeLessThan(many.length);
    } finally {
      if (proto) Object.defineProperty(HTMLElement.prototype, "clientHeight", proto);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });
});

describe("Sidebar 归档与批量", () => {
  it("默认不显示已归档会话，展开「已归档」后出现", () => {
    const onLoadArchived = vi.fn();
    renderSidebar({
      sessions: [
        session({ id: "s-live", title: "进行中" }),
        session({ id: "s-arc", title: "已收进箱底", archived: true }),
      ],
      onLoadArchived,
    });
    expect(screen.getByRole("button", { name: "进行中" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "已收进箱底" })).toBeNull();
    const toggle = screen.getByRole("button", { name: /已归档/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(onLoadArchived).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(onLoadArchived).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "已收进箱底" })).toBeInTheDocument();
    expect(localStorage.getItem("oc_v5_sidebar_archived_expanded:u1")).toBe("1");
  });

  it("archivedExpanded 按 userId 从 localStorage 恢复", () => {
    localStorage.setItem("oc_v5_sidebar_archived_expanded:u1", "1");
    const onLoadArchived = vi.fn();
    renderSidebar({
      sessions: [
        session({ id: "s-live", title: "进行中" }),
        session({ id: "s-arc", title: "已收进箱底", archived: true }),
      ],
      onLoadArchived,
    });
    expect(screen.getByRole("button", { name: /已归档/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "已收进箱底" })).toBeInTheDocument();
    expect(onLoadArchived).toHaveBeenCalled();
  });

  it("会话更多菜单可归档，也可进入多选并批量操作", async () => {
    const onArchive = vi.fn();
    const onBatch = vi.fn();
    renderSidebar({
      sessions: listSessions,
      onArchive,
      onBatch,
    });
    openSessionMenu("季度复盘 Alpha");
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onArchive.mock.calls[0][0].id).toBe("s-alpha");

    openSessionMenu("Beta 上线检查");
    fireEvent.click(screen.getByRole("menuitem", { name: "多选" }));
    expect(await screen.findByTestId("sidebar-batch-bar")).toHaveTextContent("已选 1 条");
    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    expect(onBatch).toHaveBeenCalledWith(["s-beta"], "archive", undefined);
  });

  it("桌面顶区提供常驻「多选」与按需搜索入口，不依赖行 hover", async () => {
    const onBatch = vi.fn();
    renderSidebar({ sessions: listSessions, onBatch });
    const chrome = document.querySelector("[data-product-entry-scope='sidebar-primary']");
    expect(chrome).not.toBeNull();
    expect(
      Array.from(chrome!.querySelectorAll("span,button")).some((el) => el.textContent?.trim() === "会话"),
    ).toBe(false);
    const entry = screen.getByRole("button", { name: "多选" });
    expect(entry).toBeVisible();
    expect(chrome!.contains(entry)).toBe(true);
    expect(chrome!.contains(screen.getByTestId("sidebar-search-toggle"))).toBe(true);
    fireEvent.click(entry);
    expect(await screen.findByTestId("sidebar-batch-bar")).toHaveTextContent("已选 0 条");
    expect(screen.getByLabelText("选择 季度复盘 Alpha")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("选择 Beta 上线检查"));
    expect(screen.getByTestId("sidebar-batch-bar")).toHaveTextContent("已选 1 条");
  });

  it("非多选模式会话行完全不出现复选框", () => {
    renderSidebar({ sessions: listSessions, onBatch: () => {} });
    expect(screen.queryByLabelText("选择 季度复盘 Alpha")).toBeNull();
    expect(screen.queryByLabelText("选择 Beta 上线检查")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("Sidebar 会话累计用时与单行布局", () => {
  it("不显示最新消息摘要；右侧展示 createdAt → lastAt 的累计用时", () => {
    const endAt = Date.now() - 5 * 60_000;
    const createdAt = endAt - 10 * 60_000;
    renderSidebar({
      sessions: [
        session({
          id: "s-m",
          title: "带模型",
          modelId: "vendor/cool-model-v2",
          createdAt,
          lastAt: endAt,
          lastMessagePreview: "最后一句话写在这里",
        }),
      ],
    });
    expect(screen.queryByText("Cool Model")).toBeNull();
    expect(screen.queryByText(/cool-model/i)).toBeNull();
    expect(screen.queryByText("最后一句话写在这里")).toBeNull();
    const duration = screen
      .getByRole("button", { name: "带模型" })
      .closest("div")!
      .querySelector("[data-session-duration]");
    expect(duration).toHaveTextContent("10分");
    expect(duration).toHaveAttribute("title", expect.stringContaining("→"));
  });

  it("累计用时按分 / 小时 / 天（中文单位）展示，不再表示距今多久", () => {
    const endAt = Date.now() - 7 * 24 * 60 * 60_000;
    renderSidebar({
      sessions: [
        session({ id: "s-sec", title: "不足一分钟", createdAt: endAt - 10_000, lastAt: endAt }),
        session({ id: "s-min", title: "五分钟", createdAt: endAt - 5 * 60_000, lastAt: endAt }),
        session({ id: "s-hr", title: "两小时", createdAt: endAt - 2 * 60 * 60_000, lastAt: endAt }),
        session({ id: "s-day", title: "三天", createdAt: endAt - 3 * 24 * 60 * 60_000, lastAt: endAt }),
      ],
    });
    const duration = (title: string) =>
      screen.getByRole("button", { name: title }).closest("div")!.querySelector("[data-session-duration]");
    expect(duration("不足一分钟")).toHaveTextContent("1分");
    expect(duration("五分钟")).toHaveTextContent("5分");
    expect(duration("两小时")).toHaveTextContent("2小时");
    expect(duration("三天")).toHaveTextContent("3天");
  });

  it("运行中的会话从会话创建时刻累计到现在", () => {
    const now = Date.now();
    renderSidebar({
      sessions: [
        session({
          id: "s-running-duration",
          title: "正在运行",
          createdAt: now - 2 * 60 * 60_000,
          lastAt: now - 60 * 60_000,
          runState: "running",
        }),
      ],
    });
    const duration = screen
      .getByRole("button", { name: "正在运行" })
      .closest("div")!
      .querySelector("[data-session-duration]");
    expect(duration).toHaveTextContent("2小时");
    expect(duration).toHaveAttribute("title", expect.stringContaining("现在"));
  });
});

describe("Sidebar 服务端搜索三态", () => {
  it("换词立即撤下旧消息，保留新标题命中；慢请求不能覆盖下一次搜索", async () => {
    const hit = (title: string) => ({
      sessionId: title, title, snippet: "正文", matchedAt: 1, kind: "message" as const,
    });
    let release!: (hits: ReturnType<typeof hit>[]) => void;
    const slow = new Promise<ReturnType<typeof hit>[]>((resolve) => { release = resolve; });
    const onSearchMessages = vi.fn(async (q: string) =>
      q === "beta" ? slow : [hit(`消息-${q}`)],
    );
    const onSelect = vi.fn();
    const onMarkRead = vi.fn();
    renderSidebar({ sessions: listSessions, onSearchMessages, onSelect, onMarkRead });
    const input = openSidebarSearch();
    vi.useFakeTimers();
    try {
      const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
      fireEvent.change(input, { target: { value: "alpha" } });
      await flush();
      expect(screen.getByText("消息-alpha")).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "beta" } });
      expect(screen.queryByText("消息-alpha")).toBeNull();
      expect(screen.getByRole("button", { name: "Beta 上线检查" })).toBeInTheDocument();
      expect(screen.getByText("正在搜索消息…")).toBeInTheDocument();
      expect(onSearchMessages).toHaveBeenCalledTimes(1);
      await flush();
      expect(onSearchMessages).toHaveBeenCalledTimes(2);
      fireEvent.change(input, { target: { value: "gamma" } });
      await flush();
      await act(async () => { release([hit("迟到的消息")]); });
      expect(screen.queryByText("迟到的消息")).toBeNull();
      fireEvent.click(screen.getByText("消息-gamma"));
      expect(onMarkRead).toHaveBeenCalledExactlyOnceWith("消息-gamma");
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("消息-gamma");
    } finally {
      vi.useRealTimers();
    }
  });

  it("搜索范围变化后不展示旧范围的消息，取消远程搜索不残留提示", async () => {
    const onSearchMessages = vi.fn(async () => [
      { sessionId: "s1", title: "旧范围", snippet: "正文", matchedAt: 1, kind: "message" as const },
    ]);
    const { rerender } = renderSidebar({ onSearchMessages });
    fireEvent.change(openSidebarSearch(), { target: { value: "标题" } });
    expect(await screen.findByText("旧范围")).toBeInTheDocument();
    rerender(sidebarEl({ onSearchMessages, searchProjectId: null }));
    expect(screen.queryByText("旧范围")).toBeNull();
    expect(screen.getByText("正在搜索消息…")).toBeInTheDocument();
    rerender(sidebarEl({ searchProjectId: null }));
    expect(screen.queryByText("正在搜索消息…")).toBeNull();
    expect(screen.getByText("没有匹配的会话")).toBeInTheDocument();
  });

  it("本地标题过滤立即生效，防抖后展示消息命中并高亮 snippet", async () => {
    const onSearchMessages = vi.fn(async () => [
      {
        sessionId: "s-hit",
        title: "命中会话",
        snippet: "包含关键词 beta 的一段",
        matchedAt: 1,
        kind: "message" as const,
      },
    ]);
    renderSidebar({ sessions: listSessions, onSearchMessages });
    fireEvent.change(openSidebarSearch(), { target: { value: "beta" } });
    expect(screen.getByRole("button", { name: "Beta 上线检查" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "季度复盘 Alpha" })).toBeNull();
    expect(screen.getByText("正在搜索消息…")).toBeInTheDocument();
    await waitFor(() => expect(onSearchMessages).toHaveBeenCalled());
    expect(screen.getByText("消息内容匹配")).toBeInTheDocument();
    expect(screen.getByText("命中会话")).toBeInTheDocument();
    const mark = screen.getByText("beta");
    expect(mark.tagName).toBe("MARK");
  });

  it("请求失败给出克制提示", async () => {
    const onSearchMessages = vi.fn(async () => {
      throw new Error("boom");
    });
    renderSidebar({ sessions: listSessions, onSearchMessages });
    fireEvent.change(openSidebarSearch(), { target: { value: "zzz-none" } });
    await waitFor(() => expect(screen.getByText("消息搜索失败")).toBeInTheDocument());
  });

  it("后续输入会 abort 上一次搜索", async () => {
    const seen: AbortSignal[] = [];
    const onSearchMessages = vi.fn(async (_q: string, signal: AbortSignal) => {
      seen.push(signal);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return [];
    });
    renderSidebar({ sessions: listSessions, onSearchMessages });
    const searchInput = openSidebarSearch();
    fireEvent.change(searchInput, { target: { value: "al" } });
    await waitFor(() => expect(onSearchMessages).toHaveBeenCalledTimes(1));
    expect(seen[0]?.aborted).toBe(false);
    fireEvent.change(searchInput, { target: { value: "alpha" } });
    expect(seen[0]?.aborted).toBe(true);
    await onSearchMessages.mock.results[0]!.value;
  });
});

describe("Sidebar 未读", () => {
  // UI-1 / UI-SPEC §4.3：未读只用点表示，不再加粗（体验官账号里大半行加粗，一屏黑压压）。
  it("未读会话标题不加粗、标题左侧唯一未读点，点击时 markRead", () => {
    const onMarkRead = vi.fn();
    const onSelect = vi.fn();
    renderSidebar({
      sessions: listSessions,
      unreadIds: new Set(["s-alpha"]),
      onMarkRead,
      onSelect,
    });
    const btn = screen.getByRole("button", { name: "季度复盘 Alpha" });
    expect(btn.querySelector(".font-semibold")).toBeNull();
    const dots = leadImgs("季度复盘 Alpha");
    expect(dots).toHaveLength(1);
    expect(dots[0]).toHaveAccessibleName("未读");
    expect(dots[0]!.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(btn);
    expect(onMarkRead).toHaveBeenCalledWith("s-alpha");
    expect(onSelect).toHaveBeenCalledWith("s-alpha");
  });

  it("点击运行中的会话只切换选中、不提前触发 onMarkRead（避免水位早于 terminal_at）", () => {
    const onMarkRead = vi.fn();
    const onSelect = vi.fn();
    renderSidebar({
      sessions: [{ ...listSessions[0]!, runState: "running" }],
      onMarkRead,
      onSelect,
    });
    fireEvent.click(screen.getByRole("button", { name: "季度复盘 Alpha" }));
    expect(onSelect).toHaveBeenCalledWith("s-alpha");
    expect(onMarkRead).not.toHaveBeenCalled();
  });
});

describe("Sidebar 项目排序", () => {
  it("项目更多菜单上移/下移回调 orderedIds", () => {
    const onReorderProjects = vi.fn();
    const projects = [
      project({ id: "p-a", name: "甲", sortOrder: 0 }),
      project({ id: "p-b", name: "乙", sortOrder: 1 }),
    ];
    renderSidebar({
      sessions: [],
      projects,
      onCreateProject: () => {},
      onReorderProjects,
      defaultViewMode: "projects",
    });
    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 甲 更多" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "下移" }));
    expect(onReorderProjects).toHaveBeenCalledWith(["p-b", "p-a"]);
  });
});

function sessionTitlesInList(): string[] {
  return [...document.querySelectorAll("[data-flat-kind='session']")].map((row) => {
    const btn = row.querySelector("button[aria-label]");
    return btn?.getAttribute("aria-label") ?? "";
  });
}

function projectNamesInList(): string[] {
  return [...document.querySelectorAll("[data-flat-kind='project']")].map((row) => {
    const name = row.querySelector("button span.min-w-0");
    return name?.textContent?.trim() ?? "";
  });
}

function iso(hour: number): string {
  return new Date(Date.UTC(2026, 7, 20, hour)).toISOString();
}

describe("Sidebar 运行中置顶", () => {
  it("组内运行中排最前，多个运行中仍按更新时间倒序，空闲保持时间倒序", () => {
    renderSidebar({
      sessions: [
        session({ id: "idle-new", title: "最新空闲", updatedAt: iso(12) }),
        session({ id: "run-old", title: "较早运行", updatedAt: iso(10), runState: "running" }),
        session({ id: "idle-old", title: "更早空闲", updatedAt: iso(9) }),
        session({ id: "run-new", title: "较新运行", updatedAt: iso(11), runState: "running" }),
      ],
    });
    expect(sessionTitlesInList()).toEqual(["较新运行", "较早运行", "最新空闲", "更早空闲"]);
    expect(screen.getAllByRole("button", { name: "较新运行" })).toHaveLength(1);
  });

  it("置顶组同样：运行中置顶，跑完后回落到按时间该在的位置", () => {
    const sessions = [
      session({ id: "pin-idle", title: "钉住的新", pinned: true, updatedAt: iso(12) }),
      session({ id: "pin-run", title: "钉住的跑", pinned: true, updatedAt: iso(10), runState: "running" }),
    ];
    const { rerender } = renderSidebar({ sessions, onTogglePin: () => {} });
    expect(sessionTitlesInList()).toEqual(["钉住的跑", "钉住的新"]);

    rerender(
      sidebarEl({
        sessions: [
          session({ id: "pin-idle", title: "钉住的新", pinned: true, updatedAt: iso(12) }),
          session({ id: "pin-run", title: "钉住的跑", pinned: true, updatedAt: iso(10), runState: "idle" }),
        ],
        onTogglePin: () => {},
      }),
    );
    expect(sessionTitlesInList()).toEqual(["钉住的新", "钉住的跑"]);
  });

  it("含运行会话的真实项目上浮，default 即使有运行中也仍在所有真实项目之后", () => {
    const projects = [
      project({ id: "p-a", name: "甲", sortOrder: 0 }),
      project({ id: "p-b", name: "乙", sortOrder: 1 }),
    ];
    renderSidebar({
      sessions: [
        session({ id: "s-a", title: "甲的空闲", projectId: "p-a", updatedAt: iso(12) }),
        session({ id: "s-b", title: "乙的运行", projectId: "p-b", updatedAt: iso(8), runState: "running" }),
        session({ id: "s-d", title: "default 运行", updatedAt: iso(20), runState: "running" }),
      ],
      projects,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    expect(projectNamesInList()).toEqual(["乙", "甲", "未分类"]);
    expect(sessionTitlesInList()).toEqual(["乙的运行", "甲的空闲", "default 运行"]);
  });

  it("折叠项目行显示同款运行中旋转环与运行中数量；展开后提示消失、会话点仍在", () => {
    const projects = [project({ id: "p-work", name: "工作", sessionCount: 3 })];
    const sessions = [
      session({ id: "s-run-a", title: "跑着 A", projectId: "p-work", updatedAt: iso(11), runState: "running" }),
      session({ id: "s-run-b", title: "跑着 B", projectId: "p-work", updatedAt: iso(10), runState: "running" }),
      session({ id: "s-idle", title: "空闲", projectId: "p-work", updatedAt: iso(12) }),
    ];
    const { rerender } = renderSidebar({
      sessions,
      projects,
      collapsedProjectIds: new Set(["p-work"]),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    expect(screen.queryByRole("button", { name: "跑着 A" })).toBeNull();
    const collapsedBtn = screen.getByRole("button", { name: /工作/ });
    expect(collapsedBtn.querySelector("[data-project-running='2']")).not.toBeNull();
    expect(collapsedBtn.querySelector("[data-project-running='2']")).toHaveTextContent("2");
    const collapsedDot = collapsedBtn.querySelector("[role='img']");
    expect(collapsedDot).toHaveAccessibleName("运行中");
    expect(collapsedDot).toHaveClass("border-status-running", "oc-session-running");

    rerender(
      sidebarEl({
        sessions,
        projects,
        collapsedProjectIds: new Set(),
        onToggleProjectCollapsed: () => {},
        onCreateProject: () => {},
        defaultViewMode: "projects",
      }),
    );
    const expandedBtn = screen.getByRole("button", { name: /工作/ });
    expect(expandedBtn.querySelector("[data-project-running]")).toBeNull();
    expect(screen.getByRole("button", { name: "跑着 A" })).toBeInTheDocument();
    expect(leadImgs("跑着 A")[0]).toHaveClass("border-status-running", "oc-session-running");
    expect(sessionTitlesInList()).toEqual(["跑着 A", "跑着 B", "空闲"]);
  });

  it("折叠的 default 组有运行中时同样给出运行中标记与数量", () => {
    renderSidebar({
      sessions: [
        session({ id: "s-run", title: "default 跑", runState: "running" }),
        session({ id: "s-idle", title: "default 闲" }),
      ],
      projects: [],
      collapsedProjectIds: new Set([DEFAULT_PROJECT_ID]),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    const btn = screen.getByRole("button", { name: /未分类/ });
    expect(btn.querySelector("[data-project-running='1']")).not.toBeNull();
    expect(btn.querySelector("[role='img']")).toHaveAccessibleName("运行中");
    expect(screen.queryByRole("button", { name: "default 跑" })).toBeNull();
  });

  it("会话结束后回落到按更新时间该在的位置；isSending 变化立刻重排", () => {
    const olderRunning = session({
      id: "s-old",
      title: "较早那条",
      updatedAt: iso(10),
      runState: "running",
    });
    const newerIdle = session({ id: "s-new", title: "较新空闲", updatedAt: iso(12) });
    const { rerender } = renderSidebar({ sessions: [olderRunning, newerIdle] });
    expect(sessionTitlesInList()).toEqual(["较早那条", "较新空闲"]);

    rerender(
      sidebarEl({
        sessions: [
          { ...olderRunning, runState: "idle", lastOutcome: "completed" },
          newerIdle,
        ],
      }),
    );
    expect(sessionTitlesInList()).toEqual(["较新空闲", "较早那条"]);

    rerender(
      sidebarEl({
        sessions: [
          { ...olderRunning, runState: "idle", lastOutcome: "completed" },
          newerIdle,
        ],
        isSending: (id) => id === "s-old",
        socketVersion: 2,
      }),
    );
    expect(sessionTitlesInList()).toEqual(["较早那条", "较新空闲"]);
  });
});


describe("HighlightedText", () => {
  it("不高亮时不使用 innerHTML", () => {
    const { container } = render(<HighlightedText text={"a <b> x"} query="b" />);
    expect(container.innerHTML).not.toContain("<b>");
    expect(container.querySelector("mark")?.textContent).toBe("b");
  });
});

describe("Sidebar 新建会话整条圆角按钮（OCV5-1068 移除 split 专家弹窗箭头）", () => {
  it("即使传入已废弃的 onNewWithAgent，也不再渲染「选择专家后新建」split 小箭头，保持整条圆角新建按钮", () => {
    const onNew = vi.fn();
    const onNewWithAgent = vi.fn();
    renderSidebar({ onNew, onNewWithAgent });
    expect(screen.queryByRole("button", { name: "选择专家后新建" })).toBeNull();
    const newContainer = document.querySelector("[data-sidebar-new]") as HTMLElement;
    expect(newContainer).toBeTruthy();
    const buttons = newContainer.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    const newBtn = buttons[0]!;
    expect(newBtn).toHaveClass("rounded-lg");
    expect(newBtn).not.toHaveClass("rounded-l-lg");
    fireEvent.click(newBtn);
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNewWithAgent).not.toHaveBeenCalled();
  });

  it("不传 onNewWithAgent 时同样不渲染「选择专家后新建」", () => {
    renderSidebar();
    expect(screen.queryByRole("button", { name: "选择专家后新建" })).toBeNull();
    const buttons = document.querySelectorAll("[data-sidebar-new] button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveClass("rounded-lg");
  });
});

// ── 阶段 B 修复回归（docs/audit/sidebar.md §4）────────────────────────────────
function flatRowHeight(kind: string, matchText?: string): number | undefined {
  const rows = [...document.querySelectorAll<HTMLElement>(`[data-flat-kind='${kind}']`)];
  const row = matchText ? rows.find((r) => r.textContent?.includes(matchText)) : rows[0];
  return row ? Number.parseInt(row.style.height, 10) : undefined;
}

// UI-1：空项目不再占「暂无会话 新建会话」行（S-01 时还留着一行普通高度）；项目行自带「+」/ 菜单入口。
describe("Sidebar S-01 / UI-1 空项目不占行", () => {
  const twoEmpty = [
    project({ id: "p-a", name: "甲", sortOrder: 0 }),
    project({ id: "p-b", name: "乙", sortOrder: 1 }),
  ];

  it("别处有会话时，空项目和空未分类都没有提示行，也没有额外的「新建会话」", () => {
    renderSidebar({
      sessions: [session({ id: "s-in", title: "项目里的会话", projectId: "p-a" })],
      projects: twoEmpty,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onNewInProject: () => {},
      defaultViewMode: "projects",
    });
    expect(document.querySelectorAll("[data-flat-kind='hint']")).toHaveLength(0);
    expect(screen.queryByText("暂无会话")).toBeNull();
    // 精确文本「新建会话」必须在有会话时依然可见（C1 用户契约门禁 `getByText("新建会话", { exact: true })`）。
    expect(screen.getByText("新建会话")).toBeVisible();
    expect(screen.getAllByRole("button", { name: /^新建会话$/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "在 乙 新建会话" })).toBeInTheDocument();
  });

  it("整个列表为空时，只有未分类空态叠加大 CTA（108px）", () => {
    const onNew = vi.fn();
    renderSidebar({
      sessions: [],
      projects: twoEmpty,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onNew,
      onNewInProject: () => {},
    });
    const hintRows = [...document.querySelectorAll<HTMLElement>("[data-flat-kind='hint']")];
    expect(hintRows.map((r) => Number.parseInt(r.style.height, 10))).toEqual([108]);
    const news = screen.getAllByRole("button", { name: /^新建会话$/ });
    // [0] 顶部；[1] 未分类大 CTA
    expect(news).toHaveLength(2);
    fireEvent.click(news[1]!);
    expect(onNew).toHaveBeenCalledTimes(1);
  });
});

// S-13：零会话零项目此前仍渲染「项目 +」「未分类 0」「已归档 0」骨架，首屏像损坏的列表。
describe("Sidebar S-13 零会话零项目的引导空态", () => {
  it("只渲染一块引导（说明 + 新建会话 + 新建项目）与「已归档」开关，没有项目头和未分类行", () => {
    const onNew = vi.fn();
    const onCreateProject = vi.fn();
    renderSidebar({ sessions: [], projects: [], onNew, onCreateProject });
    const block = screen.getByTestId("sidebar-empty-all");
    expect(block).toHaveTextContent("还没有会话");
    expect(screen.queryByRole("heading", { name: /项目/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /未分类/ })).toBeNull();
    expect(screen.queryByText("暂无会话")).toBeNull();
    expect(screen.getByRole("button", { name: /已归档/ })).toBeInTheDocument();

    fireEvent.click(within(block).getByRole("button", { name: "新建会话" }));
    expect(onNew).toHaveBeenCalledTimes(1);
    fireEvent.click(within(block).getByRole("button", { name: "新建项目" }));
    expect(onCreateProject).toHaveBeenCalledTimes(1);
  });

  it("没有项目功能时引导块不带「新建项目」", () => {
    renderSidebar({ sessions: [], projects: undefined, onCreateProject: undefined });
    const block = screen.getByTestId("sidebar-empty-all");
    expect(within(block).queryByRole("button", { name: "新建项目" })).toBeNull();
    expect(within(block).getByRole("button", { name: "新建会话" })).toBeInTheDocument();
  });

  it("一旦有会话或有项目就回到普通分组结构", () => {
    renderSidebar({
      sessions: [session({ id: "s1", title: "第一条" })],
      projects: [],
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    expect(screen.queryByTestId("sidebar-empty-all")).toBeNull();
    expect(screen.getByRole("button", { name: /未分类/ })).toBeInTheDocument();
  });
});

describe("Sidebar S-03 项目排序失败回滚", () => {
  const projects = [
    project({ id: "p-a", name: "甲", sortOrder: 0 }),
    project({ id: "p-b", name: "乙", sortOrder: 1 }),
  ];

  async function moveDownFirst() {
    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 甲 更多" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "下移" }));
  }

  it("onReorderProjects reject 时顺序回到 props 顺序，且不留下未处理的 rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const onReorderProjects = vi.fn(async () => {
        throw new Error("server down");
      });
      renderSidebar({ sessions: [], projects, onCreateProject: () => {}, onReorderProjects, defaultViewMode: "projects" });
      expect(projectNamesInList()).toEqual(["甲", "乙", "未分类"]);
      await moveDownFirst();
      expect(onReorderProjects).toHaveBeenCalledWith(["p-b", "p-a"]);
      await waitFor(() => expect(projectNamesInList()).toEqual(["甲", "乙", "未分类"]));
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("onReorderProjects 成功（或同步回调）时本地顺序立刻生效", async () => {
    const onReorderProjects = vi.fn(async () => {});
    renderSidebar({ sessions: [], projects, onCreateProject: () => {}, onReorderProjects, defaultViewMode: "projects" });
    await moveDownFirst();
    expect(projectNamesInList()).toEqual(["乙", "甲", "未分类"]);
  });
});

describe("Sidebar S-12 未知项目的会话落回未分类", () => {
  it("projectId 不在项目列表里的会话出现在未分类下，而不是从侧栏消失", () => {
    renderSidebar({
      sessions: [
        session({ id: "s-orphan", title: "项目已被删的会话", projectId: "p-gone" }),
        session({ id: "s-in", title: "项目里的会话", projectId: "p-a" }),
      ],
      projects: [project({ id: "p-a", name: "甲" })],
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    expect(screen.getByRole("button", { name: "项目已被删的会话" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "项目里的会话" })).toBeInTheDocument();
    // 未分类计数含孤儿会话
    expect(screen.getByRole("button", { name: /未分类/ })).toHaveTextContent("1");
  });

  it("项目列表整体缺失（请求失败为空数组）时，所有分组会话仍可见", () => {
    renderSidebar({
      sessions: [
        session({ id: "s-1", title: "会话一", projectId: "p-a" }),
        session({ id: "s-2", title: "会话二", projectId: "p-b" }),
      ],
      projects: [],
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
    });
    expect(screen.getByRole("button", { name: "会话一" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "会话二" })).toBeInTheDocument();
  });
});

describe("Sidebar S-09 底栏最窄宽度", () => {
  it("220px 时底栏余额用万/亿缩写且精确值在 title，不再被案例/主题按钮挤压", () => {
    renderSidebar({ width: 220, credits: "1234567", onOpenTutorial: () => {}, onOpenInbox: () => {} });
    expect(screen.queryByRole("button", { name: "打开案例展厅" })).toBeNull();
    expect(screen.getByTestId("sidebar-inbox-btn")).toBeInTheDocument();
    const chip = screen.getByText(/^余额 /);
    expect(chip).toHaveTextContent("余额 123.4万 积分");
    expect(chip).not.toHaveTextContent("…");
    expect(chip).toHaveAttribute("title", "余额 1,234,567 积分");
  });
});

// S-14：无余额时副标题写死「多模型 · 计量计费」——个人版 / 自托管 / demo 里出现商业化营销文案。
describe("Sidebar S-14 无余额时的账号副标题", () => {
  it("有余额仍显示余额；无余额有邮箱显示邮箱，且不再出现「计量计费」", () => {
    const { unmount } = renderSidebar({ credits: "1234567" });
    expect(screen.getByText(/^余额 /)).toBeInTheDocument();
    expect(screen.queryByText(/计量计费/)).toBeNull();
    unmount();
    renderSidebar({ credits: null, user: { ...user, email: "me@example.com" } });
    expect(screen.getByText("me@example.com")).toHaveAttribute("title", "me@example.com");
    expect(screen.queryByText(/计量计费/)).toBeNull();
    expect(screen.queryByText(/^余额 /)).toBeNull();
  });

  it("无余额也无邮箱 / 未登录时不渲染副标题行", () => {
    const { unmount } = renderSidebar({ credits: null, user: { ...user, email: undefined } });
    expect(screen.queryByText(/计量计费/)).toBeNull();
    const chip = screen.getByText("测试用户").parentElement as HTMLElement;
    expect(chip.querySelectorAll("span.text-caption")).toHaveLength(0);
    unmount();
    renderSidebar({ credits: undefined, user: null });
    expect(screen.getByText("未登录")).toBeInTheDocument();
    expect(screen.queryByText(/计量计费/)).toBeNull();
  });

  it("账号菜单头部：无余额显示邮箱", async () => {
    renderSidebar({ credits: null, user: { ...user, email: "me@example.com" }, onLogout: () => {} });
    const trigger = screen.getByRole("button", { name: "账号菜单" });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.click(trigger);
    await screen.findByRole("menu");
    expect(screen.getAllByText("me@example.com").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/计量计费/)).toBeNull();
  });

  // 体验官：有余额时底栏副标题是余额，账号菜单里也看不到登录邮箱。菜单头部现在总是写邮箱。
  it("有余额时账号菜单头部同时写邮箱和余额", async () => {
    renderSidebar({ credits: "1234567", user: { ...user, email: "me@example.com" }, onLogout: () => {} });
    expect(screen.queryByText("me@example.com")).toBeNull();
    const trigger = screen.getByRole("button", { name: "账号菜单" });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("me@example.com")).toBeInTheDocument();
    expect(within(menu).getByText("1,234,567 积分")).toBeInTheDocument();
  });
});

describe("Sidebar S-02 归档展开态晚到恢复", () => {
  it("user 晚于侧栏到位时，持久化的展开态仍触发 onLoadArchived", () => {
    localStorage.setItem("oc_v5_sidebar_archived_expanded:u1", "1");
    const onLoadArchived = vi.fn();
    const { rerender } = render(
      sidebarEl({
        sessions: [],
        user: null,
        onLoadArchived,
      }),
    );
    expect(onLoadArchived).not.toHaveBeenCalled();
    rerender(
      sidebarEl({
        sessions: [],
        user,
        onLoadArchived,
      }),
    );
    expect(screen.getByRole("button", { name: /已归档/ })).toHaveAttribute("aria-expanded", "true");
    expect(onLoadArchived).toHaveBeenCalledTimes(1);
  });
});

describe("Sidebar S-07 搜索框清除", () => {
  it("有输入时出现「清除搜索」按钮，点击或按 Escape 都清空并恢复列表，空态再按 Escape 收起搜索条", () => {
    renderSidebar({ sessions: listSessions });
    const search = openSidebarSearch();
    expect(screen.queryByRole("button", { name: "清除搜索" })).toBeNull();
    fireEvent.change(search, { target: { value: "beta" } });
    expect(screen.queryByRole("button", { name: "季度复盘 Alpha" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(screen.getByRole("button", { name: "季度复盘 Alpha" })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "beta" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.getByRole("button", { name: "季度复盘 Alpha" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清除搜索" })).toBeNull();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByPlaceholderText("搜索标题或消息")).toBeNull();
  });

  it("搜索态标题命中词用 <mark> 高亮（与消息命中一致）", () => {
    renderSidebar({ sessions: listSessions });
    fireEvent.change(openSidebarSearch(), { target: { value: "上线" } });
    const mark = screen.getByText("上线");
    expect(mark.tagName).toBe("MARK");
  });
});

describe("Sidebar S-08 加载更早会话失败可重试", () => {
  it("loadMoreError 时显示重试按钮，点击调用 onLoadMore", () => {
    const onLoadMore = vi.fn();
    renderSidebar({ sessions: listSessions, hasMore: true, loadMoreError: true, onLoadMore });
    const retry = screen.getByRole("button", { name: /加载更早会话失败，点击重试/ });
    fireEvent.click(retry);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("加载中优先显示「加载更多…」，无错误时不出现重试", () => {
    renderSidebar({ sessions: listSessions, hasMore: true, loadingMore: true, loadMoreError: true });
    expect(screen.getByText("加载更多…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /点击重试/ })).toBeNull();
  });
});

describe("Sidebar BB 批量条", () => {
  it("选中含已归档会话时出现「取消归档」；删除按钮为 danger 语义", async () => {
    localStorage.setItem("oc_v5_sidebar_archived_expanded:u1", "1");
    const onBatch = vi.fn();
    renderSidebar({
      sessions: [
        session({ id: "s-live", title: "进行中" }),
        session({ id: "s-arc", title: "已收进箱底", archived: true }),
      ],
      onBatch,
    });
    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    await screen.findByTestId("sidebar-batch-bar");
    expect(screen.queryByRole("button", { name: "取消归档" })).toBeNull();
    fireEvent.click(screen.getByLabelText("选择 已收进箱底"));
    fireEvent.click(screen.getByRole("button", { name: "取消归档" }));
    expect(onBatch).toHaveBeenCalledWith(["s-arc"], "unarchive", undefined);
  });

  it("多选态复选框放在状态点左侧而非替换：勾选时仍能看到运行中（SR-04）", () => {
    renderSidebar({
      sessions: [session({ id: "s-run", title: "正在跑", runState: "running" })],
      onBatch: () => {},
    });
    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    expect(screen.getByLabelText("选择 正在跑")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "运行中" })).toBeInTheDocument();
  });

  it("搜索态下「已归档」展开时消息搜索带 includeArchived=true（S-10）", async () => {
    localStorage.setItem("oc_v5_sidebar_archived_expanded:u1", "1");
    const onSearchMessages = vi.fn(
      async (_q: string, _signal: AbortSignal, _projectId?: string | null, _includeArchived?: boolean) => [],
    );
    renderSidebar({ sessions: listSessions, onSearchMessages });
    fireEvent.change(openSidebarSearch(), { target: { value: "beta" } });
    await waitFor(() => expect(onSearchMessages).toHaveBeenCalled());
    expect(onSearchMessages.mock.calls[0]![3]).toBe(true);
  });

  it("批量条固定两行：第一行计数 + 取消，第二行操作按钮全部带可访问名称", async () => {
    renderSidebar({ sessions: listSessions, onBatch: () => {} });
    fireEvent.click(screen.getByRole("button", { name: "多选" }));
    const bar = await screen.findByTestId("sidebar-batch-bar");
    expect(bar).toHaveAttribute("role", "toolbar");
    expect(bar.children).toHaveLength(2);
    expect(bar.children[0]).toHaveTextContent("已选 0 条");
    expect(bar.children[0]).toContainElement(screen.getByRole("button", { name: "取消" }));
    for (const name of ["归档", "移动到项目", "删除"]) {
      const btn = screen.getByRole("button", { name });
      expect(bar.children[1]).toContainElement(btn);
      expect(btn).toBeDisabled();
    }
    expect(screen.getByRole("button", { name: "删除" }).className).toContain("text-danger");
  });
});

describe("Sidebar S-05 拖宽把手可访问性", () => {
  it("暴露 separator 的 valuenow/min/max，有键盘处理时可聚焦并转发按键", () => {
    const onResizeKeyDown = vi.fn();
    renderSidebar({ width: 300, onResizeStart: () => {}, onResizeKeyDown });
    const handle = screen.getByTestId("sidebar-resize-handle");
    expect(handle).toHaveAttribute("role", "separator");
    expect(handle).toHaveAttribute("aria-valuenow", "300");
    expect(handle).toHaveAttribute("aria-valuemin", "220");
    expect(handle).toHaveAttribute("aria-valuemax", "460");
    expect(handle).toHaveAttribute("tabindex", "0");
    expect(handle).toHaveAttribute("title", expect.stringContaining("双击复位"));
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(onResizeKeyDown).toHaveBeenCalledTimes(1);
  });

  it("未传键盘处理时把手不进入 Tab 序列", () => {
    renderSidebar({ width: 300, onResizeStart: () => {} });
    expect(screen.getByTestId("sidebar-resize-handle")).not.toHaveAttribute("tabindex");
  });
});

describe("Sidebar S-06 折叠按钮可访问名称", () => {
  it("默认「折叠侧栏」，App 在移动端抽屉可传 collapseLabel 改成「关闭导航」", () => {
    const { rerender } = render(
      sidebarEl({
        sessions: [],
        onCollapse: () => {},
      }),
    );
    expect(screen.getByRole("button", { name: "折叠侧栏" })).toBeInTheDocument();
    rerender(
      sidebarEl({
        sessions: [],
        onCollapse: () => {},
        collapseLabel: "关闭导航",
      }),
    );
    expect(screen.getByRole("button", { name: "关闭导航" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "折叠侧栏" })).toBeNull();
  });
});

// SIDEBAR-R1：行菜单的第二入口。触屏只在当前会话常显「更多」，其余行长按呼出同一份菜单；
// 桌面右键同样直达。长按成功后吞掉随后那一次 click，不能「呼出菜单 + 顺带切会话」。
describe("Sidebar SIDEBAR-R1 行菜单：右键 / 触屏长按", () => {
  const rows = [
    session({ id: "s-a", title: "当前会话", updatedAt: iso(3) }),
    session({ id: "s-b", title: "别的会话", updatedAt: iso(2) }),
  ];

  /** jsdom 的 PointerEvent 不一定带 pointerType / 坐标：显式补上，与真机触摸一致。 */
  function touchPointer(
    kind: "pointerDown" | "pointerMove" | "pointerUp",
    el: Element,
    x = 20,
    y = 10,
  ) {
    const ev = createEvent[kind](el, { button: 0 });
    Object.defineProperty(ev, "pointerType", { value: "touch" });
    Object.defineProperty(ev, "clientX", { value: x });
    Object.defineProperty(ev, "clientY", { value: y });
    fireEvent(el, ev);
  }

  it("手机不挂隐藏桌面树，首显后切回窄屏再展开保留搜索状态", () => {
    const desktop = (visible: boolean) => (
      <DesktopSidebar visible={visible} userId={user.id}>
        {sidebarEl({ sessions: rows, activeId: "s-a" })}
      </DesktopSidebar>
    );
    const view = render(desktop(false));
    expect(view.container.querySelector("aside")).toBeNull();
    view.rerender(desktop(true));
    const search = openSidebarSearch();
    fireEvent.change(search, { target: { value: "别的" } });
    view.rerender(desktop(false));
    view.rerender(desktop(true));
    expect(screen.getByDisplayValue("别的")).toBe(search);
    expect(screen.getByRole("button", { name: "别的会话" })).toBeInTheDocument();
  });

  it("手机已有展开的归档仍按原时机加载", () => {
    localStorage.setItem("oc_v5_sidebar_archived_expanded:u1", "1");
    const onLoadArchived = vi.fn();
    render(
      <DesktopSidebar visible={false} userId={user.id}>
        {sidebarEl({ sessions: rows, onLoadArchived })}
      </DesktopSidebar>,
    );
    expect(onLoadArchived).toHaveBeenCalledTimes(1);
  });

  it("未打开的行不生成项目菜单，键盘首次展开就能移到目标项目", () => {
    const onMoveToProject = vi.fn();
    const target = project({ id: "p-work", name: "工作" });
    const read = vi.fn(() => "工作");
    const projects = [Object.defineProperty(target, "name", { get: read })];
    renderSidebar({ sessions: rows, activeId: "s-a", projects, defaultViewMode: "recent", onMoveToProject });
    const initial = read.mock.calls.length;
    const row = screen.getByRole("button", { name: "当前会话" }).closest("[data-session-row]")!;
    const trigger = within(row as HTMLElement).getByRole("button", { name: "更多" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const move = screen.getByRole("menuitem", { name: /移动到项目/ });
    expect(read.mock.calls.length).toBeGreaterThan(initial);
    fireEvent.keyDown(move, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("menuitem", { name: "工作" }));
    expect(onMoveToProject).toHaveBeenCalledWith(rows[0], "p-work");
  });

  it("右键会话行直接打开行菜单", () => {
    renderSidebar({ sessions: rows, activeId: "s-a" });
    const row = screen.getByRole("button", { name: "别的会话" }).closest("div")!;
    fireEvent.contextMenu(row);
    expect(screen.getByRole("menuitem", { name: "重命名" })).toBeInTheDocument();
  });

  it("无悬停时所有会话行均提供可见「更多」入口，点击与长按均可打开菜单", () => {
    vi.useFakeTimers();
    const original = window.matchMedia;
    const listeners = new Set<() => void>();
    let noHover = true;
    window.matchMedia = ((query: string) => ({
      matches: query === "(hover: none)" ? noHover : query === "(max-width: 639px)",
      media: query,
      addEventListener: (_event: string, callback: () => void) => {
        if (query === "(hover: none)") listeners.add(callback);
      },
      removeEventListener: (_event: string, callback: () => void) => listeners.delete(callback),
    })) as unknown as typeof window.matchMedia;
    try {
      const onSelect = vi.fn();
      const { container } = renderSidebar({ sessions: rows, activeId: "s-a", onSelect });
      const buttons = () => container.querySelectorAll('[data-session-row] button[aria-label="更多"]');
      // 移动端非当前会话也提供可见菜单按钮，不再仅靠隐藏长按
      expect(buttons()).toHaveLength(2);
      const otherMoreBtn = Array.from(buttons()).find((btn) =>
        btn.closest("[data-session-row]")?.textContent?.includes("别的会话"),
      )!;
      expect(otherMoreBtn).toBeDefined();
      fireEvent.click(otherMoreBtn);
      expect(onSelect).not.toHaveBeenCalled();
      expect(screen.getByRole("menuitem", { name: "重命名" })).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape" });

      const setHoverCapability = (value: boolean) => act(() => {
        noHover = value;
        for (const notify of listeners) notify();
      });
      setHoverCapability(false);
      expect(buttons()).toHaveLength(2);
      setHoverCapability(true);
      expect(buttons()).toHaveLength(2);
      const other = screen.getByRole("button", { name: "别的会话" });
      touchPointer("pointerDown", other);
      act(() => { vi.advanceTimersByTime(500); });
      touchPointer("pointerUp", other);
      fireEvent.click(other);
      expect(onSelect).not.toHaveBeenCalled();
      expect(screen.getByRole("menuitem", { name: "重命名" })).toBeInTheDocument();
    } finally {
      window.matchMedia = original;
      vi.useRealTimers();
    }
  });

  it("触屏长按 ≥450ms 打开行菜单，且松手后的 click 不切换会话", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      renderSidebar({ sessions: rows, activeId: "s-a", onSelect });
      const btn = screen.getByRole("button", { name: "别的会话" });
      touchPointer("pointerDown", btn);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      touchPointer("pointerUp", btn);
      fireEvent.click(btn);
      expect(onSelect).not.toHaveBeenCalled();
      expect(screen.getByRole("menuitem", { name: "重命名" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("短按照常切换会话；按住后滑动（滚动列表）不会误触长按", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      renderSidebar({ sessions: rows, activeId: "s-a", onSelect });
      const btn = screen.getByRole("button", { name: "别的会话" });
      touchPointer("pointerDown", btn);
      act(() => {
        vi.advanceTimersByTime(120);
      });
      touchPointer("pointerUp", btn);
      fireEvent.click(btn);
      expect(onSelect).toHaveBeenCalledWith("s-b");

      touchPointer("pointerDown", btn, 20, 10);
      touchPointer("pointerMove", btn, 20, 40);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(screen.queryByRole("menuitem", { name: "重命名" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("多选入口可访问名仍是「多选」且不被 label 包裹，点击立即进入批量态", async () => {
    renderSidebar({ sessions: rows, onBatch: () => {} });
    const entry = screen.getByRole("button", { name: "多选" });
    expect(entry.closest("label")).toBeNull();
    expect(entry).toHaveAttribute("data-sidebar-multiselect");
    fireEvent.click(entry);
    expect(await screen.findByTestId("sidebar-batch-bar")).toBeInTheDocument();
  });

  it("项目内会话采用克制缩进且无突兀长竖线；置顶 / 顶层会话不缩进；选中行无粗红竖条", () => {
    renderSidebar({
      sessions: [
        session({ id: "s-in", title: "项目里", projectId: "p-1", updatedAt: iso(3) }),
        session({ id: "s-pin", title: "置顶的", pinned: true, updatedAt: iso(2) }),
      ],
      activeId: "s-in",
      projects: [project({ id: "p-1", name: "甲" })],
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      defaultViewMode: "projects",
    });
    const rowOf = (t: string) =>
      screen.getByRole("button", { name: t }).closest("[data-session-row]")!;
    expect(rowOf("项目里").querySelector("[data-session-guide]")).toBeNull();
    expect(rowOf("置顶的").querySelector("[data-session-guide]")).toBeNull();
    expect(rowOf("项目里")).toHaveAttribute("data-indented", "true");
    expect(rowOf("项目里")).toHaveClass("pl-2");
    expect(rowOf("置顶的")).not.toHaveAttribute("data-indented");

    const activeInner = screen.getByRole("button", { name: "项目里" }).closest("[data-active='true']")!;
    expect(activeInner.className).not.toContain("before:bg-accent");
    expect(activeInner).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    // 项目计数去灰胶囊，保持极淡无框 tabular-nums
    const projectBtn = screen.getByRole("button", { name: /甲/ });
    const countEl = within(projectBtn.closest("[data-project-row]") as HTMLElement).getByText("1");
    expect(countEl.className).not.toContain("bg-hover");
    expect(countEl).toHaveClass("tabular-nums", "text-faint");
  });

  it("主导航区与会话列表自然无硬线过渡，激活导航无红竖条", () => {
    renderSidebar({
      onOpenBoard: () => {},
      onOpenSites: () => {},
      onOpenBlog: () => {},
      boardActive: true,
    });
    const primary = document.querySelector("[data-product-entry-scope='sidebar-primary']")!;
    expect(primary).not.toHaveClass("border-b");
    const boardBtn = screen.getByTestId("taskboard-nav");
    expect(boardBtn).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");
    expect(boardBtn.className).not.toContain("before:bg-accent");
  });
});

describe("Sidebar 全局搜索不锁项目范围（OCV5-1001）", () => {
  const scoped = [project({ id: "p-work-0001", name: "工作", sessionCount: 1 })];
  const scopedSessions: Session[] = [
    session({ id: "s-in", title: "复盘 项目内", projectId: "p-work-0001" }),
    session({ id: "s-out", title: "复盘 项目外" }),
  ];

  function renderScoped(onSearchMessages = vi.fn(async (..._args: unknown[]) => [] as never[])) {
    window.history.replaceState({}, "", "/?project=p-work-0001");
    const utils = render(
      <ProjectScopeProvider auth={null} chatProjects={scoped} userId="u1">
        {sidebarEl({
          sessions: scopedSessions,
          projects: scoped,
          collapsedProjectIds: new Set(),
          onToggleProjectCollapsed: () => {},
          onCreateProject: () => {},
          onSearchMessages,
        })}
      </ProjectScopeProvider>,
    );
    return { ...utils, onSearchMessages };
  }

  afterEach(() => window.history.replaceState({}, "", "/"));

  it("即使外部存在 ProjectScopeProvider，侧栏搜索始终搜全站全部会话，不显示收窄提示条", async () => {
    const { onSearchMessages } = renderScoped();
    fireEvent.change(openSidebarSearch(), { target: { value: "复盘" } });
    expect(screen.queryByTestId("sidebar-search-scope")).toBeNull();
    expect(screen.getByRole("button", { name: "复盘 项目内" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复盘 项目外" })).toBeInTheDocument();
    await waitFor(() => expect(onSearchMessages).toHaveBeenCalled());
    expect(onSearchMessages.mock.calls.at(-1)![2]).toBeUndefined();
  });

  it("title hits show which project they are in", async () => {
    renderSidebar({
      sessions: scopedSessions,
      projects: scoped,
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
    });
    fireEvent.change(openSidebarSearch(), { target: { value: "复盘" } });
    const hints = await screen.findAllByTestId("session-row-project");
    expect(hints.map((h) => h.textContent)).toEqual(["工作"]);
  });
});

describe("Sidebar 项目归档/置顶（P2）", () => {
  it("archived projects leave the list, pinned ones come first, and the menu offers 置顶 / 归档", async () => {
    const onToggleProjectPin = vi.fn();
    const onArchiveProject = vi.fn();
    renderSidebar({
      sessions: [],
      projects: [
        project({ id: "p-aaaa", name: "甲", sortOrder: 0 }),
        project({ id: "p-bbbb", name: "乙", sortOrder: 1, pinnedAt: 5 }),
        project({ id: "p-cccc", name: "丙", sortOrder: 2, archivedAt: 9 }),
      ],
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onToggleProjectPin,
      onArchiveProject,
      onOpenProjectArchive: () => {},
      defaultViewMode: "projects",
    });
    const names = screen.getAllByRole("button", { name: /^项目 .+ 更多$/ }).map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["项目 乙 更多", "项目 甲 更多"]);
    fireEvent.pointerDown(screen.getByTestId("sidebar-view-more"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    expect(await screen.findByRole("menuitem", { name: "已归档和最近删除的项目" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 甲 更多" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "置顶" }));
    expect(onToggleProjectPin).toHaveBeenCalledWith(expect.objectContaining({ id: "p-aaaa" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "项目 乙 更多" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
    expect(await screen.findByRole("menuitem", { name: "取消置顶" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
    expect(onArchiveProject).toHaveBeenCalledWith(expect.objectContaining({ id: "p-bbbb" }));
  });
});


describe("Sidebar UI-1 层级与 Manus 2.0 信息架构", () => {
  it("常驻单列主导航与默认折叠「更多工具」位于一级主导航；站内信铃铛在账号行右侧；案例与主题收进账号菜单", () => {
    renderSidebar({
      onOpenBoard: () => {},
      onOpenSites: () => {},
      onOpenExperts: () => {},
      onOpenSkills: () => {},
      onOpenPlugins: () => {},
      onOpenTutorial: () => {},
      onOpenInbox: () => {},
      theme: "light",
      onSetTheme: () => {},
    });
    const primary = document.querySelector("[data-product-entry-scope='sidebar-primary']")!;
    const account = document.querySelector("[data-product-entry-scope='sidebar-account']")!;
    expect(document.querySelector("[data-product-entry-scope='sidebar-nav']")).toBeNull();
    // 「我的任务」常驻可见；低频项收进「更多工具」默认折叠
    expect(primary.contains(screen.getByRole("button", { name: "我的任务" }))).toBe(true);
    expect(screen.queryByRole("button", { name: "网站" })).toBeNull();
    fireEvent.click(screen.getByTestId("workspace-section-toggle"));
    for (const name of ["我的任务", "插件", "技能", "网站", "专家"]) {
      const btn = screen.getByRole("button", { name });
      expect(primary.contains(btn)).toBe(true);
      expect(btn).toHaveTextContent(name);
    }
    expect(screen.queryByTestId("manage-nav")).toBeNull();
    expect(screen.queryByTestId("marketplace-nav")).toBeNull();
    expect(screen.queryByTestId("sidebar-group-explore")).toBeNull();
    expect(screen.queryByTestId("automation-nav")).toBeNull();
    expect(screen.queryByTestId("memory-nav")).toBeNull();
    const inbox = screen.getByTestId("sidebar-inbox-btn");
    expect(account.contains(inbox)).toBe(true);
    expect(primary.contains(inbox)).toBe(false);
    expect(screen.queryByRole("button", { name: "打开案例展厅" })).toBeNull();
    expect(screen.queryByRole("button", { name: /切换主题/ })).toBeNull();
  });

  it("OCV5-1052 / OCV5-1064 顶区常驻新建会话/资料库/我的任务单列无框行；低频入口默认折叠进「更多工具」并拆分为独立「插件」「技能」", () => {
    const onOpenLibrary = vi.fn();
    const onOpenExperts = vi.fn();
    const onOpenSkills = vi.fn();
    const onOpenPlugins = vi.fn();
    const onOpenAutomation = vi.fn();
    const onOpenMemory = vi.fn();
    const onOpenPreferences = vi.fn();

    const { rerender } = renderSidebar({
      onOpenLibrary,
      isLibraryActive: true,
      onOpenExperts,
      isExpertsActive: false,
      onOpenSkills,
      isSkillsActive: false,
      onOpenPlugins,
      isPluginsActive: false,
      onOpenAutomation,
      isAutomationsActive: false,
      onOpenMemory,
      isMemoryActive: false,
      onOpenSites: () => {},
      onOpenBoard: () => {},
      onOpenPreferences,
    });

    expect(screen.getByTestId("sidebar-new-shortcut")).toBeInTheDocument();
    // 非 Mac（Linux/Windows）使用完整 Shift 文本，避免 Linux 缺字方块 Ctrl+▯+O
    expect(screen.getByTestId("sidebar-new-shortcut")).toHaveTextContent("Ctrl+Shift+O");
    const libBtn = screen.getByTestId("library-nav");
    expect(libBtn).toHaveAttribute("aria-current", "page");
    fireEvent.click(libBtn);
    expect(onOpenLibrary).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("taskboard-nav")).toHaveTextContent("我的任务");

    // 云端电脑、自动化、记忆、能力市场入口均已移除
    expect(screen.queryByTestId("computer-nav")).toBeNull();
    expect(screen.queryByText("云端电脑")).toBeNull();
    expect(screen.queryByTestId("automation-nav")).toBeNull();
    expect(screen.queryByTestId("memory-nav")).toBeNull();
    expect(screen.queryByTestId("manage-nav")).toBeNull();
    expect(screen.queryByTestId("marketplace-nav")).toBeNull();
    expect(screen.queryByTestId("sidebar-group-explore")).toBeNull();

    // 顶区不再设 max-h-[62%] 内部滚动容器，消除侧栏双滚动条隐患
    const primary = document.querySelector("[data-product-entry-scope='sidebar-primary']")!;
    expect(primary).not.toHaveClass("max-h-[62%]");
    expect(primary).not.toHaveClass("overflow-y-auto");

    // 低频轻分组默认折叠，点击展开后单列展示「插件 / 技能 / 网站 / 专家」并持久化到桌面 localStorage
    const workspaceGroup = screen.getByTestId("sidebar-group-workspace");
    const workspaceToggle = screen.getByTestId("workspace-section-toggle");
    expect(workspaceGroup).toHaveAttribute("data-workspace-collapsed", "true");
    expect(workspaceToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("experts-nav")).toBeNull();

    fireEvent.click(workspaceToggle);
    expect(workspaceGroup).toHaveAttribute("data-workspace-collapsed", "false");
    expect(workspaceToggle).toHaveAttribute("aria-expanded", "true");
    expect(localStorage.getItem("oc_v5_sidebar_more_tools_collapsed_v2")).toBe("0");
    expect(within(workspaceGroup).getByTestId("plugins-nav")).toHaveTextContent("插件");
    expect(within(workspaceGroup).getByTestId("skills-nav")).toHaveTextContent("技能");
    expect(within(workspaceGroup).getByTestId("sites-nav")).toBeInTheDocument();
    expect(within(workspaceGroup).getByTestId("experts-nav")).toHaveTextContent("专家");
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();

    fireEvent.click(screen.getByTestId("experts-nav"));
    fireEvent.click(screen.getByTestId("plugins-nav"));
    fireEvent.click(screen.getByTestId("skills-nav"));
    expect(onOpenExperts).toHaveBeenCalledTimes(1);
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);
    expect(onOpenSkills).toHaveBeenCalledTimes(1);

    // 验证「专家」「技能」「插件」各自独立的激活态
    rerender(
      sidebarEl({
        sessions,
        onOpenExperts,
        isExpertsActive: true,
        onOpenSkills,
        onOpenPlugins,
        onOpenPreferences,
      }),
    );
    const activeExperts = screen.getByTestId("experts-nav");
    expect(activeExperts).toHaveAttribute("aria-current", "page");
    expect(activeExperts).toHaveClass("bg-sidebar-active", "shadow-sidebar-active");

    rerender(
      sidebarEl({
        sessions,
        onOpenExperts,
        onOpenSkills,
        isSkillsActive: true,
        onOpenPlugins,
        onOpenPreferences,
      }),
    );
    expect(screen.getByTestId("skills-nav")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("plugins-nav")).not.toHaveAttribute("aria-current");

    rerender(
      sidebarEl({
        sessions,
        onOpenExperts,
        onOpenSkills,
        onOpenPlugins,
        isPluginsActive: true,
        onOpenPreferences,
      }),
    );
    expect(screen.getByTestId("plugins-nav")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("skills-nav")).not.toHaveAttribute("aria-current");

    // 账号菜单「设置」行展示快捷键提示且不破坏可访问名称（非 Mac 使用 Ctrl+Shift+,）
    openAccountMenu();
    expect(screen.getByRole("menuitem", { name: "设置" })).toBeInTheDocument();
    expect(screen.getByTestId("account-menu-settings-shortcut")).toHaveTextContent("Ctrl+Shift+,");
  });

  it("移动端与桌面端「更多工具」均默认折叠，折叠持久化键双端严格隔离（OCV5-1052）", () => {
    // 即使桌面端已展开「更多工具」，移动端首次打开仍默认折叠保持清爽
    localStorage.setItem("oc_v5_sidebar_more_tools_collapsed_v2", "0");

    const { unmount } = renderSidebar({
      mobile: true,
      projects: [project({ id: "p-mob", name: "移动端项目" })],
      onCreateProject: () => {},
      onOpenExperts: () => {},
      onOpenSkills: () => {},
      onOpenPlugins: () => {},
      onOpenAutomation: () => {},
      onOpenMemory: () => {},
      onOpenSites: () => {},
      onOpenBoard: () => {},
      defaultViewMode: "projects",
    });

    const workspaceGroup = screen.getByTestId("sidebar-group-workspace");
    const workspaceToggle = screen.getByTestId("workspace-section-toggle");
    const projectsToggle = screen.getByTestId("sidebar-projects-toggle");
    expect(workspaceGroup).toHaveAttribute("data-workspace-collapsed", "true");
    expect(workspaceToggle).toHaveAttribute("aria-expanded", "false");
    expect(projectsToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByTestId("sidebar-group-explore")).toBeNull();
    expect(screen.getByTestId("taskboard-nav")).toBeInTheDocument();
    expect(screen.queryByTestId("experts-nav")).toBeNull();
    expect(screen.getByText("移动端项目")).toBeInTheDocument();

    // 移动端展开「更多工具」，只写入移动端独立存储键，不污染桌面键
    fireEvent.click(workspaceToggle);
    expect(workspaceGroup).toHaveAttribute("data-workspace-collapsed", "false");
    expect(workspaceToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("plugins-nav")).toBeInTheDocument();
    expect(screen.getByTestId("skills-nav")).toBeInTheDocument();
    expect(screen.queryByTestId("plugins-skills-nav")).toBeNull();
    expect(screen.getByTestId("sites-nav")).toBeInTheDocument();
    expect(screen.getByTestId("experts-nav")).toBeInTheDocument();
    expect(localStorage.getItem("oc_v5_sidebar_more_tools_collapsed_mobile_v2")).toBe("0");
    expect(localStorage.getItem("oc_v5_sidebar_more_tools_collapsed_v2")).toBe("0");

    // 移动端点击折叠「项目」大组
    fireEvent.click(projectsToggle);
    expect(projectsToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("移动端项目")).toBeNull();
    unmount();

    // 桌面端按桌面存储键保持展开态，不被移动端操作污染
    localStorage.setItem("oc_v5_sidebar_more_tools_collapsed_v2", "0");
    renderSidebar({
      projects: [project({ id: "p-desk", name: "桌面端项目" })],
      onCreateProject: () => {},
      onOpenSkills: () => {},
      onOpenAutomation: () => {},
      onOpenMemory: () => {},
      onOpenSites: () => {},
      onOpenBoard: () => {},
      defaultViewMode: "projects",
    });
    expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute("data-workspace-collapsed", "false");
    expect(screen.getByTestId("workspace-section-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("button", { name: "探索" })).toBeNull();
    expect(screen.getByTestId("sites-nav")).toBeInTheDocument();
    const deskProjectsToggle = screen.getByTestId("sidebar-projects-toggle");
    expect(deskProjectsToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("桌面端项目")).toBeInTheDocument();
    fireEvent.click(deskProjectsToggle);
    expect(deskProjectsToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("桌面端项目")).toBeNull();
    expect(
      JSON.parse(localStorage.getItem("oc_v5_sidebar_nav_sections_v1") ?? "{}"),
    ).toMatchObject({ projects: true });
  });

  it("视口进入 compact（useViewportClass <640px）时未传 mobile prop 也自动读取移动端「更多工具」折叠态（OCV5-1052）", () => {
    const originalMatchMedia = window.matchMedia;
    localStorage.setItem("oc_v5_sidebar_more_tools_collapsed_v2", "1");
    localStorage.setItem("oc_v5_sidebar_more_tools_collapsed_mobile_v2", "0");
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === "(max-width: 639px)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      renderSidebar({
        onOpenSkills: () => {},
        onOpenAutomation: () => {},
        onOpenSites: () => {},
      });
      expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute("data-workspace-collapsed", "false");
      expect(screen.getByTestId("workspace-section-toggle")).toHaveAttribute("aria-expanded", "true");
      expect(screen.queryByRole("button", { name: "探索" })).toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("桌面视口动态缩窄至 compact（useViewportClass change）同步切换为移动端「更多工具」折叠态，回到桌面恢复桌面态（OCV5-1052）", () => {
    const originalMatchMedia = window.matchMedia;
    localStorage.setItem("oc_v5_sidebar_more_tools_collapsed_v2", "0");
    localStorage.setItem("oc_v5_sidebar_more_tools_collapsed_mobile_v2", "1");
    let isCompact = false;
    const listeners = new Set<() => void>();
    window.matchMedia = vi.fn((query: string) => ({
      get matches() {
        return query === "(max-width: 639px)" ? isCompact : false;
      },
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (_type: string, cb: () => void) => {
        if (query === "(max-width: 639px)") listeners.add(cb);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        listeners.delete(cb);
      },
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      const { container } = renderSidebar({
        sessions: [session({ id: "resize-touch" })],
        onOpenSkills: () => {},
        onOpenSites: () => {},
      });
      // OCV5-1386: a narrow window with a mouse must reserve the same space
      // as the hit target; increasing the button alone overlaps the next row.
      const rowHeight = () =>
        container.querySelector<HTMLElement>('[data-flat-kind="session"]')?.style.height;
      expect(rowHeight()).toBe("36px");
      expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute("data-workspace-collapsed", "false");
      expect(screen.getByTestId("workspace-section-toggle")).toHaveAttribute("aria-expanded", "true");
      expect(screen.queryByRole("button", { name: "探索" })).toBeNull();

      act(() => {
        isCompact = true;
        for (const cb of listeners) cb();
      });
      expect(rowHeight()).toBe("44px");
      expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute("data-workspace-collapsed", "true");
      expect(screen.getByTestId("workspace-section-toggle")).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("button", { name: "探索" })).toBeNull();

      act(() => {
        isCompact = false;
        for (const cb of listeners) cb();
      });
      expect(rowHeight()).toBe("36px");
      expect(screen.getByTestId("sidebar-group-workspace")).toHaveAttribute("data-workspace-collapsed", "false");
      expect(screen.getByTestId("workspace-section-toggle")).toHaveAttribute("aria-expanded", "true");
      expect(screen.queryByRole("button", { name: "探索" })).toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("项目超过 5 条时末尾「查看全部 N 条」打开项目主页", () => {
    const onOpenProject = vi.fn();
    const kids = Array.from({ length: 7 }, (_, i) =>
      session({ id: `k${i}`, title: `大项目会话 ${i}`, projectId: "p-big" }),
    );
    renderSidebar({
      sessions: kids,
      projects: [project({ id: "p-big", name: "大项目" })],
      collapsedProjectIds: new Set(),
      onToggleProjectCollapsed: () => {},
      onCreateProject: () => {},
      onOpenProject,
      defaultViewMode: "projects",
    });
    expect(screen.getAllByRole("button", { name: /^大项目会话 / })).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: /查看全部 7 条/ }));
    expect(onOpenProject).toHaveBeenCalledWith("p-big");
  });

  it("行菜单第一行写出状态点的含义（触屏长按看得到）；没有状态的行不写", () => {
    renderSidebar({
      sessions: [
        session({ id: "s-err", title: "崩了", lastOutcome: "crashed" }),
        session({ id: "s-ok", title: "好好的" }),
      ],
    });
    openSessionMenu("崩了");
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("出错")).toBeInTheDocument();
    fireEvent.keyDown(menu, { key: "Escape" });
    openSessionMenu("好好的");
    expect(within(screen.getByRole("menu")).queryByText("出错")).toBeNull();
  });

  it("待用户审批或回答的会话在左侧栏显示 Q 版问号徽标并在行菜单注明原因", () => {
    renderSidebar({
      sessions: [
        session({ id: "s-approval", title: "待批单据" }),
        session({ id: "s-answer", title: "待答选项" }),
        session({ id: "s-idle", title: "普通会话" }),
      ],
      sessionNeedsYou: (id: string) =>
        id === "s-approval" ? "approval" : id === "s-answer" ? "answer" : null,
    });
    const approvalDot = screen.getByLabelText("等你批准");
    expect(approvalDot).toHaveAttribute("data-dot-kind", "needs_you");
    expect(approvalDot).toHaveAttribute("data-mark", "question");
    expect(approvalDot.querySelector("svg")).not.toBeNull();

    const answerDot = screen.getByLabelText("等你回答");
    expect(answerDot).toHaveAttribute("data-dot-kind", "needs_you");
    expect(answerDot).toHaveAttribute("data-mark", "question");

    openSessionMenu("待批单据");
    expect(within(screen.getByRole("menu")).getByText("等你批准")).toBeInTheDocument();
  });
});

it("OD-P1 sidebar filters foreign titles, previews and archived sessions across account changes", () => {
  const mixed = [
    session({ id: "alice-pinned", ownerUserId: "u1", title: "Alice private title", pinned: true, lastMessagePreview: "Alice secret preview" }),
    session({ id: "alice-archived", ownerUserId: "u1", title: "Alice private archive", archived: true }),
    session({ id: "bob-live", ownerUserId: "u2", title: "Bob private title", lastMessagePreview: "Bob secret preview" }),
    session({ id: "bob-archived", ownerUserId: "u2", title: "Bob private archive", archived: true }),
  ];
  localStorage.setItem("oc_v5_sidebar_archived_expanded:u1", "1");
  localStorage.setItem("oc_v5_sidebar_archived_expanded:u2", "1");
  const props: FlatSidebarTestProps = { sessions: mixed, user };
  const view = render(sidebarEl(props));
  expect(screen.getByRole("button", { name: "Alice private title" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Alice private archive" })).toBeInTheDocument();
  expect(screen.queryByText(/Bob private|Bob secret/)).toBeNull();
  view.rerender(sidebarEl({ ...props, user: { ...user, id: "u2" } }));
  expect(screen.getByRole("button", { name: "Bob private title" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Bob private archive" })).toBeInTheDocument();
  expect(screen.queryByText(/Alice private|Alice secret/)).toBeNull();
  view.rerender(sidebarEl({ ...props, user: null }));
  expect(screen.queryByText(/Alice private|Alice secret|Bob private|Bob secret/)).toBeNull();
});

it("OD-P1 demo owner stays visible under the same owner filter", () => {
  renderSidebar({ user: { ...user, id: "demo" }, sessions: [session({ id: "demo-session", ownerUserId: "demo", title: "Demo visible" })] });
  expect(screen.getByRole("button", { name: "Demo visible" })).toBeInTheDocument();
});

describe("Sidebar 改版重构（OCV5-1047 / OCV5-1051：去中间进度条 / 单色工作台 / 最近-项目双视图）", () => {
  it("默认进入「最近」时间流并隐藏冗余中间会话进度条，支持一键切「项目」视图并持久化", async () => {
    const onSelect = vi.fn();
    const onMarkRead = vi.fn();
    const onToggleProjectCollapsed = vi.fn();
    const nowIso = new Date().toISOString();
    const projects = [
      project({ id: "p-idle", name: "闲置项目", sortOrder: 0 }),
      project({ id: "p-done", name: "核心研发", sortOrder: 1 }),
    ];
    const items: Session[] = [
      session({ id: "s-done", title: "并行跑完的接口压测", projectId: "p-done", updatedAt: nowIso, lastOutcome: "completed", unread: true }),
      session({ id: "s-run", title: "后台模型评估", projectId: "p-done", updatedAt: nowIso, runState: "running" }),
      session({ id: "s-old", title: "早期资料整理", projectId: "p-idle", updatedAt: "2026-01-10T00:00:00.000Z" }),
    ];

    renderSidebar({
      sessions: items,
      projects,
      unreadIds: new Set(["s-done"]),
      collapsedProjectIds: new Set(["p-done", "p-idle"]),
      onToggleProjectCollapsed,
      onCreateProject: () => {},
      onSelect,
      onMarkRead,
    });

    // 1) 彻底不渲染旧「待拍板」横栏与冗余中间会话进度停留舱
    expect(screen.queryByTestId("pending-decisions-dock")).toBeNull();
    expect(screen.queryByTestId("sidebar-live-strip")).toBeNull();

    // 2) 默认处于「最近」视图，直接展示运行中/刚完成会话与项目微胶囊，点击即可验收并标已读
    expect(screen.getByTestId("sidebar-view-recent")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("今天")).toBeInTheDocument();
    expect(screen.getByText("更早")).toBeInTheDocument();
    const projChips = screen.getAllByTestId("session-row-project").map((el) => el.textContent);
    expect(projChips).toContain("核心研发");
    expect(projChips).toContain("闲置项目");
    fireEvent.click(screen.getByRole("button", { name: "并行跑完的接口压测" }));
    expect(onMarkRead).toHaveBeenCalledWith("s-done");
    expect(onSelect).toHaveBeenCalledWith("s-done");

    // 3) 一键切到「项目」视图：持久化、活跃项目上浮、折叠态同时显示蓝(运行)+绿(刚完成)双角标
    fireEvent.click(screen.getByTestId("sidebar-view-projects"));
    expect(screen.getByTestId("sidebar-view-projects")).toHaveAttribute("aria-selected", "true");
    expect(localStorage.getItem("oc_v5_sidebar_view_mode_v1")).toBe("projects");
    expect(projectNamesInList()).toEqual(["核心研发", "闲置项目", "未分类"]);
    const activeProjRow = screen.getByRole("button", { name: /核心研发/ }).closest("[data-project-row]")!;
    expect(activeProjRow.querySelector("[data-project-running='1']")).not.toBeNull();
    expect(activeProjRow.querySelector("[data-project-unread-done='1']")).not.toBeNull();

    // 4) 工具栏不再批量切换项目；单个项目仍可独立展开，不影响其他项目。
    const bar = within(screen.getByTestId("sidebar-view-bar"));
    expect(bar.queryByRole("button", { name: /(?:展开|折叠|收起)全部项目/ })).toBeNull();
    expect(bar.queryByTestId("sidebar-toggle-all-projects")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /核心研发/, expanded: false }));
    expect(onToggleProjectCollapsed).toHaveBeenCalledTimes(1);
    expect(onToggleProjectCollapsed).toHaveBeenCalledWith("p-done");
  });

  it("项目视图锁定横向滚动并防止长项目名双角标与视图工具栏在窄抽屉溢出", () => {
    const nowIso = new Date().toISOString();
    const projects = [
      project({ id: "p-long", name: "V5个人版和商业版超长项目名称测试", sortOrder: 0 }),
    ];
    const items: Session[] = [
      session({ id: "s-run", title: "后台运行会话", projectId: "p-long", updatedAt: nowIso, runState: "running" }),
      session({ id: "s-done", title: "未读完成会话", projectId: "p-long", updatedAt: nowIso, lastOutcome: "completed", unread: true }),
    ];
    const { container } = renderSidebar({
      mobile: true,
      defaultViewMode: "projects",
      sessions: items,
      projects,
      unreadIds: new Set(["s-done"]),
      collapsedProjectIds: new Set(["p-long"]),
      onToggleProjectCollapsed: () => {},
      onOpenProject: () => {},
      onCreateProject: () => {},
      onOpenProjectArchive: () => {},
      onBatch: () => {},
    });

    const aside = container.querySelector("aside")!;
    const nav = screen.getByRole("navigation", { name: "会话列表" });
    const list = container.querySelector("[data-sidebar-list]")!;
    expect(aside.className).toContain("overflow-x-hidden");
    expect(nav.className).toContain("overflow-x-hidden");
    expect(list.className).toContain("overflow-x-hidden");
    expect(list.className).toContain("touch-pan-y");

    const row = container.querySelector("[data-project-row]")!;
    expect(row.firstElementChild?.className).toContain("overflow-hidden");
    const trailingArea = row.querySelector("[data-project-trailing-area]")!;
    expect(trailingArea.className).toContain("grow");
    expect(trailingArea.className).toContain("shrink-0");
    expect(trailingArea.className).not.toContain("flex-1");

    const viewBar = screen.getByTestId("sidebar-view-bar");
    expect(viewBar.className).not.toContain("flex-wrap");
    expect(within(viewBar).getByRole("button", { name: /更多会话操作/ })).toBeVisible();
    expect(within(viewBar).queryByRole("button", { name: "已归档和最近删除的项目" })).toBeNull();
  });

  it("OCV5-1083: 侧栏「新建会话」与工作区入口均渲染 Solar 柔彩双色图标", () => {
    const { container } = renderSidebar({
      onOpenLibrary: () => {},
      onOpenBoard: () => {},
      onOpenPlugins: () => {},
      onOpenSkills: () => {},
      onOpenSites: () => {},
      onOpenExperts: () => {},
    });
    const newBtn = container.querySelector("[data-sidebar-new]")!;
    const newChatSvg = newBtn.querySelector('svg[data-solar-icon="newChat"]');
    expect(newChatSvg).not.toBeNull();
    expect(newChatSvg).toHaveAttribute("aria-hidden", "true");
    expect(newChatSvg).toHaveClass("oc-sb-solar-icon", "oc-sb-solar-newChat");
    expect(newChatSvg?.querySelector('path[opacity="0.5"]')).not.toBeNull();
  });

  it("OCV5-1176: 账号菜单对无组织用户显示「组织与团队」，对有组织成员（含 member）显示组织名与角色徽章", () => {
    const onOpenOrg = vi.fn();
    const { unmount } = renderSidebar({
      user: { id: "u1", displayName: "测试用户", roles: ["user"], org: null },
      onOpenOrg,
    });
    openAccountMenu();
    const noOrgItem = screen.getByTestId("account-menu-org-item");
    expect(noOrgItem).toHaveTextContent("组织与团队");
    fireEvent.click(noOrgItem);
    expect(onOpenOrg).toHaveBeenCalledTimes(1);
    unmount();

    renderSidebar({
      user: {
        id: "u1",
        displayName: "普通成员",
        roles: ["user"],
        org: { id: "o1", name: "启序研究院", role: "member", status: "active", billing_enabled: true },
      },
      onOpenOrg,
    });
    openAccountMenu();
    const memberItem = screen.getByTestId("account-menu-org-item");
    expect(memberItem).toHaveTextContent("启序研究院");
    expect(memberItem).toHaveTextContent("成员");
  });

  it("P1 UX-1: 冷启动无本地缓存时 loading 展示轻量骨架不闪现「还没有会话」，error 展示失败与重试按钮", () => {
    const onRetryInitialList = vi.fn();
    const { unmount } = renderSidebar({
      sessions: [],
      projects: [],
      initialListStatus: "loading",
    });
    expect(screen.getAllByTestId("sidebar-initial-skeleton-row")).toHaveLength(5);
    expect(screen.queryByTestId("sidebar-empty-all")).toBeNull();
    expect(screen.queryByText("还没有会话")).toBeNull();
    unmount();

    renderSidebar({
      sessions: [],
      projects: [],
      initialListStatus: "error",
      onRetryInitialList,
    });
    const errBox = screen.getByTestId("sidebar-initial-error");
    expect(errBox).toHaveTextContent("会话列表加载失败");
    expect(screen.queryByTestId("sidebar-empty-all")).toBeNull();
    fireEvent.click(within(errBox).getByRole("button", { name: "重试" }));
    expect(onRetryInitialList).toHaveBeenCalledTimes(1);
  });
});

describe("Sidebar 运行位置", () => {
  const projectsOn = { projects: [] as ChatProject[], onCreateProject: () => {} };

  it("手机完整项目栏只常驻两个视图、＋与更多，筛选、归档和多选从更多进入", async () => {
    const onCreateProject = vi.fn();
    const onOpenProjectArchive = vi.fn();
    renderSidebar({
      mobile: true,
      projects: [project({ id: "p1", name: "开发" })],
      sessions: [
        session({ id: "s-cloud", title: "云端周报" }),
        session({ id: "s-local", title: "本机脚本", projectId: "p1", executionDeviceId: "dev-1" }),
      ],
      onCreateProject,
      onOpenProjectArchive,
      onBatch: vi.fn(),
    });
    const bar = within(screen.getByTestId("sidebar-view-bar"));
    fireEvent.click(bar.getByRole("tab", { name: "项目" }));
    expect(bar.getByRole("tab", { name: "项目", selected: true })).toBeInTheDocument();
    fireEvent.click(bar.getByRole("tab", { name: "最近" }));
    const create = bar.getByRole("button", { name: "新建项目" });
    expect(create.textContent).toBe("");
    expect(bar.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(create);
    expect(onCreateProject).toHaveBeenCalledOnce();

    const openMore = () => fireEvent.pointerDown(bar.getByRole("button", { name: /^更多会话操作/ }), {
      button: 0, ctrlKey: false, pointerType: "mouse",
    });
    openMore();
    fireEvent.click(await screen.findByTestId("sidebar-env-filter-local"));
    await waitFor(() => expect(bar.getByTestId("sidebar-view-more")).toHaveAccessibleName(/本机/));
    expect(screen.queryByRole("button", { name: "云端周报" })).toBeNull();
    expect(screen.getByRole("button", { name: "本机脚本" })).toBeVisible();
    openMore();
    fireEvent.click(await screen.findByTestId("sidebar-env-filter-all"));
    expect(await screen.findByRole("button", { name: "云端周报" })).toBeVisible();
    openMore();
    fireEvent.click(await screen.findByRole("menuitem", { name: "已归档和最近删除的项目" }));
    expect(onOpenProjectArchive).toHaveBeenCalledOnce();
    openMore();
    fireEvent.click(await screen.findByRole("menuitem", { name: "多选" }));
    expect(await screen.findByTestId("sidebar-batch-bar")).toHaveTextContent("已选 0 条");
  });

  it("手机没有筛选、多选和归档操作时不展示空菜单", () => {
    renderSidebar({ ...projectsOn, mobile: true, sessions: listSessions });
    const bar = within(screen.getByTestId("sidebar-view-bar"));
    expect(bar.getByRole("button", { name: "新建项目" })).toBeVisible();
    expect(bar.queryByRole("button", { name: /更多会话操作/ })).toBeNull();
  });

  it("只给本机对话加电脑小图标，有本机对话时在「⋯」更多菜单中提供「全部 / 云端 / 本机」筛选", async () => {
    renderSidebar({
      ...projectsOn,
      sessions: [
        session({ id: "s-cloud", title: "云端周报" }),
        session({ id: "s-local", title: "本机脚本", executionDeviceId: "dev-1" }),
      ],
    });
    const localRow = screen.getByRole("button", { name: "本机脚本" });
    expect(within(localRow).getByTestId("session-row-local")).toBeInTheDocument();
    const cloudRow = screen.getByRole("button", { name: "云端周报" });
    expect(within(cloudRow).queryByTestId("session-row-local")).toBeNull();

    const openMore = () =>
      fireEvent.pointerDown(screen.getByTestId("sidebar-view-more"), {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      });

    openMore();
    fireEvent.click(await screen.findByTestId("sidebar-env-filter-local"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "云端周报" })).toBeNull());
    expect(screen.getByRole("button", { name: "本机脚本" })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-view-more")).toHaveTextContent("本机");

    openMore();
    fireEvent.click(await screen.findByTestId("sidebar-env-filter-cloud"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "本机脚本" })).toBeNull());
    expect(screen.getByRole("button", { name: "云端周报" })).toBeInTheDocument();
  });

  it("纯云端账号且无多选/归档时不显示多余的「⋯」菜单", () => {
    renderSidebar({ ...projectsOn, sessions: listSessions });
    expect(screen.queryByTestId("sidebar-view-more")).toBeNull();
  });

  it("侧栏用带悬停提示和无障碍名称的＋图标新建项目，不占用文字宽度", () => {
    const onCreateProject = vi.fn();
    renderSidebar({ projects: [], onCreateProject, sessions: listSessions });
    const btn = within(screen.getByTestId("sidebar-view-bar")).getByTestId("sidebar-create-project");
    expect(btn).toHaveAccessibleName("新建项目");
    expect(btn).toHaveAttribute("title", "新建项目");
    expect(btn.querySelector("svg")).toBeInTheDocument();
    expect(btn.textContent).toBe("");
    fireEvent.click(btn);
    expect(onCreateProject).toHaveBeenCalledOnce();
  });

  it("用时时钟只在页面可见时走：后台不重渲，回到前台立刻补一次", () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const startedAt = Date.now();
      renderSidebar({
        ...projectsOn,
        sessions: [session({ id: "s-run", title: "运行中", runState: "running", createdAt: startedAt })],
      });
      const duration = () => screen.getByRole("button", { name: "运行中" }).closest("div")!
        .querySelector("[data-session-duration]")?.textContent;
      const before = duration();
      visibility.mockReturnValue("hidden");
      act(() => { vi.advanceTimersByTime(5 * 60_000); });
      expect(duration()).toBe(before);
      visibility.mockReturnValue("visible");
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(duration()).not.toBe(before);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("PC 侧栏标题拓宽：精简外层水平内边距、空闲行尾部不预占 24px 槽且保留键盘可达「更多」与长标题 title 提示", () => {
    const longTitle = "超长会话标题用于校验侧栏标题拓宽与悬浮完整提示兜底行为";
    const { container } = renderSidebar({
      sessions: [
        session({ id: "s-idle-long", title: longTitle }),
        session({ id: "s-timed", title: "带用时的会话", createdAt: Date.now() - 5 * 60_000 }),
      ],
    });
    const list = container.querySelector("[data-sidebar-list]");
    expect(list).toHaveClass("px-1.5");

    const idleBtn = screen.getByRole("button", { name: longTitle });
    expect(idleBtn).toHaveAttribute("title", longTitle);
    const idleRow = idleBtn.closest("div")!;
    const idleTrailing = idleRow.querySelector("[data-session-trailing]")!;
    expect(idleTrailing).toHaveClass("w-0", "min-w-0");
    expect(idleTrailing.className).toContain("group-hover:w-6");
    expect(idleTrailing.className).toContain("group-focus-within:w-6");
    const moreBtn = Array.from(idleRow.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "更多",
    );
    expect(moreBtn).toBeTruthy();
    expect(moreBtn).not.toHaveAttribute("tabindex", "-1");

    const timedRow = screen.getByRole("button", { name: "带用时的会话" }).closest("div")!;
    const timedTrailing = timedRow.querySelector("[data-session-trailing]")!;
    expect(timedTrailing).toHaveClass("ml-1", "min-w-0");
    expect(timedTrailing).not.toHaveClass("w-0");
  });
});
