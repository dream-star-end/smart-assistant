import type { PaneRequest, PaneTab } from "../lib/chat/inspectorState";
import type { OrgSection } from "../components/org/orgShared";
import type { PendingDecisionBrowserHandoffOpenOpts } from "../components/sidebar/PendingDecisionsDock";
import type { InitialSessionListStatus, SidebarProps } from "../components/sidebar/sidebarTypes";
import type { ToolLike } from "../components/tool/format";
import type { useLiveTerminals } from "../lib/liveTerminals";
import { DEFAULT_MANAGE_TAB, type ManageTab } from "../lib/manageTabs";
import type { SettingsDestinationSection } from "../lib/productCapabilities";
import type { SessionNeedsYouKind } from "../lib/sessionStatus";
import {
  type RuntimeCapabilityFlags,
  isConnectorsFeatureEnabled,
  isOrgFeatureEnabled,
  isSitesFeatureEnabled,
  isTaskboardEnabled,
} from "../lib/taskboardFeature";
import type { ChatProject, InboxUnreadByCategory, Session, User } from "../lib/types";
import { type BoardViewParam, type PluginsSkillsRouteTab, preferredBoardView } from "./useAppRoute";
import type { UseChatSocket } from "./useChatSocket";
import type { useSessionList } from "./useSessionList";
import type { useSidebarWidth } from "./useSidebarWidth";
import type { Theme } from "./useTheme";

export type AppSidebarPropsInput = {
  demo: boolean;
  user: User | null;
  activeId: string | undefined;
  homeProject: ChatProject | undefined;
  sitesOpen: boolean;
  boardOpen: boolean;
  libraryOpen?: boolean;
  expertsOpen?: boolean;
  pluginsSkillsOpen?: boolean;
  pluginsSkillsTab?: PluginsSkillsRouteTab;
  automationsOpen?: boolean;
  memoryOpen?: boolean;
  orgOpen?: boolean;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  cycle: () => void;
  chat: UseChatSocket;
  inbox: { unreadCount: number; unreadByCategory?: InboxUnreadByCategory };
  /** 可选：待审批任务数（缺省时由 sessions + sessionNeedsYou 轻量推导）。 */
  pendingApprovalCount?: number;
  /** 可选：待授权/异常插件数（如由已加载专家依赖 needsAuthorization 轻量聚合）。 */
  pluginsAlertCount?: number;
  mediaTasksAvailable: boolean | null;
  studioAvailable: boolean;
  openChatApps?: () => void;
  /** 可选：GET /api/features 运行时能力开关（缺省读取动态快照 / 编译期默认值）。 */
  serverFeatures?: RuntimeCapabilityFlags | null;
  changelog?: { latestVersion?: string | null; hasUnread?: boolean; refreshIfStale?: () => void };
  liveTerminal: ReturnType<typeof useLiveTerminals>["liveTerminal"];
  sessionNeedsYou: (id: string) => SessionNeedsYouKind | null;
  unreadSessions: { unreadIds: Set<string>; markRead: (id: string) => void };
  swarmSessionIds: ReadonlySet<string>;
  sidebarWidth: ReturnType<typeof useSidebarWidth>;
  overlays: {
    setMobileNavOpen: React.Dispatch<React.SetStateAction<boolean>>;
    setInboxOpen: React.Dispatch<React.SetStateAction<boolean>>;
    setMediaTasksOpen: React.Dispatch<React.SetStateAction<boolean>>;
    setChangelogOpen?: React.Dispatch<React.SetStateAction<boolean>>;
    setPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  };
  projectOverlays: {
    setCreateProjectFrom: React.Dispatch<React.SetStateAction<{ sessionId?: string; title?: string } | null>>;
    setProjectArchiveOpen: React.Dispatch<React.SetStateAction<boolean>>;
    setProjectSettings: React.Dispatch<React.SetStateAction<ChatProject | null>>;
    setUngroupedAssetsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  };
  navActions: {
    openSettings: (
      section?: SettingsDestinationSection,
      options?: { mobileLanding?: "home" | "detail" },
    ) => void;
    openManage: (tab: ManageTab) => void;
    openTutorial: () => void;
    openOrg: (section?: OrgSection) => void;
  };
  sessionList: Pick<
    ReturnType<typeof useSessionList>,
    | "sessions"
    | "hasMoreSessions"
    | "loadingMoreSessions"
    | "loadMoreError"
    | "loadingArchived"
    | "renameSessionPrompt"
    | "deleteSessionConfirm"
    | "togglePinSession"
    | "moveSessionToProject"
    | "toggleArchiveSession"
    | "batchUpdateSessions"
    | "loadMoreSessions"
    | "loadArchivedSessions"
    | "searchSessionMessages"
  > & {
    initialListStatus?: InitialSessionListStatus;
    retryInitialList?: () => void;
  };
  chatProjects: {
    projects: ChatProject[];
    collapsedIds: Set<string>;
    toggleCollapsed: (projectId: string) => void;
    renameProjectPrompt: (project: ChatProject) => void;
    deleteProjectConfirm: (project: ChatProject) => void;
    setProjectPinned: (project: ChatProject, pinned: boolean) => Promise<void>;
    setProjectArchived: (project: ChatProject, archived: boolean) => Promise<void>;
    reorderProjects: (orderedIds: string[]) => void;
  };
  openProject: (projectId: string) => void;
  setDraftProject: (projectId: string | null) => void;
  setBoardOpen: (open: boolean) => void;
  setBoardTicketId: React.Dispatch<React.SetStateAction<string | null>>;
  setBoardView: React.Dispatch<React.SetStateAction<BoardViewParam>>;
  openSites: (slug?: string | null) => void;
  openLibrary?: () => void;
  openExperts?: () => void;
  openPluginsSkills?: (tab?: PluginsSkillsRouteTab) => void;
  selectSession: (id: string) => void;
  handleNew: () => void;
  newSessionInProject: (projectId: string) => void;
  logout: () => void;
  openPane: (
    tab?: PaneTab,
    message?: ToolLike | null,
    liveBrowser?: PaneRequest["liveBrowser"],
    targetSessionId?: string | null,
  ) => void;
};

