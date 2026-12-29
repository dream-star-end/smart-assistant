import {
  ArrowLeft,
  Check,
  Info,
  RefreshCw,
  Search,
  Upload,
  X,
} from "lucide-react";
import { type ChangeEvent, type ReactElement, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { AuthSession, ProjectAsset, Session } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  buttonVariants,
  IconButton,
  Spinner,
  type SelectOption,
  type TabItem,
  WorkspacePageShell,
  useConfirm,
  usePrompt,
  useToast,
} from "../ui";
import { AssetPreviewModal } from "./AssetPreviewModal";
import { AssetVersionHistoryModal } from "./AssetVersionHistoryModal";
import { LibraryBatchBar } from "./LibraryBatchBar";
import { LibraryDropOverlay, LibraryUploadProgressBanner } from "./LibraryUploadProgress";
import { LibraryContentBody, LibraryToolbar } from "./LibraryWorkspaceSections";
import {
  type AssetDateGroup,
  buildQuotePrompt,
  CATEGORY_TABS,
  classifyAssetCategory,
  groupAssetsByDate,
  type LibraryAttachToChatOptions,
  type LibraryCategory,
  type LibraryChatFileRef,
  type LibraryProjectFilter,
  type LibraryProjectOption,
  type LibrarySourceFilter,
  readStoredViewMode,
  toLibraryChatFileRef,
  type ViewMode,
  writeStoredViewMode,
} from "./libraryUtils";
import {
  useAuthIdentity,
  useLibraryAssetsData,
  useLibraryBatchSelection,
  useLibraryProjects,
  useLibraryUpload,
} from "./useLibraryHooks";

export {
  type AssetDateGroup,
  buildQuotePrompt,
  classifyAssetCategory,
  groupAssetsByDate,
  type LibraryAttachToChatOptions,
  type LibraryCategory,
  type LibraryChatFileRef,
  type LibraryProjectFilter,
  type LibraryProjectOption,
  type LibrarySourceFilter,
  toLibraryChatFileRef,
};

export interface LibraryWorkspaceViewProps {
  auth: AuthSession;
  sessions?: Pick<Session, "id" | "title">[];
  /** 可选项目列表（用于项目筛选与归属标签）；未传时组件自动调用 listChatProjects 拉取。 */
  projects?: ReadonlyArray<LibraryProjectOption>;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  /** 将资料库文件以结构化文件 Chip 附加到对话输入框（默认附加到当前会话，不丢上下文）。 */
  onAttachAssetToChat?: (file: LibraryChatFileRef, options?: LibraryAttachToChatOptions) => void;
  onStartChatWithPrompt?: (prompt: string) => void;
  onBackToChat?: () => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
}

