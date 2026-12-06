import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  FolderOpen,
  Globe,
  History,
  Loader2,
  Plus,
  Puzzle,
  Search,
  Sparkles,
  Target,
  Users,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Agent } from "../lib/agents";
import { goalNearBudget } from "../lib/goalPresentation";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AuthSession, RepoSelection } from "../lib/types";
import { cn } from "../lib/utils";
import { GithubMark } from "./github/GithubMark";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui";
import { AtelierIcon } from "./ui/AtelierIcons";

const ComposerPlusAsyncPanelsLazy = lazy(() => import("./composer/ComposerPlusAsyncPanels"));

const CIRCLE_TRIGGER_CLASS =
  "oc-btn-tactile oc-spring-press relative inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none hover:border-border-strong hover:bg-hover hover:text-fg active:bg-active focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-11 [&_svg]:shrink-0";

export type ComposerAuthInput = AuthSession | Record<string, string> | null | undefined;

export type ComposerRecentSession = {
  id: string;
  title: string;
  updatedAt?: number | string;
};

export type ComposerSkillRef = {
  name: string;
  displayName?: string;
  description?: string;
};

export type ComposerActivePluginSummary = {
  id: string;
  name: string;
  kind: "mcp" | "connector" | "plugin";
  status: "active" | "degraded" | "error";
  toolCount?: number;
};

export type ComposerLibraryFileRef = {
  id: string;
  name: string;
  url?: string;
  containerPath?: string;
  mime?: string;
  source?: "upload" | "output";
  sizeBytes?: number;
};

type PlusMenuPanel = "root" | "skills" | "plugins" | "experts" | "tasks" | "library";

