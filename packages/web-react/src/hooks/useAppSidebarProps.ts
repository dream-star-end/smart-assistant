import type { PaneRequest, PaneTab } from "../components/chat/inspectorState";
import type { MarketplaceTab } from "../components/MarketplaceCenter";
import type { PendingDecisionBrowserHandoffOpenOpts } from "../components/sidebar/PendingDecisionsDock";
import type { ToolLike } from "../components/tool/format";
import { DEFAULT_MANAGE_TAB, type ManageTab } from "../lib/manageTabs";
import type { SettingsDestinationSection } from "../lib/productCapabilities";
import type { SessionNeedsYouKind } from "../lib/sessionStatus";
import { TASKBOARD_ENABLED } from "../lib/taskboardFeature";
import type { ChatProject, InboxUnreadByCategory, PublicModel, Session, User } from "../lib/types";
import { type BoardViewParam, type PluginsSkillsRouteTab, preferredBoardView } from "./useAppRoute";
import type { UseChatSocket } from "./useChatSocket";
import type { useLiveTerminals } from "../lib/liveTerminals";
import type { useSessionList } from "./useSessionList";
import type { useSidebarWidth } from "./useSidebarWidth";
import type { Theme } from "./useTheme";

export type AppSidebarPropsInput = {
  demo: boolean;
  user: User | null;
  sessions: Session[];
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
  marketOpen?: boolean;
  projects: ChatProject[];
  collapsedProjectIds: Set<string>;
  models: PublicModel[];
  theme: Theme;
  setTheme: (theme: Theme) => void;
  cycle: () => void;
  chat: UseChatSocket;
  inboxUnreadCount: number;
  inboxUnreadByCategory?: InboxUnreadByCategory;
  /** 可选：待审批任务数（缺省时由 sessions + sessionNeedsYou 轻量推导）。 */
  pendingApprovalCount?: number;
  /** 可选：待授权/异常插件数（如由已加载专家依赖 needsAuthorization 轻量聚合）。 */
  pluginsAlertCount?: number;
  mediaTasksAvailable: boolean | null;
  studioAvailable: boolean;
  chatGptProxyEnabled: boolean;
  liveTerminal: ReturnType<typeof useLiveTerminals>["liveTerminal"];
  sessionNeedsYou: (id: string) => SessionNeedsYouKind | null;
  unreadIds: Set<string>;
  swarmSessionIds: ReadonlySet<string>;
  onMarkRead: (id: string) => void;
  sidebarWidth: ReturnType<typeof useSidebarWidth>;
  hasMoreSessions: boolean;
  loadingMoreSessions: boolean;
  loadMoreError: boolean;
  loadingArchived: boolean;
  setMobileNavOpen: React.Dispatch<React.SetStateAction<boolean>>;
  openProject: (projectId: string) => void;
  setDraftProject: (projectId: string | null) => void;
  setBoardOpen: (open: boolean) => void;
  setBoardTicketId: React.Dispatch<React.SetStateAction<string | null>>;
  setBoardView: React.Dispatch<React.SetStateAction<BoardViewParam>>;
  openSites: (slug?: string | null) => void;
  openLibrary?: () => void;
  openExperts?: () => void;
  openPluginsSkills?: (tab?: PluginsSkillsRouteTab) => void;
  openAutomations?: () => void;
  openMemory?: () => void;
  selectSession: (id: string) => void;
  handleNew: () => void;
  newSessionInProject: (projectId: string) => void;
  openSettings: (
    section?: SettingsDestinationSection,
    options?: { mobileLanding?: "home" | "detail" },
  ) => void;
  setInboxOpen: React.Dispatch<React.SetStateAction<boolean>>;
  logout: () => void;
  openManage: (tab: ManageTab) => void;
  openMarketplace: (tab: MarketplaceTab) => void;
  openTutorial: () => void;
  setMediaTasksOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setChatGptProxyOpen: React.Dispatch<React.SetStateAction<boolean>>;
  openOrg: () => void;
  setCreateProjectFrom: React.Dispatch<React.SetStateAction<{ sessionId?: string; title?: string } | null>>;
  setProjectArchiveOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setProjectSettings: React.Dispatch<React.SetStateAction<ChatProject | null>>;
  setUngroupedAssetsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  renameSessionPrompt: (sess: Session) => void;
  deleteSessionConfirm: (sess: Session) => void;
  togglePinSession: (sess: Session) => void;
  moveSessionToProject: (sess: Session, projectId: string | null) => void;
  toggleProjectCollapsed: (projectId: string) => void;
  renameProjectPrompt: (project: ChatProject) => void;
  deleteProjectConfirm: (project: ChatProject) => void;
  setProjectPinned: (project: ChatProject, pinned: boolean) => Promise<void>;
  setProjectArchived: (project: ChatProject, archived: boolean) => Promise<void>;
  reorderProjects: (orderedIds: string[]) => void;
  toggleArchiveSession: (sess: Session) => void;
  batchUpdateSessions: ReturnType<typeof useSessionList>["batchUpdateSessions"];
  loadMoreSessions: () => void;
  loadArchivedSessions: () => void;
  searchSessionMessages: ReturnType<typeof useSessionList>["searchSessionMessages"];
  openPane: (
    tab?: PaneTab,
    message?: ToolLike | null,
    liveBrowser?: PaneRequest["liveBrowser"],
    targetSessionId?: string | null,
  ) => void;
};

