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
    sessions: [makeSession("s1"), makeSession("s2"), makeSession("s3", { archived: true })],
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
    projects: [],
    collapsedProjectIds: new Set(),
    models: [],
    theme: "light",
    setTheme: vi.fn(),
    cycle: vi.fn(),
    chat: {
      isSending: () => false,
      version: 1,
      metaVersion: 1,
    } as unknown as AppSidebarPropsInput["chat"],
    inboxUnreadCount: 0,
    mediaTasksAvailable: false,
    studioAvailable: false,
    changelogVersion: "1.0.0.1",
    changelogHasUnread: false,
    liveTerminal: () => undefined,
    sessionNeedsYou: () => null,
    unreadIds: new Set(),
    swarmSessionIds: new Set(),
    onMarkRead: vi.fn(),
    sidebarWidth: {
      width: 268,
      resizing: false,
      onResizeStart: vi.fn(),
      onResizeKeyDown: vi.fn(),
    } as unknown as AppSidebarPropsInput["sidebarWidth"],
    hasMoreSessions: false,
    loadingMoreSessions: false,
    loadMoreError: false,
    loadingArchived: false,
    setMobileNavOpen: vi.fn(),
    openProject: vi.fn(),
    setDraftProject: vi.fn(),
    setBoardOpen: vi.fn(),
    setBoardTicketId: vi.fn(),
    setBoardView: vi.fn(),
    openSites: vi.fn(),
    openLibrary: vi.fn(),
    openExperts: vi.fn(),
    openPluginsSkills: vi.fn(),
    openAutomations: vi.fn(),
    openMemory: vi.fn(),
    selectSession: vi.fn(),
    handleNew: vi.fn(),
    newSessionInProject: vi.fn(),
    openSettings: vi.fn(),
    setInboxOpen: vi.fn(),
    logout: vi.fn(),
    openManage: vi.fn(),
    openTutorial: vi.fn(),
    setMediaTasksOpen: vi.fn(),
    setChangelogOpen: vi.fn(),
    openOrg: vi.fn(),
    setCreateProjectFrom: vi.fn(),
    setProjectArchiveOpen: vi.fn(),
    setProjectSettings: vi.fn(),
    setUngroupedAssetsOpen: vi.fn(),
    setPaletteOpen: vi.fn(),
    renameSessionPrompt: vi.fn(),
    deleteSessionConfirm: vi.fn(),
    togglePinSession: vi.fn(),
    moveSessionToProject: vi.fn(),
    toggleProjectCollapsed: vi.fn(),
    renameProjectPrompt: vi.fn(),
    deleteProjectConfirm: vi.fn(),
    setProjectPinned: vi.fn(async () => {}),
    setProjectArchived: vi.fn(async () => {}),
    reorderProjects: vi.fn(),
    toggleArchiveSession: vi.fn(),
    batchUpdateSessions: vi.fn(async () => {}),
    loadMoreSessions: vi.fn(),
    loadArchivedSessions: vi.fn(),
    searchSessionMessages: vi.fn(async () => []),
    openPane: vi.fn(),
    ...overrides,
  };
}

describe("buildAppSidebarProps（A-P1-2 / A-P1-3）", () => {
  it("A-P1-3: /board 激活时清空 activeId，消除侧栏会话与我的任务双选中态", () => {
    const inChat = buildAppSidebarProps(makeInput({ boardOpen: false, activeId: "s1" }));
    expect(inChat.activeId).toBe("s1");
    expect(inChat.boardActive).toBe(false);

    const inBoard = buildAppSidebarProps(makeInput({ boardOpen: true, activeId: "s1" }));
    expect(inBoard.activeId).toBeUndefined();
    expect(inBoard.boardActive).toBe(true);
  });

  it("A-P1-2: 轻量聚合待审批任务数与待授权插件告警数到侧栏工作台徽标", () => {
    const props = buildAppSidebarProps(
      makeInput({
        sessionNeedsYou: (id) => (id === "s1" || id === "s3" ? "approval" : id === "s2" ? "answer" : null),
        pluginsAlertCount: 2,
      }),
    );
    // 已归档会话 s3 不计入，仅非归档待审批会话 s1 计入 1
    expect(props.tasksBadgeCount).toBe(1);
    expect(props.pluginsBadgeCount).toBe(2);

    const demoProps = buildAppSidebarProps(
      makeInput({
        demo: true,
        sessionNeedsYou: () => "approval",
        pluginsAlertCount: 5,
      }),
    );
    expect(demoProps.tasksBadgeCount).toBe(0);
    expect(demoProps.pluginsBadgeCount).toBe(0);
  });

  it("透传更新日志版本号、未读标记与打开回调（触发时先收起移动端抽屉）", () => {
    const setMobileNavOpen = vi.fn();
    const setChangelogOpen = vi.fn();
    const props = buildAppSidebarProps(
      makeInput({
        changelogVersion: "1.0.0.2",
        changelogHasUnread: true,
        setMobileNavOpen,
        setChangelogOpen,
      }),
    );
    expect(props.changelogVersion).toBe("1.0.0.2");
    expect(props.changelogHasUnread).toBe(true);
    props.onOpenChangelog?.();
    expect(setMobileNavOpen).toHaveBeenCalledWith(false);
    expect(setChangelogOpen).toHaveBeenCalledWith(true);
  });
});