function formatShortTime(updatedAt?: number | string): string {
  if (updatedAt == null) return "";
  const ms = typeof updatedAt === "number" ? updatedAt : Date.parse(updatedAt);
  if (!Number.isFinite(ms)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatPluginKindLabel(kind: ComposerActivePluginSummary["kind"]): string {
  if (kind === "mcp") return "MCP";
  if (kind === "connector") return "连接器";
  return "插件";
}

function pluginStatusDotClass(status: ComposerActivePluginSummary["status"]): string {
  if (status === "error") return "bg-danger";
  if (status === "degraded") return "bg-warning";
  return "bg-success";
}

function pluginStatusTitle(status: ComposerActivePluginSummary["status"]): string {
  if (status === "error") return "连接异常";
  if (status === "degraded") return "状态降级";
  return "运行正常";
}

export function ComposerPlusMenu({
  open,
  onOpenChange,
  disabled,
  canGoal,
  visibleGoal,
  goalDraftArmed = false,
  onOpenGoal,
  onOpenRepo,
  repoSelection,
  hasSwarmPlaybooks = false,
  onOpenSwarmPlaybooks,
  auth,
  recentSessions = [],
  selectedSkillNames,
  selectedPluginIds,
  selectedTaskIds,
  selectedLibraryIds,
  onSelectSkill,
  onSelectPlugin,
  onOpenPluginsManage,
  onSelectRecentSession,
  onSelectLibraryFile,
  websiteMode = false,
  onToggleWebsiteMode,
  activePlugins,
  knownAgents,
  currentAgentId,
  activeExpertName,
  activeExpertIsTeam = false,
  onSelectExpert,
  onOpenExperts,
  onOpenPluginAuth,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  canGoal: boolean;
  visibleGoal: GoalStateSnapshot | null;
  goalDraftArmed?: boolean;
  onOpenGoal: () => void;
  onOpenRepo?: () => void;
  repoSelection?: RepoSelection | null;
  /** OCV5-843: 桌面与移动端统一将蜂群剧本模板收敛进「+」菜单，仅支持蜂群的模型显示。 */
  hasSwarmPlaybooks?: boolean;
  onOpenSwarmPlaybooks?: () => void;
  auth?: ComposerAuthInput;
  recentSessions?: readonly ComposerRecentSession[];
  selectedSkillNames?: ReadonlySet<string>;
  selectedPluginIds?: ReadonlySet<string>;
  selectedTaskIds?: ReadonlySet<string>;
  selectedLibraryIds?: ReadonlySet<string>;
  onSelectSkill?: (skill: ComposerSkillRef) => void;
  /** 在「使用插件」二级面板点击已启用插件，挂载/取消挂载为本轮优先使用插件。 */
  onSelectPlugin?: (plugin: ComposerActivePluginSummary) => void;
  /** 跳转插件中心管理/安装更多插件。 */
  onOpenPluginsManage?: () => void;
  onSelectRecentSession?: (session: ComposerRecentSession) => void;
  onSelectLibraryFile?: (file: ComposerLibraryFileRef) => void;
  websiteMode?: boolean;
  onToggleWebsiteMode?: () => void;
  /** 当前已启用的插件 / Remote MCP / 连接器摘要（收敛至「使用插件」二级面板）。 */
  activePlugins?: readonly ComposerActivePluginSummary[];
  /** 已加载的专家目录（用于「使用专家」二级面板首帧零闪烁展示）。 */
  knownAgents?: readonly Agent[];
  /** 当前会话激活的专家 id。 */
  currentAgentId?: string;
  /** 非默认专家或专家团的展示名称（在一级菜单「使用专家」右侧展示）。 */
  activeExpertName?: string | null;
  /** 当前是否处于专家团模式。 */
  activeExpertIsTeam?: boolean;
  /** 在「使用专家」二级面板点选专家，原地切换当前会话专家。 */
  onSelectExpert?: (agent: Agent) => void;
  /** 前往专家广场发现与管理更多专家。 */
  onOpenExperts?: () => void;
  /** 未就绪专家引导前往插件授权页。 */
  onOpenPluginAuth?: (agent: Agent) => void;
}) {
  const hasBoundRepo = Boolean(onOpenRepo && repoSelection?.selected);
  const showSwarmPlaybooks = Boolean(hasSwarmPlaybooks && onOpenSwarmPlaybooks);
  const showPluginsItem = Boolean(
    onSelectPlugin || onOpenRepo || onOpenPluginsManage || (activePlugins && activePlugins.length > 0),
  );
  const showExpertsItem = Boolean(onSelectExpert || onOpenExperts);
  const showWorkspaceEnhancements = Boolean(onToggleWebsiteMode || canGoal || showSwarmPlaybooks);
  const enabledPluginBadgeCount = (activePlugins?.length ?? 0) + (hasBoundRepo ? 1 : 0);

  // 选中会接管焦点的菜单项（剧本弹层 / 目标 / 仓库弹窗）时：
  // 1) 阻止菜单关闭把焦点抢回「+」按钮；
  // 2) 跳过 120ms 退场动画让菜单立刻卸载，避免退场期残留的 FocusScope 抢走新弹层焦点并触发 focusOutside 秒关（OCV5-861）。
  const suppressCloseFocusRef = useRef(false);
  const [instantClose, setInstantClose] = useState(false);

  const [panel, setPanel] = useState<PlusMenuPanel>("root");
  const panelRef = useRef<PlusMenuPanel>(panel);
  panelRef.current = panel;
  const [query, setQuery] = useState("");
  const subListRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setPanel("root");
      setQuery("");
      return;
    }
    // 菜单打开时预加载技能/资料库二级面板 chunk，点击子面板零感知延迟
    void import("./composer/ComposerPlusAsyncPanels").catch(() => {});
    if (panel !== "root") {
      const raf = window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [open, panel]);

  const handleSubPanelKeyDown = useCallback((e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setPanel("root");
      setQuery("");
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    if ((e.key === "Home" || e.key === "End") && e.target instanceof HTMLInputElement) {
      e.stopPropagation();
      return;
    }
    const options = Array.from(
      subListRef.current?.querySelectorAll<HTMLButtonElement>('[data-plus-menu-option="true"]') ?? [],
    );
    if (options.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const activeIdx = options.indexOf(document.activeElement as HTMLButtonElement);
    const nextIdx =
      e.key === "ArrowDown"
        ? activeIdx === -1
          ? 0
          : (activeIdx + 1) % options.length
        : e.key === "ArrowUp"
          ? activeIdx === -1
            ? options.length - 1
            : (activeIdx - 1 + options.length) % options.length
          : e.key === "Home"
            ? 0
            : options.length - 1;
    const target = options[nextIdx];
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const recentTaskList = useMemo(() => {
    const top = recentSessions.slice(0, 8);
    const q = query.trim().toLowerCase();
    if (!q) return top;
    return top.filter((s) => (s.title || "未命名会话").toLowerCase().includes(q));
  }, [recentSessions, query]);

  const pluginSearchQuery = query.trim().toLowerCase();
  const showRepoOption = useMemo(() => {
    if (!onOpenRepo) return false;
    if (!pluginSearchQuery) return true;
    const repoTarget = repoSelection?.selected
      ? `github ${repoSelection.owner}/${repoSelection.repo} ${repoSelection.branch ?? ""} 仓库`
      : "github 关联 github 仓库 git 代码仓库";
    return repoTarget.toLowerCase().includes(pluginSearchQuery);
  }, [onOpenRepo, pluginSearchQuery, repoSelection]);

  const filteredPlugins = useMemo(() => {
    const list = activePlugins ?? [];
    if (!pluginSearchQuery) return list;
    return list.filter(
      (plugin) =>
        plugin.name.toLowerCase().includes(pluginSearchQuery) ||
        plugin.id.toLowerCase().includes(pluginSearchQuery) ||
        formatPluginKindLabel(plugin.kind).toLowerCase().includes(pluginSearchQuery),
    );
  }, [activePlugins, pluginSearchQuery]);

  const goalDot = visibleGoal ? (
    <span
      aria-hidden
      data-testid="composer-goal-dot"
      className={cn(
        "absolute right-1 top-1 size-1.5 rounded-full",
        goalNearBudget(visibleGoal) ? "bg-warning" : "bg-accent",
      )}
    />
  ) : null;

  const handoffToOverlay = useCallback(
    (action: () => void, opts?: { close?: boolean }) => {
      suppressCloseFocusRef.current = true;
      setInstantClose(true);
      if (opts?.close) onOpenChange(false);
      action();
    },
    [onOpenChange],
  );

  const openSubPanel = (next: Exclude<PlusMenuPanel, "root">) => {
    setQuery("");
    setPanel(next);
  };

  const closeMenu = useCallback(() => onOpenChange(false), [onOpenChange]);

  const renderSubPanelHeader = useCallback(
    (title: string, searchPlaceholder: string) => (
      <div className="mb-1.5 flex flex-col gap-1.5 border-b border-border/60 pb-1.5">
        <div className="flex items-center gap-1 px-1">
          <button
            type="button"
            data-testid="composer-menu-back"
            aria-label="返回上一级"
            onClick={() => {
              setPanel("root");
              setQuery("");
            }}
            className="inline-flex size-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft size={14} strokeWidth={1.75} />
          </button>
          <span className="text-body font-semibold text-fg">{title}</span>
        </div>
        <div className="flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-bg/70 px-2 text-meta focus-within:border-border-strong focus-within:bg-surface">
          <Search size={13} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            aria-label={searchPlaceholder}
            placeholder={searchPlaceholder}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" || e.key === "ArrowDown" || e.key === "ArrowUp") {
                handleSubPanelKeyDown(e);
                return;
              }
              e.stopPropagation();
            }}
            className="h-full w-full min-w-0 bg-transparent text-meta text-fg outline-none placeholder:text-faint"
          />
        </div>
      </div>
    ),
    [query, handleSubPanelKeyDown],
  );

  return (
    <DropdownMenu
      open={open}
      modal={false}
      onOpenChange={(next) => {
        if (next) {
          suppressCloseFocusRef.current = false;
          setInstantClose(false);
          setPanel("root");
          setQuery("");
        }
        onOpenChange(next);
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-product-feature={PRODUCT_CAPABILITIES.files.id}
          aria-label="更多选项"
          title="更多选项"
          disabled={disabled}
          className={cn(
            CIRCLE_TRIGGER_CLASS,
            open && "border-border-strong bg-hover text-fg",
          )}
        >
          <Plus
            size={15}
            strokeWidth={1.65}
            className={cn("transition-transform duration-200 ease-spring", open && "rotate-45")}
          />
          {goalDot}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={8}
        data-testid="composer-plus-menu-content"
        className={cn(
          "oc-surface-popover rounded-2xl p-1.5",
          panel === "root" ? "w-64" : "w-72",
          instantClose && "data-[state=closed]:animate-none",
        )}
        onEscapeKeyDown={(event) => {
          if (panelRef.current !== "root") {
            event.preventDefault();
            setPanel("root");
            setQuery("");
          }
        }}
        onCloseAutoFocus={(event) => {
          if (suppressCloseFocusRef.current) {
            suppressCloseFocusRef.current = false;
            event.preventDefault();
          }
        }}
      >
        {panel === "root" && (
          <>
            <DropdownMenuLabel className="px-2.5 pb-1 pt-1 text-micro font-medium tracking-wide text-faint">
              能力与资源
            </DropdownMenuLabel>

            {onSelectSkill && (
              <DropdownMenuItem
                data-testid="composer-menu-skills"
                onSelect={(e) => {
                  e.preventDefault();
                  openSubPanel("skills");
                }}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Sparkles size={15} strokeWidth={1.65} aria-hidden className="shrink-0 text-muted" />
                <span className="flex-1 font-medium">使用技能</span>
                {selectedSkillNames && selectedSkillNames.size > 0 && (
                  <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                    {selectedSkillNames.size}
                  </span>
                )}
                <ChevronRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
              </DropdownMenuItem>
            )}

            {showPluginsItem && (
              <DropdownMenuItem
                data-testid="composer-menu-plugins"
                onSelect={(e) => {
                  e.preventDefault();
                  openSubPanel("plugins");
                }}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Puzzle size={15} strokeWidth={1.65} aria-hidden className="shrink-0 text-muted" />
                <span className="flex-1 font-medium">使用插件</span>
                {selectedPluginIds && selectedPluginIds.size > 0 ? (
                  <span
                    data-testid="composer-menu-plugins-selected-count"
                    className="rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent"
                  >
                    {selectedPluginIds.size}
                  </span>
                ) : enabledPluginBadgeCount > 0 ? (
                  <span
                    data-testid="composer-menu-plugins-enabled-count"
                    className="rounded-full bg-hover px-1.5 py-0.5 text-micro tabular-nums text-muted"
                  >
                    {enabledPluginBadgeCount}
                  </span>
                ) : null}
                <ChevronRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
              </DropdownMenuItem>
            )}

            {showExpertsItem && (
              <DropdownMenuItem
                data-testid="composer-menu-experts"
                onSelect={(e) => {
                  e.preventDefault();
                  openSubPanel("experts");
                }}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Users size={15} strokeWidth={1.65} aria-hidden className="shrink-0 text-muted" />
                <span className="flex-1 font-medium">使用专家</span>
                {activeExpertName && (
                  <span
                    data-testid="composer-menu-experts-active-badge"
                    className="max-w-[84px] truncate rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent"
                  >
                    {activeExpertName}
                  </span>
                )}
                <ChevronRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
              </DropdownMenuItem>
            )}

            {onSelectRecentSession && (
              <DropdownMenuItem
                data-testid="composer-menu-recent-tasks"
                onSelect={(e) => {
                  e.preventDefault();
                  openSubPanel("tasks");
                }}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <History size={15} strokeWidth={1.65} aria-hidden className="shrink-0 text-muted" />
                <span className="flex-1 font-medium">最近会话</span>
                {selectedTaskIds && selectedTaskIds.size > 0 && (
                  <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                    {selectedTaskIds.size}
                  </span>
                )}
                <ChevronRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
              </DropdownMenuItem>
            )}

            {onSelectLibraryFile && (
              <DropdownMenuItem
                data-testid="composer-menu-library"
                onSelect={(e) => {
                  e.preventDefault();
                  openSubPanel("library");
                }}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <FolderOpen size={15} strokeWidth={1.65} aria-hidden className="shrink-0 text-muted" />
                <span className="flex-1 font-medium">资料库文件</span>
                {selectedLibraryIds && selectedLibraryIds.size > 0 && (
                  <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                    {selectedLibraryIds.size}
                  </span>
                )}
                <ChevronRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
              </DropdownMenuItem>
            )}

            {showWorkspaceEnhancements && (
              <>
                <DropdownMenuSeparator className="my-1.5" />
                <DropdownMenuLabel className="px-2.5 pb-1 pt-0.5 text-micro font-medium tracking-wide text-faint">
                  工作区增强
                </DropdownMenuLabel>
              </>
            )}

            {onToggleWebsiteMode && (
              <DropdownMenuItem
                data-testid="composer-menu-website-mode"
                onSelect={() => {
                  onToggleWebsiteMode();
                }}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Globe
                  size={15}
                  strokeWidth={1.65}
                  aria-hidden
                  className={cn("shrink-0", websiteMode ? "text-info" : "text-muted")}
                />
                <span className="flex-1 font-medium">网站构建模式</span>
                {websiteMode && (
                  <Check size={14} strokeWidth={2} aria-hidden className="shrink-0 text-info" />
                )}
              </DropdownMenuItem>
            )}

            {canGoal && (
              <DropdownMenuItem
                data-product-feature={PRODUCT_CAPABILITIES.sessionGoal.id}
                data-testid="composer-menu-goal"
                onSelect={() => handoffToOverlay(onOpenGoal)}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Target
                  size={15}
                  strokeWidth={1.65}
                  aria-hidden
                  className={cn(
                    "shrink-0",
                    visibleGoal && goalNearBudget(visibleGoal)
                      ? "text-warning"
                      : !visibleGoal && goalDraftArmed
                        ? "text-accent"
                        : "text-muted",
                  )}
                />
                <span className="flex-1 font-medium">{visibleGoal ? "修改会话目标" : "会话目标"}</span>
                {visibleGoal ? (
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      goalNearBudget(visibleGoal) ? "bg-warning" : "bg-accent",
                    )}
                  />
                ) : goalDraftArmed ? (
                  <Check size={14} strokeWidth={2} aria-hidden className="shrink-0 text-accent" />
                ) : null}
              </DropdownMenuItem>
            )}

            {showSwarmPlaybooks && (
              <DropdownMenuItem
                data-product-control
                data-testid="composer-menu-swarm-playbooks"
                onSelect={() => handoffToOverlay(() => onOpenSwarmPlaybooks?.())}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <span aria-hidden className="inline-flex shrink-0 items-center text-muted">
                  <AtelierIcon name="swarm" size={15} />
                </span>
                <span className="flex-1 font-medium">蜂群剧本模板</span>
              </DropdownMenuItem>
            )}
          </>
        )}

        {panel === "plugins" && (
          <div
            data-testid="composer-menu-plugins-panel"
            onKeyDown={handleSubPanelKeyDown}
            className="flex flex-col"
          >
            {renderSubPanelHeader("使用插件", "搜索已启用插件、MCP 或 GitHub…")}
            <div ref={subListRef} className="max-h-60 overflow-y-auto">
              {showRepoOption && onOpenRepo && (
                <button
                  type="button"
                  data-plus-menu-option="true"
                  data-product-feature={PRODUCT_CAPABILITIES.github.id}
                  data-testid="composer-menu-repo"
                  onClick={() => handoffToOverlay(onOpenRepo, { close: true })}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span
                    aria-hidden
                    className={cn("inline-flex shrink-0 items-center", hasBoundRepo ? "text-info" : "text-muted")}
                  >
                    <GithubMark size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-medium text-fg">
                      {hasBoundRepo && repoSelection?.selected
                        ? `GitHub · ${repoSelection.repo}`
                        : "关联 GitHub 仓库"}
                    </span>
                    <span className="mt-0.5 block truncate text-caption text-faint">
                      {hasBoundRepo && repoSelection?.selected
                        ? `${repoSelection.owner}/${repoSelection.repo}${repoSelection.branch ? ` (${repoSelection.branch})` : ""}`
                        : "绑定代码仓库到当前会话"}
                    </span>
                  </span>
                  {hasBoundRepo && (
                    <span className="shrink-0 rounded-full bg-info-soft px-1.5 py-0.5 text-micro font-medium text-info">
                      已关联
                    </span>
                  )}
                </button>
              )}

              {showRepoOption && (filteredPlugins.length > 0 || !pluginSearchQuery) && (
                <>
                  <div className="my-1 border-t border-border/60" />
                  <div className="flex items-center justify-between px-2.5 pb-1 pt-0.5 text-micro font-medium tracking-wide text-faint">
                    <span>已启用插件 / MCP</span>
                    {(activePlugins?.length ?? 0) > 0 && (
                      <span className="tabular-nums">{activePlugins?.length}</span>
                    )}
                  </div>
                </>
              )}

              {filteredPlugins.length > 0 ? (
                <div data-testid="composer-menu-active-plugins" className="space-y-0.5">
                  {filteredPlugins.map((plugin) => {
                    const active = selectedPluginIds?.has(plugin.id) ?? false;
                    const kindLabel = formatPluginKindLabel(plugin.kind);
                    const statusLabel = pluginStatusTitle(plugin.status);
                    return (
                      <button
                        key={plugin.id}
                        type="button"
                        data-plus-menu-option="true"
                        data-testid={`composer-active-plugin-${plugin.id}`}
                        data-plugin-status={plugin.status}
                        aria-pressed={active}
                        title={`${plugin.name} · ${kindLabel} · ${statusLabel}${active ? " · 已挂载本轮" : " · 点击挂载本轮优先使用"}`}
                        onClick={() => {
                          onSelectPlugin?.(plugin);
                          onOpenChange(false);
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          active && "bg-accent-soft/45",
                        )}
                      >
                        <span
                          aria-label={statusLabel}
                          className={cn("size-2 shrink-0 rounded-full", pluginStatusDotClass(plugin.status))}
                        />
                        <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
                          {plugin.name}
                        </span>
                        <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-micro text-muted">
                          {kindLabel}
                        </span>
                        {typeof plugin.toolCount === "number" && (
                          <span className="shrink-0 text-micro tabular-nums text-faint">
                            {plugin.toolCount} 工具
                          </span>
                        )}
                        {active && (
                          <Check size={14} strokeWidth={2} aria-hidden className="shrink-0 text-accent" />
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : !showRepoOption ? (
                <div className="py-6 text-center text-caption text-faint">
                  {(activePlugins?.length ?? 0) === 0 ? "暂无已启用插件 / MCP" : "没有匹配的插件"}
                </div>
              ) : !pluginSearchQuery ? (
                <div className="px-2.5 py-3 text-center text-caption text-faint">
                  暂无已启用插件 / MCP
                </div>
              ) : null}
            </div>
            {onOpenPluginsManage && (
              <div className="mt-1 border-t border-border/60 pt-1">
                <button
                  type="button"
                  data-testid="composer-menu-manage-plugins"
                  onClick={() => handoffToOverlay(onOpenPluginsManage, { close: true })}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:bg-hover focus-visible:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span>管理与安装更多插件</span>
                  <ChevronRight size={13} strokeWidth={1.75} aria-hidden className="shrink-0 text-faint" />
                </button>
              </div>
            )}
          </div>
        )}

        {(panel === "skills" || panel === "experts" || panel === "library") && (
          <Suspense
            fallback={
              <div className="flex items-center justify-center gap-2 py-8 text-caption text-faint">
                <Loader2 size={14} className="animate-spin" />
                <span>正在加载…</span>
              </div>
            }
          >
            <ComposerPlusAsyncPanelsLazy
              panel={panel}
              auth={auth}
              query={query}
              selectedSkillNames={selectedSkillNames}
              selectedLibraryIds={selectedLibraryIds}
              onSelectSkill={onSelectSkill}
              onSelectLibraryFile={onSelectLibraryFile}
              knownAgents={knownAgents}
              currentAgentId={currentAgentId}
              activeExpertIsTeam={activeExpertIsTeam}
              onSelectExpert={onSelectExpert}
              onOpenExperts={onOpenExperts}
              onOpenPluginAuth={onOpenPluginAuth}
              handoffToOverlay={handoffToOverlay}
              onClose={closeMenu}
              handleSubPanelKeyDown={handleSubPanelKeyDown}
              subListRef={subListRef}
              renderSubPanelHeader={renderSubPanelHeader}
            />
          </Suspense>
        )}

        {panel === "tasks" && (
          <div
            data-testid="composer-menu-tasks-panel"
            onKeyDown={handleSubPanelKeyDown}
            className="flex flex-col"
          >
            {renderSubPanelHeader("最近会话", "搜索最近会话…")}
            <div ref={subListRef} className="max-h-60 overflow-y-auto">
              {recentTaskList.length === 0 ? (
                <div className="py-6 text-center text-caption text-faint">
                  {recentSessions.length === 0 ? "暂无最近会话" : "没有匹配的会话"}
                </div>
              ) : (
                recentTaskList.map((sess) => {
                  const active = selectedTaskIds?.has(sess.id) ?? false;
                  const timeText = formatShortTime(sess.updatedAt);
                  return (
                    <button
                      key={sess.id}
                      type="button"
                      data-plus-menu-option="true"
                      data-testid={`composer-task-option-${sess.id}`}
                      onClick={() => {
                        onSelectRecentSession?.(sess);
                        onOpenChange(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <History
                        size={14}
                        strokeWidth={1.65}
                        aria-hidden
                        className={cn("shrink-0", active ? "text-accent" : "text-muted")}
                      />
                      <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
                        {sess.title || "未命名会话"}
                      </span>
                      {timeText && <span className="shrink-0 text-micro text-faint">{timeText}</span>}
                      {active && <Check size={14} strokeWidth={2} aria-hidden className="shrink-0 text-accent" />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
