import * as RD from "@radix-ui/react-dialog";
import {
  ArrowLeft,
  Bell,
  Check,
  Download,
  FileText,
  Folder,
  FolderInput,
  Gauge,
  House,
  MessageSquare,
  Minimize2,
  Monitor,
  Moon,
  Network,
  Plus,
  Search,
  Share2,
} from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProjectTab } from "../hooks/useAppRoute";
import {
  type ClientEnvironment,
  desktopPilotShortcut,
  getClientEnvironment,
  triggerDesktopShellAction,
} from "../lib/desktopClientEnv";
import { useDeveloperMode } from "../lib/developerMode";
import type { ManageTab } from "../lib/manageTabs";
import type { ExecutionEnv } from "../lib/modelExecutionEnv";
import { readPaletteRecents } from "../lib/paletteRecents";
import { PROJECT_COLORS } from "../lib/projectColors";
import type { SessionNeedsYouKind } from "../lib/sessionStatus";
import type {
  ChatProject,
  ProjectAsset,
  PublicModel,
  Session,
  SessionSearchHit,
} from "../lib/types";
import { cn, relativeTime } from "../lib/utils";
import {
  PALETTE_FILTERS,
  type PaletteActionId,
  type PaletteAgentItem,
  type PaletteFilter,
  type PaletteGroup,
  type PaletteItem,
  type PaletteSiteItem,
  buildMoveTargets,
  buildPaletteGroups,
  nextPaletteFilter,
  paletteActions,
  paletteLiveLabel,
  paletteMatches,
  parsePaletteQuery,
} from "./palette/paletteModel";
import { usePaletteSearch } from "./palette/usePaletteSearch";
import "./palette/paletteUpgrade.css";
import { HighlightedText } from "./sidebar/highlight";
import { Badge, StatusPill, useToast } from "./ui";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";
import { ModelFamilyIcon } from "./ui/ModelFamilyIcons";
import { SolarIcon, type SolarIconName } from "./ui/SolarIcons";

export { PALETTE_SEARCH_DEBOUNCE_MS } from "./palette/usePaletteSearch";
const ASSET_SEARCH_LIMIT = 20;

type DesktopPaletteActionId = "desktop-downloads" | "desktop-pilot";
type DesktopPaletteItem = {
  kind: "desktop-action";
  key: `action:${DesktopPaletteActionId}`;
  actionId: DesktopPaletteActionId;
  label: string;
  keywords: string;
  hint?: string;
};
type ExtendedPaletteItem = PaletteItem | DesktopPaletteItem;
type ExtendedPaletteGroup = { id: string; label: string; items: ExtendedPaletteItem[] };

function desktopShellPaletteItems(queryTerm: string, env: ClientEnvironment): DesktopPaletteItem[] {
  if (!env.isDesktopApp) return [];
  const downloadsHint = env.desktopPlatform === "darwin" ? "⌘J" : "Ctrl+J";
  const all: DesktopPaletteItem[] = [
    {
      kind: "desktop-action",
      key: "action:desktop-downloads",
      actionId: "desktop-downloads",
      label: "下载记录",
      keywords: "downloads 下载记录 下载 文件 桌面 desktop ctrl+j",
      hint: downloadsHint,
    },
  ];
  const pilotShortcut = desktopPilotShortcut(env);
  if (pilotShortcut) {
    all.push({
      kind: "desktop-action",
      key: "action:desktop-pilot",
      actionId: "desktop-pilot",
      label: "桌面助手",
      keywords: "pilot skydive desktop assistant computer use 从简桌面助手 看屏 指引 语音 操作电脑 本机对话 悬浮条",
      hint: pilotShortcut,
    });
  }
  return all.filter((item) => paletteMatches(`${item.label} ${item.keywords} ${item.hint ?? ""}`, queryTerm));
}

