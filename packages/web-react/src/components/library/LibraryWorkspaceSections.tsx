import {
  CheckSquare,
  FolderOpen,
  LayoutGrid,
  List,
  Sparkles,
  Upload,
} from "lucide-react";
import type { ProjectAsset } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Button,
  EmptyState,
  ListSkeleton,
  Select,
  type SelectOption,
  type TabItem,
  Tabs,
} from "../ui";
import { LibraryGridCard, LibraryListRow } from "./LibraryAssetCards";
import {
  type AssetDateGroup,
  classifyAssetCategory,
  type LibraryCategory,
  type LibraryProjectFilter,
  type LibraryProjectOption,
  type LibrarySourceFilter,
  SOURCE_OPTIONS,
  type ViewMode,
} from "./libraryUtils";

function ViewModeSwitch({
  effectiveViewMode,
  onViewModeChange,
}: {
  effectiveViewMode: ViewMode;
  onViewModeChange: (next: ViewMode) => void;
}) {
  return (
    <fieldset
      aria-label="视图切换"
      className="oc-surface-recessed m-0 inline-flex h-8 shrink-0 items-center rounded-lg border-0 p-0.5 [@media(hover:none)]:min-h-11"
    >
      <button
        type="button"
        aria-label="网格视图"
        title="网格视图"
        aria-pressed={effectiveViewMode === "grid"}
        onClick={() => onViewModeChange("grid")}
        className={cn(
          "inline-flex h-full items-center justify-center gap-1 rounded-md px-2 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          effectiveViewMode === "grid" ? "oc-segmented-thumb font-medium text-fg" : "text-muted hover:text-fg",
        )}
      >
        <LayoutGrid size={14} aria-hidden="true" />
        <span className="hidden sm:inline">网格</span>
      </button>
      <button
        type="button"
        aria-label="列表视图"
        title="列表视图"
        aria-pressed={effectiveViewMode === "list"}
        onClick={() => onViewModeChange("list")}
        className={cn(
          "inline-flex h-full items-center justify-center gap-1 rounded-md px-2 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          effectiveViewMode === "list" ? "oc-segmented-thumb font-medium text-fg" : "text-muted hover:text-fg",
        )}
      >
        <List size={14} aria-hidden="true" />
        <span className="hidden sm:inline">列表</span>
      </button>
    </fieldset>
  );
}

export function LibraryToolbar(p: {
  categoryFilter: LibraryCategory;
  categoryTabItems: TabItem[];
  projectFilter: LibraryProjectFilter;
  projectFilterOptions: SelectOption[];
  sourceFilter: LibrarySourceFilter;
  effectiveViewMode: ViewMode;
  selectionMode: boolean;
  onCategoryChange: (next: LibraryCategory) => void;
  onProjectChange: (next: LibraryProjectFilter) => void;
  onSourceChange: (next: LibrarySourceFilter) => void;
  onViewModeChange: (next: ViewMode) => void;
  onToggleSelectionMode: () => void;
}) {
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-end justify-between gap-3 border-b border-border/75">
      <Tabs
        variant="underline"
        size="md"
        bordered={false}
        aria-label="文件分类筛选"
        value={p.categoryFilter}
        onValueChange={(next) => p.onCategoryChange(next as LibraryCategory)}
        items={p.categoryTabItems}
        className="-mb-px"
      />
      <div
        data-testid="library-toolbar-controls"
        className="mb-1.5 flex min-w-0 max-w-full flex-wrap items-center gap-2"
      >
        <Select
          aria-label="按项目筛选"
          data-testid="library-project-filter"
          value={p.projectFilter}
          onValueChange={(next) => p.onProjectChange(next as LibraryProjectFilter)}
          options={p.projectFilterOptions}
          inputSize="sm"
          className="w-auto min-w-[116px] max-w-[180px]"
          selectClassName="h-8 min-w-0 truncate rounded-lg pl-2.5 pr-8 text-caption [@media(hover:none)]:min-h-11"
        />
        <fieldset
          aria-label="文件来源筛选"
          className="oc-surface-recessed m-0 inline-flex h-8 max-w-full shrink-0 items-center rounded-lg border-0 p-0.5 [@media(hover:none)]:min-h-11"
        >
          {SOURCE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={p.sourceFilter === opt.id}
              onClick={() => p.onSourceChange(opt.id)}
              className={cn(
                "h-full whitespace-nowrap rounded-md px-2.5 text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                p.sourceFilter === opt.id ? "oc-segmented-thumb font-medium text-fg" : "text-muted hover:text-fg",
              )}
            >
              {opt.label}
            </button>
          ))}
        </fieldset>
        <ViewModeSwitch effectiveViewMode={p.effectiveViewMode} onViewModeChange={p.onViewModeChange} />
        <Button
          variant={p.selectionMode ? "secondary" : "ghost"}
          size="sm"
          data-testid="library-batch-toggle"
          aria-pressed={p.selectionMode}
          onClick={p.onToggleSelectionMode}
          className="h-8 shrink-0 gap-1 whitespace-nowrap px-2.5 text-caption"
        >
          <CheckSquare size={14} aria-hidden="true" />
          <span>{p.selectionMode ? "退出多选" : "批量管理"}</span>
        </Button>
      </div>
    </div>
  );
}

