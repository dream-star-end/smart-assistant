import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import type { Theme } from "../../hooks/useTheme";
import type { ManageTab } from "../../lib/manageTabs";
import type { SessionNeedsYouKind } from "../../lib/sessionStatus";
import type {
  ChatProject,
  InboxUnreadByCategory,
  Session,
  SessionBatchAction,
  SessionSearchHit,
  User,
} from "../../lib/types";
import type { PendingDecisionBrowserHandoffOpenOpts } from "./PendingDecisionsDock";
import type { SidebarViewMode } from "./flattenItems";

export type InitialSessionListStatus = "loading" | "ready" | "error";

export type SidebarSessionData = {
  sessions: Session[];
  activeId?: string;
  initialListStatus?: InitialSessionListStatus;
  hasMore?: boolean;
  loadingMore?: boolean;
  /** 上一次「加载更早会话」失败：底部显示「加载失败，点击重试」，不再静默停止（S-08）。 */
  loadMoreError?: boolean;
  loadingArchived?: boolean;
  searchProjectId?: string | null;
  virtualizeThreshold?: number;
};

export type SidebarSessionActions = {
  onSelect: (id: string) => void;
  onNew: () => void;
  onRename: (s: Session) => void;
  onDelete: (s: Session) => void;
  onTogglePin?: (s: Session) => void;
  onMoveToProject?: (s: Session, projectId: string | null) => void;
  /** 会话菜单「新建项目并移入…」:打开新建项目对话框,创建后该会话移进新项目。 */
  onCreateProjectFromSession?: (s: Session) => void;
  onArchive?: (s: Session) => void;
  onBatch?: (ids: string[], action: SessionBatchAction, projectId?: string | null) => void;
  onLoadMore?: () => void;
  onLoadArchived?: () => void;
  onRetryInitialList?: () => void;
  /** 第 4 参 `includeArchived` = 「已归档」是否展开：与标题本地过滤的范围保持一致（S-10）。 */
  onSearchMessages?: (
    q: string,
    signal: AbortSignal,
    projectId?: string | null,
    includeArchived?: boolean,
  ) => Promise<SessionSearchHit[]>;
  onMarkRead?: (id: string) => void;
};

export type SidebarLiveStatus = {
  isSending?: (id: string) => boolean;
  liveTerminal?: (
    id: string,
  ) => { lastOutcome?: string | null; lastErrorCode?: string | null } | undefined;
  sessionNeedsYou?: (id: string) => SessionNeedsYouKind | null | undefined;
  socketVersion?: number;
  unreadIds?: Set<string>;
  /** 可选：多代理/蜂群协作运行中的会话 id 集合（供顶部活态指挥区识别协作态）。 */
  swarmSessionIds?: ReadonlySet<string>;
  /** 可选：是否展示侧栏顶部活态指挥区；默认 false（运行态/未读态已在下方「最近 / 项目」列表行内联展示）。 */
  showLiveActivityStrip?: boolean;
  /** 可选：从待拍板聚合区一键直达实时浏览器接管视口。 */
  onOpenLiveBrowser?: (opts?: PendingDecisionBrowserHandoffOpenOpts) => void;
};

export type SidebarProjectData = {
  projects?: ChatProject[];
  collapsedProjectIds?: Set<string>;
  /** 主区正在显示主页的项目（行高亮）；不在项目主页时为 null。 */
  activeProjectId?: string | null;
  /** 可选：列表默认视图模式（"recent" 最近时间流 | "projects" 项目树），缺省优先读本地持久化、否则为 "recent"。 */
  defaultViewMode?: SidebarViewMode;
};

export type SidebarProjectActions = {
  onToggleProjectCollapsed?: (id: string) => void;
  onCreateProject?: () => void;
  onOpenFolderProject?: () => void;
  onRenameProject?: (p: ChatProject) => void;
  onDeleteProject?: (p: ChatProject) => void;
  /** 在指定项目下直接新建会话（真实项目组专用，default 未分类走顶部 onNew）。 */
  onNewInProject?: (projectId: string) => void;
  onToggleProjectPin?: (p: ChatProject) => void;
  onArchiveProject?: (p: ChatProject) => void;
  /** 「已归档 / 最近删除的项目」入口(项目标题行)。 */
  onOpenProjectArchive?: () => void;
  onOpenProjectSettings?: (p: ChatProject) => void;
  /** 打开项目主页（点项目名）。不传则项目行整行只负责展开/折叠（旧行为）。 */
  onOpenProject?: (projectId: string) => void;
  /** 打开某项目的资产面板；default 组传 null。 */
  onOpenProjectAssets?: (projectId: string | null) => void;
  /** 返回 Promise 时，reject 会回滚侧栏本地的乐观排序（S-03）。 */
  onReorderProjects?: (orderedIds: string[]) => void | Promise<void>;
};

