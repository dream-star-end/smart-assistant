import {
  ArrowRight,
  ArrowUp,
  BookOpen,
  CalendarDays,
  Cloud,
  Download,
  FileText,
  FolderOpen,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProjectTab } from "../../hooks/useAppRoute";
import { useProjectAssets } from "../../hooks/useProjectAssets";
import { api, apiErrorMessage } from "../../lib/api";
import { formatBytes } from "../../lib/chat/download";
import { triggerDesktopShellAction } from "../../lib/desktopClientEnv";
import { PROJECT_COLORS } from "../../lib/projectColors";
import { queueProjectCloudStart } from "../../lib/sessionExecution";
import type {
  AuthSession,
  ChatProject,
  LockedPublicModel,
  ProjectAsset,
  PublicModel,
  Session,
} from "../../lib/types";
import type { MediaRef } from "../../lib/chat/frames";
import { cn } from "../../lib/utils";
import type { LockedSelectInfo, ModelSelector as ChatModelSelector } from "../ModelSelector";
import { ProjectAssetsPanel } from "../ProjectAssetsPanel";
import { useSignedDownload } from "../../hooks/useSignedMedia";
import {
  Alert,
  Badge,
  Button,
  Chip,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Input,
  ListGroup,
  Modal,
  Skeleton,
  Spinner,
  type TabItem,
  Tabs,
  TimeAgo,
  WorkspacePageShell,
  useConfirm,
  usePrompt,
  useToast,
} from "../ui";
import { OutputRow, OutputViewer } from "./OutputViewer";
import { ProjectFolderBrowser } from "./ProjectFolderBrowser";
import {
  ProjectLocalFolderChip,
  ProjectLocalFolderNotice,
  bindProjectFolder,
  useProjectLocalFolders,
} from "./ProjectLocalFolder";
import {
  OUTPUT_KIND_LABELS,
  type OutputKind,
  PROJECT_RECIPES,
  filterSessionsByTitle,
  outputKind,
  outputsOf,
  pinnedOf,
  projectSessionsOf,
  projectSummary,
} from "./projectHomeModel";

export type ProjectSurface = "board" | "memory" | "skills" | "cron";

export type ProjectHomeProps = {
  project: ChatProject;
  tab: ProjectTab;
  onTabChange: (tab: ProjectTab) => void;
  /** App 的会话列表（全部）；主页自己按 projectId 过滤。 */
  sessions: Session[];
  demo: boolean;
  auth: AuthSession | null;
  authSession: AuthSession;
  /** 在本项目开新会话并把 text（及可选附件）作为第一条消息发送。返回 false 时保留输入框草稿。 */
  onStart: (text: string, media?: MediaRef[]) => unknown;
  ModelSelector: typeof ChatModelSelector;
  models?: PublicModel[];
  lockedModels?: LockedPublicModel[];
  selectedModelId?: string;
  modelsLoading?: boolean;
  onSelectModel?: (id: string) => void;
  onLockedSelectModel?: (info: LockedSelectInfo) => void;
  onUploadMedia?: (file: File) => Promise<MediaRef>;
  /** 在本项目开一个空白新会话（不发送）。 */
  onNewSession: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenSettings: () => void;
  onRename: () => void;
  onDelete: () => void;
  onOpenMobileNav: () => void;
  /**
   * 拉取已归档会话（与侧栏「已归档」展开同一个加载，幂等）。默认列表不含归档，
   * 「会话」页签与产出的来源会话要用到它们。
   */
  onLoadArchived?: () => void;
  loadingArchived?: boolean;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  updateAvailable?: boolean;
  onReloadForUpdate?: () => void;
  /** @deprecated OCV5-1001 项目主页已收敛为 Manus 2.0 轻项目空间，不再渲染旧版 4 座跨工作区跳转卡。 */
  onPrepareBoard?: () => Promise<boolean>;
  /** @deprecated OCV5-1001 项目主页已收敛为 Manus 2.0 轻项目空间，不再联动全局项目范围切换。 */
  onShowSurface?: (surface: ProjectSurface) => void;
  /** @deprecated OCV5-1001 项目主页不再内嵌定时快捷任务胶囊，定时任务统一在自动化工作区管理。 */
  recipeSchedule?: boolean;
};

const OVERVIEW_SESSION_LIMIT = 6;
const OVERVIEW_OUTPUT_LIMIT = 6;
const REFERENCE_PREVIEW_LIMIT = 4;

/**
 * 项目主页（`/p/<id>[/<tab>]`）：对标 Manus 2.0 Projects 轻盈专属空间 ——
 * 1. 专属项目发起输入舱（回车直发，自动带入本项目指令与参考文件）；
 * 2. 双要素配置区（项目指令 Instructions + 参考文件 Files）；
 * 3. 清爽底线 Tab 与本项目会话 / 近期产出速览。
 */
