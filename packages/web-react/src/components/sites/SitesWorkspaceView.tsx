import "../../styles/containerWebPreview.css";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Globe,
  LayoutGrid,
  List,
  Lock,
  PauseCircle,
  Search,
  Settings2,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  StatusPill,
  WorkspacePageShell,
  useToast,
} from "../ui";
import { SiteDetailView } from "./SiteDetailView";
import { SitePreviewThumb } from "./SitePreviewThumb";
import { sharingLabel } from "./SiteSettingsTab";
import { roleLabel } from "./SiteShareTab";

type SiteFilter = "all" | "shared" | UserSiteVisibility;
type ViewMode = "list" | "grid";

type TemplateVisualKind = "dashboard" | "kanban" | "event" | "portfolio" | "booking" | "aitool";

const BANNER_COLLAPSED_STORAGE_KEY = "oc.sites.bannerCollapsed";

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

function readBannerCollapsedPref(): boolean | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(BANNER_COLLAPSED_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

function writeBannerCollapsedPref(collapsed: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(BANNER_COLLAPSED_STORAGE_KEY, collapsed ? "true" : "false");
  } catch {
    // 忽略隐私模式或配额导致的存储异常
  }
}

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

function formatMonthDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function VisibilityIcon({ visibility }: { visibility: UserSiteVisibility }) {
  if (visibility === "public") return <Globe size={13} className="text-muted" aria-hidden="true" />;
  if (visibility === "password") return <Lock size={13} className="text-warning" aria-hidden="true" />;
  return <PauseCircle size={13} className="text-faint" aria-hidden="true" />;
}

