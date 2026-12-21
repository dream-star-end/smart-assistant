import { Archive, Check, ChevronDown, ChevronsDownUp, ListChecks, Plus } from "lucide-react";
import type { ChatProject } from "../../lib/types";
import { cn } from "../../lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton } from "../ui";
import type { SidebarViewMode } from "./flattenItems";

/** 侧栏按运行位置筛选会话；只对用过本机的账号显示。 */
export type SidebarEnvFilter = "all" | "cloud" | "local";
const ENV_FILTER_LABEL: Record<SidebarEnvFilter, string> = { all: "全部", cloud: "云端", local: "本机" };

function SidebarEnvFilterMenu({ value, onChange }: { value: SidebarEnvFilter; onChange: (next: SidebarEnvFilter) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="sidebar-env-filter"
          aria-label={`按运行位置筛选：${ENV_FILTER_LABEL[value]}`}
          className={cn(
            "oc-btn-tactile inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-caption font-medium text-faint outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
            value !== "all" && "text-fg",
          )}
        >
          {ENV_FILTER_LABEL[value]}
          <ChevronDown size={11} strokeWidth={1.8} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-28">
        {(Object.keys(ENV_FILTER_LABEL) as SidebarEnvFilter[]).map((key) => (
          <DropdownMenuItem key={key} data-testid={`sidebar-env-filter-${key}`} onSelect={() => onChange(key)}>
            <span className="flex-1">{ENV_FILTER_LABEL[key]}</span>
            {value === key && <Check size={13} aria-hidden className="text-accent" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SidebarViewBarActions({
  effectiveViewMode,
  displayProjects,
  collapsedProjectIds,
  onToggleProjectCollapsed,
  canBatch,
  multiSelect,
  onEnterMultiSelect,
  onCreateProject,
  onOpenProjectArchive,
  envFilter,
  onEnvFilterChange,
}: {
  effectiveViewMode: SidebarViewMode;
  displayProjects: ChatProject[];
  collapsedProjectIds?: Set<string>;
  onToggleProjectCollapsed?: (id: string) => void;
  canBatch: boolean;
  multiSelect: boolean;
  onEnterMultiSelect: () => void;
  onCreateProject?: () => void;
  onOpenProjectArchive?: () => void;
  envFilter?: SidebarEnvFilter;
  onEnvFilterChange?: (next: SidebarEnvFilter) => void;
}) {
  const expandedReal = displayProjects.filter((p) => !collapsedProjectIds?.has(p.id));
  const allCollapsed = expandedReal.length === 0;
  return (
    <div className="flex shrink-0 items-center gap-0.5 [@media(hover:none)]:gap-0">
      {envFilter && onEnvFilterChange && <SidebarEnvFilterMenu value={envFilter} onChange={onEnvFilterChange} />}
      {effectiveViewMode === "projects" && onToggleProjectCollapsed && displayProjects.length > 0 && (
        <IconButton
          aria-label={allCollapsed ? "展开全部项目" : "折叠全部项目"}
          title={allCollapsed ? "展开全部项目" : "折叠全部项目"}
          data-testid="sidebar-toggle-all-projects"
          variant="muted"
          size="xs"
          shape="square"
          className="oc-btn-tactile rounded-md [@media(hover:none)]:h-11 [@media(hover:none)]:w-8"
          onClick={() => {
            const targets = allCollapsed ? displayProjects : expandedReal;
            for (const p of targets) onToggleProjectCollapsed(p.id);
          }}
        >
          <ChevronsDownUp size={13.5} strokeWidth={1.75} />
        </IconButton>
      )}
      {canBatch && !multiSelect && (
        <IconButton
          data-product-control
          data-sidebar-multiselect
          aria-label="多选"
          title="多选（批量归档 / 移动 / 删除）"
          variant="muted"
          size="xs"
          shape="square"
          className="oc-btn-tactile rounded-md"
          onClick={onEnterMultiSelect}
        >
          <ListChecks size={14} strokeWidth={1.65} />
        </IconButton>
      )}
      {onCreateProject && (
        <button
          type="button"
          data-testid="sidebar-create-project"
          title="新建项目"
          className="oc-btn-tactile inline-flex h-6 items-center gap-0.5 whitespace-nowrap rounded-md px-1.5 text-caption font-medium text-faint outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          onClick={onCreateProject}
        >
          <Plus size={13} strokeWidth={1.75} aria-hidden />
          新建项目
        </button>
      )}
      {onOpenProjectArchive && (
        <IconButton
          aria-label="已归档和最近删除的项目"
          title="已归档和最近删除的项目"
          variant="muted"
          size="xs"
          shape="square"
          className="oc-btn-tactile rounded-md [@media(hover:none)]:h-11 [@media(hover:none)]:w-8"
          onClick={onOpenProjectArchive}
        >
          <Archive size={14} strokeWidth={1.65} />
        </IconButton>
      )}
    </div>
  );
}

export function SidebarViewBar(props: {
  effectiveViewMode: SidebarViewMode;
  onSelectViewMode: (next: SidebarViewMode) => void;
  displayProjects: ChatProject[];
  collapsedProjectIds?: Set<string>;
  onToggleProjectCollapsed?: (id: string) => void;
  canBatch: boolean;
  multiSelect: boolean;
  onEnterMultiSelect: () => void;
  onCreateProject?: () => void;
  onOpenProjectArchive?: () => void;
  envFilter?: SidebarEnvFilter;
  onEnvFilterChange?: (next: SidebarEnvFilter) => void;
}) {
  const { effectiveViewMode, onSelectViewMode } = props;
  return (
    <div
      className="flex min-w-0 shrink-0 items-center justify-between gap-1.5 px-2.5 pb-1 pt-2 max-sm:flex-wrap [@media(hover:none)]:gap-1 [@media(hover:none)]:px-2"
      data-testid="sidebar-view-bar"
    >
      <div
        role="tablist"
        aria-label="会话视图切换"
        className="oc-sb-seg-ctrl inline-flex shrink-0 items-center gap-0.5 rounded-lg p-[2.5px]"
      >
        <button
          type="button"
          role="tab"
          data-testid="sidebar-view-recent"
          aria-selected={effectiveViewMode === "recent"}
          onClick={() => onSelectViewMode("recent")}
          className={cn(
            "oc-sb-seg-btn inline-flex h-6 items-center justify-center rounded-md px-2.5 text-caption font-semibold leading-none whitespace-nowrap text-faint outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-12 [@media(hover:none)]:px-3",
            effectiveViewMode === "recent" && "is-active",
          )}
        >
          最近
        </button>
        <button
          type="button"
          role="tab"
          data-testid="sidebar-view-projects"
          aria-selected={effectiveViewMode === "projects"}
          onClick={() => onSelectViewMode("projects")}
          className={cn(
            "oc-sb-seg-btn inline-flex h-6 items-center justify-center rounded-md px-2.5 text-caption font-semibold leading-none whitespace-nowrap text-faint outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-12 [@media(hover:none)]:px-3",
            effectiveViewMode === "projects" && "is-active",
          )}
        >
          项目
        </button>
      </div>
      <SidebarViewBarActions {...props} />
    </div>
  );
}

export function SidebarLoadMoreFooter({
  loadingMore,
  loadMoreError,
  searching,
  onLoadMore,
}: {
  loadingMore?: boolean;
  loadMoreError?: boolean;
  searching: boolean;
  onLoadMore?: () => void;
}) {
  if (loadingMore) {
    return <p className="px-3 pb-2 text-center text-caption text-faint">加载更多…</p>;
  }
  if (loadMoreError && onLoadMore && !searching) {
    // 「加载更早会话」失败不再静默把 hasMore 置 false：给出可重试的出口（S-08）。
    return (
      <div className="px-3 pb-2 text-center">
        <button
          type="button"
          onClick={onLoadMore}
          className="rounded-md px-2 py-1 text-caption font-medium text-danger outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
        >
          加载更早会话失败，点击重试
        </button>
      </div>
    );
  }
  return null;
}