export function ProjectHome(props: ProjectHomeProps) {
  const {
    project,
    tab,
    onTabChange,
    sessions,
    demo,
    auth,
    authSession,
    onStart,
    models,
    lockedModels,
    selectedModelId,
    modelsLoading,
    onSelectModel,
    onLockedSelectModel,
    onUploadMedia,
    onNewSession,
    onOpenSession,
    onOpenSettings,
    onRename,
    onDelete,
    onOpenMobileNav,
    onLoadArchived,
    loadingArchived = false,
    sidebarCollapsed,
    onPrepareBoard,
    onShowSurface,
    onExpandSidebar,
    sessionUnreadCount,
    updateAvailable,
    onReloadForUpdate,
    recipeSchedule,
  } = props;

  void onPrepareBoard;
  void onShowSurface;
  void recipeSchedule;

  const [confirmDialog, confirmEl] = useConfirm();
  // 项目文件夹里「加入常用」后重挂文件面板，让它重拉列表。
  const [filesPanelKey, setFilesPanelKey] = useState(0);
  const [promptText, promptEl] = usePrompt();
  const assetsState = useProjectAssets({
    projectId: project.id,
    demo,
    auth,
    authSession,
    confirmDialog,
    promptText,
    // 「文件」页签由 ProjectAssetsPanel 自带一份；这里为概览 / 产出与计数拉取。
    enabled: tab !== "files",
  });
  const { assets, loading: assetsLoading, error: assetsError, reload: reloadAssets } = assetsState;
  const assetsReady = !assetsLoading && !assetsError;

  // 从「文件」页签回来时重拉：那边的上传 / 设为常用不经过本实例。
  const prevTabRef = useRef(tab);
  useEffect(() => {
    if (prevTabRef.current === "files" && tab !== "files") reloadAssets();
    prevTabRef.current = tab;
  }, [tab, reloadAssets]);

  const projectSessions = useMemo(
    () => projectSessionsOf(sessions, project.id),
    [sessions, project.id],
  );
  const allProjectSessions = useMemo(
    () => projectSessionsOf(sessions, project.id, true),
    [sessions, project.id],
  );
  const titleById = useMemo(
    () => new Map(sessions.map((s) => [s.id, s.title || "新对话"])),
    [sessions],
  );
  const outputs = useMemo(() => outputsOf(assets), [assets]);
  const pinned = useMemo(() => pinnedOf(assets), [assets]);
  const referenceFiles = useMemo(() => {
    const refs = assets.filter((a) => a.source !== "output");
    return refs.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  }, [assets]);

  // 产出查看器与版本历史挂在主页这一层：概览和产出页签共用，查看器里也能跳到版本历史。
  const [viewing, setViewing] = useState<ProjectAsset | null>(null);
  const [historyFor, setHistoryFor] = useState<ProjectAsset | null>(null);

  // 「会话」页签要列全（含归档），产出要能找到来源会话：需要时触发已归档会话加载。
  const outputsMissSource = outputs.some((a) => a.sessionId && !titleById.has(a.sessionId));
  const needsArchived = tab === "chats" || outputsMissSource;
  const loadArchivedRef = useRef(onLoadArchived);
  loadArchivedRef.current = onLoadArchived;
  useEffect(() => {
    if (needsArchived) loadArchivedRef.current?.();
  }, [needsArchived]);

  const lastSession = projectSessions[0];
  const localFolders = useProjectLocalFolders(project.id, auth, demo);
  const toast = useToast();
  const [startText, setStartText] = useState("");
  const [offlineGuardHint, setOfflineGuardHint] = useState(false);
  const [connectingAndSending, setConnectingAndSending] = useState(false);
  const lastProjectIdRef = useRef(project.id);

  useEffect(() => {
    if (lastProjectIdRef.current === project.id) return;
    lastProjectIdRef.current = project.id;
    setStartText("");
    setOfflineGuardHint(false);
    setConnectingAndSending(false);
  }, [project.id]);

  const dispatchStart = (raw: string, media?: MediaRef[]): boolean => {
    const t = raw.trim();
    const hasMedia = Boolean(media && media.length > 0);
    if (!t && !hasMedia) return false;
    const result = hasMedia ? onStart(t, media) : onStart(t);
    if (result && typeof (result as Promise<boolean>).then === "function") {
      void (result as Promise<boolean>).then((accepted) => {
        if (accepted !== false) {
          setStartText("");
          setOfflineGuardHint(false);
          setConnectingAndSending(false);
        }
      });
      return true;
    }
    if (result === false) return false;
    setStartText("");
    setOfflineGuardHint(false);
    setConnectingAndSending(false);
    return true;
  };

  const handleStartSubmit = (raw: string, media?: MediaRef[]): boolean => {
    const t = raw.trim();
    const hasMedia = Boolean(media && media.length > 0);
    if (!t && !hasMedia) return false;
    if (!demo && localFolders.blockedReason) {
      if (t) setStartText(t);
      setOfflineGuardHint(true);
      return false;
    }
    return dispatchStart(t, media);
  };

  const handleConnectAndSend = async () => {
    const first = localFolders.folders[0];
    if (localFolders.isDesktop && first?.isThisDevice) {
      triggerDesktopShellAction("local-host");
    }
    setConnectingAndSending(true);
    try {
      const res = await localFolders.refresh();
      const boundNowUsable = Boolean(
        res?.local_mode_available &&
          !res.kill_switch &&
          res.devices.some(
            (d) =>
              d.online &&
              d.routing_mode === "desktop" &&
              d.project_roots.some((r) => r.project_id === project.id) &&
              (!localFolders.isDesktop ||
                d.id !== res.native_local?.device_id ||
                res.native_local?.state === "ready"),
          ),
      );
      if (boundNowUsable) {
        if (startText.trim()) {
          dispatchStart(startText);
        } else {
          setOfflineGuardHint(false);
          toast("电脑已连接，现在可以直接发送。", "success");
        }
      } else {
        setOfflineGuardHint(true);
        toast("电脑暂未连上，输入内容已保留；连上后再点发送，或改为云端新建对话。", "info");
      }
    } finally {
      setConnectingAndSending(false);
    }
  };

  const handleCloudStartFallback = () => {
    queueProjectCloudStart(project.id);
    if (startText.trim()) {
      dispatchStart(startText);
    } else {
      setOfflineGuardHint(false);
      onNewSession();
    }
  };

  const swatch = PROJECT_COLORS.find((c) => c.key === project.color);
  const instructions = project.instructions?.trim() ?? "";

  const summary = projectSummary({
    hasInstructions: instructions.length > 0,
    pinnedCount: assetsReady ? pinned.length : null,
    sessionCount: projectSessions.length,
  });

  const tabItems = useMemo(() => {
    const base: Array<{ value: ProjectTab; label: string; count?: number }> = [
      { value: "overview", label: "概览" },
      {
        value: "chats",
        label: "会话",
        count: projectSessions.length > 0 ? projectSessions.length : undefined,
      },
      {
        value: "files",
        label: "文件",
        count: assetsReady && referenceFiles.length > 0 ? referenceFiles.length : undefined,
      },
      {
        value: "outputs",
        label: "产出",
        count: assetsReady && outputs.length > 0 ? outputs.length : undefined,
      },
    ];
    return base;
  }, [assetsReady, outputs.length, projectSessions.length, referenceFiles.length]);

  const underlineTabItems = useMemo<TabItem[]>(
    () =>
      tabItems.map((item) => ({
        value: item.value,
        label: (
          <>
            <span>{item.label}</span>
            {typeof item.count === "number" && (
              <span className="text-caption tabular-nums text-faint">{item.count}</span>
            )}
          </>
        ),
      })),
    [tabItems],
  );

  void updateAvailable;
  void onReloadForUpdate;

  return (
    <WorkspacePageShell
      data-testid="project-home"
      className="h-full"
      maxWidth="narrow"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      headerContentClassName="gap-2.5"
      scrollClassName="overscroll-contain"
      contentClassName="@container pb-12 sm:pt-7"
      title={
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface"
            aria-hidden
          >
            {swatch ? (
              <span className={cn("size-2.5 rounded-full shadow-soft", swatch.dotClass)} />
            ) : (
              <FolderOpen size={14} strokeWidth={1.75} className="text-muted" />
            )}
          </span>
          <h1 className="min-w-0 truncate text-title font-semibold tracking-tight text-fg">
            {project.name}
          </h1>
        </div>
      }
      headerRight={
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton
                aria-label={`项目 ${project.name} 更多`}
                size="sm"
                shape="square"
                className="size-8 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:size-11"
              >
                <MoreHorizontal size={16} strokeWidth={1.75} />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44 rounded-xl">
              <DropdownMenuItem onSelect={onOpenSettings}>
                <Settings2 size={14} className="shrink-0 text-muted" />
                项目设置
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onRename}>
                <Pencil size={14} className="shrink-0 text-muted" />
                重命名
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive onSelect={onDelete}>
                <Trash2 size={14} className="shrink-0" />
                删除
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button size="sm" variant="primary" onClick={onNewSession}>
            <Plus size={14} strokeWidth={2} aria-hidden />
            <span>新建会话</span>
          </Button>
        </>
      }
    >
      {confirmEl}
      {promptEl}
          {/* 核心区域 1：专属项目发起输入舱 + 轻摘要与快捷开始 */}
          <section className="flex flex-col gap-2.5" aria-label="在项目中发起新对话">
            <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <p data-testid="project-home-summary" className="text-caption text-muted">
                  {summary}
                </p>
                {localFolders.folders.length > 0 ? (
                  <ProjectLocalFolderChip
                    projectId={project.id}
                    folders={localFolders.folders}
                    isDesktop={localFolders.isDesktop}
                  />
                ) : !demo && localFolders.isDesktop ? (
                  <button
                    type="button"
                    data-testid="project-home-bind-local-folder"
                    onClick={() => bindProjectFolder(project.id)}
                    className="inline-flex items-center gap-1 rounded-full border border-dashed border-border-control px-2.5 py-0.5 text-caption font-medium text-muted transition-colors hover:border-accent hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    <Plus size={12} aria-hidden />
                    <span>关联本机文件夹</span>
                  </button>
                ) : null}
              </div>
              <span className="text-caption text-faint">新对话自动带入本项目指令与资料</span>
            </div>

            <StartBox
              ModelSelector={props.ModelSelector}
              projectName={project.name}
              value={startText}
              onChange={setStartText}
              onSubmit={handleStartSubmit}
              demo={demo}
              models={models}
              lockedModels={lockedModels}
              selectedModelId={selectedModelId}
              modelsLoading={modelsLoading}
              onSelectModel={onSelectModel}
              onLockedSelectModel={onLockedSelectModel}
              onUploadMedia={onUploadMedia}
            />

            {!demo && localFolders.blockedReason && (
              <output
                aria-live="polite"
                data-testid="project-start-offline-guard"
                className={cn(
                  "oc-status-banner oc-status-banner-warning flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 text-caption",
                  offlineGuardHint && "ring-1 ring-warning/50",
                )}
              >
                <div className="flex min-w-0 items-center gap-2 text-meta font-medium text-fg">
                  <Monitor size={14} aria-hidden className="shrink-0 text-warning" />
                  <span className="min-w-0">
                    {localFolders.blockedReason}
                    {offlineGuardHint && startText.trim() ? " 已为你保留输入内容。" : ""}
                  </span>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    shape="pill"
                    variant="secondary"
                    data-testid="project-start-connect-send"
                    loading={connectingAndSending}
                    disabled={connectingAndSending}
                    onClick={() => void handleConnectAndSend()}
                    className="gap-1.5"
                  >
                    <RefreshCw size={12.5} aria-hidden />
                    连接电脑后发送
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    shape="pill"
                    variant="ghost"
                    data-testid="project-start-cloud-fallback"
                    disabled={connectingAndSending}
                    onClick={handleCloudStartFallback}
                    className="gap-1.5 text-muted hover:text-fg"
                  >
                    <Cloud size={12.5} aria-hidden />
                    改为云端新建对话
                  </Button>
                </div>
              </output>
            )}

            <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0">
              {PROJECT_RECIPES.map((r) => (
                <Chip key={r.key} onClick={() => handleStartSubmit(r.prompt)}>
                  {r.key === "progress" ? (
                    <Sparkles size={13} aria-hidden />
                  ) : (
                    <CalendarDays size={13} aria-hidden />
                  )}
                  {r.label}
                </Chip>
              ))}
              {lastSession && (
                <Chip
                  onClick={() => onOpenSession(lastSession.id)}
                  title={lastSession.title || "新对话"}
                  className="max-w-[18rem]"
                >
                  <RotateCcw size={13} aria-hidden />
                  <span className="min-w-0 truncate">继续上次：{lastSession.title || "新对话"}</span>
                </Chip>
              )}
            </div>
          </section>

          {/* 核心区域 2：Manus 2.0 双要素配置区（项目指令 + 参考文件） */}
          <section
            data-testid="project-home-context-grid"
            aria-label="项目上下文配置"
            className="grid min-w-0 grid-cols-1 gap-3.5 sm:grid-cols-2"
          >
            {/* 项目指令卡片 */}
            <div
              data-testid="project-home-instructions"
              className="flex min-w-0 flex-col gap-2.5 rounded-2xl border border-border/80 bg-surface p-4 transition-colors hover:border-border-strong"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-hover text-muted"
                    aria-hidden
                  >
                    <BookOpen size={14} strokeWidth={1.75} />
                  </span>
                  <h2 className="truncate text-section font-semibold text-fg">项目指令</h2>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={onOpenSettings}
                  className="h-7 shrink-0 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                >
                  编辑
                </Button>
              </div>
              {instructions ? (
                <p className="line-clamp-3 whitespace-pre-wrap text-body leading-relaxed text-fg/90">
                  {instructions}
                </p>
              ) : (
                <p className="text-meta leading-relaxed text-muted">
                  设定本项目的长期规则、角色或输出格式，项目内新对话自动遵守
                </p>
              )}
            </div>

            {/* 参考文件卡片 */}
            <div
              data-testid="project-home-files-card"
              className="flex min-w-0 flex-col gap-2.5 rounded-2xl border border-border/80 bg-surface p-4 transition-colors hover:border-border-strong"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-hover text-muted"
                    aria-hidden
                  >
                    <Paperclip size={14} strokeWidth={1.75} />
                  </span>
                  <h2 className="truncate text-section font-semibold text-fg">参考资料</h2>
                  {assetsReady && referenceFiles.length > 0 && (
                    <span
                      data-testid="project-home-files-count"
                      className="inline-flex shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted"
                    >
                      {referenceFiles.length}
                    </span>
                  )}
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onTabChange("files")}
                  className="h-7 shrink-0 rounded-lg px-2 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
                >
                  管理文件
                </Button>
              </div>

              {assetsError ? (
                <AssetsError error={assetsError} onReload={reloadAssets} />
              ) : assetsLoading ? (
                <Skeleton className="h-10 w-full rounded-lg" />
              ) : referenceFiles.length === 0 ? (
                <div className="flex flex-col items-start gap-2.5">
                  <p className="text-meta leading-relaxed text-muted">
                    上传文档、规范或参考资料，项目内新对话可随时引用。
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onTabChange("files")}
                    className="h-7 rounded-lg px-2.5 text-caption [@media(hover:none)]:min-h-11"
                  >
                    <Upload size={13} aria-hidden />
                    上传
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  {referenceFiles.slice(0, REFERENCE_PREVIEW_LIMIT).map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => onTabChange("files")}
                      title={a.name}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-hover/80 px-2.5 py-1 text-caption text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {a.pinned ? (
                        <Pin size={11} aria-hidden className="shrink-0 text-warning" />
                      ) : (
                        <FileText size={11} aria-hidden className="shrink-0 text-faint" />
                      )}
                      <span className="min-w-0 truncate">{a.name}</span>
                    </button>
                  ))}
                  {referenceFiles.length > REFERENCE_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      onClick={() => onTabChange("files")}
                      className="rounded-lg px-2 py-1 text-caption tabular-nums text-muted transition-colors hover:bg-hover hover:text-fg"
                    >
                      +{referenceFiles.length - REFERENCE_PREVIEW_LIMIT} 份
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* 核心区域 3：极简底线 Tab 切换 + 本项目会话 / 文件 / 产出 */}
          <div className="flex flex-col gap-4">
            <Tabs
              variant="underline"
              size="md"
              idBase="project-home"
              aria-label="项目页签"
              value={tab}
              onValueChange={(next) => onTabChange(next as ProjectTab)}
              items={underlineTabItems}
            />

            <div
              id={`project-home-panel-${tab}`}
              role="tabpanel"
              aria-labelledby={`project-home-tab-${tab}`}
            >
              {tab === "overview" && (
                <OverviewTab
                  sessions={projectSessions}
                  outputs={outputs}
                  assetsLoading={assetsLoading}
                  assetsError={assetsError}
                  onReloadAssets={reloadAssets}
                  titleById={titleById}
                  onOpenSession={onOpenSession}
                  onOpenOutput={setViewing}
                  onTabChange={onTabChange}
                />
              )}
              {tab === "chats" && (
                <ChatsTab
                  sessions={allProjectSessions}
                  loadingArchived={loadingArchived}
                  onOpenSession={onOpenSession}
                  onNewSession={onNewSession}
                />
              )}
              {tab === "files" && (
                <div className="flex min-w-0 flex-col gap-4">
                  <section className="flex min-w-0 flex-col gap-2.5" aria-label="参考资料">
                    <div className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
                      <h2 className="text-section font-semibold text-fg">参考资料</h2>
                      <span className="text-caption text-faint">所有会话可读</span>
                    </div>
                    <ProjectAssetsPanel
                      key={filesPanelKey}
                      projectId={project.id}
                      demo={demo}
                      auth={auth}
                      authSession={authSession}
                      sessions={sessions}
                      onOpenSession={onOpenSession}
                    />
                  </section>
                  {localFolders.folders.length > 0 ? (
                    <>
                      <ProjectLocalFolderNotice
                        projectId={project.id}
                        folders={localFolders.folders}
                        isDesktop={localFolders.isDesktop}
                      />
                      {!demo && project.boardProjectId && (
                        <details className="group">
                          <summary className="cursor-pointer select-none text-caption text-muted hover:text-fg">
                            查看云端临时工作目录（在云端运行的会话使用）
                          </summary>
                          <div className="mt-2.5">
                            <ProjectFolderBrowser
                              chatProjectId={project.id}
                              boardProjectId={project.boardProjectId}
                              authSession={authSession}
                              onPinned={() => setFilesPanelKey((k) => k + 1)}
                              onExportLargeFile={(relPath, name) =>
                                handleStartSubmit(
                                  `请把云端临时工作目录里的文件「${relPath}」打包导出为可下载文件（文件名：${name}），方便我在「产出」页签下载。`,
                                )
                              }
                            />
                          </div>
                        </details>
                      )}
                    </>
                  ) : !demo && project.boardProjectId && (
                    <ProjectFolderBrowser
                      chatProjectId={project.id}
                      boardProjectId={project.boardProjectId}
                      authSession={authSession}
                      onPinned={() => setFilesPanelKey((k) => k + 1)}
                      onExportLargeFile={(relPath, name) =>
                        handleStartSubmit(
                          `请把云端临时工作目录里的文件「${relPath}」打包导出为可下载文件（文件名：${name}），方便我在「产出」页签下载。`,
                        )
                      }
                    />
                  )}
                </div>
              )}
              {tab === "outputs" && (
                <OutputsTab
                  outputs={outputs}
                  loading={assetsLoading}
                  error={assetsError}
                  onReload={reloadAssets}
                  titleById={titleById}
                  onOpenOutput={setViewing}
                />
              )}
            </div>
          </div>

          {viewing && (
            <OutputViewer
              key={viewing.id}
              asset={viewing}
              sourceTitle={viewing.sessionId ? titleById.get(viewing.sessionId) : undefined}
              onClose={() => setViewing(null)}
              onOpenSession={onOpenSession}
              onShowVersions={setHistoryFor}
            />
          )}
          {historyFor && (
            <OutputVersionsDialog
              asset={historyFor}
              demo={demo}
              authSession={authSession}
              onClose={() => setHistoryFor(null)}
              onRestored={reloadAssets}
            />
          )}
    </WorkspacePageShell>
  );
}

