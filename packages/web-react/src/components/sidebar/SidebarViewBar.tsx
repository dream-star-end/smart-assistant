import { Archive, Check, Cloud, FolderPlus, ListChecks, MoreHorizontal, Plus } from "lucide-react";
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

type SidebarViewBarActionProps = {
  canBatch: boolean;
  multiSelect: boolean;
  onEnterMultiSelect: () => void;
  onCreateProject?: () => void;
  onOpenFolderProject?: () => void;
  onOpenProjectArchive?: () => void;
  envFilter?: SidebarEnvFilter;
  onEnvFilterChange?: (next: SidebarEnvFilter) => void;
};

function CreateProjectButton({ mobile, onCreate, folder }: { mobile?: boolean; onCreate: () => void; folder?: boolean }) {
  const Icon = folder ? FolderPlus : Plus;
  const label = folder ? "打开项目文件夹" : "新建项目";
  return (
    <IconButton
      data-testid="sidebar-create-project"
      aria-label={label}
      title={label}
      variant={mobile ? "ghost" : "muted"}
      size={mobile ? "md" : "xs"}
      shape={mobile ? "round" : "square"}
      className={mobile ? "size-11" : "oc-btn-tactile rounded-md"}
      onClick={onCreate}
    >
      <Icon size={mobile ? 18 : 14} strokeWidth={mobile ? 1.75 : 1.65} aria-hidden />
    </IconButton>
  );
}

/**
 * 桌面与移动端统一收敛为主动作（新建项目）+ 1 个「⋯」更多菜单，
 * 将按云端/本机筛选、多选、已归档项目等低频动作收进菜单，消除 268px 窄栏图标拥挤。
 */
function SidebarViewBarActions({
  mobile,
  canBatch,
  multiSelect,
  onEnterMultiSelect,
  onCreateProject,
  onOpenFolderProject,
  onOpenProjectArchive,
  envFilter,
  onEnvFilterChange,
}: SidebarViewBarActionProps & { mobile?: boolean }) {
  const showBatch = canBatch && !multiSelect;
  const showFilter = Boolean(envFilter && onEnvFilterChange);
  const activeFilter = envFilter && envFilter !== "all" ? ENV_FILTER_LABEL[envFilter] : null;
  const newCloudProject = onOpenFolderProject && onCreateProject;
  const hasMoreActions = Boolean(showBatch || onOpenProjectArchive || showFilter || newCloudProject);

  return (
    <div className={cn("flex shrink-0 items-center", mobile ? "text-muted" : "gap-0.5 text-muted [@media(hover:none)]:gap-0")}>
      {onCreateProject && (
        <CreateProjectButton mobile={mobile} folder={!!onOpenFolderProject} onCreate={onOpenFolderProject ?? onCreateProject} />
      )}
      {hasMoreActions && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              data-product-control
              data-testid="sidebar-view-more"
              variant={mobile ? "ghost" : "muted"}
              size={mobile ? "md" : "xs"}
              shape={mobile ? "round" : "square"}
              title={activeFilter ? `更多会话操作（当前筛选：${activeFilter}）` : "更多会话操作"}
              aria-label={activeFilter ? `更多会话操作，当前筛选：${activeFilter}` : "更多会话操作"}
              className={cn(
                mobile ? "size-11" : "oc-btn-tactile rounded-md",
                activeFilter &&
                  (mobile
                    ? "w-auto gap-1 rounded-lg px-2 text-accent [@media(hover:none)]:w-auto"
                    : "w-auto gap-1 px-1.5 text-accent [@media(hover:none)]:w-auto"),
              )}
            >
              {activeFilter && <span className={mobile ? "text-meta font-medium" : "text-caption font-medium"}>{activeFilter}</span>}
              <MoreHorizontal size={mobile ? 18 : 14} strokeWidth={mobile ? 1.8 : 1.7} aria-hidden />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className={cn("w-52", mobile && "w-56 [&_[role^=menuitem]]:min-h-11")}
          >
            {newCloudProject && (
              <DropdownMenuItem onSelect={newCloudProject}>
                <Cloud size={15} aria-hidden />
                新建云端项目
              </DropdownMenuItem>
            )}
            {showBatch && (
              <DropdownMenuItem data-sidebar-multiselect onSelect={onEnterMultiSelect}>
                <ListChecks size={15} aria-hidden />
                多选
              </DropdownMenuItem>
            )}
            {onOpenProjectArchive && (
              <DropdownMenuItem onSelect={onOpenProjectArchive}>
                <Archive size={15} aria-hidden />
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
      <SidebarViewBarActions {...props} mobile={isMobileNav} />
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
