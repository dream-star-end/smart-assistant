import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  FileText,
  FolderOpen,
  Globe,
  History,
  Loader2,
  Paperclip,
  Plus,
  Search,
  Sparkles,
  Target,
} from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, fetchJsonWithCredentials } from "../lib/api";
import { goalNearBudget } from "../lib/goalPresentation";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AuthSession, ProjectAsset, RepoSelection, SkillSummary } from "../lib/types";
import { cn } from "../lib/utils";
import { GithubMark } from "./github/RepoPill";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui";
import { AtelierIcon } from "./ui/AtelierIcons";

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
  description?: string;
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

type PlusMenuPanel = "root" | "skills" | "tasks" | "library";

function isAuthSession(auth: ComposerAuthInput): auth is AuthSession {
  return (
    typeof auth === "object" &&
    auth !== null &&
    "snapshot" in auth &&
    typeof (auth as AuthSession).snapshot === "function"
  );
}

function formatFileSize(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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

async function fetchSkillsWithAuth(auth: ComposerAuthInput): Promise<SkillSummary[]> {
  if (isAuthSession(auth)) {
    return api.listSkills(auth);
  }
  const headers = auth && typeof auth === "object" ? auth : undefined;
  const data = await fetchJsonWithCredentials<{ skills?: SkillSummary[] }>("/api/skills", headers);
  return Array.isArray(data?.skills) ? data.skills : [];
}

async function fetchLibraryAssetsWithAuth(auth: ComposerAuthInput): Promise<ProjectAsset[]> {
  if (isAuthSession(auth)) {
    return api.searchProjectAssets(auth, "", { limit: 20 });
  }
  const headers = auth && typeof auth === "object" ? auth : undefined;
  const data = await fetchJsonWithCredentials<{ assets?: ProjectAsset[] }>(
    "/api/project-assets?limit=20",
    headers,
  );
  return Array.isArray(data?.assets) ? data.assets : [];
}

export function ComposerPlusMenu({
  open,
  onOpenChange,
  disabled,
  canGoal,
  visibleGoal,
  onOpenGoal,
  onOpenRepo,
  repoSelection,
  hasSwarmPlaybooks = false,
  onOpenSwarmPlaybooks,
  canAttach = false,
  fileInputId,
  auth,
  recentSessions = [],
  selectedSkillNames,
  selectedTaskIds,
  selectedLibraryIds,
  onSelectSkill,
  onSelectRecentSession,
  onSelectLibraryFile,
  websiteMode = false,
  onToggleWebsiteMode,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  canGoal: boolean;
  visibleGoal: GoalStateSnapshot | null;
  onOpenGoal: () => void;
  onOpenRepo?: () => void;
  repoSelection?: RepoSelection | null;
  /** OCV5-843: 桌面与移动端统一将蜂群剧本模板收敛进「+」菜单，仅支持蜂群的模型显示。 */
  hasSwarmPlaybooks?: boolean;
  onOpenSwarmPlaybooks?: () => void;
  canAttach?: boolean;
  fileInputId?: string;
  auth?: ComposerAuthInput;
  recentSessions?: readonly ComposerRecentSession[];
  selectedSkillNames?: ReadonlySet<string>;
  selectedTaskIds?: ReadonlySet<string>;
  selectedLibraryIds?: ReadonlySet<string>;
  onSelectSkill?: (skill: ComposerSkillRef) => void;
  onSelectRecentSession?: (session: ComposerRecentSession) => void;
  onSelectLibraryFile?: (file: ComposerLibraryFileRef) => void;
  websiteMode?: boolean;
  onToggleWebsiteMode?: () => void;
}) {
  const hasBoundRepo = Boolean(onOpenRepo && repoSelection?.selected);
  const showSwarmPlaybooks = Boolean(hasSwarmPlaybooks && onOpenSwarmPlaybooks);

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

  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [skillsStatus, setSkillsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const skillsReqIdRef = useRef(0);

  const [assets, setAssets] = useState<ProjectAsset[]>([]);
  const [assetsStatus, setAssetsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const assetsReqIdRef = useRef(0);

  const loadSkills = useCallback(() => {
    const reqId = ++skillsReqIdRef.current;
    setSkillsStatus("loading");
    void fetchSkillsWithAuth(auth)
      .then((list) => {
        if (skillsReqIdRef.current !== reqId) return;
        setSkills(list);
        setSkillsStatus("ready");
      })
      .catch(() => {
        if (skillsReqIdRef.current !== reqId) return;
        setSkillsStatus("error");
      });
  }, [auth]);

  const loadAssets = useCallback(() => {
    const reqId = ++assetsReqIdRef.current;
    setAssetsStatus("loading");
    void fetchLibraryAssetsWithAuth(auth)
      .then((list) => {
        if (assetsReqIdRef.current !== reqId) return;
        setAssets(list);
        setAssetsStatus("ready");
      })
      .catch(() => {
        if (assetsReqIdRef.current !== reqId) return;
        setAssetsStatus("error");
      });
  }, [auth]);

  useEffect(() => () => {
    skillsReqIdRef.current += 1;
    assetsReqIdRef.current += 1;
  }, []);

  useEffect(() => {
    if (!open) {
      setPanel("root");
      setQuery("");
      return;
    }
    if (panel === "skills" && skillsStatus === "idle") {
      loadSkills();
    } else if (panel === "library" && assetsStatus === "idle") {
      loadAssets();
    }
    if (panel !== "root") {
      const raf = window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [open, panel, skillsStatus, assetsStatus, loadSkills, loadAssets]);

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

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q),
    );
  }, [skills, query]);

  const recentTaskList = useMemo(() => {
    const top = recentSessions.slice(0, 8);
    const q = query.trim().toLowerCase();
    if (!q) return top;
    return top.filter((s) => (s.title || "未命名会话").toLowerCase().includes(q));
  }, [recentSessions, query]);

  const filteredAssets = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return assets;
    return assets.filter((a) => a.name.toLowerCase().includes(q));
  }, [assets, query]);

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

  const handoffToOverlay = (action: () => void) => {
    suppressCloseFocusRef.current = true;
    setInstantClose(true);
    action();
  };

  const openSubPanel = (next: Exclude<PlusMenuPanel, "root">) => {
    setQuery("");
    setPanel(next);
  };

  const renderSubPanelHeader = (title: string, searchPlaceholder: string) => (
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

            {canAttach && fileInputId && (
              <DropdownMenuItem
                asChild
                data-testid="composer-menu-local-files"
                onSelect={(e) => {
                  // 保持 <label htmlFor> 在点击派发窗口内留在 DOM，确保国产内核原生激活文件选择器。
                  e.preventDefault();
                  window.setTimeout(() => onOpenChange(false), 0);
                }}
                className="cursor-pointer gap-2.5 rounded-lg px-2.5 py-2"
              >
                <label htmlFor={fileInputId} className="flex w-full cursor-pointer items-center gap-2.5">
                  <Paperclip size={15} strokeWidth={1.65} aria-hidden className="shrink-0 text-muted" />
                  <span className="flex-1 font-medium">本地文件</span>
                </label>
              </DropdownMenuItem>
            )}

            <DropdownMenuSeparator className="my-1.5" />
            <DropdownMenuLabel className="px-2.5 pb-1 pt-0.5 text-micro font-medium tracking-wide text-faint">
              工作区增强
            </DropdownMenuLabel>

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
                onSelect={() => handoffToOverlay(onOpenGoal)}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <Target
                  size={15}
                  strokeWidth={1.65}
                  aria-hidden
                  className={cn(
                    "shrink-0",
                    visibleGoal && goalNearBudget(visibleGoal) ? "text-warning" : "text-muted",
                  )}
                />
                <span className="flex-1 font-medium">{visibleGoal ? "目标" : "设定目标"}</span>
                {visibleGoal && (
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      goalNearBudget(visibleGoal) ? "bg-warning" : "bg-accent",
                    )}
                  />
                )}
              </DropdownMenuItem>
            )}

            {onOpenRepo && (
              <DropdownMenuItem
                data-product-feature={PRODUCT_CAPABILITIES.github.id}
                data-testid="composer-menu-repo"
                onSelect={() => handoffToOverlay(onOpenRepo)}
                className="gap-2.5 rounded-lg px-2.5 py-2"
              >
                <span aria-hidden className={cn("inline-flex shrink-0 items-center", hasBoundRepo ? "text-info" : "text-muted")}>
                  <GithubMark size={15} />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium">
                  {hasBoundRepo && repoSelection?.selected
                    ? `GitHub · ${repoSelection.repo}`
                    : "关联 GitHub 仓库"}
                </span>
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

        {panel === "skills" && (
          <div
            data-testid="composer-menu-skills-panel"
            onKeyDown={handleSubPanelKeyDown}
            className="flex flex-col"
          >
            {renderSubPanelHeader("使用技能", "搜索已安装技能…")}
            <div ref={subListRef} className="max-h-60 overflow-y-auto">
              {skillsStatus === "loading" && (
                <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
                  <Loader2 size={14} className="animate-spin" />
                  <span>正在加载技能…</span>
                </div>
              )}
              {skillsStatus === "error" && (
                <div className="flex flex-col items-center gap-2 py-5 text-center text-caption text-faint">
                  <span>暂未获取到技能列表</span>
                  <button
                    type="button"
                    onClick={() => setSkillsStatus("idle")}
                    className="rounded-md px-2 py-1 text-caption font-medium text-accent hover:bg-hover"
                  >
                    重试
                  </button>
                </div>
              )}
              {skillsStatus === "ready" && filteredSkills.length === 0 && (
                <div className="py-6 text-center text-caption text-faint">
                  {skills.length === 0 ? "暂无已安装技能" : "没有匹配的技能"}
                </div>
              )}
              {skillsStatus === "ready" &&
                filteredSkills.map((skill) => {
                  const active = selectedSkillNames?.has(skill.name) ?? false;
                  return (
                    <button
                      key={skill.name}
                      type="button"
                      data-plus-menu-option="true"
                      data-testid={`composer-skill-option-${skill.name}`}
                      onClick={() => {
                        onSelectSkill?.({ name: skill.name, description: skill.description });
                        onOpenChange(false);
                      }}
                      className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <Sparkles
                        size={14}
                        strokeWidth={1.65}
                        aria-hidden
                        className={cn("mt-0.5 shrink-0", active ? "text-accent" : "text-muted")}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-medium text-fg">
                          /{skill.name}
                        </span>
                        {skill.description && (
                          <span className="mt-0.5 block truncate text-caption text-faint">
                            {skill.description}
                          </span>
                        )}
                      </span>
                      {active && <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />}
                    </button>
                  );
                })}
            </div>
          </div>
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

        {panel === "library" && (
          <div
            data-testid="composer-menu-library-panel"
            onKeyDown={handleSubPanelKeyDown}
            className="flex flex-col"
          >
            {renderSubPanelHeader("资料库文件", "搜索上传资料或产出文件…")}
            <div ref={subListRef} className="max-h-60 overflow-y-auto">
              {assetsStatus === "loading" && (
                <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
                  <Loader2 size={14} className="animate-spin" />
                  <span>正在加载资料库…</span>
                </div>
              )}
              {assetsStatus === "error" && (
                <div className="flex flex-col items-center gap-2 py-5 text-center text-caption text-faint">
                  <span>暂未获取到资料库文件</span>
                  <button
                    type="button"
                    onClick={() => setAssetsStatus("idle")}
                    className="rounded-md px-2 py-1 text-caption font-medium text-accent hover:bg-hover"
                  >
                    重试
                  </button>
                </div>
              )}
              {assetsStatus === "ready" && filteredAssets.length === 0 && (
                <div className="py-6 text-center text-caption text-faint">
                  {assets.length === 0 ? "资料库暂无文件" : "没有匹配的文件"}
                </div>
              )}
              {assetsStatus === "ready" &&
                filteredAssets.map((asset) => {
                  const active = selectedLibraryIds?.has(asset.id) ?? false;
                  const sizeLabel = formatFileSize(asset.sizeBytes);
                  const sourceLabel = asset.source === "output" ? "产出" : "上传";
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      data-plus-menu-option="true"
                      data-testid={`composer-library-option-${asset.id}`}
                      onClick={() => {
                        onSelectLibraryFile?.({
                          id: asset.id,
                          name: asset.name,
                          url: asset.url ?? undefined,
                          containerPath: asset.containerPath ?? undefined,
                          mime: asset.mime ?? undefined,
                          source: asset.source,
                          sizeBytes: asset.sizeBytes ?? undefined,
                        });
                        onOpenChange(false);
                      }}
                      className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <FileText
                        size={14}
                        strokeWidth={1.65}
                        aria-hidden
                        className={cn("mt-0.5 shrink-0", active ? "text-accent" : "text-muted")}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-medium text-fg">{asset.name}</span>
                        <span className="mt-0.5 flex items-center gap-1.5 text-micro text-faint">
                          <span>{sourceLabel}</span>
                          {sizeLabel && (
                            <>
                              <span aria-hidden>·</span>
                              <span>{sizeLabel}</span>
                            </>
                          )}
                        </span>
                      </span>
                      {active && <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />}
                    </button>
                  );
                })}
            </div>
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
