import { Archive, ChevronDown, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { isSidebarSessionRunning } from "../../lib/sessionStatus";
import type { ChatProject, Session } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button, Skeleton, StatusPill } from "../ui";
import { SolarIcon } from "../ui/SolarIcons";
import { ProjectRow } from "./ProjectRow";
import { SessionRow, type SessionRowDeviceStatus } from "./SessionRow";
import { DEFAULT_PROJECT_ID, PROJECT_DRAG_TYPE } from "./constants";
import type { FlatItem } from "./flattenItems";
import { HighlightedText } from "./highlight";
import type { SidebarLiveStatus, SidebarProjectActions, SidebarSessionActions } from "./sidebarTypes";

export type SidebarRowActions = {
  select: (id: string) => void;
  rename: (s: Session) => void;
  remove: (s: Session) => void;
  togglePin: (s: Session) => void;
  moveToProject: (s: Session, projectId: string | null) => void;
  createProjectFromSession: (s: Session) => void;
  archive: (s: Session) => void;
  markRead: (id: string) => void;
  toggleSelected: (id: string) => void;
  enterMultiSelect: (id: string) => void;
};

export type SidebarFlatRenderContext = {
  q: string;
  searching: boolean;
  coarse: boolean;
  noHover: boolean;
  now: number;
  activeId?: string;
  activeProjectId: string | null;
  sessions: Session[];
  projects?: ChatProject[];
  orderedProjects: ChatProject[];
  projectNameById: Map<string, string>;
  /** 已绑定电脑：本机对话行据此显示电脑名与离线态。 */
  deviceById?: Map<string, { name: string; status: SessionRowDeviceStatus }>;
  multiSelect: boolean;
  selectedIds: Set<string>;
  dragOverProjectId: string | null;
  setDragOverProjectId: React.Dispatch<React.SetStateAction<string | null>>;
  sessionActions: SidebarSessionActions;
  projectActions?: SidebarProjectActions;
  liveStatus?: SidebarLiveStatus;
  rowActions: SidebarRowActions;
  toggleProjectsSection: () => void;
  moveProject: (id: string, dir: -1 | 1) => void;
  emitReorder: (ids: string[]) => void;
  onToggleArchivedExpanded: () => void;
};

function renderHeaderItem(
  item: Extract<FlatItem, { kind: "header" }>,
  ctx: SidebarFlatRenderContext,
): ReactNode {
  const isProjectsHeader = item.key === "h-projects" && Boolean(item.collapsible);
  return (
    <h2
      className={cn(
        "m-0 flex h-full items-center pl-2.5 pr-1 text-caption font-medium tracking-wide text-faint",
        !(isProjectsHeader && ctx.coarse) && "pt-3",
      )}
    >
      {isProjectsHeader ? (
        <button
          type="button"
          data-testid="sidebar-projects-toggle"
          aria-expanded={!item.collapsed}
          onClick={ctx.toggleProjectsSection}
          className="group/sec -ml-1 flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-left text-caption font-medium tracking-wide text-faint outline-none transition-colors hover:text-muted focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
        >
          <span>{item.label}</span>
          {item.collapsed && typeof item.count === "number" && item.count > 0 && (
            <span className="tabular-nums text-micro text-faint/80">{item.count}</span>
          )}
          <ChevronDown
            size={11}
            strokeWidth={1.8}
            aria-hidden
            className={cn(
              "shrink-0 opacity-70 transition-transform duration-150",
              item.collapsed && "-rotate-90",
            )}
          />
        </button>
      ) : (
        item.label
      )}
    </h2>
  );
}

const SIDEBAR_SKELETON_WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-3/5", "w-4/5"] as const;

function renderSkeletonItem(item: Extract<FlatItem, { kind: "skeleton" }>): ReactNode {
  const widthCls = SIDEBAR_SKELETON_WIDTHS[item.index % SIDEBAR_SKELETON_WIDTHS.length];
  return (
    <div
      data-testid="sidebar-initial-skeleton-row"
      className="flex h-full items-center gap-2.5 rounded-lg px-2.5"
    >
      {item.index === 0 && (
        <output aria-busy="true" className="sr-only">
          正在加载会话列表…
        </output>
      )}
      <Skeleton className="size-2 shrink-0 rounded-full opacity-60" />
      <Skeleton className={cn("h-3.5 rounded-md", widthCls)} />
    </div>
  );
}

