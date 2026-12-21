import { describe, expect, it, vi } from "vitest";
import type { Session } from "../lib/types";
import { type AppSidebarPropsInput, buildAppSidebarProps } from "./useAppSidebarProps";

function makeSession(id: string, extra?: Partial<Session>): Session {
  return {
    id,
    title: `会话 ${id}`,
    ownerUserId: "u1",
    updatedAt: "2026-12-06T00:00:00.000Z",
    messageCount: 2,
    ...extra,
  };
}

function makeInput(overrides?: Partial<AppSidebarPropsInput>): AppSidebarPropsInput {
  return {
    demo: false,
    user: { id: "u1", displayName: "测试用户", roles: ["user"] },
    activeId: "s1",
    homeProject: undefined,
    sitesOpen: false,
    boardOpen: false,
    libraryOpen: false,
    expertsOpen: false,
    pluginsSkillsOpen: false,
    pluginsSkillsTab: "plugins",
    automationsOpen: false,
    memoryOpen: false,
    theme: "light",
    setTheme: vi.fn(),
    cycle: vi.fn(),
    chat: {
      isSending: () => false,
      version: 1,
      metaVersion: 1,
    } as unknown as AppSidebarPropsInput["chat"],
    inbox: { unreadCount: 0 },
    mediaTasksAvailable: false,
    studioAvailable: false,
    changelog: { latestVersion: "1.0.0.1", hasUnread: false },
    liveTerminal: () => undefined,
    sessionNeedsYou: () => null,
    unreadSessions: { unreadIds: new Set(), markRead: vi.fn() },
    swarmSessionIds: new Set(),
    sidebarWidth: {
      width: 268,
      resizing: false,
      onResizeStart: vi.fn(),
      onResizeKeyDown: vi.fn(),
    } as unknown as AppSidebarPropsInput["sidebarWidth"],
    overlays: {
      setMobileNavOpen: vi.fn(),
      setInboxOpen: vi.fn(),
      setMediaTasksOpen: vi.fn(),
      setChangelogOpen: vi.fn(),
      setPaletteOpen: vi.fn(),
    },
    projectOverlays: {
      setCreateProjectFrom: vi.fn(),
      setProjectArchiveOpen: vi.fn(),
      setProjectSettings: vi.fn(),
      setUngroupedAssetsOpen: vi.fn(),
    },
    navActions: {
      openSettings: vi.fn(),
      openManage: vi.fn(),
      openTutorial: vi.fn(),
      openOrg: vi.fn(),
    },
    sessionList: {
      sessions: [makeSession("s1"), makeSession("s2"), makeSession("s3", { archived: true })],
      hasMoreSessions: false,
      loadingMoreSessions: false,
      loadMoreError: false,
      loadingArchived: false,
      renameSessionPrompt: vi.fn(),
      deleteSessionConfirm: vi.fn(),
      togglePinSession: vi.fn(),
      moveSessionToProject: vi.fn(),
      toggleArchiveSession: vi.fn(),
      batchUpdateSessions: vi.fn(async () => {}),
      loadMoreSessions: vi.fn(),
      loadArchivedSessions: vi.fn(),
      searchSessionMessages: vi.fn(async () => []),
    },
    chatProjects: {
      projects: [],
      collapsedIds: new Set(),
      toggleCollapsed: vi.fn(),
      renameProjectPrompt: vi.fn(),
      deleteProjectConfirm: vi.fn(),
      setProjectPinned: vi.fn(async () => {}),
      setProjectArchived: vi.fn(async () => {}),
      reorderProjects: vi.fn(),
    },
    openProject: vi.fn(),
    setDraftProject: vi.fn(),
    setBoardOpen: vi.fn(),
    setBoardTicketId: vi.fn(),
    setBoardView: vi.fn(),
    openSites: vi.fn(),
    openLibrary: vi.fn(),
    openExperts: vi.fn(),
    openPluginsSkills: vi.fn(),
    selectSession: vi.fn(),
    handleNew: vi.fn(),
    newSessionInProject: vi.fn(),
    logout: vi.fn(),
    openPane: vi.fn(),
    ...overrides,
  };
}