function LibraryEmptyView({
  hasActiveFilter,
  uploading,
  onClearFilters,
  onTriggerUpload,
  onStartChatWithPrompt,
  onBackToChat,
}: {
  hasActiveFilter: boolean;
  uploading: boolean;
  onClearFilters: () => void;
  onTriggerUpload: () => void;
  onStartChatWithPrompt?: (prompt: string) => void;
  onBackToChat?: () => void;
}) {
  return (
    <div data-testid="library-empty-state" className="rounded-2xl border border-border bg-surface py-4">
      <EmptyState
        icon={FolderOpen}
        title={hasActiveFilter ? "没有匹配的文件" : "资料库还是空的"}
        hint={
          hasActiveFilter
            ? "尝试更换搜索关键词，或切换来源与文件分类筛选条件。"
            : "点击「上传文件」或将文件拖拽到此处添加参考资料，在对话里发送的文档与文件，以及助手生成的报告、图表、网页与代码，都会自动沉淀到这里。"
        }
        action={
          hasActiveFilter ? (
            <Button variant="secondary" size="sm" onClick={onClearFilters}>
              清除筛选
            </Button>
          ) : (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="secondary" size="sm" loading={uploading} onClick={onTriggerUpload}>
                {!uploading && <Upload size={14} aria-hidden="true" />}
                上传文件
              </Button>
              {(onStartChatWithPrompt || onBackToChat) && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    if (onStartChatWithPrompt) {
                      onStartChatWithPrompt("请帮我整理一份结构化调研报告，并导出为可下载的文档文件。");
                    } else {
                      onBackToChat?.();
                    }
                  }}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  新建会话
                </Button>
              )}
            </div>
          )
        }
      />
    </div>
  );
}

export type LibraryContentBodyProps = {
  loading: boolean;
  filteredAssets: ProjectAsset[];
  dateGroups: AssetDateGroup[];
  effectiveViewMode: ViewMode;
  galleryMode: boolean;
  hasActiveFilter: boolean;
  uploading: boolean;
  sessionTitleMap: ReadonlyMap<string, string>;
  projectMap: ReadonlyMap<string, LibraryProjectOption>;
  showUnassignedProjectBadge: boolean;
  selectionMode: boolean;
  selectedIds: ReadonlySet<string>;
  pinningIds: ReadonlySet<string>;
  mutatingIds: ReadonlySet<string>;
  onClearFilters: () => void;
  onTriggerUpload: () => void;
  onStartChatWithPrompt?: (prompt: string) => void;
  onBackToChat?: () => void;
  onToggleSelect: (assetId: string) => void;
  onPreview: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onQuoteInChat?: (asset: ProjectAsset) => void;
  onQuoteInNewChat?: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onOpenVersions: (asset: ProjectAsset) => void;
  onTogglePin: (asset: ProjectAsset) => void;
  onRename: (asset: ProjectAsset) => void;
  onDelete: (asset: ProjectAsset) => void;
};

export function LibraryContentBody(p: LibraryContentBodyProps) {
  if (p.loading) {
    return (
      <div className="py-2">
        <ListSkeleton rows={6} />
      </div>
    );
  }
  if (p.filteredAssets.length === 0) {
    return (
      <LibraryEmptyView
        hasActiveFilter={p.hasActiveFilter}
        uploading={p.uploading}
        onClearFilters={p.onClearFilters}
        onTriggerUpload={p.onTriggerUpload}
        onStartChatWithPrompt={p.onStartChatWithPrompt}
        onBackToChat={p.onBackToChat}
      />
    );
  }

  const sharedItemProps = (asset: ProjectAsset) => ({
    asset,
    category: classifyAssetCategory(asset),
    sessionTitle: asset.sessionId ? p.sessionTitleMap.get(asset.sessionId) : undefined,
    project: asset.projectId ? (p.projectMap.get(asset.projectId) ?? null) : null,
    showUnassignedProject: p.showUnassignedProjectBadge,
    selectionMode: p.selectionMode,
    selected: p.selectedIds.has(asset.id),
    onToggleSelect: p.onToggleSelect,
    pinning: p.pinningIds.has(asset.id),
    mutating: p.mutatingIds.has(asset.id),
    onPreview: p.onPreview,
    onCopyPath: p.onCopyPath,
    onQuoteInChat: p.onQuoteInChat,
    onQuoteInNewChat: p.onQuoteInNewChat,
    onOpenSession: p.onOpenSession,
    onOpenVersions: p.onOpenVersions,
    onTogglePin: p.onTogglePin,
    onRename: p.onRename,
    onDelete: p.onDelete,
  });

  if (p.effectiveViewMode === "list") {
    return (
      <div className="flex flex-col gap-6" data-testid="library-list-view">
        {p.dateGroups.map((group) => (
          <section key={group.key} aria-label={`${group.label} (${group.items.length})`}>
            <div className="mb-1.5 flex items-center gap-1.5 px-0.5 text-meta font-medium text-muted">
              <span>{group.label}</span>
              <span className="text-caption tabular-nums text-faint">({group.items.length})</span>
            </div>
            <ul className="divide-y divide-border/50 border-t border-border/60 sm:divide-y-0">
              {group.items.map((asset) => (
                <LibraryListRow key={asset.id} {...sharedItemProps(asset)} />
              ))}
            </ul>
          </section>
        ))}
      </div>
    );
  }

  return (
    <div
      data-testid="library-grid-view"
      className="grid grid-cols-2 gap-3 max-[379px]:gap-2 sm:gap-3.5 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5"
    >
      {p.filteredAssets.map((asset) => (
        <LibraryGridCard key={asset.id} {...sharedItemProps(asset)} galleryMode={p.galleryMode} />
      ))}
    </div>
  );
}