function buildSidebarLiveBrowserOpener(input: AppSidebarPropsInput) {
  if (input.demo) return undefined;
  return (opts?: PendingDecisionBrowserHandoffOpenOpts) => {
    input.overlays.setMobileNavOpen(false);
    const targetSid =
      opts?.sessionId && input.sessionList.sessions.some((s) => s.id === opts.sessionId)
        ? opts.sessionId
        : undefined;
    if (targetSid) input.selectSession(targetSid);
    input.openPane(
      "browser",
      null,
      {
        takeover: true,
        expand: true,
        ...(opts?.url ? { url: opts.url } : {}),
        ...(opts?.handoffId ? { handoffId: opts.handoffId } : {}),
        ...(opts?.continuePrompt ? { continuePrompt: opts.continuePrompt } : {}),
        ...(opts?.resumeWhen ? { resumeWhen: opts.resumeWhen } : {}),
      },
      targetSid,
    );
  };
}

function buildSidebarBoardOpener(input: AppSidebarPropsInput) {
  if (input.demo || !isTaskboardEnabled(input.serverFeatures)) return undefined;
  return (ticketRef?: string) => {
    input.overlays.setMobileNavOpen(false);
    const ref = typeof ticketRef === "string" ? ticketRef.trim() : "";
    if (ref) {
      input.setBoardTicketId(ref);
      input.setBoardView((cur) =>
        cur === "cost" || cur === "weekly" || cur === "scheduled" || cur === "events"
          ? preferredBoardView()
          : cur,
      );
    }
    input.setBoardOpen(true);
  };
}

