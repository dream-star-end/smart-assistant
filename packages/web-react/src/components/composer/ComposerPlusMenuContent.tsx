import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Monitor,
  Smartphone,
  Loader2,
  Search,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Agent } from "../../lib/agents";
import { useDeveloperMode } from "../../lib/developerMode";
import { goalNearBudget } from "../../lib/goalPresentation";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type { RepoSelection } from "../../lib/types";
import { cn } from "../../lib/utils";
import type {
  ComposerActivePluginSummary,
  ComposerAuthInput,
  ComposerLibraryFileRef,
  ComposerPlusMenuProps,
  ComposerRecentSession,
  ComposerSkillRef,
} from "../ComposerPlusMenu";
import { ExecutionChoices, ExecutionMenuItem } from "../ExecutionEnvSwitch";
import { formatPluginKindLabel } from "./pluginLabel";
import { studioLabel, useComposerStudioPlugins } from "./useComposerStudioPlugins";
import { GithubMark } from "../github/GithubMark";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "../ui";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { SolarIcon } from "../ui/SolarIcons";
import { createRetryableLazy } from "../ui/retryableLazy";

const ComposerPlusAsyncPanelsLazy = createRetryableLazy(() => import("./ComposerPlusAsyncPanels"));

type PlusMenuPanel = "root" | "execution" | "skills" | "plugins" | "experts" | "tasks" | "library";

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

