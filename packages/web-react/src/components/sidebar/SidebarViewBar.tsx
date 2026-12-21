import { Archive, Check, ChevronDown, ListChecks, MoreHorizontal, Plus } from "lucide-react";
import { cn } from "../../lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
} from "../ui";
import type { SidebarViewMode } from "./flattenItems";

/** 侧栏按运行位置筛选会话；只对用过本机的账号显示。 */
export type SidebarEnvFilter = "all" | "cloud" | "local";
const ENV_FILTER_LABEL: Record<SidebarEnvFilter, string> = { all: "全部", cloud: "云端", local: "本机" };

type EnvFilterProps = { value: SidebarEnvFilter; onChange: (next: SidebarEnvFilter) => void };

function EnvFilterOptions({ value, onChange }: EnvFilterProps) {
  return (Object.keys(ENV_FILTER_LABEL) as SidebarEnvFilter[]).map((key) => (
    <DropdownMenuItem
      key={key}
      role="menuitemradio"
      aria-checked={value === key}
      data-testid={`sidebar-env-filter-${key}`}
      onSelect={() => onChange(key)}
    >
      <span className="flex-1">{ENV_FILTER_LABEL[key]}</span>
      {value === key && <Check size={13} aria-hidden className="text-accent" />}
    </DropdownMenuItem>
  ));
}

function SidebarEnvFilterMenu({ value, onChange }: EnvFilterProps) {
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
        <EnvFilterOptions value={value} onChange={onChange} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type SidebarViewBarActionProps = {
  canBatch: boolean;
  multiSelect: boolean;
  onEnterMultiSelect: () => void;
  onCreateProject?: () => void;
  onOpenProjectArchive?: () => void;
  envFilter?: SidebarEnvFilter;
  onEnvFilterChange?: (next: SidebarEnvFilter) => void;
};

function CreateProjectButton({ mobile, onCreate }: { mobile?: boolean; onCreate: () => void }) {
  return (
    <IconButton
      data-testid="sidebar-create-project"
      aria-label="新建项目"
      title="新建项目"
      variant={mobile ? "ghost" : "muted"}
      size={mobile ? "md" : "xs"}
      shape={mobile ? "round" : "square"}
      className={mobile ? "size-11" : "oc-btn-tactile rounded-md"}
      onClick={onCreate}
    >
      <Plus size={mobile ? 18 : 14} strokeWidth={mobile ? 1.75 : 1.65} aria-hidden />
    </IconButton>
  );
}

/** 抽屉宽度通常只有 268px。把次要操作收进同一层菜单，不缩小触控区域。 */
function MobileViewActions({
  canBatch, multiSelect, onEnterMultiSelect, onCreateProject, onOpenProjectArchive, envFilter, onEnvFilterChange,
}: SidebarViewBarActionProps) {
  const showBatch = canBatch && !multiSelect;
  const showFilter = Boolean(envFilter && onEnvFilterChange);
  const activeFilter = envFilter && envFilter !== "all" ? ENV_FILTER_LABEL[envFilter] : null;
  return (
    <div className="flex shrink-0 items-center text-muted">
      {onCreateProject && <CreateProjectButton mobile onCreate={onCreateProject} />}
      {(showBatch || onOpenProjectArchive || showFilter) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              data-testid="sidebar-view-more"
              aria-label={activeFilter ? `更多会话操作，当前筛选：${activeFilter}` : "更多会话操作"}
              className={cn("size-11", activeFilter && "w-auto gap-1 rounded-lg px-2 text-accent [@media(hover:none)]:w-auto")}
            >
              {activeFilter && <span className="text-meta font-medium">{activeFilter}</span>}
              <MoreHorizontal size={18} strokeWidth={1.8} aria-hidden />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56 [&_[role^=menuitem]]:min-h-11">
            {showBatch && (
              <DropdownMenuItem data-sidebar-multiselect onSelect={onEnterMultiSelect}>
                <ListChecks size={16} aria-hidden />
                多选
              </DropdownMenuItem>
            )}
            {onOpenProjectArchive && (
              <DropdownMenuItem onSelect={onOpenProjectArchive}>
                <Archive size={16} aria-hidden />
                已归档和最近删除的项目
              </DropdownMenuItem>
            )}
            {envFilter && onEnvFilterChange && (
              <>
                {(showBatch || onOpenProjectArchive) && <DropdownMenuSeparator />}
                <DropdownMenuLabel>按运行位置筛选</DropdownMenuLabel>
                <EnvFilterOptions value={envFilter} onChange={onEnvFilterChange} />
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function SidebarViewBarActions({
  canBatch,
  multiSelect,
  onEnterMultiSelect,
  onCreateProject,
  onOpenProjectArchive,
  envFilter,
  onEnvFilterChange,
}: SidebarViewBarActionProps) {
  return (
    <div className="flex shrink-0 items-center gap-0.5 [@media(hover:none)]:gap-0">
      {envFilter && onEnvFilterChange && <SidebarEnvFilterMenu value={envFilter} onChange={onEnvFilterChange} />}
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
      {onCreateProject && <CreateProjectButton onCreate={onCreateProject} />}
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

export function SidebarViewBar(props: SidebarViewBarActionProps & {
  isMobileNav: boolean;
  effectiveViewMode: SidebarViewMode;
  onSelectViewMode: (next: SidebarViewMode) => void;
}) {
  const { isMobileNav, effectiveViewMode, onSelectViewMode } = props;
  const tabClass = (active: boolean) => cn(
    "inline-flex items-center justify-center whitespace-nowrap rounded-md leading-none outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring",
    isMobileNav
      ? "relative h-11 min-w-11 text-section font-medium text-muted"
      : "oc-sb-seg-btn h-6 px-2.5 text-caption font-semibold text-faint [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-12 [@media(hover:none)]:px-3",
    active && (isMobileNav
      ? "font-semibold text-fg after:absolute after:bottom-1 after:h-0.5 after:w-5 after:rounded-full after:bg-current"
      : "is-active"),
  );
  return (
    <div
      className={cn(
        "flex min-w-0 shrink-0 items-center justify-between",
        isMobileNav
          ? "flex-nowrap gap-1 py-1 pl-3 pr-2"
          : "gap-1.5 px-2.5 pb-1 pt-2 [@media(hover:none)]:gap-1 [@media(hover:none)]:px-2",
      )}
      data-testid="sidebar-view-bar"
    >
      <div
        role="tablist"
        aria-label="会话视图切换"
        className={cn("inline-flex shrink-0 items-center", isMobileNav ? "gap-2" : "oc-sb-seg-ctrl gap-0.5 rounded-lg p-[2.5px]")}
      >
        <button
          type="button"
          role="tab"
          data-testid="sidebar-view-recent"
          aria-selected={effectiveViewMode === "recent"}
          onClick={() => onSelectViewMode("recent")}
          className={tabClass(effectiveViewMode === "recent")}
        >
          最近
        </button>
        <button
          type="button"
          role="tab"
          data-testid="sidebar-view-projects"
          aria-selected={effectiveViewMode === "projects"}
          onClick={() => onSelectViewMode("projects")}
          className={tabClass(effectiveViewMode === "projects")}
        >
          项目
        </button>
      </div>
      {isMobileNav ? <MobileViewActions {...props} /> : <SidebarViewBarActions {...props} />}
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