function LibraryHeaderRight({
  uploadInputId,
  searchInputRef,
  query,
  loading,
  uploading,
  uploadLabel,
  onQueryChange,
  onClearQuery,
  onReload,
  onFileInputChange,
}: {
  uploadInputId: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  loading: boolean;
  uploading: boolean;
  uploadLabel: string;
  onQueryChange: (val: string) => void;
  onClearQuery: () => void;
  onReload: () => void;
  onFileInputChange: (e: ChangeEvent<HTMLInputElement>) => void;
}) {
  return (
    <>
      <input
        id={uploadInputId}
        type="file"
        multiple
        disabled={uploading}
        tabIndex={-1}
        data-testid="library-upload-input"
        aria-label="选择上传文件"
        className="sr-only"
        onChange={onFileInputChange}
      />
      <div className="relative hidden w-48 sm:block md:w-60">
        <Search size={14} strokeWidth={1.75} aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
        <input
          ref={searchInputRef}
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="搜索文件…"
          aria-label="搜索文件"
          className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-body"
        />
        {query && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={onClearQuery}
            className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      <IconButton
        aria-label="刷新资料库"
        title="刷新资料库"
        variant="ghost"
        size="sm"
        shape="square"
        disabled={loading}
        onClick={onReload}
        className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg max-md:size-11 [@media(hover:none)]:size-11"
      >
        <RefreshCw size={15} className={loading ? "animate-spin" : undefined} aria-hidden="true" />
      </IconButton>
      <label
        htmlFor={uploadInputId}
        tabIndex={uploading ? -1 : 0}
        aria-disabled={uploading || undefined}
        data-testid="library-upload-trigger"
        className={cn(
          buttonVariants({ variant: "primary", size: "sm" }),
          "shrink-0 cursor-pointer gap-1.5 max-md:min-h-11 [@media(hover:none)]:min-h-11",
          uploading && "pointer-events-none opacity-60",
        )}
      >
        {uploading ? <Spinner size={14} /> : <Upload size={14} aria-hidden="true" />}
        <span>{uploadLabel}</span>
      </label>
    </>
  );
}

function useLibraryAssetMutations(params: {
  auth: AuthSession;
  setAssets: React.Dispatch<React.SetStateAction<ProjectAsset[]>>;
  setPreviewAsset: React.Dispatch<React.SetStateAction<ProjectAsset | null>>;
}) {
  const { auth, setAssets, setPreviewAsset } = params;
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();
  const [promptText, promptEl] = usePrompt();
  const [pinningIds, setPinningIds] = useState<Set<string>>(() => new Set());
  const [mutatingIds, setMutatingIds] = useState<Set<string>>(() => new Set());

  const handleTogglePin = useCallback(
    async (asset: ProjectAsset) => {
      const nextPinned = !asset.pinned;
      setPinningIds((prev) => new Set(prev).add(asset.id));
      setAssets((cur) => cur.map((item) => (item.id === asset.id ? { ...item, pinned: nextPinned } : item)));
      try {
        const updated = await api.patchProjectAsset(auth, asset.id, { pinned: nextPinned });
        setAssets((cur) => cur.map((item) => (item.id === asset.id ? updated : item)));
        toast(nextPinned ? "已置顶为常用文件" : "已取消常用置顶", "success");
      } catch (err) {
        setAssets((cur) => cur.map((item) => (item.id === asset.id ? { ...item, pinned: asset.pinned } : item)));
        toast(apiErrorMessage(err, "更新置顶状态失败", "toast"), "error");
      } finally {
        setPinningIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      }
    },
    [auth, setAssets, toast],
  );

  const handleRename = useCallback(
    async (asset: ProjectAsset) => {
      const nextName = await promptText({ title: "重命名文件", initial: asset.name, placeholder: "请输入新的文件名称", confirmText: "保存", maxLength: 180 });
      const trimmed = nextName?.trim();
      if (!trimmed || trimmed === asset.name) return;
      setMutatingIds((prev) => new Set(prev).add(asset.id));
      try {
        const updated = await api.patchProjectAsset(auth, asset.id, { name: trimmed });
        setAssets((cur) => cur.map((item) => (item.id === asset.id ? updated : item)));
        setPreviewAsset((cur) => (cur && cur.id === asset.id ? updated : cur));
        toast(`已重命名为「${updated.name}」`, "success");
      } catch (err) {
        toast(apiErrorMessage(err, "重命名文件失败", "toast"), "error");
      } finally {
        setMutatingIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      }
    },
    [auth, promptText, setAssets, setPreviewAsset, toast],
  );

  const handleDelete = useCallback(
    async (asset: ProjectAsset) => {
      const choice = await confirm({
        title: `删除文件「${asset.name}」？`,
        body: "删除后将从资料库移除，该文件的所有历史版本也会一并清除且不可恢复。",
        confirmText: "删除",
        danger: true,
      });
      if (choice !== true) return;
      setMutatingIds((prev) => new Set(prev).add(asset.id));
      try {
        await api.deleteProjectAsset(auth, asset.id);
        setAssets((cur) => cur.filter((item) => item.id !== asset.id));
        setPreviewAsset((cur) => (cur && cur.id === asset.id ? null : cur));
        toast(`已删除「${asset.name}」`, "success");
      } catch (err) {
        toast(apiErrorMessage(err, "删除文件失败", "toast"), "error");
      } finally {
        setMutatingIds((prev) => {
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
      }
    },
    [auth, confirm, setAssets, setPreviewAsset, toast],
  );

  return { confirm, confirmEl, promptEl, pinningIds, mutatingIds, handleTogglePin, handleRename, handleDelete };
}

function useLibraryItemActions(params: {
  auth: AuthSession;
  setAssets: React.Dispatch<React.SetStateAction<ProjectAsset[]>>;
  setPreviewAsset: React.Dispatch<React.SetStateAction<ProjectAsset | null>>;
  onAttachAssetToChat?: (file: LibraryChatFileRef, options?: LibraryAttachToChatOptions) => void;
  onStartChatWithPrompt?: (prompt: string) => void;
}) {
  const { auth, setAssets, setPreviewAsset, onAttachAssetToChat, onStartChatWithPrompt } = params;
  const toast = useToast();
  const mutations = useLibraryAssetMutations({ auth, setAssets, setPreviewAsset });
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopyPath = useCallback(
    async (asset: ProjectAsset) => {
      const text = asset.containerPath || asset.url || asset.name;
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
        setCopiedId(asset.id);
        toast("已复制文件路径", "success");
        setTimeout(() => setCopiedId((cur) => (cur === asset.id ? null : cur)), 1800);
      } catch {
        toast("复制失败，请手动选择路径", "error");
      }
    },
    [toast],
  );

  const handleQuoteInChat = useCallback(
    (asset: ProjectAsset) => {
      if (onAttachAssetToChat) onAttachAssetToChat(toLibraryChatFileRef(asset), { target: "current" });
      else onStartChatWithPrompt?.(buildQuotePrompt(asset));
    },
    [onAttachAssetToChat, onStartChatWithPrompt],
  );

  const handleQuoteInNewChat = useCallback(
    (asset: ProjectAsset) => onAttachAssetToChat?.(toLibraryChatFileRef(asset), { target: "new" }),
    [onAttachAssetToChat],
  );

  return { ...mutations, copiedId, handleCopyPath, handleQuoteInChat, handleQuoteInNewChat };
}

function useLibraryFilters() {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<LibrarySourceFilter>("all");
  const [projectFilter, setProjectFilter] = useState<LibraryProjectFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<LibraryCategory>("all");
  const [viewMode, setViewModeState] = useState<ViewMode>(readStoredViewMode);
  const [imageTabViewOverride, setImageTabViewOverride] = useState<ViewMode | null>(null);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 140);
    return () => clearTimeout(timer);
  }, [query]);

  const setViewMode = useCallback(
    (next: ViewMode) => {
      if (categoryFilter === "image") {
        setImageTabViewOverride(next);
        return;
      }
      setViewModeState(next);
      writeStoredViewMode(next);
    },
    [categoryFilter],
  );

  const handleCategoryChange = useCallback((nextCat: LibraryCategory) => {
    setCategoryFilter(nextCat);
    setImageTabViewOverride(null);
  }, []);

  const clearAllFilters = useCallback(() => {
    setQuery("");
    setDebouncedQuery("");
    setSourceFilter("all");
    setProjectFilter("all");
    setCategoryFilter("all");
    setImageTabViewOverride(null);
  }, []);

  const clearQuery = useCallback(() => {
    setQuery("");
    setDebouncedQuery("");
  }, []);

  const effectiveViewMode: ViewMode = categoryFilter === "image" ? (imageTabViewOverride ?? "grid") : viewMode;
  const hasActiveFilter = Boolean(query.trim()) || sourceFilter !== "all" || projectFilter !== "all" || categoryFilter !== "all";

  return {
    query, setQuery, debouncedQuery, clearQuery,
    sourceFilter, setSourceFilter, projectFilter, setProjectFilter,
    categoryFilter, handleCategoryChange, effectiveViewMode, setViewMode,
    hasActiveFilter, clearAllFilters,
  };
}