function ComposerPlusTasksPanel({
  recentSessions,
  recentTaskList,
  selectedTaskIds,
  subListRef,
  renderSubPanelHeader,
  handleSubPanelKeyDown,
  onSelectRecentSession,
  onClose,
}: {
  recentSessions: readonly ComposerRecentSession[];
  recentTaskList: readonly ComposerRecentSession[];
  selectedTaskIds?: ReadonlySet<string>;
  subListRef: RefObject<HTMLDivElement | null>;
  renderSubPanelHeader: (title: string, placeholder: string) => ReactNode;
  handleSubPanelKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onSelectRecentSession?: (sess: ComposerRecentSession) => void;
  onClose: () => void;
}) {
  return (
    <div
      data-testid="composer-menu-tasks-panel"
      onKeyDown={handleSubPanelKeyDown}
      className="flex flex-col"
    >
      {renderSubPanelHeader("引用其他对话", "搜索要引用的对话…")}
      <div ref={subListRef} className="max-h-60 overflow-y-auto">
        {recentTaskList.length === 0 ? (
          <div className="py-6 text-center text-caption text-faint">
            {recentSessions.length === 0 ? "暂无可引用的对话" : "没有匹配的对话"}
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
                  onClose();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <SolarIcon
                  name="recent"
                  size={14}
                  tone={active ? "inherit" : "semantic"}
                  className={active ? "text-accent" : undefined}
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
  );
}

export function ComposerPlusMenuContent({
  open,
  onOpenChange,
  disabled,
  canGoal,
  visibleGoal,
  goalDraftArmed = false,
  onOpenGoal,
  onOpenRepo,
  repoSelection,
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
  appMode = false,
  onToggleAppMode,
  appDraftKey,
  onAppDraft,
  activePlugins,
  studioEligible,
  knownAgents,
  currentAgentId,
  activeExpertName,
  activeExpertIsTeam = false,
  activeExpertTeamId,
  onSelectExpert,
  onSelectExpertTeam,
  onOpenExperts,
  onOpenPluginAuth,
}: ComposerPlusMenuProps) {
  const [developerMode] = useDeveloperMode();
  const hasBoundRepo = Boolean(onOpenRepo && repoSelection?.selected);
  const showPluginsItem = Boolean(
    onSelectPlugin || onOpenRepo || onOpenPluginsManage || (activePlugins && activePlugins.length > 0),
  );
  const showExpertsItem = Boolean(onSelectExpert || onSelectExpertTeam || onOpenExperts);
  const showAppModeItem = Boolean(onToggleAppMode);
  const showWorkspaceEnhancements = Boolean(onToggleWebsiteMode || canGoal || showAppModeItem);
  const [appOwner, setAppOwner] = useState<{ key?: string } | null>(null);
  useEffect(() => setAppOwner(null), [appDraftKey, appMode]);
  const enabledPluginBadgeCount = (activePlugins?.length ?? 0) + (hasBoundRepo ? 1 : 0);

  // 选中会接管焦点的菜单项（目标 / 仓库弹窗）时：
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
    void import("./ComposerPlusAsyncPanels").catch(() => {});
    if (panel !== "root") {
      // 触屏设备打开二级面板不自动聚焦搜索框，避免立刻弹起虚拟键盘挤压菜单列表
      if (typeof window.matchMedia === "function" && window.matchMedia("(hover: none)").matches) {
        return;
      }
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
  const studio = useComposerStudioPlugins(
    auth, open && panel === "plugins" && !!studioEligible && !!onSelectPlugin,
  );
  const pluginOptions = useMemo(() => {
    const existing = activePlugins ?? [];
    if (!studio.plugins.length) return existing;
    return [...existing, ...studio.plugins.filter((p) => !existing.some((item) => item.id === p.id))];
  }, [activePlugins, studio.plugins]);
  const showRepoOption = useMemo(() => {
    if (!onOpenRepo) return false;
    if (!pluginSearchQuery) return true;
    const repoTarget = repoSelection?.selected
      ? `github ${repoSelection.owner}/${repoSelection.repo} ${repoSelection.branch ?? ""} 仓库`
      : "github 关联 github 仓库 git 代码仓库";
    return repoTarget.toLowerCase().includes(pluginSearchQuery);
  }, [onOpenRepo, pluginSearchQuery, repoSelection]);

  const filteredPlugins = useMemo(() => {
    if (!pluginSearchQuery) return pluginOptions;
    return pluginOptions.filter(
      (plugin) =>
        plugin.name.toLowerCase().includes(pluginSearchQuery) ||
        plugin.id.toLowerCase().includes(pluginSearchQuery) ||
        studioLabel(plugin.id)?.tags.some((tag) => tag.toLowerCase().includes(pluginSearchQuery)) ||
        studioLabel(plugin.id)?.description.toLowerCase().includes(pluginSearchQuery) ||
        formatPluginKindLabel(plugin.kind).toLowerCase().includes(pluginSearchQuery),
    );
  }, [pluginOptions, pluginSearchQuery]);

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
    (title: string, searchPlaceholder: string, hint?: string) => (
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
            className="inline-flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring max-sm:size-11 [@media(hover:none)]:size-11"
          >
            <ArrowLeft size={14} strokeWidth={1.75} />
          </button>
          <span className="text-body font-semibold text-fg">{title}</span>
          {hint && <span className="ml-auto text-caption text-faint">{hint}</span>}
        </div>
        <div className="flex min-h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-bg/70 px-2 text-meta focus-within:border-border-strong focus-within:bg-surface max-sm:min-h-10">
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
            className="h-full w-full min-w-0 bg-transparent text-meta text-fg outline-none placeholder:text-faint max-sm:text-base"
          />
        </div>
      </div>
    ),
    [query, handleSubPanelKeyDown],
  );


  useEffect(() => {
    if (open) {
      suppressCloseFocusRef.current = false;
      setInstantClose(false);
    }
  }, [open]);

  return (
    <>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={8}
        data-testid="composer-plus-menu-content"
        className={cn(
          "oc-surface-popover rounded-2xl p-1.5",
          panel === "root"
            ? "w-64 max-sm:w-[min(calc(100vw-24px),20rem)]"
            : "w-72 max-sm:w-[min(calc(100vw-24px),22rem)]",
        )}
        // The shared oc-pop-out rule can outrank animate-none. Do not leave
        // items mounted to handle pointerleave after focus has moved away.
        style={instantClose && !open ? { display: "none" } : undefined}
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
            <ExecutionMenuItem onOpen={() => openSubPanel("execution")} />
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
                <SolarIcon name="skills" size={16} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium leading-tight">使用技能</span>
                  <span className="mt-0.5 block truncate text-micro text-faint">固定流程与模板</span>
                </span>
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
                <SolarIcon name="plugins" size={16} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium leading-tight">使用插件</span>
                  <span className="mt-0.5 block truncate text-micro text-faint">连接外部工具</span>
                </span>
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
                <SolarIcon name="experts" size={16} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium leading-tight">使用专家</span>
                  <span className="mt-0.5 block truncate text-micro text-faint">切换专长角色</span>
                </span>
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
                <SolarIcon name="recent" size={16} />
                <span className="flex-1 font-medium">引用其他对话</span>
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
                <SolarIcon name="library" size={16} />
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

            {showAppModeItem && onToggleAppMode && (
              <DropdownMenuItem
                data-testid="composer-menu-app-kit"
                onSelect={() => handoffToOverlay(onToggleAppMode)}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Smartphone size={16} aria-hidden />
                <span className="flex-1 font-medium">应用开发模式</span>
                {appMode && <Check size={14} strokeWidth={2} aria-hidden className="shrink-0 text-info" />}
              </DropdownMenuItem>
            )}
            {onToggleWebsiteMode && (
              <DropdownMenuItem
                data-testid="composer-menu-website-mode"
                onSelect={() => handoffToOverlay(onToggleWebsiteMode)}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <SolarIcon name="sites" size={16} />
                <span className="flex-1 font-medium">网站构建模式</span>
                {websiteMode && (
                  <Check size={14} strokeWidth={2} aria-hidden className="shrink-0 text-info" />
                )}
              </DropdownMenuItem>
            )}

            {appMode && onAppDraft && (
              <DropdownMenuItem
                data-testid="composer-menu-app-tools"
                onSelect={() => handoffToOverlay(() => setAppOwner({ key: appDraftKey }))}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Monitor size={15} aria-hidden className="text-muted" />
                <span className="flex-1 text-muted">高级开发工具</span>
                <ChevronRight size={14} aria-hidden className="shrink-0 text-faint" />
              </DropdownMenuItem>
            )}
            {canGoal && (
              <DropdownMenuItem
                data-product-feature={PRODUCT_CAPABILITIES.sessionGoal.id}
                data-testid="composer-menu-goal"
                onSelect={() => handoffToOverlay(onOpenGoal)}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <SolarIcon
                  name="goal"
                  size={16}
                  tone={
                    (visibleGoal && goalNearBudget(visibleGoal)) || (!visibleGoal && goalDraftArmed)
                      ? "inherit"
                      : "semantic"
                  }
                  className={cn(
                    visibleGoal && goalNearBudget(visibleGoal)
                      ? "text-warning"
                      : !visibleGoal && goalDraftArmed
                        ? "text-accent"
                        : undefined,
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
          </>
        )}

        {panel === "execution" && (
          <>
            <div className="mb-1 flex items-center gap-1 border-b border-border/60 pb-1">
              <button
                type="button"
                data-testid="composer-menu-back"
                aria-label="返回上一级"
                onClick={() => setPanel("root")}
                className="inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring max-sm:size-11 [@media(hover:none)]:size-11"
              >
                <ArrowLeft size={14} aria-hidden />
              </button>
              <span className="text-body font-semibold">运行位置</span>
            </div>
            <ExecutionChoices close={closeMenu} />
          </>
        )}

        {panel === "plugins" && (
          <div
            data-testid="composer-menu-plugins-panel"
            onKeyDown={handleSubPanelKeyDown}
            className="flex flex-col"
          >
            {renderSubPanelHeader(
              "使用插件",
              developerMode ? "搜索已启用插件、MCP 或 GitHub…" : "搜索已启用插件…",
              studio.plugins.length ? "默认自动匹配，可手动指定" : undefined,
            )}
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
                    <span>{developerMode ? "已启用插件 / MCP" : "已启用插件"}</span>
                    {pluginOptions.length > 0 && (
                      <span className="tabular-nums">{pluginOptions.length}</span>
                    )}
                  </div>
                </>
              )}

              {filteredPlugins.length > 0 ? (
                <div data-testid="composer-menu-active-plugins" className="space-y-0.5">
                  {filteredPlugins.map((plugin) => {
                    const active = selectedPluginIds?.has(plugin.id) ?? false;
                    const studioCopy = studioLabel(plugin.id);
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
                        title={
                          developerMode
                            ? `${plugin.name} · ${kindLabel} · ${statusLabel}${active ? " · 已挂载本轮" : " · 点击挂载本轮优先使用"}`
                            : `${plugin.name} · ${statusLabel}${active ? " · 已挂载本轮" : " · 点击挂载本轮优先使用"}`
                        }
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
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-body font-medium text-fg">{plugin.name}</span>
                          {studioCopy && (
                            <span className="mt-0.5 block truncate text-caption text-faint">{studioCopy.description}</span>
                          )}
                        </span>
                        {developerMode && (
                          <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-micro text-muted">
                            {kindLabel}
                          </span>
                        )}
                        {developerMode && typeof plugin.toolCount === "number" && (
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
              ) : studio.loading ? (
                <div className="px-2.5 py-3 text-center text-caption text-faint">正在加载…</div>
              ) : !showRepoOption ? (
                <div className="py-6 text-center text-caption text-faint">
                  {pluginOptions.length === 0
                    ? developerMode
                      ? "暂无已启用插件 / MCP"
                      : "暂无已启用插件"
                    : "没有匹配的插件"}
                </div>
              ) : !pluginSearchQuery ? (
                <div className="px-2.5 py-3 text-center text-caption text-faint">
                  {developerMode ? "暂无已启用插件 / MCP" : "暂无已启用插件"}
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
          <LazyBoundary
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
              activeExpertTeamId={activeExpertTeamId}
              onSelectExpert={onSelectExpert}
              onSelectExpertTeam={onSelectExpertTeam}
              onOpenExperts={onOpenExperts}
              onOpenPluginAuth={onOpenPluginAuth}
              handoffToOverlay={handoffToOverlay}
              onClose={closeMenu}
              handleSubPanelKeyDown={handleSubPanelKeyDown}
              subListRef={subListRef}
              renderSubPanelHeader={renderSubPanelHeader}
            />
          </LazyBoundary>
        )}

        {panel === "tasks" && (
          <ComposerPlusTasksPanel
            recentSessions={recentSessions}
            recentTaskList={recentTaskList}
            selectedTaskIds={selectedTaskIds}
            subListRef={subListRef}
            renderSubPanelHeader={renderSubPanelHeader}
            handleSubPanelKeyDown={handleSubPanelKeyDown}
            onSelectRecentSession={onSelectRecentSession}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DropdownMenuContent>
      {appMode && appOwner && appOwner.key === appDraftKey && onAppDraft && (
        <LazyBoundary fallback={null}>
          <AppWorkbench onClose={() => setAppOwner(null)} onDraft={onAppDraft} />
        </LazyBoundary>
      )}
    </>
  );
}

const AppWorkbench = createRetryableLazy(() => import("./AppWorkbench"));
