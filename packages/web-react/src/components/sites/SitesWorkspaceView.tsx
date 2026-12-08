import "../../styles/containerWebPreview.css";
import {
  ArrowUp,
  ArrowUpRight,
  Calendar,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Globe,
  LayoutGrid,
  List,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Palette,
  PauseCircle,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Users,
  Wand2,
  X,
} from "lucide-react";
import { type FormEvent, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteInvitePreview, sitesApi } from "../../lib/sitesApi";
import type { AuthSession, SitesSummaryResponse, UserSiteItem, UserSiteVisibility } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Modal,
  Skeleton,
  WorkspacePageShell,
  useToast,
} from "../ui";
import { SiteDetailView } from "./SiteDetailView";
import { SitePreviewThumb } from "./SitePreviewThumb";
import { sharingLabel } from "./SiteSettingsTab";
import { roleLabel } from "./SiteShareTab";

type SiteFilter = "all" | "shared" | UserSiteVisibility;
type ViewMode = "list" | "grid";

/** 网站列表桌面 3 列对齐轨道：表头与每一行严格共享同一套固定列宽，避免 auto 列导致表头错位。 */
const SITES_LIST_DESKTOP_COLS = "xl:grid-cols-[minmax(0,1fr)_136px_360px]";

type TemplateVisualKind = "dashboard" | "kanban" | "event" | "portfolio" | "booking" | "aitool";

export interface SiteTemplateItem {
  id: TemplateVisualKind;
  title: string;
  tag: string;
  description: string;
  prompt: string;
}

export const SITE_TEMPLATES: ReadonlyArray<SiteTemplateItem> = [
  {
    id: "dashboard",
    title: "数据仪表盘",
    tag: "数据看板",
    description: "核心指标卡片与交互趋势图表，帮你一目了然地追踪业务动态。",
    prompt:
      "请帮我创建一个现代化业务数据仪表盘网站，包含关键指标卡片、折线与柱状趋势图、数据筛选与数据保存功能，完成后直接发布上线。",
  },
  {
    id: "kanban",
    title: "团队看板",
    tag: "团队协作",
    description: "多列任务泳道、优先级标签与状态流转，让团队进度清晰同步。",
    prompt:
      "请帮我创建一个团队项目看板网站，支持待办、进行中、已完成多列流转、新建与编辑任务、标签筛选并自动保存数据，完成后直接发布上线。",
  },
  {
    id: "event",
    title: "活动发布页",
    tag: "活动报名",
    description: "高颜值主视觉、议程时间轴、嘉宾介绍与在线报名收集。",
    prompt:
      "请帮我创建一个高质感的产品发布会或行业活动页，包含倒计时、议程时间轴、嘉宾卡片和可收集名单的在线报名表单，完成后直接发布上线。",
  },
  {
    id: "portfolio",
    title: "个人作品集",
    tag: "个人展示",
    description: "杂志感简约排版、精选项目画廊、个人简介与一键联系卡片。",
    prompt:
      "请帮我创建一个克制优雅的个人作品集展示网站，采用极简杂志感排版，包含关于我、精选作品案例卡片、擅长领域与联系方式，完成后直接发布上线。",
  },
  {
    id: "booking",
    title: "客户预约表",
    tag: "在线预约",
    description: "直观的时段选择、服务项展示、预约提交确认与预约清单管理。",
    prompt:
      "请帮我创建一个客户在线预约网站，支持选择日期与时间段、填写预约需求并保存预约记录，附带简洁的预约清单管理视图，完成后直接发布上线。",
  },
  {
    id: "aitool",
    title: "AI 工具站",
    tag: "AI 小工具",
    description: "打造专属 AI 助手小工具，支持输入配置、即时生成与历史记录导出。",
    prompt:
      "请帮我创建一个实用的 AI 小工具网站，包含清晰的输入配置区、即时生成结果区、历史记录保存与结果导出功能，完成后直接发布上线。",
  },
];

const QUICK_CREATE_PROMPTS = [
  {
    id: "portfolio",
    label: "个人作品集",
    icon: Palette,
    prompt:
      "请帮我创建一个克制优雅的个人作品集网站，包含个人简介、精选项目画廊与一键联系方式，完成后直接发布上线。",
  },
  {
    id: "event",
    label: "活动报名页",
    icon: Sparkles,
    prompt:
      "请帮我创建一个高颜值的活动报名页，包含活动亮点、时间日程、嘉宾介绍与在线报名表单，完成后直接发布上线。",
  },
  {
    id: "booking",
    label: "客户预约表",
    icon: Calendar,
    prompt:
      "请帮我创建一个简洁好用的客户在线预约网站，支持选择日期时段、填写预约需求并自动保存记录，完成后直接发布上线。",
  },
  {
    id: "aitool",
    label: "AI 小工具",
    icon: Wand2,
    prompt:
      "请帮我创建一个实用的 AI 小工具网站，包含清晰的输入区、即时生成结果与历史记录保存，完成后直接发布上线。",
  },
] as const;

function readSiteInviteParam(): string | null {
  if (typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("siteInvite")?.trim();
  return raw || null;
}

function clearSiteInviteParam(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("siteInvite")) return;
  url.searchParams.delete("siteInvite");
  const nextSearch = url.searchParams.toString();
  window.history.replaceState(
    window.history.state,
    "",
    `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`,
  );
}

function formatUpdatedLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diffMs = Date.now() - d.getTime();
  if (diffMs >= 0 && diffMs < 60_000) return "刚刚";
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    return `${Math.floor(diffMs / 60_000)} 分钟前`;
  }
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) {
    return `${Math.floor(diffMs / 3_600_000)} 小时前`;
  }
  if (diffMs >= 86_400_000 && diffMs < 7 * 86_400_000) {
    return `${Math.floor(diffMs / 86_400_000)} 天前`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function VisibilityIcon({ visibility }: { visibility: UserSiteVisibility }) {
  if (visibility === "public") return <Globe size={13} className="text-muted" aria-hidden="true" />;
  if (visibility === "password") return <Lock size={13} className="text-warning" aria-hidden="true" />;
  return <PauseCircle size={13} className="text-faint" aria-hidden="true" />;
}

function CardStatusIndicator({ visibility }: { visibility: UserSiteVisibility }) {
  if (visibility === "password") {
    return (
      <span
        title="口令保护"
        aria-label="口令保护"
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-warning-soft text-warning"
      >
        <Lock size={11} aria-hidden="true" />
      </span>
    );
  }
  if (visibility === "disabled") {
    return (
      <span
        title="已暂停"
        aria-label="已暂停"
        className="inline-flex size-5 shrink-0 items-center justify-center"
      >
        <span className="size-2 rounded-full bg-faint/60" />
      </span>
    );
  }
  return (
    <span
      title="公开访问"
      aria-label="公开访问"
      className="inline-flex size-5 shrink-0 items-center justify-center"
    >
      <span className="size-2 rounded-full bg-success" />
    </span>
  );
}

function SiteCreateComposer({
  mode,
  baseDomain,
  draft,
  onDraftChange,
  onSubmit,
  onSelectQuickPrompt,
  inputRef,
}: {
  mode: "hero" | "compact";
  baseDomain: string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSubmit: (e?: FormEvent) => void;
  onSelectQuickPrompt: (prompt: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const isHero = mode === "hero";
  const canSubmit = draft.trim().length > 0;

  return (
    <section
      data-testid="sites-create-composer"
      data-mode={mode}
      aria-label="一句话新建网站"
      className={cn(
        isHero
          ? "mx-auto flex w-full max-w-2xl flex-col items-center py-5 text-center sm:py-9"
          : "flex flex-col gap-2.5",
      )}
    >
      {isHero && (
        <div className="mb-5 flex flex-col items-center gap-3">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/90 px-3 py-1 text-caption font-medium text-muted shadow-2xs">
            <Sparkles size={12} className="text-accent" aria-hidden="true" />
            AI 建站 · *.{baseDomain}
          </span>
          <h2 className="font-serif text-2xl font-normal leading-snug tracking-tight text-fg sm:text-3xl">
            一句话，做出你的专属网站
          </h2>
          <p className="max-w-lg text-body leading-relaxed text-muted">
            说出你的想法，AI 帮你完成设计、排版并发布上线，自动获得可分享的专属网址。
          </p>
        </div>
      )}

      <form
        onSubmit={onSubmit}
        className={cn(
          "group/composer flex w-full items-center gap-2 rounded-[22px] border border-border-strong/80 bg-surface shadow-soft transition-all duration-200 ease-standard hover:border-border-strong focus-within:border-fg/25 focus-within:shadow-pop",
          isHero ? "px-4 py-2 sm:px-5 sm:py-2.5" : "px-3.5 py-1.5 sm:px-4",
        )}
      >
        <Sparkles
          size={isHero ? 16 : 15}
          aria-hidden="true"
          className="shrink-0 text-faint transition-colors duration-200 group-focus-within/composer:text-accent"
        />
        <input
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSubmit();
            }
          }}
          placeholder="描述你想做的网站…"
          aria-label="描述你想做的网站"
          className={cn(
            "min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-faint",
            isHero ? "h-10 text-base sm:text-section" : "h-9 text-base sm:text-body",
          )}
        />
        <button
          type="submit"
          aria-label="创建网站"
          title="发送并创建网站"
          disabled={!canSubmit}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-full bg-primary text-primary-fg shadow-xs transition-all duration-150 ease-standard hover:opacity-90 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:bg-hover disabled:text-faint disabled:shadow-none",
            isHero ? "size-9" : "size-8",
          )}
        >
          <ArrowUp size={16} strokeWidth={2.2} aria-hidden="true" />
        </button>
      </form>

      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5",
          isHero ? "mt-3.5 justify-center" : "px-1",
        )}
      >
        {!isHero && (
          <span className="mr-0.5 hidden text-caption text-faint sm:inline">试试一句话做：</span>
        )}
        {QUICK_CREATE_PROMPTS.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              data-testid={`site-quick-prompt-${item.id}`}
              onClick={() => onSelectQuickPrompt(item.prompt)}
              className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-surface/85 px-3 py-1 text-caption font-medium text-muted transition-all duration-150 ease-standard hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-8"
            >
              <Icon size={12} className="text-faint" aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function TemplateThumb({ kind }: { kind: TemplateVisualKind }) {
  return (
    <div
      aria-hidden="true"
      className="relative flex aspect-[16/10] w-full flex-col justify-between overflow-hidden rounded-xl border border-border/75 bg-bg/75 p-2.5 transition-colors duration-200 group-hover:border-border-strong/80"
    >
      <div className="flex h-full w-full flex-col transition-transform duration-300 ease-standard group-hover:scale-[1.02]">
        {kind === "dashboard" && (
          <div className="flex h-full flex-col gap-1.5">
            <div className="grid grid-cols-3 gap-1.5">
              <span className="flex flex-col gap-1 rounded-md border border-border/60 bg-surface p-1.5 shadow-2xs">
                <span className="h-1 w-6 rounded-xs bg-border-strong/55" />
                <span className="h-1.5 w-9 rounded-xs bg-accent/75" />
              </span>
              <span className="flex flex-col gap-1 rounded-md border border-border/60 bg-surface p-1.5 shadow-2xs">
                <span className="h-1 w-5 rounded-xs bg-border-strong/55" />
                <span className="h-1.5 w-7 rounded-xs bg-success/75" />
              </span>
              <span className="flex flex-col gap-1 rounded-md border border-border/60 bg-surface p-1.5 shadow-2xs">
                <span className="h-1 w-6 rounded-xs bg-border-strong/55" />
                <span className="h-1.5 w-8 rounded-xs bg-warning/70" />
              </span>
            </div>
            <div className="flex flex-1 items-end gap-1.5 rounded-lg border border-border/60 bg-surface px-2.5 pb-2 pt-2.5 shadow-2xs">
              <span className="h-[38%] flex-1 rounded-t-xs bg-accent/25" />
              <span className="h-[62%] flex-1 rounded-t-xs bg-accent/45" />
              <span className="h-[52%] flex-1 rounded-t-xs bg-accent/35" />
              <span className="h-[90%] flex-1 rounded-t-xs bg-accent/80" />
              <span className="h-[70%] flex-1 rounded-t-xs bg-accent/55" />
              <span className="h-[82%] flex-1 rounded-t-xs bg-accent/70" />
            </div>
          </div>
        )}

        {kind === "kanban" && (
          <div className="grid h-full grid-cols-3 gap-1.5">
            {[
              { id: "todo", bar: "bg-warning/75", rows: ["t1", "t2"] },
              { id: "doing", bar: "bg-info/75", rows: ["d1", "d2", "d3"] },
              { id: "done", bar: "bg-success/75", rows: ["c1", "c2"] },
            ].map((col) => (
              <div
                key={col.id}
                className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-surface p-1.5 shadow-2xs"
              >
                <span className={cn("h-1.5 w-8 rounded-xs", col.bar)} />
                {col.rows.map((rowId) => (
                  <span key={rowId} className="h-4 rounded-sm border border-border/55 bg-bg/85" />
                ))}
              </div>
            ))}
          </div>
        )}

        {kind === "event" && (
          <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-border/60 bg-surface p-3 text-center shadow-2xs">
            <span className="h-1.5 w-11 rounded-full bg-warning/70" />
            <span className="h-2.5 w-28 rounded-xs bg-fg/60" />
            <div className="flex items-center gap-1.5">
              <span className="h-5 w-6 rounded-sm border border-border/65 bg-bg/90" />
              <span className="h-5 w-6 rounded-sm border border-border/65 bg-bg/90" />
              <span className="h-5 w-6 rounded-sm border border-border/65 bg-bg/90" />
            </div>
            <span className="mt-0.5 h-3.5 w-16 rounded-full bg-primary/85" />
          </div>
        )}

        {kind === "portfolio" && (
          <div className="flex h-full flex-col justify-between rounded-lg border border-border/60 bg-surface p-2.5 shadow-2xs">
            <div className="flex items-center gap-2">
              <span className="size-6 rounded-full border border-border-strong/70 bg-warning-soft" />
              <div className="space-y-1">
                <span className="block h-1.5 w-16 rounded-xs bg-fg/60" />
                <span className="block h-1 w-24 rounded-xs bg-border-strong/60" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex h-11 flex-col justify-end rounded-md border border-border/55 bg-bg/80 p-1.5">
                <span className="h-1 w-10 rounded-xs bg-fg/35" />
              </div>
              <div className="flex h-11 flex-col justify-end rounded-md border border-border/55 bg-accent-soft/75 p-1.5">
                <span className="h-1 w-12 rounded-xs bg-accent/55" />
              </div>
            </div>
          </div>
        )}

        {kind === "booking" && (
          <div className="grid h-full grid-cols-[1fr_1.1fr] gap-1.5">
            <div className="grid grid-cols-3 gap-1 rounded-lg border border-border/60 bg-surface p-2 shadow-2xs">
              {["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"].map((slotId) => (
                <span
                  key={slotId}
                  className={cn(
                    "rounded-sm",
                    slotId === "s5" ? "bg-accent/80" : "border border-border/55 bg-bg/85",
                  )}
                />
              ))}
            </div>
            <div className="flex flex-col justify-between rounded-lg border border-border/60 bg-surface p-2 shadow-2xs">
              <div className="space-y-1.5">
                <span className="block h-1.5 w-11 rounded-xs bg-fg/55" />
                <span className="block h-3 w-full rounded-sm border border-border/55 bg-bg/85" />
                <span className="block h-3 w-full rounded-sm border border-border/55 bg-bg/85" />
              </div>
              <span className="h-3 w-full rounded-full bg-success/75" />
            </div>
          </div>
        )}

        {kind === "aitool" && (
          <div className="flex h-full flex-col justify-between rounded-lg border border-border/60 bg-surface p-2.5 shadow-2xs">
            <div className="flex items-center gap-1.5">
              <span className="size-4 rounded-full border border-accent/40 bg-accent-soft" />
              <span className="h-1.5 w-20 rounded-xs bg-fg/55" />
            </div>
            <div className="space-y-1.5 rounded-md bg-accent-soft/80 p-2">
              <span className="block h-1 w-full rounded-xs bg-accent/50" />
              <span className="block h-1 w-4/5 rounded-xs bg-accent/35" />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="h-3.5 flex-1 rounded-full border border-border/65 bg-bg/85" />
              <span className="size-3.5 rounded-full bg-primary/85" />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const PUBLISH_WORKSPACE_PROMPT =
  "请查看当前工作区的网页项目，构建并发布上线，给我可分享的专属网址。";

export function SitesWorkspaceView({
  auth, activeSlug, onSelectSlug, onCreateInChat, onSendToCurrentChat,
  onEditSite, onApplyLiveEdit, onOpenMobileNav, sidebarCollapsed,
  onExpandSidebar, sessionUnreadCount, updateAvailable, onReloadForUpdate,
}: {
  auth: AuthSession;
  activeSlug: string | null;
  onSelectSlug: (slug: string | null) => void;
  onCreateInChat: (prompt: string) => void;
  onSendToCurrentChat?: (prompt: string) => void;
  onEditSite: (site: UserSiteItem) => void;
  onApplyLiveEdit?: (site: UserSiteItem, livePrompt: string, opts?: { autoSend?: boolean }) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  updateAvailable?: boolean;
  onReloadForUpdate?: () => void;
}) {
  const toast = useToast();
  const [accessGen, setAccessGen] = useState(() => auth.getAccessGeneration());
  useEffect(() => auth.subscribeAccessGeneration(() => setAccessGen(auth.getAccessGeneration())), [auth]);
  const authIdentityKey = `${accessGen}:${auth.snapshot().epoch}`;

  const authIdentityRef = useRef(authIdentityKey);
  authIdentityRef.current = authIdentityKey;
  const activeSlugRef = useRef(activeSlug);
  activeSlugRef.current = activeSlug;
  const composerInputRef = useRef<HTMLInputElement | null>(null);

  const [summary, setSummary] = useState<SitesSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SiteFilter>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [copiedSiteId, setCopiedSiteId] = useState<string | null>(null);
  const [refreshingThumbSlugs, setRefreshingThumbSlugs] = useState<Record<string, boolean>>({});
  const refreshingThumbSlugsRef = useRef<Record<string, boolean>>({});
  refreshingThumbSlugsRef.current = refreshingThumbSlugs;

  const [inviteToken, setInviteToken] = useState<string | null>(() => readSiteInviteParam());
  const [invitePreview, setInvitePreview] = useState<SiteInvitePreview | null>(null);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteErr, setInviteErr] = useState<string | null>(null);
  const [acceptingInvite, setAcceptingInvite] = useState(false);

  const loadSites = useCallback(async () => {
    const reqIdentity = authIdentityRef.current;
    setLoading(true);
    setErr(null);
    try {
      const res = await sitesApi.listSites(auth);
      if (authIdentityRef.current !== reqIdentity) return;
      setSummary(res);
    } catch (e) {
      if (authIdentityRef.current !== reqIdentity) return;
      setErr(apiErrorMessage(e, "加载网站列表失败"));
    } finally {
      if (authIdentityRef.current === reqIdentity) {
        setLoading(false);
      }
    }
  }, [auth]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset/focus trigger on prop or identity change
  useEffect(() => {
    setSummary(null);
    void loadSites();
  }, [loadSites, authIdentityKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional re-preview trigger on authIdentityKey change
  useEffect(() => {
    if (!inviteToken) {
      setInvitePreview(null);
      setInviteErr(null);
      return;
    }
    let alive = true;
    setInviteLoading(true);
    setInviteErr(null);
    void sitesApi
      .previewSiteInvite(auth, inviteToken)
      .then((res) => {
        if (!alive) return;
        setInvitePreview(res.invite);
      })
      .catch((e) => {
        if (!alive) return;
        setInviteErr(apiErrorMessage(e, "邀请链接无效或已过期"));
      })
      .finally(() => {
        if (alive) setInviteLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, inviteToken, authIdentityKey]);

  const dismissInvite = useCallback(() => {
    clearSiteInviteParam();
    setInviteToken(null);
    setInvitePreview(null);
    setInviteErr(null);
  }, []);

  const handleAcceptInvite = useCallback(async () => {
    if (!inviteToken || acceptingInvite) return;
    setAcceptingInvite(true);
    setInviteErr(null);
    try {
      const res = await sitesApi.acceptSiteInvite(auth, inviteToken);
      clearSiteInviteParam();
      setInviteToken(null);
      setInvitePreview(null);
      await loadSites();
      toast(
        res.alreadyMember
          ? `你已在网站「${res.site.title}」中（${roleLabel(res.role)}）`
          : `已加入协作网站「${res.site.title}」（${roleLabel(res.role)}）`,
        "success",
      );
      onSelectSlug(res.site.slug);
    } catch (e) {
      setInviteErr(apiErrorMessage(e, "接受协作邀请失败"));
    } finally {
      setAcceptingInvite(false);
    }
  }, [acceptingInvite, auth, inviteToken, loadSites, onSelectSlug, toast]);

  const baseDomain = summary?.baseDomain ?? "congjianai.com";
  const allSites = summary?.sites ?? [];
  const isWorkspaceDisabled = Boolean(summary && !summary.enabled);
  const isEmptyReady = Boolean(summary?.enabled && allSites.length === 0);

  const filterOptions = useMemo(() => {
    let sharedCount = 0;
    let publicCount = 0;
    let passwordCount = 0;
    let disabledCount = 0;
    for (const site of allSites) {
      if ((site.accessRole ?? "owner") !== "owner") sharedCount += 1;
      if (site.visibility === "public") publicCount += 1;
      else if (site.visibility === "password") passwordCount += 1;
      else if (site.visibility === "disabled") disabledCount += 1;
    }

    const opts: Array<{ id: SiteFilter; label: string }> = [{ id: "all", label: "全部" }];
    if (sharedCount > 0 || filter === "shared") {
      opts.push({
        id: "shared",
        label: sharedCount > 0 ? `共享给我 (${sharedCount})` : "共享给我",
      });
    }
    const hasMixedCategories = passwordCount > 0 || disabledCount > 0 || sharedCount > 0;
    if ((publicCount > 0 && hasMixedCategories) || filter === "public") {
      opts.push({ id: "public", label: "公开" });
    }
    if (passwordCount > 0 || filter === "password") {
      opts.push({ id: "password", label: "口令保护" });
    }
    if (disabledCount > 0 || filter === "disabled") {
      opts.push({ id: "disabled", label: "已暂停" });
    }
    return opts;
  }, [allSites, filter]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allSites.filter((site) => {
      if (filter === "shared") {
        if ((site.accessRole ?? "owner") === "owner") return false;
      } else if (filter !== "all" && site.visibility !== filter) {
        return false;
      }
      if (!q) return true;
      return (
        site.title.toLowerCase().includes(q) ||
        site.slug.toLowerCase().includes(q) ||
        (site.customDomain ?? "").toLowerCase().includes(q) ||
        (site.ownerEmail ?? "").toLowerCase().includes(q)
      );
    });
  }, [allSites, filter, query]);

  const activeInitialSite = useMemo(
    () => (activeSlug ? (allSites.find((s) => s.slug === activeSlug) ?? null) : null),
    [allSites, activeSlug],
  );

  const handleCreatePromptSubmit = useCallback(
    (e?: FormEvent) => {
      e?.preventDefault();
      const trimmed = draftPrompt.trim();
      if (!trimmed) return;
      onCreateInChat(trimmed);
      setDraftPrompt("");
    },
    [draftPrompt, onCreateInChat],
  );

  const focusCreateComposer = useCallback(() => {
    const input = composerInputRef.current;
    if (!input) {
      onCreateInChat(
        `请帮我创建一个精致实用的专属网站，完成设计、排版与交互功能后直接发布到 *.${baseDomain}。`,
      );
      return;
    }
    input.scrollIntoView?.({ behavior: "smooth", block: "center" });
    input.focus();
  }, [baseDomain, onCreateInChat]);

  const handleSiteUpdated = useCallback((updated: UserSiteItem, originIdentity: string) => {
    if (authIdentityRef.current !== originIdentity) return;
    setSummary((cur) =>
      cur
        ? { ...cur, sites: cur.sites.map((s) => (s.id === updated.id ? updated : s)) }
        : cur,
    );
  }, []);

  const handleSiteRenamed = useCallback(
    (oldSlug: string, updated: UserSiteItem, originIdentity: string) => {
      if (authIdentityRef.current !== originIdentity) return;
      setSummary((cur) =>
        cur
          ? {
              ...cur,
              sites: cur.sites.map((s) => (s.slug === oldSlug || s.id === updated.id ? updated : s)),
            }
          : cur,
      );
      if (activeSlugRef.current === oldSlug) {
        onSelectSlug(updated.slug);
      }
    },
    [onSelectSlug],
  );

  const handleSiteDeleted = useCallback(
    (deletedSlug: string, originIdentity: string) => {
      if (authIdentityRef.current !== originIdentity) return;
      setSummary((cur) =>
        cur ? { ...cur, sites: cur.sites.filter((s) => s.slug !== deletedSlug) } : cur,
      );
      if (activeSlugRef.current === deletedSlug) {
        onSelectSlug(null);
      }
    },
    [onSelectSlug],
  );

  const handleCopySiteUrl = useCallback(
    async (site: UserSiteItem) => {
      const targetUrl =
        site.customDomain && site.customDomainStatus === "verified"
          ? `https://${site.customDomain}`
          : site.url || `https://${site.slug}.${baseDomain}`;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(targetUrl);
        }
        setCopiedSiteId(site.id);
        setTimeout(() => {
          setCopiedSiteId((cur) => (cur === site.id ? null : cur));
        }, 1800);
        toast("已复制网站链接", "success");
      } catch {
        toast("复制链接失败", "error");
      }
    },
    [baseDomain, toast],
  );

  const handleVisitSite = useCallback(
    (site: UserSiteItem) => {
      const targetUrl =
        site.customDomain && site.customDomainStatus === "verified"
          ? `https://${site.customDomain}`
          : site.url || `https://${site.slug}.${baseDomain}`;
      window.open(targetUrl, "_blank", "noopener,noreferrer");
    },
    [baseDomain],
  );

  const handleRefreshSiteThumbnail = useCallback(
    async (site: UserSiteItem) => {
      const canEdit = (site.accessRole ?? "owner") !== "viewer";
      if (!canEdit || site.visibility === "disabled") return;
      if (refreshingThumbSlugsRef.current[site.slug]) return;
      const originIdentity = authIdentityRef.current;
      const targetSlug = site.slug;
      setRefreshingThumbSlugs((cur) => ({ ...cur, [targetSlug]: true }));
      try {
        const res = await sitesApi.refreshSiteThumbnail(auth, targetSlug);
        if (authIdentityRef.current !== originIdentity) return;
        const nextCapturedAt = res.capturedAt || new Date().toISOString();
        setSummary((cur) =>
          cur
            ? {
                ...cur,
                sites: cur.sites.map((s) =>
                  s.slug === targetSlug
                    ? { ...s, hasThumbnail: true, thumbnailUpdatedAt: nextCapturedAt }
                    : s,
                ),
              }
            : cur,
        );
        toast("网站封面已刷新", "success");
      } catch (e) {
        if (authIdentityRef.current !== originIdentity) return;
        toast(apiErrorMessage(e, "刷新网站封面失败"), "error");
      } finally {
        setRefreshingThumbSlugs((cur) => {
          if (!cur[targetSlug]) return cur;
          const next = { ...cur };
          delete next[targetSlug];
          return next;
        });
      }
    },
    [auth, toast],
  );

  void updateAvailable;
  void onReloadForUpdate;

  const inviteModal = (
    <Modal
      open={Boolean(inviteToken)}
      onOpenChange={(next) => !next && dismissInvite()}
      title="接受网站协作邀请"
      size="sm"
    >
      <div className="space-y-4">
        {inviteLoading ? (
          <Skeleton className="h-20 w-full rounded-xl" />
        ) : inviteErr ? (
          <Alert tone="danger">{inviteErr}</Alert>
        ) : invitePreview ? (
          <div className="oc-surface-recessed space-y-2 rounded-xl p-4 text-body">
            <p className="font-semibold text-fg">{invitePreview.site.title}</p>
            <p className="font-mono text-caption text-muted">{invitePreview.site.url}</p>
            <p className="text-caption text-muted">
              邀请人：{invitePreview.ownerDisplayName || invitePreview.ownerEmail || "网站所有者"} ·
              授予角色：<strong className="text-fg">{roleLabel(invitePreview.role)}</strong>
            </p>
            {invitePreview.alreadyRole && (
              <p className="text-caption text-success">
                你当前已是该网站的「{roleLabel(invitePreview.alreadyRole)}」。
              </p>
            )}
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={dismissInvite}>
            取消
          </Button>
          {invitePreview && (
            <Button
              variant="primary"
              disabled={acceptingInvite}
              onClick={() => void handleAcceptInvite()}
            >
              {acceptingInvite ? "加入中…" : "加入协作"}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );

  if (activeSlug) {
    return (
      <>
        <SiteDetailView
          key={`${authIdentityKey}:${activeSlug}`}
          auth={auth}
          slug={activeSlug}
          initialSite={activeInitialSite}
          baseDomain={baseDomain}
          onBack={() => onSelectSlug(null)}
          onEditSite={onEditSite}
          onApplyLiveEdit={onApplyLiveEdit}
          onSiteUpdated={(updated) => handleSiteUpdated(updated, authIdentityKey)}
          onSiteRenamed={(oldSlug, updated) => handleSiteRenamed(oldSlug, updated, authIdentityKey)}
          onSiteDeleted={(deletedSlug) => handleSiteDeleted(deletedSlug, authIdentityKey)}
          onLeftSite={(leftSlug) => handleSiteDeleted(leftSlug, authIdentityKey)}
          onOpenMobileNav={onOpenMobileNav}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={onExpandSidebar}
          sessionUnreadCount={sessionUnreadCount}
        />
        {inviteModal}
      </>
    );
  }

  const viewSwitcher = (
    <fieldset
      aria-label="视图切换"
      className="oc-surface-recessed m-0 inline-flex h-8 min-w-0 shrink-0 items-center gap-0.5 rounded-lg p-0.5 [@media(hover:none)]:min-h-10"
    >
      <button
        type="button"
        aria-label="网格视图"
        aria-pressed={viewMode === "grid"}
        onClick={() => setViewMode("grid")}
        className={cn(
          "inline-flex h-full items-center justify-center rounded-md px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          viewMode === "grid" ? "oc-segmented-thumb text-fg" : "text-muted hover:text-fg",
        )}
      >
        <LayoutGrid size={15} />
      </button>
      <button
        type="button"
        aria-label="列表视图"
        aria-pressed={viewMode === "list"}
        onClick={() => setViewMode("list")}
        className={cn(
          "inline-flex h-full items-center justify-center rounded-md px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          viewMode === "list" ? "oc-segmented-thumb text-fg" : "text-muted hover:text-fg",
        )}
      >
        <List size={15} />
      </button>
    </fieldset>
  );

  return (
    <>
      <WorkspacePageShell
        data-testid="sites-workspace"
        title="网站"
        count={
          allSites.length > 0 ? (
            <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-hover px-2 text-caption font-medium tabular-nums text-muted">
              {allSites.length}
            </span>
          ) : undefined
        }
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        maxWidth="wide"
        contentClassName="gap-6"
        headerRight={
          <>
            <div className="relative hidden md:block md:w-48 lg:w-56">
              <Search
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint"
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索网站…"
                aria-label="搜索网站"
                className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-body text-fg outline-none placeholder:text-fg/40 focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setQuery("")}
                  className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:bg-hover hover:text-fg"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>

            <IconButton
              type="button"
              variant="subtle"
              size="sm"
              shape="square"
              aria-label="刷新网站列表"
              title={loading ? "正在刷新网站列表…" : "刷新网站列表"}
              disabled={loading}
              onClick={() => void loadSites()}
              className="size-8 rounded-lg text-muted hover:text-fg"
            >
              <RefreshCw
                size={14}
                className={cn(loading && "animate-spin")}
                aria-hidden="true"
              />
            </IconButton>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="primary" size="sm" className="shrink-0 gap-1.5">
                  <span>新建网站</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuItem className="items-start py-2.5" onSelect={focusCreateComposer}>
                  <Sparkles size={15} className="mt-0.5 text-accent" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-body font-medium text-fg">一句话描述创建</p>
                    <p className="mt-0.5 text-caption font-normal text-muted">
                      输入想法，AI 帮你设计并上线
                    </p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="items-start py-2.5"
                  onSelect={() =>
                    (onSendToCurrentChat ?? onCreateInChat)(PUBLISH_WORKSPACE_PROMPT)
                  }
                >
                  <ArrowUpRight size={15} className="mt-0.5 text-muted" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-body font-medium text-fg">发布当前工作区项目</p>
                    <p className="mt-0.5 text-caption font-normal text-muted">
                      将当前对话中的网页直接上线
                    </p>
                  </div>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      >
        {!isWorkspaceDisabled && (
          <SiteCreateComposer
            mode={isEmptyReady ? "hero" : "compact"}
            baseDomain={baseDomain}
            draft={draftPrompt}
            onDraftChange={setDraftPrompt}
            onSubmit={handleCreatePromptSubmit}
            onSelectQuickPrompt={onCreateInChat}
            inputRef={composerInputRef}
          />
        )}

        {allSites.length > 0 && (
          <div className="relative md:hidden">
            <Search
              size={15}
              strokeWidth={1.75}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索网站名称或域名…"
              aria-label="移动端搜索网站"
              className="oc-field-control h-10 w-full rounded-xl border border-border-control/30 pl-9 pr-9 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20"
            />
            {query && (
              <button
                type="button"
                aria-label="清空移动端搜索"
                onClick={() => setQuery("")}
                className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-faint hover:bg-hover hover:text-fg"
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {err && (
          <Alert tone="danger">
            <div className="flex items-center justify-between gap-3">
              <span>{err}</span>
              <Button size="sm" variant="secondary" onClick={() => void loadSites()}>
                重试
              </Button>
            </div>
          </Alert>
        )}

        {isWorkspaceDisabled ? (
          <div className="rounded-2xl border border-border bg-surface py-4">
            <EmptyState
              icon={Globe}
              title="网站发布功能暂未开启"
              hint="请联系管理员开启网站托管服务后，即可一键发布你的专属网站。"
            />
          </div>
        ) : (loading && !summary) || allSites.length > 0 ? (
          <section aria-label="我的网站" className="flex flex-col gap-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <h2 className="text-title font-semibold text-fg">我的网站</h2>
                {allSites.length > 0 && (
                  <span className="text-caption tabular-nums text-faint">
                    共 {allSites.length} 个
                  </span>
                )}
              </div>

              {filterOptions.length <= 1 && allSites.length > 0 && viewSwitcher}
            </div>

            {filterOptions.length > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="oc-surface-recessed flex flex-wrap items-center gap-0.5 rounded-lg p-0.5">
                  {filterOptions.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setFilter(item.id)}
                      className={cn(
                        "oc-btn-tactile inline-flex h-8 items-center rounded-md px-3 text-meta transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10",
                        filter === item.id
                          ? "oc-segmented-thumb font-medium text-fg"
                          : "text-muted hover:text-fg",
                      )}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {viewSwitcher}
              </div>
            )}

            {loading && !summary ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Skeleton className="h-56 w-full rounded-2xl" />
                <Skeleton className="h-56 w-full rounded-2xl" />
                <Skeleton className="h-56 w-full rounded-2xl" />
              </div>
            ) : filtered.length === 0 ? (
              <div className="rounded-2xl border border-border bg-surface py-4">
                <EmptyState
                  icon={filter === "shared" ? Users : Globe}
                  title={
                    filter === "shared" ? "还没有别人共享给你的网站" : "没有匹配的网站"
                  }
                  hint={
                    filter === "shared"
                      ? "当其他人在网站的「协作者」页签添加你的邮箱或发给你邀请链接后，协作网站会显示在这里。"
                      : "尝试更换搜索关键词或切换筛选条件。"
                  }
                  action={
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setQuery("");
                        setFilter("all");
                      }}
                    >
                      显示全部网站
                    </Button>
                  }
                />
              </div>
            ) : viewMode === "grid" ? (
              <div
                data-testid="sites-grid-view"
                className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
              >
                {filtered.map((site) => {
                  const isShared = (site.accessRole ?? "owner") !== "owner";
                  const isDisabled = site.visibility === "disabled";
                  const canEdit = (site.accessRole ?? "owner") !== "viewer";
                  const isCopied = copiedSiteId === site.id;
                  const hostLabel = site.customDomain || `${site.slug}.${baseDomain}`;
                  const updatedLabel = formatUpdatedLabel(site.updatedAt);

                  return (
                    <article
                      key={site.id}
                      data-testid="site-grid-card"
                      onClick={() => onSelectSlug(site.slug)}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          onSelectSlug(site.slug);
                        }
                      }}
                      // biome-ignore lint/a11y/noNoninteractiveTabindex: 站点卡片支持键盘回车激活，内部含独立快捷操作按钮避免嵌套 button
                      tabIndex={0}
                      className="oc-surface-card oc-surface-card-hover group flex cursor-pointer flex-col overflow-hidden rounded-2xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <SitePreviewThumb
                        site={site}
                        baseDomain={baseDomain}
                        auth={auth}
                        copied={isCopied}
                        className="rounded-none border-0 border-b border-border/60 shadow-none"
                        onVisit={() => handleVisitSite(site)}
                        onCopyUrl={() => void handleCopySiteUrl(site)}
                        onManage={() => onSelectSlug(site.slug)}
                        onRefresh={
                          canEdit && !isDisabled
                            ? () => void handleRefreshSiteThumbnail(site)
                            : undefined
                        }
                        refreshing={Boolean(refreshingThumbSlugs[site.slug])}
                      />

                      <div className="space-y-1.5 px-3.5 py-3">
                        <div className="flex items-center gap-1.5">
                          <p className="min-w-0 flex-1 truncate text-section font-semibold text-fg">
                            {site.title}
                          </p>
                          <CardStatusIndicator visibility={site.visibility} />
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                aria-label={`更多操作：${site.title}`}
                                title="更多操作"
                                onClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => e.stopPropagation()}
                                className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-10"
                              >
                                <MoreHorizontal size={15} aria-hidden="true" />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="w-44"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {!isDisabled && (
                                <DropdownMenuItem onSelect={() => handleVisitSite(site)}>
                                  <ExternalLink size={14} aria-hidden="true" />
                                  <span>打开网站</span>
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem onSelect={() => void handleCopySiteUrl(site)}>
                                {isCopied ? (
                                  <Check size={14} className="text-success" aria-hidden="true" />
                                ) : (
                                  <Copy size={14} aria-hidden="true" />
                                )}
                                <span>{isCopied ? "已复制链接" : "复制链接"}</span>
                              </DropdownMenuItem>
                              {canEdit && (
                                <DropdownMenuItem onSelect={() => onEditSite(site)}>
                                  <MessageSquare size={14} aria-hidden="true" />
                                  <span>对话修改</span>
                                </DropdownMenuItem>
                              )}
                              {canEdit && !isDisabled && (
                                <DropdownMenuItem
                                  disabled={Boolean(refreshingThumbSlugs[site.slug])}
                                  onSelect={() => void handleRefreshSiteThumbnail(site)}
                                >
                                  <RefreshCw
                                    size={14}
                                    aria-hidden="true"
                                    className={cn(
                                      refreshingThumbSlugs[site.slug] && "animate-spin",
                                    )}
                                  />
                                  <span>刷新封面</span>
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onSelect={() => onSelectSlug(site.slug)}>
                                <Settings2 size={14} aria-hidden="true" />
                                <span>管理详情</span>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <p
                            className="min-w-0 truncate font-mono text-caption text-muted"
                            title={hostLabel}
                          >
                            {hostLabel}
                          </p>
                          {updatedLabel && (
                            <span className="shrink-0 text-micro tabular-nums text-faint">
                              {updatedLabel}
                            </span>
                          )}
                        </div>

                        {isShared && (
                          <p
                            title={site.ownerEmail ? `来自 ${site.ownerEmail}` : undefined}
                            className="oc-badge-craft inline-flex max-w-full items-center gap-1 truncate rounded-full bg-info-soft px-2 py-0.5 text-micro font-medium text-info"
                          >
                            <Users size={11} aria-hidden="true" />
                            共享 · {roleLabel(site.accessRole ?? "editor")}
                          </p>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div data-testid="sites-list-view" className="oc-surface-card overflow-hidden rounded-2xl">
                <div
                  data-testid="sites-list-header"
                  className={cn(
                    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b border-border/70 bg-bg/60 px-3.5 py-2.5 text-caption font-medium text-faint sm:px-4",
                    SITES_LIST_DESKTOP_COLS,
                  )}
                >
                  <span>网站</span>
                  <span className="hidden xl:inline">访问权限</span>
                  <span className="text-right tabular-nums xl:hidden">共 {filtered.length} 个</span>
                  <span className="hidden text-right xl:inline">操作</span>
                </div>
                <div className="divide-y divide-border/60">
                  {filtered.map((site) => {
                    const isDisabled = site.visibility === "disabled";
                    const canEdit = (site.accessRole ?? "owner") !== "viewer";
                    const isCopied = copiedSiteId === site.id;
                    const isRefreshingThumb = Boolean(refreshingThumbSlugs[site.slug]);
                    const isShared = (site.accessRole ?? "owner") !== "owner";
                    const hostLabel = site.customDomain || `${site.slug}.${baseDomain}`;
                    const updatedLabel = formatUpdatedLabel(site.updatedAt);

                    return (
                      <div
                        key={site.id}
                        data-testid="site-list-row"
                        className={cn(
                          "flex flex-col gap-3 px-3.5 py-3.5 transition-colors hover:bg-hover/40 sm:px-4 xl:grid xl:items-center xl:gap-4",
                          SITES_LIST_DESKTOP_COLS,
                        )}
                      >
                        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4 xl:contents">
                          <button
                            type="button"
                            onClick={() => onSelectSlug(site.slug)}
                            className="flex min-w-0 flex-1 items-center gap-3 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:gap-3.5 [@media(hover:none)]:min-h-10"
                          >
                            <div className="w-16 shrink-0 sm:w-20 md:w-24">
                              <SitePreviewThumb site={site} baseDomain={baseDomain} auth={auth} compact />
                            </div>
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                <p className="min-w-0 truncate text-section font-semibold text-fg">
                                  {site.title}
                                </p>
                                {isShared && (
                                  <span className="oc-badge-craft inline-flex shrink-0 items-center gap-1 rounded-full bg-info-soft px-2 py-0.5 text-micro font-medium text-info">
                                    <Users size={11} aria-hidden="true" />
                                    共享 · {roleLabel(site.accessRole ?? "editor")}
                                  </span>
                                )}
                              </div>
                              <p className="truncate text-caption text-muted">
                                <span className="font-mono">{hostLabel}</span>
                                {updatedLabel && (
                                  <span className="text-faint"> · {updatedLabel}</span>
                                )}
                                {isShared && site.ownerEmail && (
                                  <span className="text-faint"> · 来自 {site.ownerEmail}</span>
                                )}
                              </p>
                            </div>
                          </button>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-[76px] text-meta text-muted sm:flex-col sm:items-end sm:gap-1 sm:pl-0 xl:items-start">
                            <span className="oc-badge-craft inline-flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted">
                              <VisibilityIcon visibility={site.visibility} />
                              <span>{sharingLabel(site.visibility)}</span>
                            </span>
                            {!isShared && (site.collaboratorCount ?? 0) > 0 && (
                              <span className="inline-flex items-center gap-1 text-caption tabular-nums text-faint xl:pl-1">
                                <Users size={12} aria-hidden="true" />
                                协作 {site.collaboratorCount} 人
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 border-t border-border/40 pt-2.5 xl:flex-nowrap xl:border-t-0 xl:pt-0">
                          {canEdit && !isDisabled && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={isRefreshingThumb}
                              aria-label={`刷新封面：${site.title}`}
                              title={isRefreshingThumb ? "正在刷新封面…" : "刷新封面"}
                              onClick={() => void handleRefreshSiteThumbnail(site)}
                              className="gap-1 px-2.5 text-caption [@media(hover:none)]:min-h-10"
                            >
                              <RefreshCw
                                size={12}
                                aria-hidden="true"
                                className={cn(isRefreshingThumb && "animate-spin")}
                              />
                              刷新封面
                            </Button>
                          )}
                          {!isDisabled && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => handleVisitSite(site)}
                              className="gap-1 px-2.5 text-caption [@media(hover:none)]:min-h-10"
                            >
                              <ExternalLink size={12} aria-hidden="true" />
                              访问网站
                            </Button>
                          )}
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void handleCopySiteUrl(site)}
                            className="gap-1 px-2.5 text-caption [@media(hover:none)]:min-h-10"
                          >
                            {isCopied ? (
                              <Check size={12} className="text-success" aria-hidden="true" />
                            ) : (
                              <Copy size={12} aria-hidden="true" />
                            )}
                            {isCopied ? "已复制" : "复制链接"}
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => onSelectSlug(site.slug)}
                            className="gap-1 px-2.5 text-caption [@media(hover:none)]:min-h-10"
                          >
                            <Settings2 size={12} aria-hidden="true" />
                            管理
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        ) : null}

        {!isWorkspaceDisabled && (
          <section aria-label="从模板开始" className="flex flex-col gap-3.5 pt-2">
            <div className="flex items-baseline justify-between gap-3">
              <div>
                <h2 className="text-title font-semibold text-fg">从模板开始</h2>
                <p className="mt-0.5 text-caption text-muted">
                  挑一个喜欢的场景，AI 立即帮你定制并发布上线
                </p>
              </div>
            </div>

            <div
              data-testid="sites-templates-grid"
              className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
            >
              {SITE_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  data-testid={`site-template-${tpl.id}`}
                  onClick={() => onCreateInChat(tpl.prompt)}
                  className="oc-surface-card oc-surface-card-hover group flex flex-col gap-3 rounded-2xl p-3.5 text-left transition-all duration-200 ease-standard hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <TemplateThumb kind={tpl.id} />
                  <div className="flex flex-1 flex-col justify-between gap-2.5 px-0.5">
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-section font-semibold text-fg">{tpl.title}</span>
                        <span className="rounded-full bg-hover px-2 py-0.5 text-micro font-medium text-muted">
                          {tpl.tag}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-meta leading-relaxed text-muted">
                        {tpl.description}
                      </p>
                    </div>
                    <span className="inline-flex items-center gap-1 text-caption font-medium text-accent">
                      <span>使用此模板</span>
                      <ArrowUpRight
                        size={13}
                        aria-hidden="true"
                        className="transition-transform duration-200 ease-standard group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                      />
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}
      </WorkspacePageShell>
      {inviteModal}
    </>
  );
}