export type SidebarWorkspaceNav = {
  onOpenManage?: (tab?: ManageTab) => void;
  onOpenExperts?: () => void;
  isExpertsActive?: boolean;
  onOpenSkills?: () => void;
  isSkillsActive?: boolean;
  onOpenPlugins?: () => void;
  isPluginsActive?: boolean;
  /** @deprecated OCV5-1040 已拆分为独立「技能」「插件」入口，保留可选 prop 兼容旧调用方。 */
  isPluginsSkillsActive?: boolean;
  onOpenLibrary?: () => void;
  isLibraryActive?: boolean;
  onOpenBoard?: (ticketRef?: string) => void;
  boardActive?: boolean;
  onOpenCluster?: () => void;
  isClusterActive?: boolean;
  onOpenAutomations?: () => void;
  isAutomationsActive?: boolean;
  tasksBadgeCount?: number;
  pluginsBadgeCount?: number;
  onOpenSites?: () => void;
  sitesActive?: boolean;
  onOpenStudio?: () => void;
  isStudioActive?: boolean;
  /** Ctrl/⌘K palette (projects, chats, files, actions). Omit to hide the hint button. */
  onOpenPalette?: () => void;
};

export type SidebarAccountProps = {
  user: User | null;
  credits?: string | null;
  theme?: Theme;
  /** 直接切换主题（供账号菜单内联三段控件使用）。 */
  onSetTheme?: (theme: Theme) => void;
  onCycleTheme?: () => void;
  showAdmin?: boolean;
  /** 站内信未读数（侧栏左下角全局铃铛按钮 6px 状态点 + aria-label/title 精确计数）。 */
  unreadCount?: number;
  /** 站内信按分类未读计数（可选；仅运维告警未读时铃铛点降为中性色调）。 */
  inboxUnreadByCategory?: InboxUnreadByCategory;
  /** 打开全局站内信抽屉。 */
  onOpenInbox?: () => void;
  onLogout?: () => void;
  onOpenAccount?: () => void;
  /** 点账号菜单「设置」直达偏好页；未传时回退 onOpenAccount。 */
  onOpenPreferences?: () => void;
  onOpenFeedback?: () => void;
  onOpenTutorial?: () => void;
  onOpenOrg?: () => void;
  onOpenMediaTasks?: () => void;
  /** OCV5-593: shown only when /api/studio/providers answers 200 for this account. */
  onOpenChatApps?: () => void;
  onOpenStudio?: () => void;
  /** 打开产品更新日志弹窗。 */
  onOpenChangelog?: () => void;
  /** 展开账号菜单时检查更新，不标为已读。 */
  onCheckChangelog?: () => void;
  /** 最新产品版本号（用于账号菜单等宽版本标签）。 */
  changelogVersion?: string | null;
  /** 是否存在未读更新日志。 */
  changelogHasUnread?: boolean;
};

export type SidebarLayoutProps = {
  /** 移动端抽屉实例标识：显式启用移动端默认折叠分组与独立持久化键。 */
  mobile?: boolean;
  onCollapse?: () => void;
  /**
   * 左上角折叠按钮的可访问名称。桌面默认「折叠侧栏」；App 在移动端抽屉里把同一按钮接成
   * 「关闭抽屉」时应传「关闭导航」，读屏用户听到的才与实际动作一致（S-06）。
   */
  collapseLabel?: string;
  width?: number;
  onResizeStart?: (e: ReactPointerEvent) => void;
  /** 拖宽把手的键盘处理（useSidebarWidth.onResizeKeyDown）；传入后把手可 Tab 聚焦（S-05）。 */
  onResizeKeyDown?: (e: ReactKeyboardEvent) => void;
  resizing?: boolean;
};

export type SidebarProps = {
  sessionData: SidebarSessionData;
  sessionActions: SidebarSessionActions;
  liveStatus?: SidebarLiveStatus;
  projectData?: SidebarProjectData;
  projectActions?: SidebarProjectActions;
  workspaceNav?: SidebarWorkspaceNav;
  account: SidebarAccountProps;
  layout?: SidebarLayoutProps;
};