function buildSidebarNavCallbacks(input: AppSidebarPropsInput) {
  const { demo, user, setMobileNavOpen } = input;
  const closeMobileThen = (fn?: () => void) =>
    fn
      ? () => {
          setMobileNavOpen(false);
          fn();
        }
      : undefined;
  const isOrgManager = Boolean(user?.org && (user.org.role === "owner" || user.org.role === "admin"));

  return {
    onOpenAccount: demo ? undefined : closeMobileThen(() => input.openSettings("account")),
    onOpenPreferences: demo
      ? undefined
      : closeMobileThen(() => input.openSettings("preferences", { mobileLanding: "home" })),
    onOpenFeedback: demo ? undefined : closeMobileThen(() => input.openSettings("feedback")),
    onOpenInbox: demo ? undefined : closeMobileThen(() => input.setInboxOpen(true)),
    onLogout: demo ? undefined : closeMobileThen(input.logout),
    onOpenManage: demo ? undefined : closeMobileThen(() => input.openManage(DEFAULT_MANAGE_TAB)),
    onOpenExperts: demo || !input.openExperts ? undefined : closeMobileThen(input.openExperts),
    onOpenSkills: demo
      ? undefined
      : closeMobileThen(() =>
          input.openPluginsSkills ? input.openPluginsSkills("skills") : input.openManage("skills"),
        ),
    onOpenPlugins: demo
      ? undefined
      : closeMobileThen(() =>
          input.openPluginsSkills
            ? input.openPluginsSkills("plugins")
            : input.openManage("connectors"),
        ),
    onOpenAutomation: demo
      ? undefined
      : closeMobileThen(() =>
          input.openAutomations ? input.openAutomations() : input.openManage("cron"),
        ),
    onOpenMemory: demo
      ? undefined
      : closeMobileThen(() =>
          input.openMemory ? input.openMemory() : input.openManage("memory"),
        ),
    onOpenLibrary: demo || !input.openLibrary ? undefined : closeMobileThen(input.openLibrary),
    onOpenMarketplace: demo ? undefined : closeMobileThen(() => input.openMarketplace("browse")),
    onOpenTutorial: demo ? undefined : closeMobileThen(() => input.openTutorial()),
    onOpenMediaTasks:
      demo || input.mediaTasksAvailable === false
        ? undefined
        : closeMobileThen(() => input.setMediaTasksOpen(true)),
    onOpenStudio:
      !demo && input.studioAvailable
        ? closeMobileThen(() => window.location.assign("/studio"))
        : undefined,
    onOpenChatGptProxy:
      !demo && input.chatGptProxyEnabled
        ? closeMobileThen(() => input.setChatGptProxyOpen(true))
        : undefined,
    onOpenOrg: demo || !isOrgManager ? undefined : closeMobileThen(() => input.openOrg()),
    onOpenSites: demo ? undefined : closeMobileThen(() => input.openSites(null)),
    onOpenPalette: closeMobileThen(() => input.setPaletteOpen(true)),
  };
}