export type CommandPaletteProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: string | null | undefined;
  projects: readonly ChatProject[];
  sessions: readonly Session[];
  /** Project the user is in (its home page, or the open chat's project). */
  currentProjectId: string | null;
  /** On the current project's home page already (hides 打开项目主页). */
  onProjectHome?: boolean;
  /** The open chat, when 移动当前会话到… makes sense. */
  activeSession?: Session | null;
  searchMessages?: (q: string, signal: AbortSignal) => Promise<SessionSearchHit[]>;
  searchAssets?: (q: string, signal: AbortSignal, limit: number) => Promise<ProjectAsset[]>;
  onOpenProject: (projectId: string, tab?: ProjectTab) => void;
  onOpenSession: (sessionId: string) => void;
  /** Ungrouped file without a known source chat. */
  onOpenUngroupedAssets?: () => void;
  onNewSession: () => void;
  onNewSessionInProject?: (projectId: string) => void;
  onCreateProject: (name?: string) => void;
  onMoveSession?: (session: Session, projectId: string | null) => void;
  onOpenLibrary?: () => void;
  onOpenBoard?: () => void;
  onOpenSites?: () => void;
  onOpenExperts?: () => void;
  onOpenCluster?: () => void;
  /** 可选：活态会话状态（与 Sidebar LiveActivityStrip 同源）。 */
  isSending?: (id: string) => boolean;
  liveTerminal?: (
    id: string,
  ) => { lastOutcome?: string | null; lastErrorCode?: string | null } | undefined;
  sessionNeedsYou?: (id: string) => SessionNeedsYouKind | null | undefined;
  unreadIds?: ReadonlySet<string>;
  swarmSessionIds?: ReadonlySet<string>;
  onMarkRead?: (id: string) => void;
  /** 可选：站点列表与按 slug 直达回调。 */
  sites?: readonly PaletteSiteItem[];
  onOpenSite?: (slug: string) => void;
  /** 可选：显式模型切换（绝不隐藏强模型、不做黑盒降级）。 */
  models?: readonly PublicModel[];
  activeModelId?: string | null;
  onSelectModel?: (modelId: string) => void;
  /** 当前对话执行环境：desktop 时仅云端模型禁用并标注「仅云端可用」。 */
  executionEnv?: ExecutionEnv;
  /** 可选：智能体列表与快速切换回调（支持 `@` 快捷前缀）。 */
  agents?: readonly PaletteAgentItem[];
  activeAgentId?: string | null;
  onSelectAgent?: (agentId: string) => void;
  /** 可选：工作区常用入口（记忆 / 技能 / 定时任务 / 插件 + 快问小窗 + OS 级操作）。 */
  onOpenManage?: (tab: ManageTab) => void;
  onOpenQuickAsk?: () => void;
  onOpenSettings?: () => void;
  onToggleTheme?: () => void;
  onTogglePane?: () => void;
  onToggleSwarm?: () => void;
  swarmModeActive?: boolean;
  onOpenSwarmBoard?: () => void;
  onOpenGoal?: () => void;
  onSwitchAgent?: () => void;
  onFindInSession?: () => void;
  onShareSession?: () => void;
  onOpenInbox?: () => void;
  onCompactSession?: () => void;
  onOpenContextHealth?: () => void;
};

/**
 * Ctrl/⌘K: jump to a live chat, project, site, file, model switch, or workspace entry.
 * Lazy chunk (App mounts it on first open). Desktop: a top-anchored panel; under md: a
 * full-screen sheet with 44px rows.
 */