function buildSidebarWorkspaceNav(
  input: AppSidebarPropsInput,
  closeMobileThen: (fn?: () => void) => (() => void) | undefined,
): SidebarProps["workspaceNav"] {
  const { demo, pluginsSkillsOpen, pluginsSkillsTab, navActions, overlays } = input;
  const taskboardEnabled = isTaskboardEnabled(input.serverFeatures);
  const sitesEnabled = isSitesFeatureEnabled(input.serverFeatures);
  const connectorsEnabled = isConnectorsFeatureEnabled(input.serverFeatures);
  const derivedPendingApprovalCount = demo
    ? 0
    : (input.pendingApprovalCount ??
      input.sessionList.sessions.reduce(
        (count, s) => (!s.archived && input.sessionNeedsYou(s.id) === "approval" ? count + 1 : count),
        0,
      ));
  return {
    onOpenManage: demo ? undefined : closeMobileThen(() => navActions.openManage(DEFAULT_MANAGE_TAB)),
    onOpenExperts: demo || !input.openExperts ? undefined : closeMobileThen(input.openExperts),
    isExpertsActive: Boolean(input.expertsOpen),
    onOpenSkills: demo
      ? undefined
      : closeMobileThen(() =>
          input.openPluginsSkills ? input.openPluginsSkills("skills") : navActions.openManage("skills"),
        ),
    isSkillsActive: Boolean(pluginsSkillsOpen && pluginsSkillsTab === "skills"),
    onOpenPlugins:
      demo || !connectorsEnabled
        ? undefined
        : closeMobileThen(() =>
            input.openPluginsSkills
              ? input.openPluginsSkills("plugins")
              : navActions.openManage("connectors"),
          ),
    isPluginsActive: connectorsEnabled && Boolean(pluginsSkillsOpen && pluginsSkillsTab !== "skills"),
    isPluginsSkillsActive: Boolean(
      pluginsSkillsOpen && (pluginsSkillsTab === "skills" || connectorsEnabled),
    ),
    onOpenLibrary: demo || !input.openLibrary ? undefined : closeMobileThen(input.openLibrary),
    isLibraryActive: Boolean(input.libraryOpen),
    onOpenBoard: buildSidebarBoardOpener(input),
    boardActive: taskboardEnabled && input.boardOpen,
    tasksBadgeCount: taskboardEnabled ? derivedPendingApprovalCount : 0,
    pluginsBadgeCount: demo || !connectorsEnabled ? 0 : (input.pluginsAlertCount ?? 0),
    onOpenSites:
      demo || !sitesEnabled ? undefined : closeMobileThen(() => input.openSites(null)),
    sitesActive: sitesEnabled && input.sitesOpen,
    onOpenPalette: closeMobileThen(() => overlays.setPaletteOpen(true)),
  };
}

function buildSidebarAccountProps(
  input: AppSidebarPropsInput,
  closeMobileThen: (fn?: () => void) => (() => void) | undefined,
): SidebarProps["account"] {
  const { demo, user, navActions, overlays, inbox, changelog } = input;
  const orgEnabled = isOrgFeatureEnabled(input.serverFeatures);
  return {
    user,
    credits: user?.credits ?? null,
    theme: input.theme,
    onSetTheme: input.setTheme,
    onCycleTheme: input.cycle,
    showAdmin: !demo && user?.role === "admin",
    unreadCount: inbox.unreadCount,
    inboxUnreadByCategory: inbox.unreadByCategory,
    onOpenInbox: demo ? undefined : closeMobileThen(() => overlays.setInboxOpen(true)),
    onLogout: demo ? undefined : closeMobileThen(input.logout),
    onOpenAccount: demo ? undefined : closeMobileThen(() => navActions.openSettings("account")),
    onOpenPreferences: demo
      ? undefined
      : closeMobileThen(() => navActions.openSettings("preferences", { mobileLanding: "home" })),
    onOpenFeedback: demo ? undefined : closeMobileThen(() => navActions.openSettings("feedback")),
    onOpenTutorial: demo ? undefined : closeMobileThen(() => navActions.openTutorial()),
    onOpenOrg:
      demo || !user || !orgEnabled ? undefined : closeMobileThen(() => navActions.openOrg()),
    onOpenMediaTasks:
      demo || input.mediaTasksAvailable === false
        ? undefined
        : closeMobileThen(() => overlays.setMediaTasksOpen(true)),
    onOpenChatApps: !demo && user && input.openChatApps ? closeMobileThen(input.openChatApps) : undefined,
    onOpenStudio:
      !demo && input.studioAvailable
        ? closeMobileThen(() => window.location.assign("/studio"))
        : undefined,
    onOpenChangelog: overlays.setChangelogOpen
      ? closeMobileThen(() => overlays.setChangelogOpen?.(true))
      : undefined,
    changelogVersion: changelog?.latestVersion ?? null,
    changelogHasUnread: changelog?.hasUnread ?? false,
    onCheckChangelog: changelog?.refreshIfStale,
  };
}

function buildSidebarProjectActions(
  input: AppSidebarPropsInput,
): SidebarProps["projectActions"] {
  const { demo, chatProjects, projectOverlays, overlays } = input;
  return {
    onToggleProjectCollapsed: chatProjects.toggleCollapsed,
    onCreateProject: () => projectOverlays.setCreateProjectFrom({}),
    onRenameProject: chatProjects.renameProjectPrompt,
    onDeleteProject: chatProjects.deleteProjectConfirm,
    onNewInProject: (projectId) => {
      input.setBoardOpen(false);
      input.newSessionInProject(projectId);
      overlays.setMobileNavOpen(false);
    },
    onToggleProjectPin: demo ? undefined : (p) => void chatProjects.setProjectPinned(p, !p.pinnedAt),
    onArchiveProject: demo ? undefined : (p) => void chatProjects.setProjectArchived(p, true),
    onOpenProjectArchive: demo ? undefined : () => projectOverlays.setProjectArchiveOpen(true),
    onOpenProjectSettings: (p) => {
      projectOverlays.setUngroupedAssetsOpen(false);
      projectOverlays.setProjectSettings(p);
    },
    onOpenProject: (projectId) => {
      input.openProject(projectId);
      overlays.setMobileNavOpen(false);
    },
    onOpenProjectAssets: () => {
      projectOverlays.setProjectSettings(null);
      projectOverlays.setUngroupedAssetsOpen(true);
    },
    onReorderProjects: chatProjects.reorderProjects,
  };
}