function buildSidebarLiveBrowserOpener(input: AppSidebarPropsInput) {
  if (input.demo) return undefined;
  return (opts?: PendingDecisionBrowserHandoffOpenOpts) => {
    input.setMobileNavOpen(false);
    const targetSid =
      opts?.sessionId && input.sessions.some((s) => s.id === opts.sessionId)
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
  if (input.demo || !TASKBOARD_ENABLED) return undefined;
  return (ticketRef?: string) => {
    input.setMobileNavOpen(false);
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

export function buildAppSidebarProps(input: AppSidebarPropsInput) {
  const { demo, homeProject, boardOpen, sitesOpen, libraryOpen, expertsOpen, pluginsSkillsOpen, pluginsSkillsTab, automationsOpen, memoryOpen, marketOpen, setMobileNavOpen } = input;
  const nav = buildSidebarNavCallbacks(input);
  const derivedPendingApprovalCount = demo
    ? 0
    : (input.pendingApprovalCount ??
        input.sessions.reduce(
          (count, s) =>
            !s.archived && input.sessionNeedsYou(s.id) === "approval" ? count + 1 : count,
          0,
        ));
  const pluginsAlertCount = demo ? 0 : (input.pluginsAlertCount ?? 0);
  return {
    ...nav,
    sessions: input.sessions,
    activeId:
      homeProject || boardOpen || sitesOpen || libraryOpen || expertsOpen || pluginsSkillsOpen || automationsOpen || memoryOpen || marketOpen
        ? undefined
        : input.activeId,
    activeProjectId: homeProject ? homeProject.id : null,
    onOpenProject: (projectId: string) => {
      input.openProject(projectId);
      setMobileNavOpen(false);
    },
    onSelect: (id: string) => {
      input.setDraftProject(null);
      input.setBoardOpen(false);
      input.selectSession(id);
      setMobileNavOpen(false);
    },
    user: input.user,
    credits: input.user?.credits ?? null,
    unreadCount: input.inboxUnreadCount,
    inboxUnreadByCategory: input.inboxUnreadByCategory,
    onNew: () => {
      input.setBoardOpen(false);
      input.handleNew();
      setMobileNavOpen(false);
    },
    onNewInProject: (projectId: string) => {
      input.setBoardOpen(false);
      input.newSessionInProject(projectId);
      setMobileNavOpen(false);
    },
    onRename: input.renameSessionPrompt,
    onDelete: input.deleteSessionConfirm,
    onTogglePin: input.togglePinSession,
    onMoveToProject: input.moveSessionToProject,
    projects: input.projects,
    collapsedProjectIds: input.collapsedProjectIds,
    onToggleProjectCollapsed: input.toggleProjectCollapsed,
    onCreateProject: () => input.setCreateProjectFrom({}),
    onCreateProjectFromSession: (sess: Session) =>
      input.setCreateProjectFrom({ sessionId: sess.id, title: sess.title }),
    onRenameProject: input.renameProjectPrompt,
    onDeleteProject: input.deleteProjectConfirm,
    onToggleProjectPin: demo ? undefined : (p: ChatProject) => void input.setProjectPinned(p, !p.pinnedAt),
    onArchiveProject: demo ? undefined : (p: ChatProject) => void input.setProjectArchived(p, true),
    onOpenProjectArchive: demo ? undefined : () => input.setProjectArchiveOpen(true),
    isSending: (id: string) => !demo && input.chat.isSending(id),
    liveTerminal: input.liveTerminal,
    sessionNeedsYou: input.sessionNeedsYou,
    socketVersion: input.chat.metaVersion ?? input.chat.version,
    theme: input.theme,
    onSetTheme: input.setTheme,
    onCycleTheme: input.cycle,
    showAdmin: !demo && input.user?.role === "admin",
    onOpenBoard: buildSidebarBoardOpener(input),
    boardActive: TASKBOARD_ENABLED && input.boardOpen,
    tasksBadgeCount: TASKBOARD_ENABLED ? derivedPendingApprovalCount : 0,
    pluginsBadgeCount: pluginsAlertCount,
    sitesActive: sitesOpen,
    isLibraryActive: Boolean(libraryOpen),
    isExpertsActive: Boolean(expertsOpen),
    isSkillsActive: Boolean(pluginsSkillsOpen && pluginsSkillsTab === "skills"),
    isPluginsActive: Boolean(pluginsSkillsOpen && pluginsSkillsTab !== "skills"),
    isPluginsSkillsActive: Boolean(pluginsSkillsOpen),
    isAutomationsActive: Boolean(automationsOpen),
    isMemoryActive: Boolean(memoryOpen),
    isMarketActive: Boolean(marketOpen),
    unreadIds: input.unreadIds,
    swarmSessionIds: input.swarmSessionIds,
    onMarkRead: input.onMarkRead,
    onOpenProjectSettings: (p: ChatProject) => {
      input.setUngroupedAssetsOpen(false);
      input.setProjectSettings(p);
    },
    onOpenProjectAssets: () => {
      input.setProjectSettings(null);
      input.setUngroupedAssetsOpen(true);
    },
    onReorderProjects: input.reorderProjects,
    width: input.sidebarWidth.width,
    onResizeStart: input.sidebarWidth.onResizeStart,
    resizing: input.sidebarWidth.resizing,
    models: input.models,
    onArchive: input.toggleArchiveSession,
    onBatch: input.batchUpdateSessions,
    onLoadMore: input.loadMoreSessions,
    hasMore: input.hasMoreSessions,
    loadingMore: input.loadingMoreSessions,
    loadMoreError: input.loadMoreError,
    onResizeKeyDown: input.sidebarWidth.onResizeKeyDown,
    onLoadArchived: input.loadArchivedSessions,
    loadingArchived: input.loadingArchived,
    onSearchMessages: input.searchSessionMessages,
    onOpenLiveBrowser: buildSidebarLiveBrowserOpener(input),
  };
}
