import {
  ArrowLeft,
  Images,
  Search,
  Brain,
  ChevronRight,
  CircleHelp,
  MoreHorizontal,
  PauseCircle,
  Plus,
  History,
  Settings2,
  Archive,
} from "lucide-react";
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import "./memoryGarden.css";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type { AuthSession } from "../../lib/types";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  type TabItem,
  Tabs,
  Tooltip,
  WorkspacePageShell,
  useConfirm,
} from "../ui";
import { MemoryAboutMeTab } from "./MemoryAboutMeTab";
import { MemoryAutomationModal, type MemorySettingsTab } from "./MemoryAutomationModal";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { MemoryListTab } from "./MemoryListTab";
import { MemoryPausedPanel } from "./MemoryPausedPanel";
import { MemoryProjectTab } from "./MemoryProjectTab";
import {
  type MemoryFileMetaExt,
  type MemorySessionNavigation,
  UNIFIED_MEMORY_AGENT_ID,
  memoryTitle,
} from "./MemoryShared";

const MemoryAlbum = lazy(() => import("./MemoryAlbum"));

export type MemoryWorkspaceTab = "long-term" | "about-me" | "projects";

export interface MemoryWorkspaceViewProps {
  auth: AuthSession | null;
  memorySession?: MemorySessionNavigation;
  /** 保留向后兼容签名；长期记忆已取消专家区分，统一读写 `UNIFIED_MEMORY_AGENT_ID`。 */
  agentId?: string;
  /** 保留向后兼容签名；不再渲染切换器。 */
  agents?: { id: string; name: string }[];
  /** 内嵌于设置中心弹窗时去掉 WorkspacePageShell 外框与重复顶栏，改用紧凑嵌入式顶栏。 */
  embedded?: boolean;
  /** 可选默认展示的一级 Tab（默认 long-term）。 */
  initialTab?: MemoryWorkspaceTab;
  /** 设置中心搜索直达指定记忆子视图。 */
  requestedTab?: { tab: MemoryWorkspaceTab; nonce: number } | null;
  /** 向外层壳（如设置中心）同步「关于我」未保存草稿状态。 */
  onUnsavedChange?: (dirty: boolean) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

/** Keep original deep links while presenting a unified, non-technical home. */
export function MemoryWorkspaceView(props: MemoryWorkspaceViewProps) {
  const generation = useAuthAccessGeneration(props.auth);
  if (!props.auth) {
    const emptyCard = (
      <div className="mx-auto mt-4 w-full max-w-md rounded-2xl border border-border bg-surface p-2">
        <EmptyState
          icon={Brain}
          title="登录后即可管理长期记忆"
          hint="查看与编辑专家共享的长期记忆、关于我偏好与项目记忆，都需要登录后才能访问。"
          action={
            props.onRequireLogin ? (
              <Button variant="primary" size="sm" onClick={props.onRequireLogin}>
                去登录
              </Button>
            ) : undefined
          }
        />
      </div>
    );
    if (props.embedded) {
      return (
        <div
          data-testid="memory-workspace"
          data-product-feature={PRODUCT_CAPABILITIES.memory.id}
          className="px-5 py-6 md:px-7"
        >
          {emptyCard}
        </div>
      );
    }
    return (
      <WorkspacePageShell
        data-testid="memory-workspace"
        data-product-feature={PRODUCT_CAPABILITIES.memory.id}
        title="记忆"
        maxWidth="reading"
        onOpenMobileNav={props.onOpenMobileNav}
        sidebarCollapsed={props.sidebarCollapsed}
        onExpandSidebar={props.onExpandSidebar}
        sessionUnreadCount={props.sessionUnreadCount}
        headerRight={
          props.onOpenHelp ? (
            <Tooltip content="怎么用" side="bottom">
              <IconButton
                size="sm"
                shape="square"
                aria-label="怎么用"
                onClick={() => props.onOpenHelp?.(PRODUCT_CAPABILITIES.memory.id)}
                className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:size-11"
              >
                <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
              </IconButton>
            </Tooltip>
          ) : undefined
        }
      >
        {emptyCard}
      </WorkspacePageShell>
    );
  }

  return <AuthenticatedMemoryWorkspace key={props.auth.snapshot?.().epoch ?? generation} {...props} auth={props.auth} />;
}

function useMemoryGarden(
  initialTab?: MemoryWorkspaceTab,
  requestedTab?: { tab: MemoryWorkspaceTab; nonce: number } | null,
) {
  const [view, setView] = useState<MemoryGardenView>(requestedTab?.tab ?? initialTab ?? "home");
  const lastRequestedNonceRef = useRef<number | null>(requestedTab?.nonce ?? null);
  const [searchSignal, setSearchSignal] = useState(0);
  const [settings, setSettings] = useState<MemorySettingsTab | null>(null);
  const [createSignal, setCreateSignal] = useState(0);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [openFileSignal, setOpenFileSignal] = useState<{ file: string; seq: number } | null>(null);
  const [loadedFiles, setLoadedFiles] = useState<MemoryFileMetaExt[] | null>(null);
  const [pausedSupported, setPausedSupported] = useState(false);
  const [personalRecall, setPersonalRecall] = useState<boolean>();
  const [albumSupported, setAlbumSupported] = useState(false);
  const receiveIndex = useCallback((files: MemoryFileMetaExt[], paused: boolean, recall?: boolean, media?: boolean) => {
    if (media != null) setAlbumSupported(media);
    setLoadedFiles(files);
    setPausedSupported(paused);
    setPersonalRecall(recall);
  }, []);
  const home = view === "home";
  const activeTab = view === "album" || view === "projects" || view === "about-me" ? view : "long-term";
  const personalFiles = useMemo(() => {
    if (!loadedFiles) return [];
    return loadedFiles.filter((file) => !file.expired && !file.paused && file.type === "user");
  }, [loadedFiles]);
  const counts = useMemo(() => {
    if (!loadedFiles) return null;
    const available = loadedFiles.filter((file) => !file.expired && !file.paused);
    const personal = available.filter((file) => file.type === "user").length;
    return { personal, habits: available.length - personal, all: available.length };
  }, [loadedFiles]);

  useEffect(() => {
    if (initialTab) setView(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (!requestedTab || requestedTab.nonce === lastRequestedNonceRef.current) return;
    lastRequestedNonceRef.current = requestedTab.nonce;
    setView(requestedTab.tab);
  }, [requestedTab]);

  const handleOpenMemoryFromReport = useCallback((file: MemoryFileMetaExt) => {
    setView("long-term");
    setOpenFileSignal((prev) => ({ file: file.file, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  const handleOpenMemoryInPlace = useCallback((file: MemoryFileMetaExt) => {
    setOpenFileSignal((prev) => ({ file: file.file, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  const handleAutomationChanged = useCallback(() => setRefreshSignal((n) => n + 1), []);
  return {
    view, setView, home, activeTab, settings, setSettings, counts, personalFiles, loadedFiles, receiveIndex, pausedSupported, albumSupported,
    personalRecall, setPersonalRecall, createSignal, setCreateSignal, refreshSignal, searchSignal, setSearchSignal,
    openFileSignal, handleOpenMemoryFromReport, handleOpenMemoryInPlace, handleAutomationChanged,
  };
}

type Garden = ReturnType<typeof useMemoryGarden>;

function GardenActions({
  garden,
  onOpenHelp,
  onNavigateView,
}: {
  garden: Garden;
  onOpenHelp?: MemoryWorkspaceViewProps["onOpenHelp"];
  onNavigateView: (next: MemoryGardenView, after?: () => void) => void;
}) {
  const { home, pausedSupported, setSearchSignal, setSettings, setCreateSignal } = garden;
  return (
    <>
      <IconButton
        size="sm" shape="square" aria-label="搜索记忆" title="搜索记忆"
        className="size-9 rounded-xl text-muted hover:bg-hover hover:text-fg max-sm:size-11"
        onClick={() => {
          onNavigateView("long-term", () => setSearchSignal((n) => n + 1));
        }}
      >
        <Search size={17} strokeWidth={1.8} />
      </IconButton>
      {!home && (
        <IconButton size="sm" shape="square" aria-label="记忆设置" title="记忆设置"
          data-testid="memory-automation-pill" onClick={() => setSettings("preferences")}
          className="size-9 shrink-0 rounded-lg text-muted hover:bg-hover max-sm:size-11">
          <Settings2 size={17} aria-hidden="true" />
        </IconButton>
      )}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            size="sm" shape="square" aria-label="更多记忆功能" title="更多"
            data-testid="memory-more-trigger"
            className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg max-sm:size-11"
          >
            <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[13rem]">
          {pausedSupported && (
            <DropdownMenuItem onSelect={() => onNavigateView("paused")}>
              <PauseCircle size={14} aria-hidden="true" />
              已暂停的记忆
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setSettings("activity")}>
            <History size={15} aria-hidden="true" />
            最近变化
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setSettings("archive")}>
            <Archive size={15} aria-hidden="true" />
            记忆回收站
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        type="button" variant="primary" size="sm" aria-label="添加记忆" title="添加记忆"
        data-testid="memory-quick-add"
        onClick={() => setCreateSignal((n) => n + 1)}
        className="garden-add oc-btn-tactile oc-btn-primary-craft h-9 shrink-0 gap-1 px-3 max-sm:size-11"
      >
        <Plus size={16} strokeWidth={2} aria-hidden="true" />
        <span>添加记忆</span>
      </Button>
      {onOpenHelp && (
        <Tooltip content="怎么用" side="bottom">
          <IconButton
            size="sm" shape="square" aria-label="怎么用"
            onClick={() => onOpenHelp(PRODUCT_CAPABILITIES.memory.id)}
            className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:size-11"
          >
            <CircleHelp size={16} strokeWidth={1.65} aria-hidden="true" />
          </IconButton>
        </Tooltip>
      )}
    </>
  );
}

function GardenNavigation({
  garden,
  onOpenHelp,
  onNavigateView,
}: {
  garden: Garden;
  onOpenHelp?: MemoryWorkspaceViewProps["onOpenHelp"];
  onNavigateView: (next: MemoryGardenView, after?: () => void) => void;
}) {
  const { view, home, counts, activeTab, personalRecall, setSettings } = garden;
  const tabs: TabItem[] = home ? [
    { value: "about-me", label: <Collection name="关于我" picture="heart" count={counts?.personal} /> },
    { value: "long-term", label: <Collection name="做事习惯" picture="notes" count={counts?.habits} /> },
    { value: "projects", label: <Collection name="项目约定" picture="folder" /> },
  ] : [
    { value: "long-term", label: "长期记忆" },
    { value: "about-me", label: "关于我" },
    { value: "projects", label: "项目约定" },
  ];
  if (garden.albumSupported) {
    tabs.push({ value: "album", label: home ? (
      <span className="garden-tile garden-album oc-surface-card">
        <Images size={28} strokeWidth={1.6} aria-hidden="true" />
        <span className="text-section font-semibold text-fg">记忆相册</span>
        <span aria-hidden="true" className="text-caption text-muted">素材与版本</span>
        <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
      </span>
    ) : "相册" });
  }
  return (
    <>
      <div className="garden-header">
        {!home && (
          <IconButton size="sm" shape="square" aria-label="返回我的记忆"
            onClick={() => onNavigateView("home")} className="size-9 shrink-0 rounded-lg hover:bg-hover max-sm:size-11">
            <ArrowLeft size={17} />
          </IconButton>
        )}
        <h2 className="text-title font-semibold tracking-tight text-fg">
          {home ? "我的记忆" : view === "paused" ? "已暂停" : view === "habits" ? "做事习惯" : view === "personal" ? "个人偏好"
            : view === "album" ? "记忆相册" : view === "projects" ? "项目约定" : view === "about-me" ? "关于我" : "全部记忆"}
        </h2>
        <GardenActions garden={garden} onOpenHelp={onOpenHelp} onNavigateView={onNavigateView} />
      </div>
      {home && (
        <section className="garden-hero oc-surface-card" aria-label="记忆概览">
          <img alt="" src="/memory-garden/book.webp" decoding="async" />
          <div>
            <h3 className="text-title font-semibold tracking-tight text-fg" aria-live="polite">
              {!counts ? "从简的记忆花园" : counts.all === 0 ? "让从简更了解你"
                : <>已记住 <strong>{counts.all}</strong> 条个人记忆</>}
            </h3>
            <p className="text-body text-muted">{personalRecall === false ? "已关闭自动参考，仍可主动查找。" : "你可以随时查看、修改或忘记它们。"}</p>
            <button type="button" className="garden-link garden-settings" data-testid="memory-automation-pill"
              aria-haspopup="dialog" onClick={() => setSettings("preferences")}>
              <Settings2 size={16} aria-hidden="true" />
              记忆设置 <ChevronRight size={15} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}
      <Tabs
        variant="underline"
        size="md"
        bordered={!home}
        idBase="memory-ws"
        aria-label="记忆视图切换"
        value={activeTab}
        onValueChange={(next) =>
          onNavigateView(next === "long-term" && home ? "habits" : (next as MemoryGardenView))
        }
        items={tabs}
        className={home ? "garden-collections" : undefined}
      />
    </>
  );
}

function AboutMePersonalMemoriesCard({
  personalFiles,
  counts,
  onNavigatePersonal,
  onOpenMemoryInPlace,
}: {
  personalFiles: ReturnType<typeof useMemoryGarden>["personalFiles"];
  counts: ReturnType<typeof useMemoryGarden>["counts"];
  onNavigatePersonal: () => void;
  onOpenMemoryInPlace: ReturnType<typeof useMemoryGarden>["handleOpenMemoryInPlace"];
}) {
  if (personalFiles.length === 0) {
    return (
      <button type="button" className="garden-link mt-2" onClick={onNavigatePersonal}>
        查看个人偏好{counts && `（${counts.personal} 条）`} <ChevronRight size={15} />
      </button>
    );
  }
  return (
    <section
      aria-label="已记住的个人偏好"
      data-testid="about-me-personal-memories"
      className="oc-surface-card mt-3 rounded-xl border border-border/80 bg-surface p-3.5"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="text-section font-semibold text-fg">
          已记住的个人偏好（{personalFiles.length} 条）
        </div>
        <button type="button" className="garden-link text-meta" onClick={onNavigatePersonal}>
          管理全部偏好 <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
      <ul className="divide-y divide-border/70">
        {personalFiles.slice(0, 5).map((file) => (
          <li key={file.file}>
            <button
              type="button"
              onClick={() => onOpenMemoryInPlace(file)}
              className="group flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium text-fg">
                  {memoryTitle(file)}
                </span>
                {file.description?.trim() && (
                  <span className="mt-0.5 block truncate text-caption text-muted">
                    {file.description}
                  </span>
                )}
              </span>
              <ChevronRight
                size={14}
                aria-hidden="true"
                className="shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-fg"
              />
            </button>
          </li>
        ))}
      </ul>
      {personalFiles.length > 5 && (
        <button
          type="button"
          className="mt-2 w-full rounded-lg py-1.5 text-center text-meta font-medium text-accent transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onNavigatePersonal}
        >
          查看全部 {personalFiles.length} 条个人偏好
        </button>
      )}
    </section>
  );
}

function MemoryWorkspaceBody({
  auth,
  garden,
  memorySession,
  onOpenHelp,
  onNavigateView,
  onAboutMeDirtyChange,
}: {
  auth: AuthSession;
  garden: ReturnType<typeof useMemoryGarden>;
  memorySession: MemoryWorkspaceViewProps["memorySession"];
  onOpenHelp?: MemoryWorkspaceViewProps["onOpenHelp"];
  onNavigateView: (next: MemoryGardenView, after?: () => void) => void;
  onAboutMeDirtyChange: (dirty: boolean) => void;
}) {
  const {
    view, activeTab, settings, setSettings, counts, personalFiles, pausedSupported,
    personalRecall, setPersonalRecall, createSignal, refreshSignal, searchSignal,
    openFileSignal, receiveIndex, loadedFiles, handleOpenMemoryFromReport,
    handleOpenMemoryInPlace, handleAutomationChanged,
  } = garden;
  return (
    <>
      <GardenNavigation garden={garden} onOpenHelp={onOpenHelp} onNavigateView={onNavigateView} />
      <div
        role="tabpanel" id={`memory-ws-panel-${activeTab}`}
        aria-labelledby={`memory-ws-tab-${activeTab}`}
      >
        {view === "about-me" && (
          <>
            <AboutMePersonalMemoriesCard
              personalFiles={personalFiles}
              counts={counts}
              onNavigatePersonal={() => onNavigateView("personal")}
              onOpenMemoryInPlace={handleOpenMemoryInPlace}
            />
            <MemoryAboutMeTab
              auth={auth}
              agentId={UNIFIED_MEMORY_AGENT_ID}
              onDirtyChange={onAboutMeDirtyChange}
            />
          </>
        )}
        {view === "projects" && (
          <div id="settings-memory-projects" className="scroll-mt-4">
            <MemoryProjectTab auth={auth} />
          </div>
        )}
        {view === "album" && garden.albumSupported && (
          <LazyBoundary fallback={<p className="py-4 text-muted">正在打开记忆相册…</p>}>
            <MemoryAlbum auth={auth} />
          </LazyBoundary>
        )}
        {view === "paused" && (
          <MemoryPausedPanel auth={auth} agentId={UNIFIED_MEMORY_AGENT_ID}
            memorySession={memorySession} onChanged={handleAutomationChanged} />
        )}
        <MemoryListTab
          auth={auth} agentId={UNIFIED_MEMORY_AGENT_ID}
          memorySession={memorySession} personalRecall={personalRecall}
          onShowPaused={pausedSupported ? () => onNavigateView("paused") : undefined}
          view={view} onShowAll={() => onNavigateView("long-term")} searchSignal={searchSignal}
          createSignal={createSignal} openFileSignal={openFileSignal}
          refreshSignal={refreshSignal} onFilesLoaded={receiveIndex}
        />
      </div>
      <MemoryAutomationModal
        open={settings !== null} initialTab={settings ?? "preferences"}
        onOpenChange={(next) => { if (!next) setSettings(null); }} auth={auth}
        agentId={UNIFIED_MEMORY_AGENT_ID} files={loadedFiles ?? []}
        personalRecall={personalRecall} onRecallChanged={setPersonalRecall}
        onChanged={handleAutomationChanged} onOpenMemory={handleOpenMemoryFromReport}
      />
    </>
  );
}

function AuthenticatedMemoryWorkspace({
  auth,
  memorySession,
  embedded = false,
  initialTab,
  requestedTab,
  onUnsavedChange,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onOpenHelp,
}: Omit<MemoryWorkspaceViewProps, "auth"> & { auth: AuthSession }) {
  const garden = useMemoryGarden(initialTab, requestedTab);
  const { view, setView } = garden;
  const [aboutMeDirty, setAboutMeDirty] = useState(false);
  const [confirmUnsaved, confirmUnsavedEl] = useConfirm();
  const guardAboutMeLeave = useUnsavedChangesGuard(view === "about-me" && aboutMeDirty, confirmUnsaved, {
    title: "放弃「关于我」中未保存的更改？",
    body: "你在「关于我」中修改的内容尚未保存，离开后将丢失本次修改。",
    confirmText: "放弃更改",
    cancelText: "继续编辑",
    enableBeforeUnload: !embedded,
  });

  useEffect(() => {
    onUnsavedChange?.(view === "about-me" && aboutMeDirty);
  }, [view, aboutMeDirty, onUnsavedChange]);

  useEffect(() => {
    return () => {
      onUnsavedChange?.(false);
    };
  }, [onUnsavedChange]);

  const navigateView = useCallback(
    (next: MemoryGardenView, after?: () => void) => {
      if (next === view) {
        after?.();
        return;
      }
      void guardAboutMeLeave(() => {
        setAboutMeDirty(false);
        setView(next);
        after?.();
      });
    },
    [guardAboutMeLeave, setView, view],
  );

  const content = (
    <div id="settings-memory-workspace" className="memory-garden scroll-mt-4">
      <MemoryWorkspaceBody
        auth={auth}
        garden={garden}
        memorySession={memorySession}
        onOpenHelp={onOpenHelp}
        onNavigateView={navigateView}
        onAboutMeDirtyChange={setAboutMeDirty}
      />
      {confirmUnsavedEl}
    </div>
  );

  if (embedded) {
    return (
      <div data-testid="memory-workspace" data-product-feature={PRODUCT_CAPABILITIES.memory.id}
        className="min-w-0 px-4 pb-6 md:px-7">{content}</div>
    );
  }

  return (
    <WorkspacePageShell
      data-testid="memory-workspace"
      data-product-feature={PRODUCT_CAPABILITIES.memory.id}
      title="记忆"
      maxWidth="reading"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
    >
      {content}
    </WorkspacePageShell>
  );
}

export type MemoryGardenView = MemoryWorkspaceTab | "home" | "personal" | "habits" | "paused" | "album";

function Collection({ name, picture, count }: {
  name: string; picture: "heart" | "notes" | "folder"; count?: number;
}) {
  return (
    <span className={`garden-tile garden-${picture} oc-surface-card`}>
      <img decoding="async" alt="" src={`/memory-garden/${picture}.webp`} />
      <span className="text-section font-semibold text-fg">{name}</span>
      <span aria-hidden="true" className="text-caption text-muted">
        {picture === "folder" ? "按项目查看" : count != null ? `${count} 条` : ""}
      </span>
      <ChevronRight size={15} strokeWidth={2} aria-hidden="true" />
    </span>
  );
}