function renderHintItem(
  item: Extract<FlatItem, { kind: "hint" }>,
  ctx: SidebarFlatRenderContext,
): ReactNode {
  if (item.variant === "initial-error") {
    return (
      <div
        role="alert"
        data-testid="sidebar-initial-error"
        className="flex h-full flex-col items-center justify-center gap-2.5 px-4 text-center"
      >
        <span className="text-body font-medium text-danger">{item.text}</span>
        {ctx.sessionActions.onRetryInitialList && (
          <Button variant="secondary" size="sm" onClick={ctx.sessionActions.onRetryInitialList}>
            重试
          </Button>
        )}
      </div>
    );
  }
  if (item.variant === "empty-all") {
    return (
      <div
        data-testid="sidebar-empty-all"
        className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center"
      >
        <span className="oc-icon-badge oc-icon-badge-accent size-10 rounded-xl">
          <SolarIcon name="newChat" size={20} />
        </span>
        <div className="flex flex-col gap-1">
          <span className="text-body font-semibold text-fg">{item.text}</span>
          <span className="text-caption leading-relaxed text-faint">
            {ctx.projectActions?.onOpenFolderProject
              ? "打开电脑上的文件夹作为项目，或创建云端项目。"
              : "新建一个会话开始聊天；相关会话多了，可以建项目归到一起。"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={ctx.projectActions?.onOpenFolderProject ?? ctx.sessionActions.onNew}>
            {ctx.projectActions?.onOpenFolderProject ? "打开文件夹" : "新建会话"}
          </Button>
          {ctx.projectActions?.onCreateProject && (
            <Button variant="ghost" size="sm" onClick={ctx.projectActions.onCreateProject}>
              {ctx.projectActions.onOpenFolderProject ? "新建云端项目" : "新建项目"}
            </Button>
          )}
        </div>
      </div>
    );
  }
  const emptyList = item.variant === "empty-list";
  const emptyCenter = emptyList || item.text === "没有匹配的会话";
  const isSearchHint = item.key.startsWith("search-");
  return (
    <div
      role={isSearchHint ? "status" : undefined}
      aria-live={isSearchHint ? "polite" : undefined}
      className={cn(
        "relative flex h-full items-center px-3 text-body text-faint",
        emptyCenter && "justify-center py-6",
        item.text === "消息搜索失败" && "text-danger",
        emptyList && "flex-col items-center gap-2",
      )}
    >
      <span>{item.text}</span>
      {emptyList && (
        <Button variant="secondary" size="sm" onClick={ctx.sessionActions.onNew}>
          新建会话
        </Button>
      )}
    </div>
  );
}

function renderSessionItem(
  item: Extract<FlatItem, { kind: "session" }>,
  ctx: SidebarFlatRenderContext,
): ReactNode {
  const s = item.session;
  const { liveStatus, sessionActions, rowActions } = ctx;
  const live = liveStatus?.liveTerminal?.(s.id);
  const running = isSidebarSessionRunning(s, {
    isSending: liveStatus?.isSending,
    liveTerminal: liveStatus?.liveTerminal,
  });
  const device = s.executionDeviceId ? ctx.deviceById?.get(s.executionDeviceId) : undefined;
  return (
    <SessionRow
      session={s}
      deviceName={device?.name}
      deviceStatus={device?.status ?? (s.executionDeviceId && ctx.deviceById ? "offline" : undefined)}
      active={s.id === ctx.activeId}
      projects={ctx.orderedProjects}
      indent={item.indent}
      running={running}
      lastOutcome={live?.lastOutcome ?? s.lastOutcome}
      lastErrorCode={live?.lastErrorCode ?? s.lastErrorCode}
      needsYou={liveStatus?.sessionNeedsYou?.(s.id) ?? null}
      now={running ? ctx.now : 0}
      onSelect={rowActions.select}
      onRename={rowActions.rename}
      onDelete={rowActions.remove}
      onTogglePin={sessionActions.onTogglePin ? rowActions.togglePin : undefined}
      onMoveToProject={sessionActions.onMoveToProject ? rowActions.moveToProject : undefined}
      onCreateProjectFromSession={
        sessionActions.onCreateProjectFromSession ? rowActions.createProjectFromSession : undefined
      }
      onArchive={sessionActions.onArchive ? rowActions.archive : undefined}
      onMarkRead={sessionActions.onMarkRead ? rowActions.markRead : undefined}
      unread={liveStatus?.unreadIds?.has(s.id)}
      multiSelect={ctx.multiSelect}
      selected={ctx.selectedIds.has(s.id)}
      onToggleSelected={rowActions.toggleSelected}
      onEnterMultiSelect={rowActions.enterMultiSelect}
      allowDrag={!ctx.coarse}
      noHover={ctx.noHover}
      highlightQuery={ctx.searching ? ctx.q : undefined}
      projectHint={
        (ctx.searching || item.showProjectChip) && s.projectId
          ? ctx.projectNameById.get(s.projectId)
          : undefined
      }
    />
  );
}

function resolveProjectRowActions(
  isDefault: boolean,
  projectId: string,
  pa: SidebarProjectActions | undefined,
) {
  if (isDefault) {
    return {
      onOpenAssets: pa?.onOpenProjectAssets ? () => pa.onOpenProjectAssets?.(null) : undefined,
    };
  }
  return {
    onOpen: pa?.onOpenProject,
    onRename: pa?.onRenameProject,
    onDelete: pa?.onDeleteProject,
    onOpenSettings: pa?.onOpenProjectSettings,
    onNewSession: pa?.onNewInProject ? () => pa.onNewInProject?.(projectId) : undefined,
    onTogglePin: pa?.onToggleProjectPin,
    onArchive: pa?.onArchiveProject,
  };
}

function renderProjectItem(
  item: Extract<FlatItem, { kind: "project" }>,
  ctx: SidebarFlatRenderContext,
): ReactNode {
  const p = item.project;
  const pa = ctx.projectActions;
  const isDefault = p.id === DEFAULT_PROJECT_ID;
  const idx = ctx.orderedProjects.findIndex((x) => x.id === p.id);
  const canReorder = !isDefault && Boolean(pa?.onReorderProjects);
  const rowEl = (
    <ProjectRow
      project={p}
      count={item.count}
      collapsed={item.collapsed}
      runningCount={item.runningCount}
      unreadDoneCount={item.unreadDoneCount ?? 0}
      dropActive={ctx.dragOverProjectId === p.id}
      allowDrag={canReorder && !ctx.coarse}
      showMoveInMenu={canReorder}
      canMoveUp={!isDefault && idx > 0}
      canMoveDown={!isDefault && idx >= 0 && idx < ctx.orderedProjects.length - 1}
      immutable={isDefault}
      active={!isDefault && ctx.activeProjectId === p.id}
      onToggle={pa?.onToggleProjectCollapsed}
      {...resolveProjectRowActions(isDefault, p.id, pa)}
      onMoveUp={() => ctx.moveProject(p.id, -1)}
      onMoveDown={() => ctx.moveProject(p.id, 1)}
      onDragOverSession={() => ctx.setDragOverProjectId(p.id)}
      onDragLeave={() => ctx.setDragOverProjectId((cur) => (cur === p.id ? null : cur))}
      onDropSessionId={(id) => {
        ctx.setDragOverProjectId(null);
        const sess = ctx.sessions.find((x) => x.id === id);
        if (sess && ctx.sessionActions.onMoveToProject) {
          ctx.sessionActions.onMoveToProject(sess, isDefault ? null : p.id);
        }
      }}
      onProjectDragStart={(e) => {
        e.dataTransfer.setData(PROJECT_DRAG_TYPE, p.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onProjectDrop={(e) => {
        const from = e.dataTransfer.getData(PROJECT_DRAG_TYPE);
        if (!from || from === p.id || from === DEFAULT_PROJECT_ID) return;
        const ids = ctx.orderedProjects.map((x) => x.id);
        const fromI = ids.indexOf(from);
        const toI = ids.indexOf(p.id);
        if (fromI < 0 || toI < 0) return;
        const next = ids.slice();
        const [row] = next.splice(fromI, 1);
        next.splice(toI, 0, row);
        ctx.emitReorder(next);
      }}
    />
  );
  if (!item.separated) return rowEl;
  return (
    <div className="flex h-full flex-col justify-end">
      <div
        aria-hidden="true"
        data-testid="sidebar-projects-sessions-divider"
        className="mx-2.5 mb-1.5 border-t border-border/60"
      />
      <div className="min-h-0 flex-1">{rowEl}</div>
    </div>
  );
}

function renderSearchHitItem(
  item: Extract<FlatItem, { kind: "searchHit" }>,
  ctx: SidebarFlatRenderContext,
): ReactNode {
  const hit = item.hit;
  return (
    <button
      type="button"
      onClick={() => {
        ctx.sessionActions.onMarkRead?.(hit.sessionId);
        ctx.sessionActions.onSelect(hit.sessionId);
      }}
      className="flex h-full w-full min-w-0 flex-col justify-center gap-0.5 rounded-lg px-2.5 text-left text-section text-muted outline-none transition-colors hover:bg-hover/75 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {(ctx.liveStatus?.unreadIds?.has(hit.sessionId) || hit.unread) && (
          <StatusPill status="unread" size="md" />
        )}
        <span className="truncate">{hit.title || "新对话"}</span>
      </span>
      <span className="truncate text-caption text-faint">
        {hit.projectId ? `${(ctx.projects ?? []).find((p) => p.id === hit.projectId)?.name ?? "项目"} · ` : ""}
        <HighlightedText text={hit.snippet} query={ctx.q} />
      </span>
    </button>
  );
}

export function renderSidebarFlatItem(item: FlatItem, ctx: SidebarFlatRenderContext): ReactNode {
  if (item.kind === "skeleton") return renderSkeletonItem(item);
  if (item.kind === "header") return renderHeaderItem(item, ctx);
  if (item.kind === "hint") return renderHintItem(item, ctx);
  if (item.kind === "more") {
    return (
      <div className="relative h-full pl-2 sm:[@media(hover:hover)]:py-px">
        <button
          type="button"
          onClick={() => ctx.projectActions?.onOpenProject?.(item.projectId)}
          className="flex h-full w-full items-center gap-1 rounded-lg pl-7 text-left text-caption text-faint outline-none transition-colors hover:bg-hover/75 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
        >
          查看全部 {item.count} 条
          <ChevronRight size={12} strokeWidth={1.65} aria-hidden />
        </button>
      </div>
    );
  }
  if (item.kind === "session") return renderSessionItem(item, ctx);
  if (item.kind === "project") return renderProjectItem(item, ctx);
  if (item.kind === "searchHit") return renderSearchHitItem(item, ctx);
  if (item.kind === "archivedToggle") {
    return (
      <button
        type="button"
        aria-expanded={item.expanded}
        onClick={ctx.onToggleArchivedExpanded}
        className="mt-1 flex h-[calc(100%-0.25rem)] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-section text-faint outline-none transition-colors duration-150 hover:bg-hover/75 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:mt-0 max-sm:h-full [@media(hover:none)]:mt-0 [@media(hover:none)]:h-full"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <Archive size={14} strokeWidth={1.65} aria-hidden />
        </span>
        <span className="min-w-0 truncate">已归档</span>
        <ChevronRight
          size={12}
          strokeWidth={1.65}
          aria-hidden
          className={cn(
            "shrink-0 transition-transform duration-200 ease-standard",
            item.expanded && "rotate-90",
          )}
        />
        <span className="min-w-0 flex-1" />
        <span className="shrink-0 tabular-nums text-caption">{item.count}</span>
      </button>
    );
  }
  return null;
}