/** 顶部消费级 AI 建站欢迎横幅（有网站时默认紧凑折叠，状态记忆至 localStorage） */
function SitesFeaturedBanner({
  baseDomain,
  collapsed,
  onToggleCollapse,
  onCreateNew,
}: {
  baseDomain: string;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onCreateNew: () => void;
}) {
  if (collapsed) {
    return (
      <div
        data-testid="sites-featured-banner-collapsed"
        className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/85 px-4 py-2.5 text-meta"
      >
        <div className="flex min-w-0 items-center gap-2 text-muted">
          <Sparkles size={14} className="shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate">
            一句话，让 AI 帮你完成设计并发布到专属网址{" "}
            <code className="font-mono text-fg">*.{baseDomain}</code>
          </span>
        </div>
        <button
          type="button"
          onClick={onToggleCollapse}
          className="shrink-0 rounded text-caption font-medium text-accent hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          展开横幅
        </button>
      </div>
    );
  }

  return (
    <section
      data-testid="sites-featured-banner"
      aria-label="AI 建站欢迎横幅"
      className="oc-surface-card relative overflow-hidden rounded-2xl p-5 sm:p-7"
    >
      <IconButton
        aria-label="收起推荐横幅"
        title="收起横幅"
        variant="ghost"
        size="sm"
        shape="round"
        onClick={onToggleCollapse}
        className="absolute right-3 top-3 z-10 text-faint hover:text-fg"
      >
        <X size={15} />
      </IconButton>

      <div className="grid grid-cols-1 items-center gap-6 lg:grid-cols-[1.15fr_1fr]">
        {/* 左侧编辑感主文案 + 主按钮 */}
        <div className="flex flex-col items-start gap-3.5 pr-6 lg:pr-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg px-2.5 py-0.5 text-caption font-medium text-muted">
            <Sparkles size={11} className="text-accent" aria-hidden="true" />
            AI 建站 · *.{baseDomain}
          </span>
          <h2 className="font-serif text-2xl font-normal leading-snug tracking-tight text-fg sm:text-3xl">
            一句话，做出你的专属网站
          </h2>
          <p className="max-w-lg text-body leading-relaxed text-muted">
            说出你的想法，AI 帮你完成设计、排版并发布上线，自动获得可分享的专属网址。
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2.5">
            <Button variant="primary" size="md" onClick={onCreateNew}>
              开始创建网站
              <ArrowUpRight size={15} aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* 右侧迷你网页预览卡 + 消费级 AI 对话气泡 */}
        <div
          aria-hidden="true"
          className="relative overflow-hidden rounded-xl border border-border/80 bg-bg/80 p-3.5 sm:p-4"
        >
          <div className="rounded-xl border border-border bg-surface shadow-soft">
            <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-border/70 bg-bg px-2.5 py-0.5 font-mono text-micro text-muted">
                <StatusPill tone="done" variant="dot" decorative />
                <span className="truncate">studio.{baseDomain}</span>
              </span>
              <span className="shrink-0 rounded-full bg-success-soft px-2 py-0.5 text-micro font-medium text-success">
                已上线
              </span>
            </div>

            <div className="grid grid-cols-[1.2fr_1fr] gap-2.5 p-3">
              {/* 迷你网页预览 */}
              <div className="flex flex-col justify-between gap-2 rounded-lg border border-border/70 bg-bg/70 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="h-1.5 w-10 rounded-xs bg-fg/45" />
                  <span className="rounded-full bg-accent px-2 py-0.5 text-micro font-medium text-accent-fg">
                    立即预约
                  </span>
                </div>
                <div className="space-y-1.5 py-1">
                  <span className="block h-2 w-4/5 rounded-xs bg-fg/55" />
                  <span className="block h-1.5 w-3/5 rounded-xs bg-border-strong/60" />
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <div className="rounded-md border border-border/60 bg-surface p-1.5">
                    <span className="block h-1 w-2/3 rounded-xs bg-accent/55" />
                    <span className="mt-1 block h-1 w-4/5 rounded-xs bg-border-strong/50" />
                  </div>
                  <div className="rounded-md border border-border/60 bg-surface p-1.5">
                    <span className="block h-1 w-1/2 rounded-xs bg-fg/35" />
                    <span className="mt-1 block h-1 w-3/4 rounded-xs bg-border-strong/50" />
                  </div>
                </div>
              </div>

              {/* 消费级 AI 对话气泡 */}
              <div className="flex flex-col justify-between rounded-lg border border-accent/25 bg-accent-soft/60 p-2.5">
                <div className="flex items-center gap-1.5">
                  <span className="flex size-5 items-center justify-center rounded-sm bg-primary text-primary-fg">
                    <Sparkles size={10} />
                  </span>
                  <span className="text-micro font-semibold text-fg">AI 实时修改</span>
                </div>
                <div className="my-2 space-y-1.5">
                  <div className="rounded-md bg-surface/95 px-2 py-1.5 text-micro leading-snug text-muted shadow-2xs">
                    把预约按钮挪到页面顶部
                  </div>
                  <div className="rounded-md bg-surface px-2 py-1.5 text-micro font-medium leading-snug text-fg shadow-2xs">
                    已更新并上线 ✓
                  </div>
                </div>
                <div className="flex items-center justify-between rounded-full bg-surface/95 px-2.5 py-1 text-micro text-muted">
                  <span>即时生效</span>
                  <StatusPill tone="done" variant="dot" decorative />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/** 模板卡片顶部微缩示意 */
function TemplateThumb({ kind }: { kind: TemplateVisualKind }) {
  return (
    <div
      aria-hidden="true"
      className="flex aspect-[16/9] w-full flex-col justify-between overflow-hidden rounded-xl border border-border/70 bg-bg/75 p-2.5"
    >
      {kind === "dashboard" && (
        <div className="flex h-full flex-col gap-1.5">
          <div className="grid grid-cols-3 gap-1.5">
            <span className="flex h-5 items-center rounded-xs border border-border/60 bg-surface p-1">
              <span className="h-1.5 w-8 rounded-xs bg-accent/70" />
            </span>
            <span className="flex h-5 items-center rounded-xs border border-border/60 bg-surface p-1">
              <span className="h-1.5 w-6 rounded-xs bg-success/70" />
            </span>
            <span className="flex h-5 items-center rounded-xs border border-border/60 bg-surface p-1">
              <span className="h-1.5 w-7 rounded-xs bg-warning/65" />
            </span>
          </div>
          <div className="flex flex-1 items-end gap-1 rounded-xs border border-border/60 bg-surface px-2 pb-1.5 pt-2">
            <span className="h-[40%] flex-1 rounded-t-xs bg-accent/25" />
            <span className="h-[65%] flex-1 rounded-t-xs bg-accent/45" />
            <span className="h-[55%] flex-1 rounded-t-xs bg-accent/35" />
            <span className="h-[90%] flex-1 rounded-t-xs bg-accent/80" />
            <span className="h-[72%] flex-1 rounded-t-xs bg-accent/55" />
          </div>
        </div>
      )}

      {kind === "kanban" && (
        <div className="grid h-full grid-cols-3 gap-1.5">
          {[
            { bar: "bg-warning/70", rows: 2 },
            { bar: "bg-info/75", rows: 3 },
            { bar: "bg-success/75", rows: 2 },
          ].map((col, idx) => (
            <div key={idx} className="flex flex-col gap-1 rounded-xs border border-border/60 bg-surface p-1.5">
              <span className={cn("h-1 w-8 rounded-xs", col.bar)} />
              {Array.from({ length: col.rows }).map((_, r) => (
                <span key={r} className="h-3.5 rounded-xs border border-border/50 bg-bg" />
              ))}
            </div>
          ))}
        </div>
      )}

      {kind === "event" && (
        <div className="flex h-full flex-col items-center justify-center gap-1.5 rounded-xs border border-border/60 bg-surface p-2 text-center">
          <span className="h-1.5 w-10 rounded-xs bg-warning/65" />
          <span className="h-2 w-24 rounded-xs bg-fg/55" />
          <div className="flex items-center gap-1">
            <span className="h-4 w-5 rounded-xs border border-border/60 bg-bg" />
            <span className="h-4 w-5 rounded-xs border border-border/60 bg-bg" />
            <span className="h-4 w-5 rounded-xs border border-border/60 bg-bg" />
          </div>
          <span className="mt-0.5 h-3 w-14 rounded-full bg-primary/80" />
        </div>
      )}

      {kind === "portfolio" && (
        <div className="flex h-full flex-col justify-between rounded-xs border border-border/60 bg-surface p-2">
          <div className="flex items-center gap-2">
            <span className="size-5 rounded-full border border-border-strong bg-warning-soft" />
            <div className="space-y-1">
              <span className="block h-1.5 w-14 rounded-xs bg-fg/60" />
              <span className="block h-1 w-20 rounded-xs bg-border-strong/60" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <span className="h-8 rounded-xs border border-border/50 bg-bg" />
            <span className="h-8 rounded-xs border border-border/50 bg-bg" />
          </div>
        </div>
      )}

      {kind === "booking" && (
        <div className="grid h-full grid-cols-[1fr_1.1fr] gap-1.5">
          <div className="grid grid-cols-3 gap-1 rounded-xs border border-border/60 bg-surface p-1.5">
            {Array.from({ length: 9 }).map((_, idx) => (
              <span
                key={idx}
                className={cn(
                  "rounded-xs",
                  idx === 4 ? "bg-accent/75" : "border border-border/50 bg-bg",
                )}
              />
            ))}
          </div>
          <div className="flex flex-col justify-between rounded-xs border border-border/60 bg-surface p-1.5">
            <div className="space-y-1">
              <span className="block h-1.5 w-10 rounded-xs bg-fg/50" />
              <span className="block h-2.5 w-full rounded-xs border border-border/50 bg-bg" />
              <span className="block h-2.5 w-full rounded-xs border border-border/50 bg-bg" />
            </div>
            <span className="h-2.5 w-full rounded-xs bg-success/70" />
          </div>
        </div>
      )}

      {kind === "aitool" && (
        <div className="flex h-full flex-col justify-between rounded-xs border border-border/60 bg-surface p-2">
          <div className="flex items-center gap-1.5">
            <span className="size-3.5 rounded-full border border-accent/40 bg-accent-soft" />
            <span className="h-1.5 w-16 rounded-xs bg-fg/50" />
          </div>
          <div className="space-y-1 rounded-xs bg-accent-soft p-1.5">
            <span className="block h-1 w-full rounded-xs bg-accent/45" />
            <span className="block h-1 w-4/5 rounded-xs bg-accent/30" />
          </div>
          <div className="flex items-center gap-1">
            <span className="h-3 flex-1 rounded-full border border-border/60 bg-bg" />
            <span className="size-3 rounded-full bg-primary/80" />
          </div>
        </div>
      )}
    </div>
  );
}

export function SitesWorkspaceView({
  auth,
  activeSlug,
  onSelectSlug,
  onCreateInChat,
  onEditSite,
  onApplyLiveEdit,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  updateAvailable,
  onReloadForUpdate,
}: {
  auth: AuthSession;
  activeSlug: string | null;
  onSelectSlug: (slug: string | null) => void;
  onCreateInChat: (prompt: string) => void;
  onEditSite: (site: UserSiteItem) => void;
  onApplyLiveEdit?: (site: UserSiteItem, prompt: string) => void;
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

  const [summary, setSummary] = useState<SitesSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SiteFilter>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [bannerCollapsedPref, setBannerCollapsedPref] = useState<boolean | null>(() =>
    readBannerCollapsedPref(),
  );
  const [copiedSiteId, setCopiedSiteId] = useState<string | null>(null);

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
  const sharedCount = useMemo(
    () => allSites.filter((s) => (s.accessRole ?? "owner") !== "owner").length,
    [allSites],
  );

  const bannerCollapsed =
    bannerCollapsedPref !== null ? bannerCollapsedPref : allSites.length > 0;

  const handleToggleBanner = useCallback(() => {
    const next = !bannerCollapsed;
    setBannerCollapsedPref(next);
    writeBannerCollapsedPref(next);
  }, [bannerCollapsed]);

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
            {/* 桌面搜索框（移动端下沉至内容区首行） */}
            <div className="relative hidden w-48 sm:block md:w-60">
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
                className="h-8 w-full rounded-lg border border-border bg-surface pl-8 pr-7 text-body text-fg outline-none transition-colors placeholder:text-faint hover:border-border-strong focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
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

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="primary" size="sm" className="shrink-0 gap-1.5">
                  <span>新建网站</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-72">
                <DropdownMenuItem
                  className="items-start py-2.5"
                  onSelect={() =>
                    onCreateInChat(
                      "请帮我创建一个设计精致的展示主页或作品集网站，完成后直接发布上线并给我可分享的网址。",
                    )
                  }
                >
                  <Globe size={15} className="mt-0.5 text-muted" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-body font-medium text-fg">展示主页 / 作品集</p>
                    <p className="mt-0.5 text-caption font-normal text-muted">
                      个人主页、品牌官网、活动展示
                    </p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="items-start py-2.5"
                  onSelect={() =>
                    onCreateInChat(
                      "请帮我创建一个可交互的在线应用或表单网站，支持数据保存与便捷管理，完成后直接发布上线。",
                    )
                  }
                >
                  <Sparkles size={15} className="mt-0.5 text-accent" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-body font-medium text-fg">互动应用 / 在线表单</p>
                    <p className="mt-0.5 text-caption font-normal text-muted">
                      预约报名、数据看板、AI 小工具
                    </p>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="items-start py-2.5"
                  onSelect={() =>
                    onCreateInChat(
                      "请查看当前工作区的网页项目，构建并发布上线，给我可分享的专属网址。",
                    )
                  }
                >
                  <ArrowUpRight size={15} className="mt-0.5 text-muted" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-body font-medium text-fg">发布本地工作区项目</p>
                    <p className="mt-0.5 text-caption font-normal text-muted">
                      将当前对话中的网页项目上线
                    </p>
                  </div>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      >
        {/* 移动端 <640px 独立全宽搜索框 */}
        <div className="relative sm:hidden">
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
            className="h-11 w-full rounded-xl border border-border bg-surface pl-9 pr-9 text-base text-fg outline-none transition-colors placeholder:text-faint focus:border-border-strong focus-visible:ring-2 focus-visible:ring-ring"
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

        {/* 顶部可折叠消费级欢迎横幅 */}
        <SitesFeaturedBanner
          baseDomain={baseDomain}
          collapsed={bannerCollapsed}
          onToggleCollapse={handleToggleBanner}
          onCreateNew={() =>
            onCreateInChat(
              `请帮我创建一个精致实用的专属网站，完成设计、排版与交互功能后直接发布到 *.${baseDomain}。`,
            )
          }
        />

        {/* 「我的网站」区块：状态筛选 + 视图切换 + 网站画廊 */}
        <section aria-label="我的网站" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h2 className="text-title font-semibold text-fg">我的网站</h2>
              {allSites.length > 0 && (
                <span className="text-caption tabular-nums text-faint">
                  共 {allSites.length} 个网站
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="oc-surface-recessed flex flex-wrap items-center gap-0.5 rounded-lg p-0.5">
              {(
                [
                  { id: "all", label: "全部" },
                  {
                    id: "shared",
                    label: sharedCount > 0 ? `共享给我 (${sharedCount})` : "共享给我",
                  },
                  { id: "public", label: "公开" },
                  { id: "password", label: "口令保护" },
                  { id: "disabled", label: "已暂停" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setFilter(item.id)}
                  className={cn(
                    "oc-btn-tactile inline-flex h-8 items-center rounded-md px-3 text-meta transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                    filter === item.id
                      ? "oc-segmented-thumb font-medium text-fg"
                      : "text-muted hover:text-fg",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div
              role="group"
              aria-label="视图切换"
              className="oc-surface-recessed inline-flex h-8 items-center gap-0.5 rounded-lg p-0.5 [@media(hover:none)]:min-h-11"
            >
              <button
                type="button"
                aria-label="网格视图"
                aria-pressed={viewMode === "grid"}
                onClick={() => setViewMode("grid")}
                className={cn(
                  "inline-flex h-full items-center justify-center rounded-md px-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  viewMode === "grid"
                    ? "oc-segmented-thumb text-fg"
                    : "text-muted hover:text-fg",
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
                  viewMode === "list"
                    ? "oc-segmented-thumb text-fg"
                    : "text-muted hover:text-fg",
                )}
              >
                <List size={15} />
              </button>
            </div>
          </div>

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

          {summary && !summary.enabled ? (
            <div className="rounded-2xl border border-border bg-surface py-4">
              <EmptyState
                icon={Globe}
                title="网站发布功能暂未开启"
                hint="请联系管理员开启网站托管服务后，即可一键发布你的专属网站。"
              />
            </div>
          ) : loading && !summary ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Skeleton className="h-52 w-full rounded-2xl" />
              <Skeleton className="h-52 w-full rounded-2xl" />
              <Skeleton className="h-52 w-full rounded-2xl" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="rounded-2xl border border-border bg-surface py-4">
              <EmptyState
                icon={filter === "shared" ? Users : Globe}
                title={
                  filter === "shared"
                    ? "还没有别人共享给你的网站"
                    : allSites.length === 0
                      ? "还没有发布过网站"
                      : "没有匹配的网站"
                }
                hint={
                  filter === "shared"
                    ? "当其他人在网站的「协作」页签添加你的邮箱或发给你邀请链接后，协作网站会显示在这里。"
                    : allSites.length === 0
                      ? "告诉 AI 你想做什么样的网页，几分钟就能拥有可分享的专属网址。"
                      : "尝试更换搜索关键词或切换筛选条件。"
                }
                action={
                  allSites.length === 0 && filter !== "shared" ? (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() =>
                        onCreateInChat(
                          "请帮我创建一个精致的个人展示网站，完成后直接发布上线并给我可分享的网址。",
                        )
                      }
                    >
                      创建第一个网站
                    </Button>
                  ) : undefined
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
                const hostLabel = site.customDomain || `${site.slug}.${baseDomain}`;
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
                    tabIndex={0}
                    className="oc-surface-card oc-surface-card-hover group flex cursor-pointer flex-col overflow-hidden rounded-2xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <SitePreviewThumb
                      site={site}
                      baseDomain={baseDomain}
                      auth={auth}
                      copied={copiedSiteId === site.id}
                      className="rounded-none border-0 border-b border-border/60 shadow-none"
                      onVisit={() => handleVisitSite(site)}
                      onCopyUrl={() => void handleCopySiteUrl(site)}
                      onManage={() => onSelectSlug(site.slug)}
                    />
                    <div className="space-y-1.5 p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-section font-semibold text-fg">{site.title}</p>
                        {site.visibility === "password" ? (
                          <span className="oc-badge-craft inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-micro font-medium text-warning">
                            <Lock size={10} aria-hidden="true" />
                            口令保护
                          </span>
                        ) : site.visibility === "disabled" ? (
                          <span className="oc-badge-craft inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-micro font-medium text-muted">
                            <PauseCircle size={10} aria-hidden="true" />
                            已暂停
                          </span>
                        ) : null}
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate font-mono text-caption text-muted" title={hostLabel}>
                          {hostLabel}
                        </p>
                        <span className="shrink-0 text-micro tabular-nums text-faint">
                          {formatMonthDay(site.updatedAt)}
                        </span>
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
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-4 border-b border-border/70 bg-bg/60 px-4 py-2.5 text-caption font-medium text-faint sm:grid-cols-[minmax(0,1fr)_148px_auto]">
                <span>网站</span>
                <span className="hidden sm:inline">访问权限</span>
                <span className="text-right">操作</span>
              </div>
              <div className="divide-y divide-border/60">
                {filtered.map((site) => {
                  const isDisabled = site.visibility === "disabled";
                  const isCopied = copiedSiteId === site.id;
                  const isShared = (site.accessRole ?? "owner") !== "owner";
                  const hostLabel = site.customDomain || `${site.slug}.${baseDomain}`;
                  return (
                    <div
                      key={site.id}
                      data-testid="site-list-row"
                      className="flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-hover/40 sm:grid sm:grid-cols-[minmax(0,1fr)_148px_auto] sm:items-center sm:gap-4"
                    >
                      <button
                        type="button"
                        onClick={() => onSelectSlug(site.slug)}
                        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <div className="w-20 shrink-0 sm:w-24">
                          <SitePreviewThumb site={site} baseDomain={baseDomain} auth={auth} compact />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="truncate text-section font-semibold text-fg">{site.title}</p>
                            {isShared && (
                              <span className="oc-badge-craft inline-flex items-center gap-1 rounded-full bg-info-soft px-2 py-0.5 text-micro font-medium text-info">
                                <Users size={11} aria-hidden="true" />
                                共享 · {roleLabel(site.accessRole ?? "editor")}
                              </span>
                            )}
                          </div>
                          <p className="truncate text-caption text-muted">
                            <span className="font-mono">{hostLabel}</span>
                            {formatMonthDay(site.updatedAt) && (
                              <span className="text-faint"> · {formatMonthDay(site.updatedAt)}</span>
                            )}
                            {isShared && site.ownerEmail && (
                              <span className="text-faint"> · 来自 {site.ownerEmail}</span>
                            )}
                          </p>
                        </div>
                      </button>

                      <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted sm:flex-col sm:items-start sm:gap-1">
                        <span className="oc-badge-craft inline-flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted">
                          <VisibilityIcon visibility={site.visibility} />
                          <span>{sharingLabel(site.visibility)}</span>
                        </span>
                        {!isShared && (site.collaboratorCount ?? 0) > 0 && (
                          <span className="inline-flex items-center gap-1 pl-1 text-caption tabular-nums text-faint">
                            <Users size={12} aria-hidden="true" />
                            协作 {site.collaboratorCount} 人
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                        {!isDisabled && (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => handleVisitSite(site)}
                            className="gap-1 px-2.5 text-caption"
                          >
                            <ExternalLink size={12} aria-hidden="true" />
                            访问网站
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleCopySiteUrl(site)}
                          className="gap-1 px-2.5 text-caption"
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
                          className="gap-1 px-2.5 text-caption"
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

        {/* 「从模板开始」6 张场景模板卡片 */}
        <section aria-label="从模板开始" className="flex flex-col gap-3.5 pt-2">
          <div>
            <h2 className="text-title font-semibold text-fg">从模板开始</h2>
            <p className="text-caption text-muted">
              挑一个喜欢的场景，AI 立即帮你定制并发布上线
            </p>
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
                className="oc-surface-card oc-surface-card-hover group flex flex-col gap-3 rounded-2xl p-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <TemplateThumb kind={tpl.id} />
                <div className="flex flex-1 flex-col justify-between gap-2 px-0.5">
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
                  <span className="inline-flex items-center gap-1 text-caption font-medium text-accent group-hover:underline">
                    使用此模板
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </span>
                </div>
              </button>
            ))}
          </div>
        </section>
      </WorkspacePageShell>
      {inviteModal}
    </>
  );
}