export function buildAppSidebarProps(input: AppSidebarPropsInput): SidebarProps {
  const { demo, homeProject, overlays, projectOverlays, sessionList, chatProjects, unreadSessions } = input;
  const closeMobileThen = (fn?: () => void) =>
    fn
      ? () => {
          overlays.setMobileNavOpen(false);
          fn();
        }
      : undefined;
  const taskboardEnabled = isTaskboardEnabled(input.serverFeatures);
  const sitesEnabled = isSitesFeatureEnabled(input.serverFeatures);
  const connectorsEnabled = isConnectorsFeatureEnabled(input.serverFeatures);
  const orgEnabled = isOrgFeatureEnabled(input.serverFeatures);
  const inNonChatWorkspace = Boolean(
    homeProject ||
      (taskboardEnabled && input.boardOpen) ||
      (sitesEnabled && input.sitesOpen) ||
      input.libraryOpen ||
      input.expertsOpen ||
      (input.pluginsSkillsOpen && (input.pluginsSkillsTab === "skills" || connectorsEnabled)) ||
      input.automationsOpen ||
      input.memoryOpen ||
      (orgEnabled && input.orgOpen),
  );
  return {
    sessionData: {
      sessions: sessionList.sessions,
      activeId: inNonChatWorkspace ? undefined : input.activeId,
      initialListStatus: sessionList.initialListStatus,
      hasMore: sessionList.hasMoreSessions,
      loadingMore: sessionList.loadingMoreSessions,
      loadMoreError: sessionList.loadMoreError,
      loadingArchived: sessionList.loadingArchived,
    },
    sessionActions: {
      onSelect: (id) => {
        input.setDraftProject(null);
        input.setBoardOpen(false);
        input.selectSession(id);
        overlays.setMobileNavOpen(false);
      },
      onNew: () => {
        input.setBoardOpen(false);
        input.handleNew();
        overlays.setMobileNavOpen(false);
      },
      onRename: sessionList.renameSessionPrompt,
      onDelete: sessionList.deleteSessionConfirm,
      onTogglePin: sessionList.togglePinSession,
      onMoveToProject: sessionList.moveSessionToProject,
      onCreateProjectFromSession: (sess: Session) =>
        projectOverlays.setCreateProjectFrom({ sessionId: sess.id, title: sess.title }),
      onArchive: sessionList.toggleArchiveSession,
      onBatch: sessionList.batchUpdateSessions,
      onLoadMore: sessionList.loadMoreSessions,
      onLoadArchived: sessionList.loadArchivedSessions,
      onRetryInitialList: sessionList.retryInitialList,
      onSearchMessages: sessionList.searchSessionMessages,
      onMarkRead: unreadSessions.markRead,
    },
    liveStatus: {
      isSending: (id) => !demo && input.chat.isSending(id),
      liveTerminal: input.liveTerminal,
      sessionNeedsYou: input.sessionNeedsYou,
      socketVersion: input.chat.metaVersion ?? input.chat.version,
      unreadIds: unreadSessions.unreadIds,
      swarmSessionIds: input.swarmSessionIds,
      onOpenLiveBrowser: buildSidebarLiveBrowserOpener(input),
    },
    projectData: {
      projects: chatProjects.projects,
      collapsedProjectIds: chatProjects.collapsedIds,
      activeProjectId: homeProject ? homeProject.id : null,
    },
    projectActions: buildSidebarProjectActions(input),
    workspaceNav: buildSidebarWorkspaceNav(input, closeMobileThen),
    account: buildSidebarAccountProps(input, closeMobileThen),
    layout: {
      width: input.sidebarWidth.width,
      onResizeStart: input.sidebarWidth.onResizeStart,
      onResizeKeyDown: input.sidebarWidth.onResizeKeyDown,
      resizing: input.sidebarWidth.resizing,
    },
  };
}