function useLibraryDerivedState(params: {
  assets: ProjectAsset[];
  projectFilter: LibraryProjectFilter;
  categoryFilter: LibraryCategory;
  effectiveProjects: ReadonlyArray<LibraryProjectOption>;
  sessions?: Pick<Session, "id" | "title">[];
}) {
  const { assets, projectFilter, categoryFilter, effectiveProjects, sessions } = params;
  const sessionTitleMap = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s.title])), [sessions]);
  const projectScopedAssets = useMemo(() => {
    if (projectFilter === "all") return assets;
    if (projectFilter === "none") return assets.filter((a) => !a.projectId);
    return assets.filter((a) => a.projectId === projectFilter);
  }, [assets, projectFilter]);

  const categoryCounts = useMemo(() => {
    const counts: Record<LibraryCategory, number> = { all: projectScopedAssets.length, document: 0, image: 0, code: 0, spreadsheet: 0, media: 0, other: 0 };
    for (const asset of projectScopedAssets) counts[classifyAssetCategory(asset)] += 1;
    return counts;
  }, [projectScopedAssets]);

  const filteredAssets = useMemo(() => {
    if (categoryFilter === "all") return projectScopedAssets;
    return projectScopedAssets.filter((a) => classifyAssetCategory(a) === categoryFilter);
  }, [projectScopedAssets, categoryFilter]);

  const dateGroups = useMemo(() => groupAssetsByDate(filteredAssets), [filteredAssets]);
  const projectFilterOptions = useMemo<SelectOption[]>(
    () => [{ value: "all", label: "全部项目" }, ...effectiveProjects.map((p) => ({ value: p.id, label: p.name })), { value: "none", label: "未归属" }],
    [effectiveProjects],
  );
  const categoryTabItems = useMemo<TabItem[]>(
    () =>
      CATEGORY_TABS.map((tab) => ({
        value: tab.id,
        label: (
          <>
            <span>{tab.label}</span>
            {tab.id !== "all" && categoryCounts[tab.id] > 0 && <span className="text-caption tabular-nums text-faint">{categoryCounts[tab.id]}</span>}
          </>
        ),
      })),
    [categoryCounts],
  );

  return { sessionTitleMap, filteredAssets, dateGroups, projectFilterOptions, categoryTabItems };
}