describe("buildAppSidebarProps（A-P1-2 / A-P1-3）", () => {
  it("A-P1-3: /board 激活时清空 activeId，消除侧栏会话与我的任务双选中态", () => {
    const inChat = buildAppSidebarProps(makeInput({ boardOpen: false, activeId: "s1" }));
    expect(inChat.sessionData.activeId).toBe("s1");
    expect(inChat.workspaceNav?.boardActive).toBe(false);

    const inBoard = buildAppSidebarProps(makeInput({ boardOpen: true, activeId: "s1" }));
    expect(inBoard.sessionData.activeId).toBeUndefined();
    expect(inBoard.workspaceNav?.boardActive).toBe(true);
  });

  it("A-P1-2: 轻量聚合待审批任务数与待授权插件告警数到侧栏工作台徽标", () => {
    const props = buildAppSidebarProps(
      makeInput({
        sessionNeedsYou: (id) => (id === "s1" || id === "s3" ? "approval" : id === "s2" ? "answer" : null),
        pluginsAlertCount: 2,
      }),
    );
    // 已归档会话 s3 不计入，仅非归档待审批会话 s1 计入 1
    expect(props.workspaceNav?.tasksBadgeCount).toBe(1);
    expect(props.workspaceNav?.pluginsBadgeCount).toBe(2);

    const demoProps = buildAppSidebarProps(
      makeInput({
        demo: true,
        sessionNeedsYou: () => "approval",
        pluginsAlertCount: 5,
      }),
    );
    expect(demoProps.workspaceNav?.tasksBadgeCount).toBe(0);
    expect(demoProps.workspaceNav?.pluginsBadgeCount).toBe(0);
  });

  it("透传更新日志版本号、未读标记与打开回调（触发时先收起移动端抽屉）", () => {
    const setMobileNavOpen = vi.fn();
    const setChangelogOpen = vi.fn();
    const refreshIfStale = vi.fn();
    const base = makeInput();
    const props = buildAppSidebarProps({
      ...base,
      changelog: { latestVersion: "1.0.0.2", hasUnread: true, refreshIfStale },
      overlays: { ...base.overlays, setMobileNavOpen, setChangelogOpen },
    });
    expect(props.account.changelogVersion).toBe("1.0.0.2");
    expect(props.account.changelogHasUnread).toBe(true);
    props.account.onCheckChangelog?.();
    expect(refreshIfStale).toHaveBeenCalledOnce();
    expect(setChangelogOpen).not.toHaveBeenCalled();
    props.account.onOpenChangelog?.();
    expect(setMobileNavOpen).toHaveBeenCalledWith(false);
    expect(setChangelogOpen).toHaveBeenCalledWith(true);
  });

  it("OCV5-1176: 非 demo 已登录态下所有用户（无组织 / member / admin / owner）均可打开 /org 工作台，且 orgOpen 时清空侧栏会话选中态", () => {
    const openOrg = vi.fn();
    const setMobileNavOpen = vi.fn();

    // 尚无组织用户
    const noOrgProps = buildAppSidebarProps(
      makeInput({
        user: { id: "u1", displayName: "无组织用户", roles: ["user"], org: null },
        overlays: { ...makeInput().overlays, setMobileNavOpen },
        navActions: { ...makeInput().navActions, openOrg },
      }),
    );
    expect(noOrgProps.account.onOpenOrg).toBeTypeOf("function");
    noOrgProps.account.onOpenOrg?.();
    expect(setMobileNavOpen).toHaveBeenCalledWith(false);
    expect(openOrg).toHaveBeenCalledTimes(1);

    // member 普通成员
    const memberProps = buildAppSidebarProps(
      makeInput({
        user: {
          id: "u1",
          displayName: "普通成员",
          roles: ["user"],
          org: { id: "o1", name: "Acme", role: "member", status: "active", billing_enabled: true },
        },
        orgOpen: true,
        activeId: "s1",
      }),
    );
    expect(memberProps.account.onOpenOrg).toBeTypeOf("function");
    expect(memberProps.sessionData.activeId).toBeUndefined();

    // demo 态不暴露组织入口
    const demoProps = buildAppSidebarProps(makeInput({ demo: true }));
    expect(demoProps.account.onOpenOrg).toBeUndefined();
  });

  it("P1 UX-1 & P0 Feature-5: 透传 initialListStatus / onRetryInitialList，并按运行时 serverFeatures 门控 taskboard / sites / connectors / org", () => {
    const retryInitialList = vi.fn();
    const base = makeInput();
    const gated = buildAppSidebarProps({
      ...base,
      boardOpen: true,
      sitesOpen: true,
      pluginsSkillsOpen: true,
      pluginsSkillsTab: "plugins",
      orgOpen: true,
      pluginsAlertCount: 3,
      sessionNeedsYou: () => "approval",
      serverFeatures: {
        taskboard: false,
        sites: false,
        connectors: false,
        org: false,
      },
      sessionList: {
        ...base.sessionList,
        initialListStatus: "error",
        retryInitialList,
      },
    });

    expect(gated.sessionData.initialListStatus).toBe("error");
    expect(gated.sessionActions.onRetryInitialList).toBe(retryInitialList);
    expect(gated.workspaceNav?.onOpenBoard).toBeUndefined();
    expect(gated.workspaceNav?.boardActive).toBe(false);
    expect(gated.workspaceNav?.tasksBadgeCount).toBe(0);
    expect(gated.workspaceNav?.onOpenSites).toBeUndefined();
    expect(gated.workspaceNav?.sitesActive).toBe(false);
    expect(gated.workspaceNav?.onOpenPlugins).toBeUndefined();
    expect(gated.workspaceNav?.isPluginsActive).toBe(false);
    expect(gated.workspaceNav?.pluginsBadgeCount).toBe(0);
    expect(gated.workspaceNav?.onOpenSkills).toBeTypeOf("function");
    expect(gated.account.onOpenOrg).toBeUndefined();
    // All gated secondary workspaces are treated as inactive so activeId remains highlighted in chat
    expect(gated.sessionData.activeId).toBe("s1");
  });

  it("OCV5-1520: studioAvailable 时将媒体工坊同时暴露到 workspaceNav（更多工具）与 account", () => {
    const off = buildAppSidebarProps(makeInput({ studioAvailable: false }));
    expect(off.workspaceNav?.onOpenStudio).toBeUndefined();
    expect(off.account.onOpenStudio).toBeUndefined();

    const on = buildAppSidebarProps(makeInput({ studioAvailable: true }));
    expect(on.workspaceNav?.onOpenStudio).toBeTypeOf("function");
    expect(on.account.onOpenStudio).toBeTypeOf("function");

    const demoOn = buildAppSidebarProps(makeInput({ demo: true, studioAvailable: true }));
    expect(demoOn.workspaceNav?.onOpenStudio).toBeUndefined();
  });
});