type PendingStartAttachment = {
  id: string;
  name: string;
  isImage: boolean;
  file?: File;
  previewUrl?: string;
  media?: MediaRef;
  uploading: boolean;
  error?: string;
};

/** 「在「项目」里开始…」：支持粘图、附件上传（<label htmlFor>）与模型选择；Enter 发送（Shift+Enter 换行，输入法组字中不发）。 */
function StartBox({
  ModelSelector,
  projectName,
  value,
  onChange,
  onSubmit,
  demo,
  models,
  lockedModels,
  selectedModelId,
  modelsLoading,
  onSelectModel,
  onLockedSelectModel,
  onUploadMedia,
}: {
  projectName: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit: (text: string, media?: MediaRef[]) => unknown;
  demo?: boolean;
  ModelSelector: typeof ChatModelSelector;
  models?: PublicModel[];
  lockedModels?: LockedPublicModel[];
  selectedModelId?: string;
  modelsLoading?: boolean;
  onSelectModel?: (id: string) => void;
  onLockedSelectModel?: (info: LockedSelectInfo) => void;
  onUploadMedia?: (file: File) => Promise<MediaRef>;
}) {
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const [attachments, setAttachments] = useState<PendingStartAttachment[]>([]);
  const attachmentsRef = useRef<PendingStartAttachment[]>([]);
  attachmentsRef.current = attachments;

  useEffect(() => {
    return () => {
      for (const item of attachmentsRef.current) {
        if (item.previewUrl && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
    };
  }, []);

  const uploadEntry = (entryId: string, name: string, file: File) => {
    if (!onUploadMedia || demo) return;
    setAttachments((cur) =>
      cur.map((item) =>
        item.id === entryId ? { ...item, uploading: true, error: undefined } : item,
      ),
    );
    void onUploadMedia(file)
      .then((media) => {
        setAttachments((cur) =>
          cur.map((item) =>
            item.id === entryId ? { ...item, media, uploading: false, error: undefined } : item,
          ),
        );
      })
      .catch(() => {
        setAttachments((cur) =>
          cur.map((item) =>
            item.id === entryId ? { ...item, uploading: false, error: "上传失败" } : item,
          ),
        );
        toast(`附件「${name}」上传失败，请重试。`, "error");
      });
  };

  const addFiles = (files: File[]) => {
    if (!files.length) return;
    const created: Array<{ entry: PendingStartAttachment; file: File }> = files.map((file) => {
      const isImage = file.type.startsWith("image/");
      const previewUrl =
        isImage && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : undefined;
      return {
        file,
        entry: {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: file.name || (isImage ? "粘贴图片.png" : "附件"),
          isImage,
          file,
          previewUrl,
          uploading: Boolean(onUploadMedia && !demo),
          media:
            !onUploadMedia || demo
              ? {
                  kind: isImage ? "image" : "file",
                  url: previewUrl ?? "",
                  filename: file.name || (isImage ? "粘贴图片.png" : "附件"),
                  mimeType: file.type || undefined,
                }
              : undefined,
        },
      };
    });

    setAttachments((cur) => [...cur, ...created.map((c) => c.entry)]);

    if (onUploadMedia && !demo) {
      for (const { entry, file } of created) {
        uploadEntry(entry.id, entry.name, file);
      }
    }
  };

  const retryAttachment = (id: string) => {
    const target = attachmentsRef.current.find((item) => item.id === id);
    if (!target?.file || target.uploading) return;
    uploadEntry(target.id, target.name, target.file);
  };

  const removeAttachment = (id: string) => {
    setAttachments((cur) => {
      const target = cur.find((item) => item.id === id);
      if (target?.previewUrl && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(target.previewUrl);
      }
      return cur.filter((item) => item.id !== id);
    });
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = extractPastedImageFiles(e.clipboardData);
    if (imageFiles.length > 0) {
      e.preventDefault();
      addFiles(imageFiles);
    }
  };

  const hasUploading = attachments.some((a) => a.uploading);
  const hasFailed = attachments.some((a) => Boolean(a.error));
  const readyMedia = attachments.map((a) => a.media).filter((m): m is MediaRef => Boolean(m));
  const canSubmit = !hasUploading && !hasFailed && (Boolean(value.trim()) || readyMedia.length > 0);

  const submit = () => {
    if (!canSubmit) return;
    const t = value.trim();
    const accepted = readyMedia.length > 0 ? onSubmit(t, readyMedia) : onSubmit(t);
    if (accepted !== false && readyMedia.length > 0) {
      for (const item of attachments) {
        if (item.previewUrl && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
      setAttachments([]);
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    submit();
  };
  const showModelSelector = Boolean(models && models.length > 0 && onSelectModel);

  return (
    <form
      className="oc-composer-dock flex flex-col gap-2.5 rounded-2xl p-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <StartAttachmentList
        attachments={attachments}
        onRetry={retryAttachment}
        onRemove={removeAttachment}
      />
      {hasFailed && (
        <p role="status" className="text-caption text-danger">
          有附件上传失败，请重试或移除后再发送。
        </p>
      )}
      <textarea
        aria-label={`在「${projectName}」里开始`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        rows={2}
        placeholder={`在「${projectName}」里开始…`}
        className="min-h-12 w-full flex-1 resize-none bg-transparent text-base leading-relaxed text-fg outline-none placeholder:text-faint md:text-sm"
      />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <input
            id={fileInputId}
            ref={fileInputRef}
            type="file"
            multiple
            tabIndex={-1}
            aria-label="上传附件"
            className="sr-only"
            onChange={(e) => {
              const files = Array.from(e.currentTarget.files ?? []);
              e.currentTarget.value = "";
              addFiles(files);
            }}
          />
          <label
            htmlFor={fileInputId}
            role="button"
            tabIndex={0}
            data-testid="project-start-attach-label"
            title="上传附件"
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            className="oc-btn-tactile oc-spring-press inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 text-caption font-medium text-muted outline-none transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <Paperclip size={14} strokeWidth={1.75} aria-hidden />
            <span>附件</span>
          </label>
        </div>
        <div className="flex min-w-0 items-center gap-1.5">
          {showModelSelector && onSelectModel && (
            <ModelSelector
              placement="composer"
              models={models!}
              lockedModels={lockedModels}
              selectedId={selectedModelId}
              loading={modelsLoading}
              onSelect={onSelectModel}
              onLockedSelect={onLockedSelectModel}
            />
          )}
          <IconButton
            type="submit"
            aria-label="开始新会话"
            title={
              hasFailed
                ? "有附件上传失败，请重试或移除后再发送"
                : hasUploading
                  ? "附件正在上传…"
                  : undefined
            }
            variant="solid"
            disabled={!canSubmit}
            className="shrink-0"
          >
            <ArrowUp size={18} />
          </IconButton>
        </div>
      </div>
    </form>
  );
}

function extractPastedImageFiles(clipboardData: DataTransfer | null): File[] {
  const items = Array.from(clipboardData?.items ?? []);
  const imageFiles: File[] = [];
  for (const item of items) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) imageFiles.push(f);
    }
  }
  if (imageFiles.length === 0 && clipboardData?.files?.length) {
    for (const f of Array.from(clipboardData.files)) {
      if (f.type.startsWith("image/")) imageFiles.push(f);
    }
  }
  return imageFiles;
}

function StartAttachmentList({
  attachments,
  onRetry,
  onRemove,
}: {
  attachments: PendingStartAttachment[];
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div data-testid="project-start-attachments" className="flex flex-wrap items-center gap-2">
      {attachments.map((item) => (
        <span
          key={item.id}
          data-testid="project-start-attachment-chip"
          className={cn(
            "inline-flex max-w-[220px] items-center gap-1.5 rounded-xl border px-2 py-1 text-caption",
            item.error
              ? "border-border-strong bg-surface text-danger"
              : "border-border bg-bg/70 text-fg",
          )}
        >
          {item.previewUrl ? (
            <img
              src={item.previewUrl}
              alt={item.name}
              className="size-6 shrink-0 rounded-md object-cover"
            />
          ) : (
            <FileText size={13} aria-hidden className="shrink-0 text-muted" />
          )}
          <span className="min-w-0 truncate" title={item.name}>
            {item.name}
          </span>
          {item.uploading && <Spinner size={12} />}
          {item.error && (
            <>
              <span className="shrink-0">{item.error}</span>
              {item.file && (
                <button
                  type="button"
                  aria-label={`重试上传 ${item.name}`}
                  onClick={() => onRetry(item.id)}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-caption font-medium text-accent hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <RotateCcw size={11} aria-hidden />
                  重试
                </button>
              )}
            </>
          )}
          <button
            type="button"
            aria-label={`移除附件 ${item.name}`}
            onClick={() => onRemove(item.id)}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X size={12} aria-hidden />
          </button>
        </span>
      ))}
    </div>
  );
}

function LinkAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <Button
      variant="link"
      size="sm"
      onClick={onClick}
      className="h-auto px-0 text-caption [@media(hover:none)]:min-h-11"
    >
      {children}
    </Button>
  );
}

function SessionLine({
  session,
  onOpen,
  showPreview = false,
}: {
  session: Session;
  onOpen: (id: string) => void;
  showPreview?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpen(session.id)}
      className="flex w-full min-w-0 items-center gap-3 px-3.5 py-2.5 text-left outline-none transition-colors hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11"
    >
      <MessageSquare size={14} aria-hidden className="shrink-0 text-faint" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body font-medium text-fg" title={session.title || "新对话"}>
          {session.title || "新对话"}
        </span>
        {showPreview && session.lastMessagePreview && (
          <span className="truncate text-caption text-muted" title={session.lastMessagePreview}>
            {session.lastMessagePreview}
          </span>
        )}
      </span>
      {session.archived && <Badge size="sm">已归档</Badge>}
      <TimeAgo
        value={session.lastAt ?? session.updatedAt}
        className="shrink-0 text-caption tabular-nums text-faint"
      />
    </button>
  );
}