export function CommandPalette(props: CommandPaletteProps) {
  const {
    open,
    onOpenChange,
    userId,
    projects,
    sessions,
    currentProjectId,
    activeSession,
  } = props;
  const toast = useToast();
  const [developerMode] = useDeveloperMode();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PaletteFilter>("all");
  const [mode, setMode] = useState<"list" | "move">("list");
  // Radix may hold an older onEscapeKeyDown closure; read the step from a ref.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // 按 item.key 锚定选中项，避免 200ms 异步远程结果回流时顶掉用户已选中的行。
  const [activeKeyState, setActiveKeyState] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const activatedRef = useRef(false);
  const listId = useId();

  const recents = useMemo(() => (open ? readPaletteRecents(userId) : []), [open, userId]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setFilter("all");
    setMode("list");
    setActiveKeyState(null);
    activatedRef.current = false;
  }, [open]);

  const parsedQuery = useMemo(() => parsePaletteQuery(query), [query]);
  const q = parsedQuery.term;

  // `>` / `@` 前缀模式仅做本地命令/模型筛选，不触发远程消息与文件检索。
  const { request, hits, assets, searching } = usePaletteSearch(
    open && mode === "list" && parsedQuery.mode === "none" ? q : "",
    props,
    ASSET_SEARCH_LIMIT,
  );

  const currentProject = open && currentProjectId
    ? (projects.find((p) => p.id === currentProjectId) ?? null)
    : null;
  const movable = activeSession && props.onMoveSession ? activeSession : null;

  const groups: ExtendedPaletteGroup[] = useMemo(() => {
    if (!open) return []; // Mounted after first use; don't rank every background stream update.
    if (mode === "move" && movable) return buildMoveTargets(projects, movable, query);
    const clientEnv = getClientEnvironment();
    const baseGroups: ExtendedPaletteGroup[] = buildPaletteGroups({
      query,
      filter,
      projects,
      sessions,
      messageHits: hits,
      assets,
      currentProjectId: currentProject?.id ?? null,
      recents,
      isSending: props.isSending,
      liveTerminal: props.liveTerminal,
      sessionNeedsYou: props.sessionNeedsYou,
      unreadIds: props.unreadIds,
      swarmSessionIds: props.swarmSessionIds,
      sites: props.sites,
      models: props.models,
      activeModelId: props.activeModelId,
      canSelectModel: Boolean(props.onSelectModel),
      executionEnv: props.executionEnv,
      agents: props.agents,
      activeAgentId: props.activeAgentId,
      canSelectAgent: Boolean(props.onSelectAgent),
      actions: paletteActions({
        query,
        currentProject,
        canNewInProject: !!props.onNewSessionInProject,
        canMoveSession: !!movable,
        canOpenHome: !props.onProjectHome,
        canOpenLibrary: !!props.onOpenLibrary,
        canOpenBoard: !!props.onOpenBoard,
        canOpenSites: !!props.onOpenSites,
        canOpenExperts: !!props.onOpenExperts,
        canOpenCluster: !!props.onOpenCluster,
        canOpenManage: !!props.onOpenManage,
        canOpenQuickAsk: !!props.onOpenQuickAsk,
        canOpenSettings: !!props.onOpenSettings,
        isDesktopApp: clientEnv.isDesktopApp,
        canToggleTheme: !!props.onToggleTheme,
        canTogglePane: !!props.onTogglePane,
        canToggleSwarm: !!props.onToggleSwarm,
        swarmModeActive: props.swarmModeActive,
        canOpenSwarmBoard: !!props.onOpenSwarmBoard,
        canOpenGoal: !!props.onOpenGoal,
        canSwitchAgent: Boolean(props.onSwitchAgent || (props.agents?.length && props.onSelectAgent)),
        canFindInSession: !!props.onFindInSession,
        canShareSession: Boolean(props.onShareSession && activeSession),
        canOpenInbox: !!props.onOpenInbox,
        canCompactSession: Boolean(props.onCompactSession && activeSession),
        canOpenContextHealth: Boolean(props.onOpenContextHealth && activeSession),
      }),
    }).map((g: PaletteGroup) => ({ id: g.id, label: g.label, items: [...g.items] }));

    if (parsedQuery.mode === "commands" || (parsedQuery.mode === "none" && filter === "all")) {
      const desktopItems = desktopShellPaletteItems(q, clientEnv);
      if (desktopItems.length > 0) {
        const targetGroup =
          baseGroups.find((g) => g.id === "workspace") ?? baseGroups.find((g) => g.id === "actions");
        if (targetGroup) {
          targetGroup.items.push(...desktopItems);
        } else {
          baseGroups.push({ id: "actions", label: "操作", items: desktopItems });
        }
      }
    }
    return baseGroups;
  }, [
    open, mode,
    movable,
    activeSession,
    projects,
    sessions,
    query,
    parsedQuery.mode,
    q,
    filter,
    hits,
    assets,
    currentProject,
    recents,
    props.isSending,
    props.liveTerminal,
    props.sessionNeedsYou,
    props.unreadIds,
    props.swarmSessionIds,
    props.sites,
    props.models,
    props.activeModelId,
    props.onSelectModel,
    props.executionEnv,
    props.agents,
    props.activeAgentId,
    props.onSelectAgent,
    props.onNewSessionInProject,
    props.onProjectHome,
    props.onOpenLibrary,
    props.onOpenBoard,
    props.onOpenSites,
    props.onOpenExperts,
    props.onOpenCluster,
    props.onOpenManage,
    props.onOpenQuickAsk,
    props.onOpenSettings,
    props.onToggleTheme, props.onTogglePane, props.onToggleSwarm, props.swarmModeActive, props.onOpenSwarmBoard,
    props.onOpenGoal, props.onSwitchAgent, props.onFindInSession, props.onShareSession, props.onOpenInbox,
    props.onCompactSession, props.onOpenContextHealth,
  ]);
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  useEffect(() => {
    setActiveKeyState(null);
  }, [query, filter, mode, request]);

  // 锚定已呈现的首批远程命中；慢源仍按原顺序插入，但不能让 Enter 跳到另一行。
  // 空结果或单边失败时不要锚定「新建项目」等兜底操作。
  useEffect(() => {
    if (!searching || activeKeyState) return;
    const first = flat[0];
    if (
      first?.kind === "asset" ||
      (first?.kind === "session" && hits?.some((h) => h.sessionId === first.sessionId))
    ) {
      setActiveKeyState(first.key);
    }
  }, [searching, hits, flat, activeKeyState]);

  const isDisabledItem = (item: ExtendedPaletteItem) => item.kind === "model" && Boolean(item.disabled);

  const activeIndex = useMemo(() => {
    if (flat.length === 0) return -1;
    if (activeKeyState) {
      const idx = flat.findIndex((it) => it.key === activeKeyState);
      if (idx >= 0) return idx;
    }
    const firstEnabled = flat.findIndex((it) => !isDisabledItem(it));
    return firstEnabled >= 0 ? firstEnabled : 0;
  }, [flat, activeKeyState]);
  const activeKey = activeIndex >= 0 ? flat[activeIndex]!.key : null;

  useEffect(() => {
    if (!activeKey) return;
    const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-palette-key]") ?? [];
    const el = Array.from(rows).find((r) => r.dataset.paletteKey === activeKey);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [activeKey, activeIndex]);

  const projectName = (id: string | null | undefined) =>
    id ? (projects.find((p) => p.id === id)?.name ?? null) : null;

  const close = () => {
    activatedRef.current = true;
    onOpenChange(false);
  };

  const runAction = (id: PaletteActionId) => {
    if (id === "move-session") {
      setMode("move");
      setQuery("");
      inputRef.current?.focus();
      return;
    }
    const manageTab = MANAGE_TAB_BY_ACTION[id];
    if (manageTab) {
      close();
      props.onOpenManage?.(manageTab);
      return;
    }
    if (id === "switch-agent") {
      if (props.onSwitchAgent) {
        close();
        props.onSwitchAgent();
      } else {
        setQuery("@");
        inputRef.current?.focus();
      }
      return;
    }
    close();
    if (runSimplePaletteCallback(id, props)) return;
    switch (id) {
      case "new-in-project":
        if (currentProject) props.onNewSessionInProject?.(currentProject.id);
        return;
      case "new-project":
        props.onCreateProject(q || undefined);
        return;
      case "open-home":
        if (currentProject) props.onOpenProject(currentProject.id);
        return;
      case "find-in-session": props.onFindInSession?.(); return;
      case "share-session": props.onShareSession?.(); return;
      case "open-inbox": props.onOpenInbox?.(); return;
      case "compact-session": props.onCompactSession?.(); return;
      case "context-health": props.onOpenContextHealth?.(); return;
    }
  };

  const activate = (item: ExtendedPaletteItem) => {
    switch (item.kind) {
      case "desktop-action":
        close();
        triggerDesktopShellAction(item.actionId === "desktop-downloads" ? "downloads" : "pilot");
        return;
      case "project":
        close();
        props.onOpenProject(item.project.id);
        return;
      case "session":
        if (item.liveBucket === "unread_done") props.onMarkRead?.(item.sessionId);
        close();
        props.onOpenSession(item.sessionId);
        return;
      case "asset": {
        const a = item.asset;
        close();
        if (a.projectId && projects.some((p) => p.id === a.projectId)) {
          props.onOpenProject(a.projectId, a.source === "output" ? "outputs" : "files");
        } else if (a.sessionId) {
          props.onOpenSession(a.sessionId);
        } else {
          props.onOpenUngroupedAssets?.();
        }
        return;
      }
      case "site":
        close();
        if (props.onOpenSite) props.onOpenSite(item.site.slug);
        else props.onOpenSites?.();
        return;
      case "model":
        if (item.disabled) {
          toast(
            item.meta.isCloudOnly
              ? `${item.meta.label} 仅云端可用，请换用本机支持的模型或切到云端对话`
              : `${item.meta.label} 当前服务降级，暂不可切换`,
            "info",
          );
          return;
        }
        close();
        props.onSelectModel?.(item.model.id);
        return;
      case "agent":
        close();
        props.onSelectAgent?.(item.agent.id);
        return;
      case "action":
        runAction(item.action.id);
        return;
      case "move-target":
        close();
        if (movable) props.onMoveSession?.(movable, item.projectId);
        return;
    }
  };

  const backToList = () => {
    setMode("list");
    setQuery("");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // IME composition (pinyin): Enter/arrows belong to the candidate window.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (flat.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      const start = Math.max(activeIndex, 0);
      let next = start;
      for (let i = 0; i < flat.length; i += 1) {
        next = ((next + step) % flat.length + flat.length) % flat.length;
        if (!isDisabledItem(flat[next]!)) break;
      }
      setActiveKeyState(flat[next]!.key);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const item = activeIndex >= 0 ? flat[activeIndex] : undefined;
      if (item) activate(item);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      if (mode === "list") setFilter((f) => nextPaletteFilter(f, e.shiftKey ? -1 : 1));
      return;
    }
    if (e.key === "Backspace" && mode === "move" && query === "") {
      e.preventDefault();
      backToList();
    }
  };

  const placeholder =
    mode === "move"
      ? "选择要移入的项目"
      : "搜索对话、项目、网站、模型、文件或工作区入口";

  return (
    <RD.Root open={open} onOpenChange={onOpenChange}>
      <RD.Portal>
        <RD.Overlay className="fixed inset-0 z-[var(--z-modal)] bg-black/35 backdrop-blur-xs data-[state=open]:animate-fade" />
        <RD.Content
          aria-describedby={undefined}
          data-testid="command-palette"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            inputRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            // A result moved the user elsewhere (or opened another dialog): don't
            // yank focus back to whatever had it before the palette.
            if (activatedRef.current) e.preventDefault();
          }}
          onEscapeKeyDown={(e) => {
            // Esc while an input method is composing only cancels the candidate.
            if (e.isComposing || e.keyCode === 229) {
              e.preventDefault();
              return;
            }
            if (modeRef.current === "move") {
              e.preventDefault();
              backToList();
            }
          }}
          className={cn(
            "oc-palette-shell oc-surface-popover fixed inset-0 top-[var(--oc-visual-offset-top,0px)] bottom-auto z-[var(--z-modal)] flex h-[var(--oc-visual-height,100dvh)] flex-col overflow-hidden outline-none pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] data-[state=open]:animate-in",
            "md:inset-auto md:left-1/2 md:top-[11vh] md:h-auto md:max-h-[min(74vh,39rem)] md:w-[min(42rem,calc(100vw-2rem))] md:-translate-x-1/2 md:rounded-xl md:pb-0 md:pt-0",
          )}
        >
          <RD.Title className="sr-only">快速跳转</RD.Title>
          <div className="oc-palette-header">
            {mode === "move" ? (
              <button
                type="button"
                aria-label="返回"
                onClick={backToList}
                className="oc-btn-tactile flex h-11 w-9 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring md:h-8"
              >
                <ArrowLeft size={16} strokeWidth={1.75} />
              </button>
            ) : (
              <span aria-hidden className="oc-icon-badge oc-icon-badge-accent size-7 rounded-sm">
                <Search size={14} strokeWidth={1.75} />
              </span>
            )}
            <input
              ref={inputRef}
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeKey ? paletteOptionId(listId, activeKey) : undefined}
              aria-label={mode === "move" ? "选择要移入的项目" : "搜索与跳转"}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={placeholder}
              autoComplete="off"
              spellCheck={false}
              className="h-14 min-w-0 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-faint md:h-13"
            />
            <kbd aria-hidden className="oc-kbd hidden shrink-0 md:inline-flex">
              Esc
            </kbd>
            <RD.Close asChild>
              <button
                type="button"
                className="oc-btn-tactile flex h-11 shrink-0 items-center rounded-sm px-2 text-sm text-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-ring md:hidden"
              >
                取消
              </button>
            </RD.Close>
          </div>
          {mode === "list" && (
            <div
              role="group"
              aria-label="结果类型"
              className="oc-palette-filter-bar"
            >
              {PALETTE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  tabIndex={-1}
                  aria-pressed={filter === f.id}
                  onClick={() => {
                    setFilter(f.id);
                    if (!window.matchMedia?.("(hover: none)").matches) {
                      inputRef.current?.focus();
                    }
                  }}
                  className={cn(
                    "oc-btn-tactile oc-spring-press min-h-11 shrink-0 rounded-full px-3 text-meta font-medium md:min-h-7 md:px-2.5",
                    filter === f.id
                      ? "oc-badge-craft bg-accent-soft text-accent"
                      : "text-muted hover:bg-hover hover:text-fg",
                  )}
                >
                  {f.label}
                </button>
              ))}
              {searching && <span className="ml-auto shrink-0 text-caption text-faint">正在搜索消息与文件…</span>}
            </div>
          )}
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="结果"
            className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-2"
          >
            {groups.map((g, groupIdx) => (
              <div
                key={g.id}
                role="group"
                aria-label={g.label}
                style={{ "--stagger-i": groupIdx } as CSSProperties}
                className="oc-stagger-in mb-1.5 last:mb-0"
              >
                <div className="oc-palette-group-head">
                  <span>{g.label}</span>
                  {g.items.length > 1 && (
                    <span aria-hidden className="oc-palette-group-count">
                      {g.items.length}
                    </span>
                  )}
                </div>
                <div className="space-y-0.5">
                  {g.items.map((item) => {
                    return (
                      <PaletteRow
                        key={item.key}
                        id={paletteOptionId(listId, item.key)}
                        item={item}
                        selected={item === flat[activeIndex]}
                        query={mode === "list" ? q : ""}
                        inCurrentGroup={g.id === "current"}
                        developerMode={developerMode}
                        projectName={projectName}
                        onHover={() => setActiveKeyState(item.key)}
                        onClick={() => activate(item)}
                      />
                    );
                  })}
                </div>
              </div>
            ))}
            {flat.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-2 px-3 py-10 text-center">
                <span aria-hidden className="oc-icon-badge size-9 rounded-md">
                  <Search size={16} strokeWidth={1.75} />
                </span>
                <span className="text-sm text-muted">
                  {searching ? "正在搜索…" : mode === "move" ? "没有可移入的项目" : "没有找到匹配的结果"}
                </span>
              </div>
            )}
          </div>
          <PaletteFooter mode={mode} />
        </RD.Content>
      </RD.Portal>
    </RD.Root>
  );
}