function MobileSearchBox({
  inputRef,
  query,
  onChange,
  onClear,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  onChange: (v: string) => void;
  onClear: () => void;
}) {
  return (
    <div className="relative sm:hidden">
      <Search size={15} strokeWidth={1.75} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
      <input
        ref={inputRef}
        type="search"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        placeholder="搜索文件名…"
        aria-label="移动端搜索文件"
        className="oc-field-control h-11 w-full rounded-xl border border-border-control/30 pl-9 pr-9 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
      />
      {query && (
        <button
          type="button"
          aria-label="清空移动端搜索"
          onClick={onClear}
          className="absolute right-0.5 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg max-md:size-11 [@media(hover:none)]:size-11"
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function LibraryTruncationNotice({
  visible,
  fetchedIsSearch,
  fetchedLimit,
  canLoadMore,
  loadingMore,
  exhaustedCap,
  onLoadMore,
  onFocusSearch,
}: {
  visible: boolean;
  fetchedIsSearch: boolean;
  fetchedLimit: number;
  canLoadMore?: boolean;
  loadingMore?: boolean;
  exhaustedCap?: boolean;
  onLoadMore?: () => void;
  onFocusSearch?: () => void;
}) {
  if (!visible) return null;
  return (
    <output data-testid="library-truncation-notice" className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-hover/45 px-3.5 py-2 text-caption text-muted">
      <span className="flex min-w-0 items-center gap-2">
        <Info size={14} className="shrink-0 text-faint" aria-hidden="true" />
        <span className="min-w-0">
          {fetchedIsSearch
            ? `当前仅显示前 ${fetchedLimit} 条匹配结果，可通过更精确的关键词或筛选缩小范围。`
            : exhaustedCap
              ? `已达单次展示上限（最近 ${fetchedLimit} 条文件），可通过搜索或按项目/来源筛选快速定位更早文件。`
              : `当前仅显示最近 ${fetchedLimit} 条文件，可通过搜索或筛选缩小范围，或继续加载更早记录。`}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        {canLoadMore && onLoadMore && (
          <Button
            size="sm"
            variant="secondary"
            loading={loadingMore}
            onClick={onLoadMore}
            data-testid="library-load-more-btn"
            className="h-7 px-2.5 text-caption"
          >
            加载更多
          </Button>
        )}
        {onFocusSearch && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onFocusSearch}
            className="h-7 px-2 text-caption text-accent"
          >
            搜索定位
          </Button>
        )}
      </span>
    </output>
  );
}

function LibraryTitleBlock({ onBackToChat }: { onBackToChat?: () => void }) {
  return (
    <>
      {onBackToChat && (
        <IconButton aria-label="返回对话" title="返回对话" variant="ghost" size="sm" shape="square" onClick={onBackToChat} className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg">
          <ArrowLeft size={16} />
        </IconButton>
      )}
      <h1 className="truncate text-title font-semibold tracking-tight text-fg">资料库</h1>
    </>
  );
}

function LibraryModals(p: {
  auth: AuthSession;
  previewAsset: ProjectAsset | null;
  versionHistoryAsset: ProjectAsset | null;
  projectMap: ReadonlyMap<string, LibraryProjectOption>;
  sessionTitleMap: ReadonlyMap<string, string>;
  mutatingIds: ReadonlySet<string>;
  canQuoteInChat: boolean;
  onClosePreview: () => void;
  onCloseVersions: () => void;
  onOpenVersions: (asset: ProjectAsset) => void;
  onQuoteInChat: (asset: ProjectAsset) => void;
  onCopyPath: (asset: ProjectAsset) => void;
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  onRename: (asset: ProjectAsset) => void;
  onDelete: (asset: ProjectAsset) => void;
  onRestored: (res: { asset: ProjectAsset; created: boolean }) => void;
}) {
  return (
    <>
      <AssetPreviewModal
        asset={p.previewAsset}
        project={p.previewAsset?.projectId ? (p.projectMap.get(p.previewAsset.projectId) ?? null) : null}
        mutating={p.previewAsset ? p.mutatingIds.has(p.previewAsset.id) : false}
        onClose={p.onClosePreview}
        onQuoteInChat={p.canQuoteInChat ? p.onQuoteInChat : undefined}
        onCopyPath={p.onCopyPath}
        onOpenSession={p.onOpenSession}
        onOpenVersions={p.onOpenVersions}
        onRename={p.onRename}
        onDelete={p.onDelete}
      />
      <AssetVersionHistoryModal
        auth={p.auth}
        asset={p.versionHistoryAsset}
        sessionTitleMap={p.sessionTitleMap}
        onClose={p.onCloseVersions}
        onOpenSession={p.onOpenSession}
        onRestored={p.onRestored}
      />
    </>
  );
}

function useLibraryController(props: LibraryWorkspaceViewProps) {
  const { auth, sessions, projects, onAttachAssetToChat, onStartChatWithPrompt } = props;
  const { authIdentityKey, authIdentityRef } = useAuthIdentity(auth);
  const { effectiveProjects, projectMap } = useLibraryProjects({ auth, authIdentityKey, authIdentityRef, projects });
  const filters = useLibraryFilters();
  const [previewAsset, setPreviewAsset] = useState<ProjectAsset | null>(null);
  const [versionHistoryAsset, setVersionHistoryAsset] = useState<ProjectAsset | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const triggerReload = useCallback(() => setReloadNonce((n) => n + 1), []);

  const data = useLibraryAssetsData({
    auth, authIdentityKey, authIdentityRef,
    debouncedQuery: filters.debouncedQuery, sourceFilter: filters.sourceFilter, projectFilter: filters.projectFilter, reloadNonce,
  });
  const upload = useLibraryUpload({
    auth, authIdentityRef, projectFilter: filters.projectFilter, onSuccessReload: triggerReload, setError: data.setError,
  });
  const actions = useLibraryItemActions({
    auth, setAssets: data.setAssets, setPreviewAsset, onAttachAssetToChat, onStartChatWithPrompt,
  });
  const derived = useLibraryDerivedState({
    assets: data.assets, projectFilter: filters.projectFilter, categoryFilter: filters.categoryFilter, effectiveProjects, sessions,
  });
  const batch = useLibraryBatchSelection({
    auth, filteredAssets: derived.filteredAssets, projectMap, setAssets: data.setAssets, setPreviewAsset, confirm: actions.confirm,
    loading: data.loading, listGroups: filters.effectiveViewMode === "list" ? derived.dateGroups : null,
  });

  const handleVersionRestored = useCallback(
    ({ asset: restored, created }: { asset: ProjectAsset; created: boolean }) => {
      triggerReload();
      const bump = (cur: ProjectAsset | null) =>
        cur ? { ...restored, versionCount: (cur.versionCount ?? 1) + (created ? 1 : 0) } : null;
      setVersionHistoryAsset(bump);
      setPreviewAsset((cur) =>
        cur && (cur.id === restored.id || (cur.containerPath && cur.containerPath === restored.containerPath)) ? bump(cur) : cur,
      );
    },
    [triggerReload],
  );

  return {
    effectiveProjects, projectMap, filters, previewAsset, setPreviewAsset,
    versionHistoryAsset, setVersionHistoryAsset, triggerReload,
    data, upload, actions, derived, batch, handleVersionRestored,
  };
}

function LibraryStatusBanners({
  c,
  searchInputRef,
  mobileSearchInputRef,
}: {
  c: ReturnType<typeof useLibraryController>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  mobileSearchInputRef: React.RefObject<HTMLInputElement | null>;
}) {
  return (
    <>
      {c.upload.uploadProgress && (
        <LibraryUploadProgressBanner progress={c.upload.uploadProgress} onCancel={c.upload.cancelUpload} />
      )}
      {c.data.error && (
        <Alert tone="danger">
          <div className="flex items-center justify-between gap-3">
            <span>{c.data.error}</span>
            <Button size="sm" variant="secondary" onClick={c.triggerReload}>
              <RefreshCw size={13} className="mr-1.5" />
              重试
            </Button>
          </div>
        </Alert>
      )}
      <LibraryTruncationNotice
        visible={!c.data.loading && !c.data.error && (c.data.assets.length >= c.data.fetchedLimit || c.data.exhaustedCap)}
        fetchedIsSearch={c.data.fetchedIsSearch}
        fetchedLimit={c.data.fetchedLimit}
        canLoadMore={c.data.canLoadMore}
        loadingMore={c.data.loadingMore}
        exhaustedCap={c.data.exhaustedCap}
        onLoadMore={c.data.loadMore}
        onFocusSearch={() => {
          const el = searchInputRef.current ?? mobileSearchInputRef.current;
          el?.focus();
          el?.select();
        }}
      />
    </>
  );
}

function LibraryMainSection(p: {
  c: ReturnType<typeof useLibraryController>;
  uploadInputId: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  mobileSearchInputRef: React.RefObject<HTMLInputElement | null>;
  canQuoteInChat: boolean;
  onStartChatWithPrompt?: (prompt: string) => void;
  onBackToChat?: () => void;
  onAttachAssetToChat?: LibraryWorkspaceViewProps["onAttachAssetToChat"];
  onOpenSession?: LibraryWorkspaceViewProps["onOpenSession"];
}) {
  const { c, uploadInputId, mobileSearchInputRef, canQuoteInChat } = p;
  return (
    <div data-testid="library-dropzone" className="relative flex min-w-0 w-full flex-col gap-5" {...c.upload.dragHandlers}>
      <LibraryDropOverlay visible={c.upload.dragOver} />
      <MobileSearchBox inputRef={mobileSearchInputRef} query={c.filters.query} onChange={c.filters.setQuery} onClear={c.filters.clearQuery} />
      <LibraryToolbar
        categoryFilter={c.filters.categoryFilter}
        categoryTabItems={c.derived.categoryTabItems}
        projectFilter={c.filters.projectFilter}
        projectFilterOptions={c.derived.projectFilterOptions}
        sourceFilter={c.filters.sourceFilter}
        effectiveViewMode={c.filters.effectiveViewMode}
        selectionMode={c.batch.selectionMode}
        onCategoryChange={c.filters.handleCategoryChange}
        onProjectChange={c.filters.setProjectFilter}
        onSourceChange={c.filters.setSourceFilter}
        onViewModeChange={c.filters.setViewMode}
        onToggleSelectionMode={c.batch.toggleSelectionMode}
      />
      <LibraryStatusBanners
        c={c}
        searchInputRef={p.searchInputRef}
        mobileSearchInputRef={p.mobileSearchInputRef}
      />
      <LibraryContentBody
        loading={c.data.loading}
        filteredAssets={c.derived.filteredAssets}
        dateGroups={c.derived.dateGroups}
        effectiveViewMode={c.filters.effectiveViewMode}
        galleryMode={c.filters.categoryFilter === "image"}
        hasActiveFilter={c.filters.hasActiveFilter}
        uploading={c.upload.uploading}
        uploadInputId={uploadInputId}
        sessionTitleMap={c.derived.sessionTitleMap}
        projectMap={c.projectMap}
        showUnassignedProjectBadge={c.effectiveProjects.length > 0 || c.filters.projectFilter === "none"}
        selectionMode={c.batch.selectionMode}
        selectedIds={c.batch.selectedIds}
        pinningIds={c.actions.pinningIds}
        mutatingIds={c.actions.mutatingIds}
        onClearFilters={c.filters.clearAllFilters}
        onStartChatWithPrompt={p.onStartChatWithPrompt}
        onBackToChat={p.onBackToChat}
        onToggleSelect={c.batch.toggleSelectAsset}
        onPreview={c.setPreviewAsset}
        onCopyPath={c.actions.handleCopyPath}
        onQuoteInChat={canQuoteInChat ? c.actions.handleQuoteInChat : undefined}
        onQuoteInNewChat={p.onAttachAssetToChat ? c.actions.handleQuoteInNewChat : undefined}
        onOpenSession={p.onOpenSession}
        onOpenVersions={c.setVersionHistoryAsset}
        onTogglePin={c.actions.handleTogglePin}
        onRename={c.actions.handleRename}
        onDelete={c.actions.handleDelete}
      />
      {c.batch.selectionMode && (
        <LibraryBatchBar
          selectedAssets={c.batch.selectedVisibleAssets}
          totalFilteredCount={c.batch.totalFilteredCount}
          allSelected={c.batch.allFilteredSelected}
          projects={c.effectiveProjects}
          targetProjectId={c.batch.batchTargetProject}
          assigning={c.batch.batchAssigning}
          deleting={c.batch.batchDeleting}
          onTargetProjectChange={c.batch.setBatchTargetProject}
          onToggleSelectAll={c.batch.toggleSelectAllFiltered}
          onBatchAssign={() => void c.batch.handleBatchAssign()}
          onBatchDelete={() => void c.batch.handleBatchDelete()}
          onExit={c.batch.exitSelectionMode}
        />
      )}
    </div>
  );
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.getAttribute("role") === "combobox" || target.hasAttribute("data-oc-select-trigger")) {
    return true;
  }
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function hasOpenOverlay(): boolean {
  return Boolean(
    document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'),
  );
}

function useLibraryKeyboardShortcuts(params: {
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  mobileSearchInputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  clearQuery: () => void;
  modalOpen: boolean;
}) {
  const { searchInputRef, mobileSearchInputRef, query, clearQuery, modalOpen } = params;
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || modalOpen || hasOpenOverlay()) return;

      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;
        const targetInput = searchInputRef.current ?? mobileSearchInputRef.current;
        if (!targetInput) return;
        e.preventDefault();
        targetInput.focus();
        targetInput.select();
        return;
      }

      if (e.key === "Escape") {
        const activeEl = document.activeElement;
        const isSearchFocused =
          (searchInputRef.current !== null && activeEl === searchInputRef.current) ||
          (mobileSearchInputRef.current !== null && activeEl === mobileSearchInputRef.current);
        if (!isSearchFocused && !query) return;
        e.preventDefault();
        if (query) {
          clearQuery();
        } else if (isSearchFocused && activeEl instanceof HTMLElement) {
          activeEl.blur();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [searchInputRef, mobileSearchInputRef, query, clearQuery, modalOpen]);
}

export function LibraryWorkspaceView(props: LibraryWorkspaceViewProps): ReactElement {
  const uploadInputId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const mobileSearchInputRef = useRef<HTMLInputElement>(null);
  const c = useLibraryController(props);
  useLibraryKeyboardShortcuts({
    searchInputRef,
    mobileSearchInputRef,
    query: c.filters.query,
    clearQuery: c.filters.clearQuery,
    modalOpen: Boolean(c.previewAsset || c.versionHistoryAsset),
  });
  const uploadLabel = c.upload.uploadProgress
    ? `上传中 ${c.upload.uploadProgress.currentIndex}/${c.upload.uploadProgress.total}`
    : c.upload.uploading ? "上传中…" : "上传文件";
  const canQuoteInChat = Boolean(props.onAttachAssetToChat || props.onStartChatWithPrompt);

  return (
    <WorkspacePageShell
      data-testid="library-workspace"
      maxWidth="wide"
      onOpenMobileNav={props.onOpenMobileNav}
      sidebarCollapsed={props.sidebarCollapsed}
      onExpandSidebar={props.onExpandSidebar}
      sessionUnreadCount={props.sessionUnreadCount}
      title={<LibraryTitleBlock onBackToChat={props.onBackToChat} />}
      count={
        <>
          <span data-testid="library-total-badge" className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-hover px-2 text-caption font-medium tabular-nums text-muted">
            {c.derived.filteredAssets.length}
          </span>
          {c.actions.copiedId && (
            <span className="hidden items-center gap-1 text-caption text-success sm:inline-flex">
              <Check size={12} aria-hidden="true" />
              已复制
            </span>
          )}
        </>
      }
      headerRight={
        <LibraryHeaderRight
          uploadInputId={uploadInputId}
          searchInputRef={searchInputRef}
          query={c.filters.query}
          loading={c.data.loading}
          uploading={c.upload.uploading}
          uploadLabel={uploadLabel}
          onQueryChange={c.filters.setQuery}
          onClearQuery={c.filters.clearQuery}
          onReload={c.triggerReload}
          onFileInputChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = "";
            void c.upload.uploadFiles(picked);
          }}
        />
      }
    >
      <LibraryMainSection
        c={c}
        uploadInputId={uploadInputId}
        searchInputRef={searchInputRef}
        mobileSearchInputRef={mobileSearchInputRef}
        canQuoteInChat={canQuoteInChat}
        onStartChatWithPrompt={props.onStartChatWithPrompt}
        onBackToChat={props.onBackToChat}
        onAttachAssetToChat={props.onAttachAssetToChat}
        onOpenSession={props.onOpenSession}
      />
      <LibraryModals
        auth={props.auth}
        previewAsset={c.previewAsset}
        versionHistoryAsset={c.versionHistoryAsset}
        projectMap={c.projectMap}
        sessionTitleMap={c.derived.sessionTitleMap}
        mutatingIds={c.actions.mutatingIds}
        canQuoteInChat={canQuoteInChat}
        onClosePreview={() => c.setPreviewAsset(null)}
        onCloseVersions={() => c.setVersionHistoryAsset(null)}
        onOpenVersions={c.setVersionHistoryAsset}
        onQuoteInChat={c.actions.handleQuoteInChat}
        onCopyPath={(a) => void c.actions.handleCopyPath(a)}
        onOpenSession={props.onOpenSession}
        onRename={(a) => void c.actions.handleRename(a)}
        onDelete={(a) => void c.actions.handleDelete(a)}
        onRestored={c.handleVersionRestored}
      />
      {c.actions.promptEl}
      {c.actions.confirmEl}
    </WorkspacePageShell>
  );
}

export default LibraryWorkspaceView;