function AssetsError({ error, onReload }: { error: string; onReload: () => void }) {
  return (
    <Alert
      tone="danger"
      action={
        <Button size="sm" variant="secondary" onClick={onReload}>
          重试
        </Button>
      }
    >
      {error}
    </Alert>
  );
}

function OverviewTab({
  sessions,
  outputs,
  assetsLoading,
  assetsError,
  onReloadAssets,
  titleById,
  onOpenSession,
  onOpenOutput,
  onTabChange,
}: {
  sessions: Session[];
  outputs: ProjectAsset[];
  assetsLoading: boolean;
  assetsError: string | null;
  onReloadAssets: () => void;
  titleById: Map<string, string>;
  onOpenSession: (id: string) => void;
  onOpenOutput: (asset: ProjectAsset) => void;
  onTabChange: (tab: ProjectTab) => void;
}) {
  const recentSessions = sessions.slice(0, OVERVIEW_SESSION_LIMIT);
  const latestOutputs = outputs.slice(0, OVERVIEW_OUTPUT_LIMIT);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* 本项目会话列表 */}
      <section data-testid="project-home-recent" className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <h2 className="text-meta font-semibold text-muted">最近会话</h2>
          {sessions.length > OVERVIEW_SESSION_LIMIT && (
            <LinkAction onClick={() => onTabChange("chats")}>
              全部 {sessions.length}
              <ArrowRight size={13} aria-hidden />
            </LinkAction>
          )}
        </div>

        {recentSessions.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border/80 bg-surface/50 px-4 py-6 text-center text-meta text-muted">
            还没有会话。在上面的输入框说点什么，或点一个快捷开始。
          </div>
        ) : (
          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/75 bg-surface">
            {recentSessions.map((s) => (
              <SessionLine key={s.id} session={s} onOpen={onOpenSession} showPreview />
            ))}
          </div>
        )}
      </section>

      {/* 近期产出速览 */}
      <section data-testid="project-home-outputs" className="flex min-w-0 flex-col gap-2">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <h2 className="text-meta font-semibold text-muted">近期产出</h2>
          {outputs.length > 0 && (
            <LinkAction onClick={() => onTabChange("outputs")}>
              全部 {outputs.length}
              <ArrowRight size={13} aria-hidden />
            </LinkAction>
          )}
        </div>

        {assetsError ? (
          <AssetsError error={assetsError} onReload={onReloadAssets} />
        ) : assetsLoading ? (
          <Skeleton className="h-16 w-full rounded-2xl" />
        ) : latestOutputs.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border/80 bg-surface/50 px-4 py-5 text-center text-meta text-muted">
            还没有产出。专家在这个项目的会话里生成的文件会出现在这里。
          </div>
        ) : (
          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/75 bg-surface px-1.5 py-1">
            {latestOutputs.map((a) => (
              <OutputRow
                key={a.id}
                asset={a}
                sourceTitle={a.sessionId ? titleById.get(a.sessionId) : undefined}
                onOpen={onOpenOutput}
                compact
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * 一个产出的版本历史（新→旧）：每版的时间、大小、下载。每一版都是登记时复制下来的
 * 不可变副本，源文件后来被覆盖或删除也能下载。「恢复」把旧版本的字节再登记成最新
 * 版本，已有版本一个都不动。
 */
function OutputVersionsDialog({
  asset,
  demo,
  authSession,
  onClose,
  onRestored,
}: {
  asset: ProjectAsset;
  demo: boolean;
  authSession: AuthSession;
  onClose: () => void;
  onRestored: () => void;
}) {
  const toast = useToast();
  const [versions, setVersions] = useState<ProjectAsset[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (demo) {
      setVersions([asset]);
      return;
    }
    let alive = true;
    setError(null);
    api
      .listProjectAssetVersions(authSession, asset.id)
      .then((list) => alive && setVersions(list))
      .catch((e: unknown) => alive && setError(apiErrorMessage(e, "暂时无法加载版本记录，请稍后重试。")));
    return () => {
      alive = false;
    };
  }, [asset, demo, authSession, nonce]);

  const restore = async (v: ProjectAsset) => {
    setRestoring(v.id);
    try {
      await api.restoreProjectAssetVersion(authSession, v.id);
      toast("已把这一版恢复为最新版本", "success");
      setNonce((n) => n + 1);
      onRestored();
    } catch (e) {
      toast(apiErrorMessage(e, "恢复版本失败，请刷新后查看当前版本。", "toast"), "error");
    } finally {
      setRestoring(null);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`${asset.name} 的版本`}
      description="每一版都单独保存，源文件之后被覆盖或删除也能下载。恢复会把旧版本另存为最新一版。"
      size="md"
    >
      <div data-testid="output-versions" className="flex flex-col">
        {error ? (
          <Alert
            tone="danger"
            action={
              <Button size="sm" variant="secondary" onClick={() => setNonce((n) => n + 1)}>
                重试
              </Button>
            }
          >
            {error}
          </Alert>
        ) : versions === null ? (
          <div className="flex items-center justify-center gap-2 py-8 text-meta text-muted">
            <Spinner size={14} />
            正在加载版本…
          </div>
        ) : (
          <ol className="-mx-2 flex flex-col">
            {versions.map((v, i) => (
              <OutputVersionRow
                key={v.id}
                version={v}
                label={`v${versions.length - i}`}
                latest={i === 0}
                restoring={restoring === v.id}
                restoreDisabled={restoring !== null || demo}
                onRestore={() => void restore(v)}
              />
            ))}
          </ol>
        )}
      </div>
    </Modal>
  );
}

function OutputVersionRow({
  version,
  label,
  latest,
  restoring,
  restoreDisabled,
  onRestore,
}: {
  version: ProjectAsset;
  label: string;
  latest: boolean;
  restoring: boolean;
  restoreDisabled: boolean;
  onRestore: () => void;
}) {
  // 版本优先用自己的不可变副本（url）；没有副本的旧登记只能取源路径上的当前文件。
  const src = version.url || version.containerPath;
  const { state, start, cancel } = useSignedDownload(src, version.name);
  return (
    <li
      data-testid="output-version"
      data-version-id={version.id}
      className="flex min-h-11 items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover"
    >
      <span className="w-9 shrink-0 tabular-nums text-meta font-medium text-fg">{label}</span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-caption text-muted">
        <TimeAgo value={version.createdAt} />
        <span>{formatBytes(version.sizeBytes) || "大小未知"}</span>
        {latest && <Badge size="sm" tone="accent">最新</Badge>}
        {!version.url && <span className="text-faint">未单独保存</span>}
      </span>
      {!latest && version.url && (
        <Button size="sm" variant="ghost" className="shrink-0 px-2" disabled={restoreDisabled} onClick={onRestore}>
          {restoring ? <Spinner size={12} /> : <RotateCcw size={13} aria-hidden />}
          恢复
        </Button>
      )}
      <IconButton
        aria-label={state.phase === "downloading" ? "取消下载" : `下载 ${label}`}
        variant="muted"
        size="sm"
        shape="square"
        disabled={!src}
        onClick={() => (state.phase === "downloading" ? cancel() : void start())}
      >
        {state.phase === "downloading" ? <Spinner size={14} /> : <Download size={15} />}
      </IconButton>
    </li>
  );
}

function ChatsTab({
  sessions,
  loadingArchived,
  onOpenSession,
  onNewSession,
}: {
  sessions: Session[];
  loadingArchived: boolean;
  onOpenSession: (id: string) => void;
  onNewSession: () => void;
}) {
  const [query, setQuery] = useState("");
  const shown = useMemo(() => filterSessionsByTitle(sessions, query), [sessions, query]);
  if (sessions.length === 0 && loadingArchived) {
    return (
      <div data-testid="project-chats-loading" className="flex items-center justify-center gap-2 py-12 text-meta text-muted">
        <Spinner size={14} />
        正在加载会话…
      </div>
    );
  }
  if (sessions.length === 0) {
    return (
      <EmptyState
        icon={MessageSquare}
        title="这个项目还没有会话"
        hint="在上面的输入框开始第一个会话，项目指令和参考文件会自动带上。"
        action={
          <Button size="sm" variant="secondary" onClick={onNewSession}>
            <Plus size={14} aria-hidden />
            新建会话
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search
            size={14}
            aria-hidden
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
          />
          <Input
            type="search"
            aria-label="按标题筛选会话"
            placeholder="按标题筛选"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="pl-8"
          />
        </div>
        <Button size="sm" variant="secondary" onClick={onNewSession} className="shrink-0">
          <Plus size={14} aria-hidden />
          新建会话
        </Button>
      </div>
      {loadingArchived && (
        <p className="flex items-center gap-2 px-2 text-caption text-muted">
          <Spinner size={12} />
          正在加载已归档会话…
        </p>
      )}
      {shown.length === 0 ? (
        <p className="px-2 py-6 text-center text-meta text-muted">没有标题匹配「{query.trim()}」的会话</p>
      ) : (
        <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/75 bg-surface">
          {shown.map((s) => (
            <SessionLine key={s.id} session={s} onOpen={onOpenSession} showPreview />
          ))}
        </div>
      )}
    </div>
  );
}

const KIND_ORDER: OutputKind[] = ["doc", "image", "table", "code", "other"];

function OutputsTab({
  outputs,
  loading,
  error,
  onReload,
  titleById,
  onOpenOutput,
}: {
  outputs: ProjectAsset[];
  loading: boolean;
  error: string | null;
  onReload: () => void;
  titleById: Map<string, string>;
  onOpenOutput: (asset: ProjectAsset) => void;
}) {
  const [kind, setKind] = useState<OutputKind | "all">("all");
  const counts = useMemo(() => {
    const c: Record<OutputKind, number> = { doc: 0, image: 0, table: 0, code: 0, other: 0 };
    for (const a of outputs) c[outputKind(a)] += 1;
    return c;
  }, [outputs]);
  const shown = useMemo(
    () => (kind === "all" ? outputs : outputs.filter((a) => outputKind(a) === kind)),
    [outputs, kind],
  );
  if (error) return <AssetsError error={error} onReload={onReload} />;
  if (loading) {
    return (
      <div className="flex flex-col gap-2">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-16 w-full rounded-xl" />
        ))}
      </div>
    );
  }
  if (outputs.length === 0) {
    return (
      <EmptyState
        icon={Sparkles}
        title="还没有产出"
        hint="在这个项目的会话里让专家写文档、做表格或生成图片，产出的文件会自动收在这里。"
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div
        role="group"
        aria-label="按类型筛选产出"
        className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 md:mx-0 md:flex-wrap md:px-0"
      >
        <Chip selected={kind === "all"} onClick={() => setKind("all")}>
          全部 {outputs.length}
        </Chip>
        {KIND_ORDER.filter((k) => counts[k] > 0).map((k) => (
          <Chip key={k} selected={kind === k} onClick={() => setKind(k)}>
            {OUTPUT_KIND_LABELS[k]} {counts[k]}
          </Chip>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="px-2 py-6 text-center text-meta text-muted">没有这类产出</p>
      ) : (
        <ListGroup data-testid="project-outputs-list">
          {shown.map((a) => (
            <li key={a.id} className="oc-list-row" data-interactive>
              <OutputRow
                asset={a}
                sourceTitle={a.sessionId ? titleById.get(a.sessionId) : undefined}
                onOpen={onOpenOutput}
              />
            </li>
          ))}
        </ListGroup>
      )}
    </div>
  );
}
