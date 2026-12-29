import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useKnownDesktopDevices } from "../hooks/useDesktopExecutionEnv";
import { useViewportClass } from "../hooks/useMdViewport";
import { SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from "../hooks/useSidebarWidth";
import { desktopDeviceName } from "../lib/sessionExecution";
import { isSidebarSessionRunning, resolveSidebarDot } from "../lib/sessionStatus";
import type { ChatProject, Session, SessionSearchHit } from "../lib/types";
import { cn } from "../lib/utils";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { SidebarAccountFooter } from "./sidebar/SidebarAccountFooter";
import { type SidebarRowActions, renderSidebarFlatItem } from "./sidebar/SidebarFlatItem";
import { SidebarSearchHeader } from "./sidebar/SidebarSearchHeader";
import { type SidebarEnvFilter, SidebarLoadMoreFooter, SidebarViewBar } from "./sidebar/SidebarViewBar";
import { VirtualList } from "./sidebar/VirtualList";
import {
  PROJECT_SESSION_LIMIT,
  SEARCH_DEBOUNCE_MS,
  SIDEBAR_DURATION_TICK_MS,
  VIRTUALIZE_THRESHOLD,
} from "./sidebar/constants";
import { type FlatItem, type SidebarViewMode, flattenSidebarItems } from "./sidebar/flattenItems";
import {
  compareByUpdatedDesc,
  compareSessionsRunningThenUpdated,
  partitionProjectsActiveFirst,
  sortSessionsRunningThenUpdated,
} from "./sidebar/runningOrder";
import "./sidebar/sidebarRedesign.css";
import {
  readArchivedExpanded,
  useCoarsePointer,
  useSidebarViewPersistence,
  writeArchivedExpanded,
} from "./sidebar/sidebarStorage";
import type { SidebarProps } from "./sidebar/sidebarTypes";
import { createRetryableLazy } from "./ui/retryableLazy";

export { preloadAccountMenu } from "./sidebar/SidebarAccountFooter";
export {
  SIDEBAR_MOBILE_NAV_SECTIONS_STORAGE_KEY,
  SIDEBAR_MOBILE_VIEW_MODE_STORAGE_KEY,
  SIDEBAR_NAV_SECTIONS_STORAGE_KEY,
  SIDEBAR_VIEW_MODE_STORAGE_KEY,
} from "./sidebar/sidebarStorage";
export type {
  InitialSessionListStatus,
  SidebarAccountProps,
  SidebarLayoutProps,
  SidebarLiveStatus,
  SidebarProjectActions,
  SidebarProjectData,
  SidebarProps,
  SidebarSessionActions,
  SidebarSessionData,
  SidebarWorkspaceNav,
} from "./sidebar/sidebarTypes";

const NO_SEARCH_HITS: SessionSearchHit[] = [];
const NO_UNREAD_DONE_IDS: ReadonlySet<string> = new Set();

/** 多选批量条只在进入多选后出现，懒加载，不进首屏（UI-1 用它抵掉本片首屏增量）。 */
const BatchBar = createRetryableLazy(() =>
  import("./sidebar/BatchBar").then((m) => ({ default: m.BatchBar })),
);
/** 活态指挥条（含统一「待拍板」聚合区）按需懒加载，不进首屏静态闭包。 */
const SidebarLiveActivityStrip = createRetryableLazy(() =>
  import("./sidebar/LiveActivityStrip").then((m) => ({ default: m.SidebarLiveActivityStrip })),
);

/** 空态提示行叠加「新建会话」CTA 后的行高(文字 + gap + 按钮 + 原 py-6 呼吸位)。 */
const EMPTY_HINT_CTA_HEIGHT = 108;
/** 零会话零项目的引导空态（图标 + 标题 + 两行说明 + 两个按钮，S-13）。 */
const EMPTY_ALL_HEIGHT = 200;

function computeOrderedProjects(
  projects: ChatProject[] | undefined,
  orderOverride: string[] | null,
): ChatProject[] {
  const live = (projects ?? []).filter((p) => !p.archivedAt);
  const list = [...live.filter((p) => p.pinnedAt), ...live.filter((p) => !p.pinnedAt)];
  if (!orderOverride) return list;
  const map = new Map(list.map((p) => [p.id, p]));
  const out: ChatProject[] = [];
  for (const id of orderOverride) {
    const p = map.get(id);
    if (p) out.push(p);
  }
  for (const p of list) {
    if (!orderOverride.includes(p.id)) out.push(p);
  }
  return out;
}

/** The visible rows use the live clock and selection. Only pass changes that
 * affect membership or order through to the full list. */
function useSidebarListInputs(
  viewMode: SidebarViewMode,
  searching: boolean,
  runningCount: number,
  activeId: string | undefined,
  projectActions: SidebarProps["projectActions"],
) {
  const [now, setNow] = useState(() => Date.now());
  const ticking = viewMode === "recent" || runningCount > 0;
  useEffect(() => {
    if (!ticking) return;
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    const t = window.setInterval(tick, SIDEBAR_DURATION_TICK_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [ticking]);

  const projectView = !searching && viewMode === "projects";
  return {
    now,
    projectView,
    recentDay: !searching && viewMode === "recent" ? new Date(now).setHours(0, 0, 0, 0) : undefined,
    projectActiveId: projectView ? activeId : undefined,
    projectLimit: projectView && projectActions?.onOpenProject ? PROJECT_SESSION_LIMIT : undefined,
  };
}

export const Sidebar = memo(function Sidebar({
  sessionData,
  sessionActions,
  liveStatus,
  projectData,
  projectActions,
  workspaceNav,
  account,
  layout,
}: SidebarProps) {
  const {
    sessions: incomingSessions,
    activeId,
    initialListStatus,
    hasMore,
    loadingMore,
    loadMoreError,
    loadingArchived,
    searchProjectId,
    virtualizeThreshold = VIRTUALIZE_THRESHOLD,
  } = sessionData;
  const projects = projectData?.projects;
  const collapsedProjectIds = projectData?.collapsedProjectIds;
  const activeProjectId = projectData?.activeProjectId ?? null;
  const defaultViewMode = projectData?.defaultViewMode ?? "recent";
  const isSending = liveStatus?.isSending;
  const liveTerminal = liveStatus?.liveTerminal;
  const sessionNeedsYou = liveStatus?.sessionNeedsYou;
  const socketVersion = liveStatus?.socketVersion;
  const unreadIds = liveStatus?.unreadIds;
  const swarmSessionIds = liveStatus?.swarmSessionIds;
  const showLiveActivityStrip = liveStatus?.showLiveActivityStrip ?? false;
  const collapseLabel = layout?.collapseLabel ?? "折叠侧栏";

  const [q, setQ] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const [archivedExpanded, setArchivedExpanded] = useState(() =>
    readArchivedExpanded(account.user?.id),
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [multiSelect, setMultiSelect] = useState(false);

  // 统一收口视口检测至 useViewportClass()（替代私设 useBelowMdViewport）。
  const viewportClass = useViewportClass();
  const isMobileNav = Boolean(layout?.mobile) || viewportClass === "compact";
  const {
    navSectionsCollapsed,
    viewMode,
    orderOverride,
    setOrderOverride,
    toggleNavSection,
    selectViewMode,
  } = useSidebarViewPersistence({ isMobileNav, defaultViewMode, activeProjectId, projects });

  // Match the compact hit boxes when computing the virtual list offsets,
  // including narrow windows with a mouse or trackpad.
  const noHover = useCoarsePointer();
  const coarse = noHover || viewportClass === "compact";
  const userId = account.user?.id;
  const { devices: knownDevices, loaded: devicesLoaded } = useKnownDesktopDevices();
  const ownedSessions = useMemo(
    () => (userId ? incomingSessions.filter((s) => s.ownerUserId === userId) : []),
    [incomingSessions, userId],
  );
  // 「全部 / 云端 / 本机」只对绑定过电脑或有本机对话的账号出现。
  const showEnvFilter = useMemo(
    () => knownDevices.length > 0 || ownedSessions.some((s) => s.executionDeviceId),
    [knownDevices.length, ownedSessions],
  );
  const [envFilter, setEnvFilter] = useState<SidebarEnvFilter>("all");
  const effectiveEnvFilter: SidebarEnvFilter = showEnvFilter ? envFilter : "all";
  const sessions = useMemo(
    () => effectiveEnvFilter === "all" ? ownedSessions
      : ownedSessions.filter((s) => Boolean(s.executionDeviceId) === (effectiveEnvFilter === "local")),
    [ownedSessions, effectiveEnvFilter],
  );
  const deviceById = useMemo(
    () => !devicesLoaded ? undefined : new Map(knownDevices.map((d) => [d.id, {
      name: desktopDeviceName(d),
      status: d.local_only ? "local_only" as const : d.online && d.routing_mode === "desktop" ? "online" as const : "offline" as const,
    }])),
    [knownDevices, devicesLoaded],
  );
  useEffect(() => {
    setArchivedExpanded(readArchivedExpanded(userId));
  }, [userId]);
  useEffect(() => {
    writeArchivedExpanded(userId, archivedExpanded);
  }, [userId, archivedExpanded]);

  const onLoadArchivedRef = useRef(sessionActions.onLoadArchived);
  onLoadArchivedRef.current = sessionActions.onLoadArchived;
  const archivedAutoLoadedRef = useRef(false);
  useEffect(() => {
    if (!archivedExpanded || archivedAutoLoadedRef.current) return;
    archivedAutoLoadedRef.current = true;
    onLoadArchivedRef.current?.();
  }, [archivedExpanded]);

  const searching = q.trim().length > 0;
  const showProjects = Array.isArray(projects) && Boolean(projectActions?.onCreateProject);
  const effectiveViewMode: SidebarViewMode = showProjects ? viewMode : "projects";
  const knownProjectIds = useMemo(
    () => new Set(showProjects ? (projects ?? []).map((p) => p.id) : []),
    [showProjects, projects],
  );
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects ?? []) {
      if (p.id && p.name) map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const runningIds = useMemo(() => {
    void socketVersion;
    const ids = new Set<string>();
    for (const s of sessions) {
      if (!s.archived && isSidebarSessionRunning(s, { isSending, liveTerminal })) ids.add(s.id);
    }
    return ids;
  }, [sessions, isSending, liveTerminal, socketVersion]);

  const { now, projectView, recentDay, projectActiveId, projectLimit } = useSidebarListInputs(
    effectiveViewMode, searching, runningIds.size, activeId, projectActions,
  );

  const orderedProjects = useMemo(
    () => computeOrderedProjects(projects, orderOverride),
    [projects, orderOverride],
  );
  const activeSessions = useMemo(() => sessions.filter((s) => !s.archived), [sessions]);
  const archivedSessions = useMemo(
    () => sessions.filter((s) => s.archived).sort(compareByUpdatedDesc),
    [sessions],
  );

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const pool = searching
      ? sessions.filter((s) => !s.archived || archivedExpanded)
      : activeSessions;
    if (!needle) return pool;
    return pool.filter(
      (s) =>
        (s.title || "新对话").toLowerCase().includes(needle) &&
        (searchProjectId === undefined || (s.projectId ?? null) === searchProjectId),
    );
  }, [activeSessions, sessions, q, searching, archivedExpanded, searchProjectId]);

  const pinned = useMemo(
    () =>
      searching
        ? []
        : sortSessionsRunningThenUpdated(
            filtered.filter((s) => s.pinned),
            runningIds,
          ),
    [filtered, searching, runningIds],
  );
  const pinnedIds = useMemo(() => new Set(pinned.map((s) => s.id)), [pinned]);

  const projectSessions = useMemo(() => {
    const map = new Map<string, Session[]>();
    if (!projectView) return map;
    for (const s of filtered) {
      if (pinnedIds.has(s.id) || !s.projectId || !knownProjectIds.has(s.projectId)) continue;
      const list = map.get(s.projectId) || [];
      list.push(s);
      map.set(s.projectId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => compareSessionsRunningThenUpdated(a, b, runningIds));
    }
    return map;
  }, [filtered, pinnedIds, projectView, runningIds, knownProjectIds]);

  const ungroupedGroups = useMemo(() => {
    if (searching) {
      const items = filtered.slice().sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return compareSessionsRunningThenUpdated(a, b, runningIds);
      });
      return items.length ? ([["搜索结果", items]] as [string, Session[]][]) : [];
    }
    // 最近视图在拍平时全局排序，无需再按项目或未分类各排一次。
    if (!projectView) return [];
    const list = sortSessionsRunningThenUpdated(
      filtered.filter(
        (s) => !pinnedIds.has(s.id) && (!s.projectId || !knownProjectIds.has(s.projectId)),
      ),
      runningIds,
    );
    return list.length ? ([["", list]] as [string, Session[]][]) : [];
  }, [filtered, pinnedIds, searching, projectView, runningIds, knownProjectIds]);

  // onSearchMessages 每次 App 重渲都是新函数:经 ref 读取,避免回合中反复重置防抖(#1240)。
  const searchMessagesRef = useRef(sessionActions.onSearchMessages);
  searchMessagesRef.current = sessionActions.onSearchMessages;
  const canSearchMessages = Boolean(sessionActions.onSearchMessages);
  const needle = q.trim();
  // 用本次查询的对象身份关联结果。换词或换范围当帧即移除旧命中，不等 effect 清理。
  const request = useMemo(
    () => needle && canSearchMessages ? { needle, userId, searchProjectId, archivedExpanded } : null,
    [needle, userId, searchProjectId, archivedExpanded, canSearchMessages],
  );
  const [reply, setReply] = useState<{
    request: NonNullable<typeof request>;
    hits: SessionSearchHit[];
    status: "empty" | "idle" | "error";
  } | null>(null);
  const current = reply?.request === request ? reply : null;
  const searchHits = current?.hits ?? NO_SEARCH_HITS;
  const searchRemote = current?.status ?? (request ? "loading" : "idle");
  useEffect(() => {
    const search = searchMessagesRef.current;
    if (!request || !search) {
      setReply(null);
      return;
    }
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      void search(request.needle, ac.signal, request.searchProjectId, request.archivedExpanded)
        .then((hits) => {
          if (ac.signal.aborted) return;
          setReply({ request, hits, status: hits.length === 0 ? "empty" : "idle" });
        })
        .catch((e: unknown) => {
          if (ac.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          setReply({ request, hits: NO_SEARCH_HITS, status: "error" });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [request]);

  const unreadDoneIds = useMemo(() => {
    void socketVersion;
    // 只有项目排序和折叠角标用到这份汇总；会话行直接读 liveStatus。
    if (!projectView) return NO_UNREAD_DONE_IDS;
    const ids = new Set<string>();
    for (const s of activeSessions) {
      if (runningIds.has(s.id)) continue;
      const unread = unreadIds !== undefined ? unreadIds.has(s.id) : Boolean(s.unread);
      if (!unread) continue;
      const terminal = liveTerminal?.(s.id) ?? s;
      if (terminal.lastOutcome === "interrupted") continue;
      const dot = resolveSidebarDot(
        {
          running: false,
          lastOutcome: terminal.lastOutcome,
          lastErrorCode: terminal.lastErrorCode,
          needsYou: sessionNeedsYou?.(s.id) ?? null,
        },
        true,
      );
      if (dot === "unread") ids.add(s.id);
    }
    return ids;
  }, [projectView, activeSessions, runningIds, unreadIds, liveTerminal, sessionNeedsYou, socketVersion]);

  const displayProjects = useMemo(
    () =>
      !projectView ? orderedProjects : partitionProjectsActiveFirst(orderedProjects, (id) => {
        const kids = projectSessions.get(id) ?? [];
        let score = 0;
        for (const s of kids) {
          if (runningIds.has(s.id)) return 2;
          if (unreadDoneIds.has(s.id)) score = 1;
        }
        return score;
      }),
    [projectView, orderedProjects, projectSessions, runningIds, unreadDoneIds],
  );

  const hasLiveCandidate = useMemo(() => {
    void socketVersion;
    if (!showLiveActivityStrip || searching || multiSelect) return false;
    for (const s of activeSessions) {
      if (sessionNeedsYou?.(s.id)) return true;
    }
    return false;
  }, [
    showLiveActivityStrip,
    searching,
    multiSelect,
    activeSessions,
    sessionNeedsYou,
    socketVersion,
  ]);

  const flatItems = useMemo(
    () =>
      flattenSidebarItems({
        searching,
        showProjects,
        pinned,
        projects: displayProjects,
        projectSessions,
        sessions: activeSessions,
        ungroupedGroups,
        collapsedProjectIds,
        archived: archivedSessions,
        archivedExpanded,
        archivedLoading: loadingArchived,
        searchHits,
        searchRemote,
        localEmpty: filtered.length === 0,
        isRunning: (s) => runningIds.has(s.id),
        isUnreadDone: (s) => unreadDoneIds.has(s.id),
        viewMode: effectiveViewMode,
        nowMs: recentDay,
        coarsePointer: coarse,
        projectLimit,
        activeId: projectActiveId,
        initialListStatus,
        projectsSectionCollapsed: navSectionsCollapsed.projects,
      }),
    [
      searching,
      showProjects,
      pinned,
      displayProjects,
      projectSessions,
      activeSessions,
      ungroupedGroups,
      collapsedProjectIds,
      archivedSessions,
      archivedExpanded,
      loadingArchived,
      searchHits,
      searchRemote,
      filtered.length,
      runningIds,
      unreadDoneIds,
      effectiveViewMode,
      recentDay,
      coarse,
      projectLimit,
      projectActiveId,
      initialListStatus,
      navSectionsCollapsed.projects,
    ],
  );

  const listItems = useMemo(
    () =>
      flatItems.map((it) => {
        if (it.kind !== "hint") return it;
        if (it.variant === "empty-list" || it.variant === "initial-error") {
          return { ...it, height: EMPTY_HINT_CTA_HEIGHT };
        }
        if (it.variant === "empty-all") return { ...it, height: EMPTY_ALL_HEIGHT };
        return it;
      }),
    [flatItems],
  );

  const emitReorder = (ids: string[]) => {
    setOrderOverride(ids);
    if (!projectActions?.onReorderProjects) return;
    try {
      void Promise.resolve(projectActions.onReorderProjects(ids)).catch(() => {
        setOrderOverride(null);
      });
    } catch (err) {
      void err;
      setOrderOverride(null);
    }
  };

  const moveProject = (id: string, dir: -1 | 1) => {
    const ids = orderedProjects.map((p) => p.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const next = ids.slice();
    const [row] = next.splice(i, 1);
    next.splice(j, 0, row);
    emitReorder(next);
  };

  const clearMulti = () => {
    setSelectedIds(new Set());
    setMultiSelect(false);
  };

  // 会话行(memo)拿到的回调必须是稳定引用:App 每帧都给新函数,经 ref 调到最新回调(#1240)。
  const rowCallbacksRef = useRef(sessionActions);
  rowCallbacksRef.current = sessionActions;
  const rowActions = useMemo<SidebarRowActions>(() => {
    const cb = () => rowCallbacksRef.current;
    return {
      select: (id) => cb().onSelect(id),
      rename: (s) => cb().onRename(s),
      remove: (s) => cb().onDelete(s),
      togglePin: (s) => cb().onTogglePin?.(s),
      moveToProject: (s, projectId) => cb().onMoveToProject?.(s, projectId),
      createProjectFromSession: (s) => cb().onCreateProjectFromSession?.(s),
      archive: (s) => cb().onArchive?.(s),
      markRead: (id) => cb().onMarkRead?.(id),
      toggleSelected: (id) => {
        setSelectedIds((cur) => {
          const next = new Set(cur);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
        setMultiSelect(true);
      },
      enterMultiSelect: (id) => {
        setMultiSelect(true);
        setSelectedIds((cur) => new Set(cur).add(id));
      },
    };
  }, []);

  const renderFlat = (item: FlatItem) =>
    renderSidebarFlatItem(item, {
      q,
      searching,
      coarse,
      noHover,
      now,
      activeId,
      activeProjectId,
      sessions,
      projects,
      orderedProjects,
      projectNameById,
      deviceById,
      multiSelect,
      selectedIds,
      dragOverProjectId,
      setDragOverProjectId,
      sessionActions,
      projectActions,
      liveStatus,
      rowActions,
      toggleProjectsSection: () => toggleNavSection("projects"),
      moveProject,
      emitReorder,
      onToggleArchivedExpanded: () => {
        const next = !archivedExpanded;
        setArchivedExpanded(next);
        if (next) {
          archivedAutoLoadedRef.current = true;
          sessionActions.onLoadArchived?.();
        }
      },
    });

  const showViewBar =
    showProjects && !searching &&
    !(activeSessions.length === 0 && displayProjects.length === 0 && effectiveEnvFilter === "all");
  const width = layout?.width;
  const resizing = layout?.resizing;

  return (
    <aside
      className={cn(
        "relative flex h-full min-h-0 shrink-0 flex-col overflow-x-hidden bg-sidebar md:border-r md:border-border/70",
        width == null && "w-[268px] max-w-full",
        !layout?.mobile && width == null && "max-sm:max-w-[calc(100vw-6rem)]",
        resizing && "select-none",
      )}
      style={width != null ? { width } : undefined}
    >
      {layout?.onResizeStart && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧栏宽度"
          aria-valuenow={typeof width === "number" ? width : undefined}
          aria-valuemin={SIDEBAR_WIDTH_MIN}
          aria-valuemax={SIDEBAR_WIDTH_MAX}
          title="拖动调整宽度，双击复位默认宽度"
          tabIndex={layout.onResizeKeyDown ? 0 : undefined}
          onKeyDown={layout.onResizeKeyDown}
          data-testid="sidebar-resize-handle"
          onPointerDown={layout.onResizeStart}
          className={cn(
            "absolute inset-y-0 right-0 z-10 hidden w-1 cursor-col-resize touch-none outline-none md:block focus-visible:bg-accent/60",
            resizing && "bg-accent/40",
          )}
        />
      )}
      <SidebarSearchHeader
        q={q}
        setQ={setQ}
        searchOpen={searchOpen}
        setSearchOpen={setSearchOpen}
        showViewBar={showViewBar}
        canBatch={Boolean(sessionActions.onBatch)}
        multiSelect={multiSelect}
        onEnterMultiSelect={() => setMultiSelect(true)}
        onCollapse={layout?.onCollapse}
        collapseLabel={collapseLabel}
        onNew={sessionActions.onNew}
        isMobileNav={isMobileNav}
        navSectionsCollapsed={navSectionsCollapsed}
        workspaceNav={workspaceNav}
      />

      {showLiveActivityStrip && !searching && !multiSelect && hasLiveCandidate && (
        <LazyBoundary fallback={null}>
          <SidebarLiveActivityStrip
            sessions={activeSessions}
            projects={orderedProjects}
            isSending={isSending}
            liveTerminal={liveTerminal}
            sessionNeedsYou={sessionNeedsYou}
            unreadIds={unreadIds}
            swarmSessionIds={swarmSessionIds}
            socketVersion={socketVersion}
            activeId={activeId}
            onSelect={rowActions.select}
            onMarkRead={sessionActions.onMarkRead ? rowActions.markRead : undefined}
            onOpenBoard={workspaceNav?.onOpenBoard}
            onOpenLiveBrowser={liveStatus?.onOpenLiveBrowser}
          />
        </LazyBoundary>
      )}

      {multiSelect && sessionActions.onBatch && (
        <LazyBoundary fallback={null}>
          <BatchBar
            count={selectedIds.size}
            projects={orderedProjects}
            hasArchivedSelected={sessions.some((s) => s.archived && selectedIds.has(s.id))}
            onAction={(action, projectId) => {
              if (selectedIds.size === 0) return;
              sessionActions.onBatch?.([...selectedIds], action, projectId);
              clearMulti();
            }}
            onCancel={clearMulti}
          />
        </LazyBoundary>
      )}

      <nav aria-label="会话列表" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        {showViewBar && (
          <SidebarViewBar
            isMobileNav={isMobileNav}
            effectiveViewMode={effectiveViewMode}
            onSelectViewMode={selectViewMode}
            canBatch={Boolean(sessionActions.onBatch)}
            multiSelect={multiSelect}
            onEnterMultiSelect={() => setMultiSelect(true)}
            onCreateProject={projectActions?.onCreateProject}
            onOpenFolderProject={projectActions?.onOpenFolderProject}
            onOpenProjectArchive={projectActions?.onOpenProjectArchive}
            envFilter={showEnvFilter ? envFilter : undefined}
            onEnvFilterChange={setEnvFilter}
          />
        )}
        <VirtualList
          items={listItems}
          threshold={virtualizeThreshold}
          onEndReached={hasMore && !searching ? sessionActions.onLoadMore : undefined}
          renderItem={renderFlat}
          className="no-scrollbar sidebar-scroll-fade flex-1 overflow-x-hidden overflow-y-auto overscroll-contain touch-pan-y px-1.5 pb-3"
        />
      </nav>
      <SidebarLoadMoreFooter
        loadingMore={loadingMore}
        loadMoreError={loadMoreError}
        searching={searching}
        onLoadMore={sessionActions.onLoadMore}
      />
      <SidebarAccountFooter account={account} />
    </aside>
  );
});