function PaletteFooter({ mode }: { mode: "list" | "move" }) {
  return (
    <div className="oc-palette-footer">
      <span className="flex items-center gap-3">
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">↑↓</kbd> 选择
        </span>
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">↵</kbd> 执行
        </span>
        <span className="inline-flex items-center gap-1">
          <kbd className="oc-kbd">Tab</kbd> 限定类型
        </span>
        <span className="hidden items-center gap-1 lg:inline-flex">
          <kbd className="oc-kbd">&gt;</kbd> 命令
        </span>
        <span className="hidden items-center gap-1 lg:inline-flex">
          <kbd className="oc-kbd">@</kbd> 模型/专家
        </span>
      </span>
      <span className="inline-flex items-center gap-1">
        <kbd className="oc-kbd">Esc</kbd> {mode === "move" ? "返回" : "关闭"}
      </span>
    </div>
  );
}

function paletteOptionId(listId: string, key: string): string {
  return `${listId}-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

const MANAGE_TAB_BY_ACTION: Partial<Record<PaletteActionId, "memory" | "skills" | "cron" | "connectors">> = {
  "open-memory": "memory",
  "open-skills": "skills",
  "open-cron": "cron",
  "open-connectors": "connectors",
};

function runSimplePaletteCallback(id: PaletteActionId, props: CommandPaletteProps): boolean {
  switch (id) {
    case "new-session": props.onNewSession(); return true;
    case "open-library": props.onOpenLibrary?.(); return true;
    case "open-board": props.onOpenBoard?.(); return true;
    case "open-sites": props.onOpenSites?.(); return true;
    case "open-experts": props.onOpenExperts?.(); return true;
    case "open-cluster": props.onOpenCluster?.(); return true;
    case "open-quick-ask": props.onOpenQuickAsk?.(); return true;
    case "open-settings": props.onOpenSettings?.(); return true;
    case "toggle-theme": props.onToggleTheme?.(); return true;
    case "toggle-pane": props.onTogglePane?.(); return true;
    case "toggle-swarm": props.onToggleSwarm?.(); return true;
    case "open-swarm-board": props.onOpenSwarmBoard?.(); return true;
    case "open-goal": props.onOpenGoal?.(); return true;
    default: return false;
  }
}

function ProjectDot({ color }: { color?: string | null }) {
  const cls = PROJECT_COLORS.find((c) => c.key === color)?.dotClass ?? "bg-muted";
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", cls)} />;
}

const SOLAR_ICON_BY_ACTION: Partial<Record<PaletteActionId, SolarIconName>> = {
  "new-session": "newChat",
  "new-in-project": "newChat",
  "open-library": "library",
  "open-board": "tasks",
  "open-connectors": "plugins",
  "open-skills": "skills",
  "open-sites": "sites",
  "open-experts": "experts",
  "switch-agent": "experts",
  "open-quick-ask": "quickAsk",
  "toggle-pane": "workbench",
  "toggle-swarm": "swarm",
  "open-swarm-board": "swarm",
  "open-goal": "goal",
};

function when(at: number | undefined): string {
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? relativeTime(new Date(at).toISOString()) : "";
}

function renderActionIcon(id: PaletteActionId): ReactNode {
  const solar = SOLAR_ICON_BY_ACTION[id];
  if (solar) return <SolarIcon name={solar} size={16} />;
  switch (id) {
    case "new-project": return <Plus size={14} strokeWidth={1.75} />;
    case "move-session": return <FolderInput size={14} strokeWidth={1.75} />;
    case "open-home": return <House size={14} strokeWidth={1.75} />;
    case "open-cluster": return <Network size={14} strokeWidth={1.75} />;
    case "open-memory": return <AtelierLazyIcon name="memory" size={15} />;
    case "open-cron": return <AtelierLazyIcon name="cron" size={15} />;
    case "open-settings": return <AtelierLazyIcon name="settings" size={15} />;
    case "toggle-theme": return <Moon size={14} strokeWidth={1.75} />;
    case "find-in-session": return <Search size={14} strokeWidth={1.75} />;
    case "share-session": return <Share2 size={14} strokeWidth={1.75} />;
    case "open-inbox": return <Bell size={14} strokeWidth={1.75} />;
    case "compact-session": return <Minimize2 size={14} strokeWidth={1.75} />;
    case "context-health": return <Gauge size={14} strokeWidth={1.75} />;
    default: return <SolarIcon name="newChat" size={16} />;
  }
}

function liveIndicator(bucket: "needs_you" | "running" | "unread_done") {
  if (bucket === "needs_you") {
    return <StatusPill status="needs_you" variant="dot" size="sm" mark="question" decorative />;
  }
  if (bucket === "running") {
    return <StatusPill status="running" variant="dot" size="sm" mark="ring" decorative />;
  }
  return <StatusPill status="done" variant="dot" size="sm" decorative />;
}

function actionBadgeTone(id: PaletteActionId): string {
  switch (id) {
    case "open-quick-ask":
    case "open-experts":
    case "open-cluster":
    case "toggle-swarm":
    case "open-swarm-board":
    case "new-session":
    case "new-in-project":
      return "oc-icon-badge-accent";
    case "open-goal":
      return "oc-icon-badge-warning";
    case "open-library":
    case "open-sites":
    case "open-board":
      return "oc-icon-badge-info";
    case "open-memory":
    case "open-skills":
      return "oc-icon-badge-success";
    default:
      return "";
  }
}

function paletteRowEnterLabel(item: ExtendedPaletteItem): string {
  if (item.kind === "action" && item.action.id === "move-session") return "选择";
  if (item.kind === "model") return item.disabled ? "暂不可选" : "切换";
  if (item.kind === "agent") return "切换";
  return "打开";
}

function ModelPaletteBadges({ meta }: { meta: Extract<ExtendedPaletteItem, { kind: "model" }>["meta"] }) {
  return (
    <>
      {meta.isFlagship && (
        <span data-testid="palette-model-flagship" className="oc-palette-model-flagship">
          旗舰
        </span>
      )}
      {meta.isCurrent && (
        <span data-testid="palette-model-current" className="oc-palette-model-current">
          <Check size={11} strokeWidth={2.25} aria-hidden />
          当前
        </span>
      )}
      {meta.isDegraded && <span className="oc-palette-model-degraded">暂不可用</span>}
      {meta.isCloudOnly && !meta.isDegraded && (
        <span data-testid="palette-model-cloud-only" className="oc-palette-model-degraded">
          仅云端可用
        </span>
      )}
      {meta.promoLabel && !meta.isDegraded && !meta.isCloudOnly && (
        <Badge size="sm" tone="warning">{meta.promoLabel}</Badge>
      )}
    </>
  );
}

function PaletteRow({
  id,
  item,
  selected,
  query,
  inCurrentGroup,
  developerMode,
  projectName,
  onHover,
  onClick,
}: {
  id: string;
  item: ExtendedPaletteItem;
  selected: boolean;
  query: string;
  inCurrentGroup: boolean;
  developerMode: boolean;
  projectName: (id: string | null | undefined) => string | null;
  onHover: () => void;
  onClick: () => void;
}) {
  let lead: ReactNode = null;
  let body: ReactNode = null;
  let sub: ReactNode = null;
  let trail: ReactNode = null;
  const disabled = item.kind === "model" && Boolean(item.disabled);
  const prefix = (pid: string | null | undefined) => {
    if (inCurrentGroup) return null;
    const name = pid ? projectName(pid) : "未分类";
    return name ? <span className="text-muted">{name} › </span> : null;
  };
  switch (item.kind) {
    case "project":
      lead = (
        <span aria-hidden className="oc-icon-badge size-7 rounded-sm">
          <Folder size={14} strokeWidth={1.75} />
        </span>
      );
      body = (
        <span className="flex min-w-0 items-center gap-2">
          <ProjectDot color={item.project.color} />
          <span className="truncate font-medium">
            <HighlightedText text={item.project.name} query={query} />
          </span>
          {item.project.archivedAt ? <Badge size="sm" tone="warning">已归档</Badge> : null}
        </span>
      );
      trail = `${item.project.sessionCount} 个会话`;
      break;
    case "session": {
      const liveText = paletteLiveLabel(item);
      lead = item.liveBucket ? (
        <span data-bucket={item.liveBucket} className="oc-palette-live-pill">
          {liveIndicator(item.liveBucket)}
          <span>{liveText}</span>
        </span>
      ) : (
        <span aria-hidden className="oc-icon-badge oc-icon-badge-accent size-7 rounded-sm">
          <MessageSquare size={13.5} strokeWidth={1.75} />
        </span>
      );
      body = (
        <span className="truncate font-medium">
          {prefix(item.projectId)}
          <HighlightedText text={item.title} query={query} />
        </span>
      );
      if (item.snippet) {
        sub = (
          <span className="block truncate text-caption text-muted">
            <HighlightedText text={item.snippet} query={query} />
          </span>
        );
      }
      trail = when(item.at);
      break;
    }
    case "asset":
      lead = (
        <span
          aria-hidden
          className={cn(
            "oc-icon-badge size-7 rounded-sm",
            item.asset.source === "output" && "oc-icon-badge-info",
          )}
        >
          {item.asset.source === "output" ? (
            <AtelierLazyIcon name="deliverables" size={15} />
          ) : (
            <FileText size={14} strokeWidth={1.75} />
          )}
        </span>
      );
      body = (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">
            {prefix(item.asset.projectId)}
            <HighlightedText text={item.asset.name} query={query} />
          </span>
          <Badge size="sm" tone={item.asset.source === "output" ? "info" : "neutral"}>
            {item.asset.source === "output" ? "产出" : "文件"}
          </Badge>
        </span>
      );
      if (item.asset.excerpt && query && !item.asset.name.toLowerCase().includes(query.toLowerCase())) {
        sub = (
          <span className="block truncate text-caption text-muted">
            <HighlightedText text={excerptAround(item.asset.excerpt, query)} query={query} />
          </span>
        );
      }
      trail = when(item.asset.createdAt);
      break;
    case "site":
      lead = (
        <span aria-hidden className="oc-icon-badge oc-icon-badge-info size-7 rounded-sm">
          <SolarIcon name="sites" size={16} />
        </span>
      );
      body = (
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">
            <HighlightedText text={item.site.title || item.site.slug} query={query} />
          </span>
          {item.site.hasServerApi ? <Badge size="sm" tone="neutral">全栈</Badge> : null}
        </span>
      );
      sub = (
        <span className="block truncate text-caption text-muted">
          <HighlightedText text={item.site.customDomain || item.site.slug} query={query} />
        </span>
      );
      trail = item.site.visibility === "password" ? "密码保护" : item.site.visibility === "disabled" ? "已停用" : "在线";
      break;
    case "model":
      lead = (
        <span
          aria-hidden
          className={cn(
            "oc-icon-badge size-7 rounded-sm",
            item.meta.isCurrent
              ? "oc-icon-badge-success"
              : item.meta.isFlagship
                ? "oc-icon-badge-accent"
                : "",
          )}
        >
          <ModelFamilyIcon model={`${item.model.id} ${item.meta.label}`} size={15} />
        </span>
      );
      body = (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">
            <HighlightedText text={item.meta.label} query={query} />
          </span>
          <ModelPaletteBadges meta={item.meta} />
        </span>
      );
      if (developerMode && item.meta.label !== item.model.id) {
        sub = (
          <span className="block truncate text-caption text-faint" title={item.model.id}>
            {item.model.id}
          </span>
        );
      }
      trail = item.meta.costLabel ?? "";
      break;
    case "agent":
      lead = (
        <span
          aria-hidden
          className={cn(
            "oc-icon-badge size-7 rounded-sm",
            item.isCurrent ? "oc-icon-badge-success" : "oc-icon-badge-accent",
          )}
        >
          <SolarIcon name="experts" size={16} />
        </span>
      );
      body = (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">
            <HighlightedText text={item.agent.name} query={query} />
          </span>
          {item.isCurrent && (
            <span data-testid="palette-agent-current" className="oc-palette-model-current">
              <Check size={11} strokeWidth={2.25} aria-hidden />
              当前
            </span>
          )}
        </span>
      );
      if (item.agent.description) {
        sub = <span className="block truncate text-caption text-faint">{item.agent.description}</span>;
      }
      trail = "专家";
      break;
    case "action": {
      lead = (
        <span aria-hidden className={cn("oc-icon-badge size-7 rounded-sm", actionBadgeTone(item.action.id))}>
          {renderActionIcon(item.action.id)}
        </span>
      );
      body = <span className="truncate font-medium">{item.action.label}</span>;
      trail = item.action.hint ? <kbd className="oc-kbd">{item.action.hint}</kbd> : null;
      break;
    }
    case "desktop-action": {
      lead = (
        <span aria-hidden className="oc-icon-badge size-7 rounded-sm">
          {item.actionId === "desktop-downloads" ? (
            <Download size={14} strokeWidth={1.75} />
          ) : (
            <Monitor size={14} strokeWidth={1.75} />
          )}
        </span>
      );
      body = <span className="truncate font-medium">{item.label}</span>;
      trail = item.hint ? <kbd className="oc-kbd">{item.hint}</kbd> : null;
      break;
    }
    case "move-target":
      lead = (
        <span aria-hidden className="oc-icon-badge size-7 rounded-sm">
          {item.projectId ? (
            <ProjectDot color={item.color} />
          ) : (
            <Folder size={14} strokeWidth={1.75} />
          )}
        </span>
      );
      body = (
        <span className="truncate font-medium">
          <HighlightedText text={item.label} query={query} />
        </span>
      );
      break;
  }
  const enterLabel = paletteRowEnterLabel(item);
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      data-palette-key={item.key}
      data-palette-kind={item.kind === "desktop-action" ? "action" : item.kind}
      onMouseMove={selected ? undefined : onHover}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        "oc-palette-row oc-spring-press oc-icon-nudge flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-fg md:min-h-10",
      )}
    >
      {lead}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center">{body}</span>
        {sub}
      </span>
      {selected ? (
        <span aria-hidden className="hidden shrink-0 items-center gap-1.5 text-caption font-medium text-accent md:inline-flex">
          <span>{enterLabel}</span>
          {!disabled && <kbd className="oc-kbd">↵</kbd>}
        </span>
      ) : trail ? (
        <span
          aria-hidden={item.kind === "action" || item.kind === "desktop-action" ? true : undefined}
          className="shrink-0 text-caption tabular-nums text-faint"
        >
          {trail}
        </span>
      ) : null}
    </div>
  );
}

/** A short window of the excerpt around the first hit. */
export function excerptAround(text: string, query: string, radius = 30): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = flat.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return flat.slice(0, radius * 2);
  const start = Math.max(0, at - radius);
  const end = Math.min(flat.length, at + query.length + radius);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}
