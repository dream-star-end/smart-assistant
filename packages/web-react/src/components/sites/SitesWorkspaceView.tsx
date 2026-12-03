import "../../styles/containerWebPreview.css";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Database,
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
  DropdownMenuTrigger,
  EmptyState,
  IconButton,
  Modal,
  Skeleton,
  StatusPill,
  useToast,
} from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";
import { SiteDetailView } from "./SiteDetailView";
import { SitePreviewThumb } from "./SitePreviewThumb";
import { sharingLabel } from "./SiteSettingsTab";
import { roleLabel } from "./SiteShareTab";

type SiteFilter = "all" | "shared" | UserSiteVisibility;
type ViewMode = "list" | "grid";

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
    tag: "全栈 · SQLite",
    description: "核心 KPI 卡片、交互趋势图表与 SQLite 指标持久化，实时追踪业务数据。",
    prompt:
      "请帮我创建一个现代化业务数据仪表盘全栈网站，包含关键指标卡片、折线/柱状趋势图、数据筛选与 SQLite 持久化接口，完成后直接发布到持久子域名。",
  },
  {
    id: "kanban",
    title: "团队看板",
    tag: "协作 · 全栈",
    description: "多列任务泳道、优先级标签、状态流转与评论记录，适合轻量团队协作。",
    prompt:
      "请帮我创建一个团队项目看板全栈 Web 应用，支持待办/进行中/已完成多列流转、新建与编辑任务、标签筛选，并用内置 SQLite 保存数据后直接发布上线。",
  },
  {
    id: "event",
    title: "活动发布页",
    tag: "报名 · 表单",
    description: "编辑感主视觉、大会议程时间轴、嘉宾介绍与在线报名表单入库。",
    prompt:
      "请帮我创建一个高质感的产品发布会/行业峰会活动页，包含倒计时、议程时间轴、嘉宾卡片和可提交入库的在线报名表单，完成后发布到持久访问链接。",
  },
  {
    id: "portfolio",
    title: "个人作品集",
    tag: "极简 · 静态",
    description: "杂志级衬线排版、精选项目画廊、个人履历与一键联系卡片。",
    prompt:
      "请帮我创建一个克制优雅的个人作品集展示网站，采用极简编辑感排版，包含关于我、精选作品案例卡片、技能标签与联系方式，完成后直接发布上线。",
  },
  {
    id: "booking",
    title: "客户预约表",
    tag: "日历 · 表单",
    description: "可视化时段选择、服务项配置、预约提交确认与后台预约清单。",
    prompt:
      "请帮我创建一个客户在线预约全栈网站，支持选择日期与时间段、填写预约需求并持久化存储到 SQLite，附带简洁的管理视图，完成后直接发布上线。",
  },
  {
    id: "aitool",
    title: "AI 工具站",
    tag: "内置 AI · 全栈",
    description: "接入平台内置 AI 接口，打造专属提示词工作台、历史记录与结果导出。",
    prompt:
      "请帮我创建一个带内置 AI 能力的工具网站（使用平台内置 AI 代理接口与 SQLite 保存历史记录），包含清晰的输入配置区、实时生成结果区与历史列表，完成后直接发布上线。",
  },
];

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
  if (visibility === "public") return <Globe size={14} className="text-muted" aria-hidden="true" />;
  if (visibility === "password") return <Lock size={14} className="text-muted" aria-hidden="true" />;
  return <PauseCircle size={14} className="text-muted" aria-hidden="true" />;
}

/** 顶部 Manus 2.0 风格推荐横幅卡（纯 CSS/SVG 迷你浏览器 + AI 助手插图，全语义 Token 浅暗双模式优雅适配） */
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
            用内置 AI 与持久化数据库快速构建并托管在 <code className="font-mono text-fg">*.{baseDomain}</code>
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
      aria-label="网站托管与全栈能力推荐"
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
        {/* 左侧编辑感衬线主文案 + 纯黑圆角主按钮 */}
        <div className="flex flex-col items-start gap-3.5 pr-6 lg:pr-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg px-2.5 py-0.5 text-caption font-medium text-muted">
            <Sparkles size={11} className="text-accent" aria-hidden="true" />
            全栈网站托管 · *.{baseDomain}
          </span>
          <h2 className="font-serif text-2xl font-normal leading-snug tracking-tight text-fg sm:text-3xl">
            用内置 AI 与持久化数据库让你的网站更聪明
          </h2>
          <p className="max-w-lg text-body leading-relaxed text-muted">
            自动配置独立 HTTPS 子域名（<code className="font-mono text-fg">*.{baseDomain}</code>）、SQLite 数据表、定时任务与内置 AI 代理接口，一句话从构想到上线。
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onCreateNew}
              className="oc-btn-primary-craft oc-btn-tactile inline-flex h-10 items-center gap-2 rounded-full bg-primary px-5 text-body font-medium text-primary-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              创建新网站
              <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* 右侧精致静态迷你浏览器 + AI 助手微缩 UI 插图 */}
        <div
          aria-hidden="true"
          className="relative overflow-hidden rounded-xl border border-border/80 bg-bg/80 p-3.5 sm:p-4"
        >
          <div className="rounded-xl border border-border bg-surface shadow-soft">
            {/* 浏览器顶栏 */}
            <div className="flex items-center gap-2 border-b border-border/70 px-3 py-2">
              <span className="flex items-center gap-1">
                <span className="size-1.5 rounded-full bg-border-strong" />
                <span className="size-1.5 rounded-full bg-border-strong" />
                <span className="size-1.5 rounded-full bg-border-strong" />
              </span>
              <span className="mx-auto flex items-center gap-1.5 rounded-full border border-border/70 bg-bg px-2.5 py-0.5 font-mono text-micro text-muted">
                <StatusPill tone="done" variant="dot" decorative />
                studio.{baseDomain}
              </span>
              <span className="rounded-full bg-success-soft px-1.5 py-0.5 text-micro font-medium text-success">
                Live
              </span>
            </div>

            {/* 内部画布：数据视图 + 悬浮 AI 助手气泡 */}
            <div className="grid grid-cols-[1.25fr_1fr] gap-2.5 p-3">
              <div className="space-y-2">
                <div className="rounded-md border border-border/70 bg-bg/70 p-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-micro font-medium text-muted">SQLite · 实时数据</span>
                    <Database size={11} className="text-accent" />
                  </div>
                  <div className="mt-2 flex h-12 items-end gap-1.5">
                    <span className="h-[45%] flex-1 rounded-t bg-accent/20" />
                    <span className="h-[72%] flex-1 rounded-t bg-accent/40" />
                    <span className="h-[58%] flex-1 rounded-t bg-accent/30" />
                    <span className="h-[92%] flex-1 rounded-t bg-accent/80" />
                    <span className="h-[76%] flex-1 rounded-t bg-accent/55" />
                  </div>
                </div>
                <div className="flex items-center justify-between rounded-md border border-border/70 bg-bg/60 px-2.5 py-1.5">
                  <span className="h-1.5 w-16 rounded-full bg-fg/35" />
                  <span className="font-mono text-micro text-success">200 OK</span>
                </div>
              </div>

              {/* 迷你 AI 助手卡片 */}
              <div className="flex flex-col justify-between rounded-md border border-accent/25 bg-accent-soft/60 p-2.5">
                <div className="flex items-center gap-1.5">
                  <span className="flex size-5 items-center justify-center rounded-sm bg-primary text-primary-fg">
                    <Sparkles size={10} />
                  </span>
                  <span className="text-micro font-semibold text-fg">AI 助手已内置</span>
                </div>
                <div className="my-2 space-y-1.5">
                  <div className="rounded-sm bg-surface/90 px-2 py-1 text-micro text-muted shadow-2xs">
                    自动总结今日访客趋势
                  </div>
                  <div className="rounded-sm bg-surface/90 px-2 py-1 text-micro text-fg shadow-2xs">
                    已生成 3 条转化洞察 ✓
                  </div>
                </div>
                <div className="flex items-center justify-between rounded-full bg-surface/95 px-2 py-1 text-micro text-faint">
                  <span>/__oc_site_ai</span>
                  <StatusPill tone="running" variant="dot" decorative />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/** 场景模板灵感卡片顶部微缩线框图 */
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
  const [bannerCollapsed, setBannerCollapsed] = useState(false);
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

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-bg">
      {(onOpenMobileNav || (sidebarCollapsed && onExpandSidebar) || (updateAvailable && onReloadForUpdate)) && (
        <WorkspaceShellHeader
          onOpenMobileNav={onOpenMobileNav}
          sidebarCollapsed={sidebarCollapsed}
          onExpandSidebar={onExpandSidebar}
          sessionUnreadCount={sessionUnreadCount}
          updateAvailable={updateAvailable}
          onReloadForUpdate={onReloadForUpdate}
          className={cn(!(sidebarCollapsed && onExpandSidebar) && !(updateAvailable && onReloadForUpdate) && "md:hidden")}
        >
          <span className="text-section font-semibold text-fg md:hidden">网站</span>
        </WorkspaceShellHeader>
      )}

      {activeSlug ? (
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
        />
      ) : (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-8 sm:py-7">
          {/* 统一页头骨架：徽标 + 标题 + 计数 + 主操作 */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span
                className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-xl sm:size-10"
                aria-hidden="true"
              >
                <AtelierIcon name="sites" size={19} />
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-xl font-semibold tracking-tight text-fg sm:text-2xl">网站</h1>
                  {allSites.length > 0 && (
                    <span className="oc-badge-craft rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium tabular-nums text-muted">
                      {allSites.length}
                    </span>
                  )}
                </div>
                <p className="text-caption text-muted">静态与全栈网站持久托管工作区</p>
              </div>
            </div>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="oc-btn-primary-craft oc-btn-tactile inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-primary px-4 text-body font-medium text-primary-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  创建
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuItem
                  onSelect={() =>
                    onCreateInChat(
                      "请帮我创建一个现代化的展示网站，完成后直接发布到持久访问链接。",
                    )
                  }
                >
                  用 AI 创建静态 / 展示网站
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    onCreateInChat(
                      "请帮我创建一个全栈 Web 应用，包含前端页面、后端接口与内置数据存储，配置好所需环境变量后直接发布上线。",
                    )
                  }
                >
                  创建带内置数据库的全栈网站
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    onCreateInChat(
                      "请查看当前工作区的前端项目，构建后发布到持久子域名，并帮我配置好 SPA 路由。",
                    )
                  }
                >
                  发布当前工作区项目
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {/* 顶部可折叠 Manus 2.0 风格推荐横幅卡 */}
          <SitesFeaturedBanner
            baseDomain={baseDomain}
            collapsed={bannerCollapsed}
            onToggleCollapse={() => setBannerCollapsed((v) => !v)}
            onCreateNew={() =>
              onCreateInChat(
                `请帮我创建一个带内置 AI 能力与 SQLite 持久化数据库的全栈网站，并直接发布到 *.${baseDomain}。`,
              )
            }
          />

          {/* 「继续创作」区块：搜索 + 状态筛选 + 视图切换 + 网站画廊 */}
          <section aria-label="继续创作" className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <h2 className="text-title font-semibold text-fg">继续创作</h2>
                {allSites.length > 0 && (
                  <span className="text-caption tabular-nums text-faint">
                    共 {allSites.length} 个网站
                  </span>
                )}
              </div>

              <label className="relative w-full min-w-[200px] sm:w-64">
                <Search
                  size={15}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索网站…"
                  aria-label="搜索网站"
                  className="oc-field-control h-9 w-full rounded-xl border border-border-control pl-9 pr-4 text-base text-fg placeholder:text-faint outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm [@media(hover:none)]:min-h-11"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="oc-surface-recessed flex flex-wrap items-center gap-1 rounded-xl p-1">
                {(
                  [
                    { id: "all", label: "全部" },
                    {
                      id: "shared",
                      label: sharedCount > 0 ? `共享给我 (${sharedCount})` : "共享给我",
                    },
                    { id: "public", label: "公开" },
                    { id: "password", label: "口令保护" },
                    { id: "disabled", label: "已下线" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setFilter(item.id)}
                    className={cn(
                      "oc-btn-tactile inline-flex h-8 items-center rounded-lg px-3 text-meta transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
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
                className="oc-surface-recessed inline-flex h-9 items-center gap-0.5 rounded-xl p-0.5 [@media(hover:none)]:min-h-11"
              >
                <button
                  type="button"
                  aria-label="网格视图"
                  aria-pressed={viewMode === "grid"}
                  onClick={() => setViewMode("grid")}
                  className={cn(
                    "inline-flex h-full items-center justify-center rounded-lg px-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
                    "inline-flex h-full items-center justify-center rounded-lg px-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
              <EmptyState
                icon={Globe}
                title="持久化网站托管尚未开启"
                hint="请联系管理员配置网站边缘节点后即可一键将作品发布到独立公网域名。"
              />
            ) : loading && !summary ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Skeleton className="h-52 w-full rounded-2xl" />
                <Skeleton className="h-52 w-full rounded-2xl" />
                <Skeleton className="h-52 w-full rounded-2xl" />
              </div>
            ) : filtered.length === 0 ? (
              <EmptyState
                icon={filter === "shared" ? Users : Globe}
                title={
                  filter === "shared"
                    ? "还没有别人共享给你的网站"
                    : allSites.length === 0
                      ? "还没有发布过持久网站"
                      : "没有匹配的网站"
                }
                hint={
                  filter === "shared"
                    ? "当其他人在网站的「共享」页签添加你的邮箱或发给你邀请链接后，协作网站会显示在这里。"
                    : allSites.length === 0
                      ? `在对话中让助手帮你构建静态或全栈应用并发布上线，即可持久托管在 *.${baseDomain}。`
                      : "尝试更换搜索关键词或切换筛选条件。"
                }
                action={
                  allSites.length === 0 && filter !== "shared" ? (
                    <Button
                      variant="primary"
                      onClick={() =>
                        onCreateInChat(
                          "帮我创建一个现代化的个人展示网页并直接发布上线。",
                        )
                      }
                    >
                      用 AI 创建第一个网站
                    </Button>
                  ) : undefined
                }
              />
            ) : viewMode === "grid" ? (
              <div
                data-testid="sites-grid-view"
                className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
              >
                {filtered.map((site) => (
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
                    <div className="p-2.5 pb-0">
                      <SitePreviewThumb
                        site={site}
                        baseDomain={baseDomain}
                        copied={copiedSiteId === site.id}
                        onVisit={() => handleVisitSite(site)}
                        onCopyUrl={() => void handleCopySiteUrl(site)}
                        onManage={() => onSelectSlug(site.slug)}
                      />
                    </div>
                    <div className="space-y-1.5 p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-section font-semibold text-fg">{site.title}</p>
                        <span className="oc-badge-craft inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-micro text-muted">
                          <VisibilityIcon visibility={site.visibility} />
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate font-mono text-caption text-muted">
                          {site.customDomain || `${site.slug}.${baseDomain}`}
                        </p>
                        <span className="shrink-0 text-micro tabular-nums text-faint">
                          {formatMonthDay(site.updatedAt)}
                        </span>
                      </div>
                      {(site.accessRole ?? "owner") !== "owner" && (
                        <p className="oc-badge-craft inline-flex max-w-full items-center gap-1 truncate rounded-full bg-info-soft px-2 py-0.5 text-micro font-medium text-info">
                          <Users size={11} aria-hidden="true" />
                          共享 · {roleLabel(site.accessRole ?? "editor")}
                          {site.ownerEmail ? ` · ${site.ownerEmail}` : ""}
                        </p>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div data-testid="sites-list-view" className="oc-surface-card overflow-hidden rounded-2xl">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-4 border-b border-border/70 bg-bg/60 px-4 py-2.5 text-caption font-medium text-faint sm:grid-cols-[minmax(0,1fr)_140px_auto]">
                  <span>网站</span>
                  <span className="hidden sm:inline">共享对象</span>
                  <span className="text-right">操作</span>
                </div>
                <div className="divide-y divide-border/60">
                  {filtered.map((site) => {
                    const isDisabled = site.visibility === "disabled";
                    const isCopied = copiedSiteId === site.id;
                    return (
                      <div
                        key={site.id}
                        data-testid="site-list-row"
                        className="flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-hover/40 sm:grid sm:grid-cols-[minmax(0,1fr)_140px_auto] sm:items-center sm:gap-4"
                      >
                        <button
                          type="button"
                          onClick={() => onSelectSlug(site.slug)}
                          className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <div className="w-20 shrink-0 sm:w-24">
                            <SitePreviewThumb site={site} baseDomain={baseDomain} compact />
                          </div>
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="truncate text-section font-semibold text-fg">{site.title}</p>
                              {(site.accessRole ?? "owner") !== "owner" && (
                                <span className="oc-badge-craft inline-flex items-center gap-1 rounded-full bg-info-soft px-2 py-0.5 text-micro font-medium text-info">
                                  <Users size={11} aria-hidden="true" />
                                  共享 · {roleLabel(site.accessRole ?? "editor")}
                                </span>
                              )}
                              {site.customDomain && (
                                <span className="oc-badge-craft hidden truncate rounded-full bg-hover px-2 py-0.5 font-mono text-micro text-muted sm:inline">
                                  {site.customDomain}
                                </span>
                              )}
                            </div>
                            <p className="text-caption text-muted">
                              {formatMonthDay(site.updatedAt)} ·{" "}
                              <span className="font-mono">{site.slug}</span>
                              {(site.accessRole ?? "owner") !== "owner" && site.ownerEmail && (
                                <span> · 来自 {site.ownerEmail}</span>
                              )}
                            </p>
                          </div>
                        </button>

                        <div className="flex flex-wrap items-center gap-1.5 text-meta text-muted sm:flex-col sm:items-start sm:gap-1">
                          <span className="oc-badge-craft inline-flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted">
                            <VisibilityIcon visibility={site.visibility} />
                            <span>{sharingLabel(site.visibility)}</span>
                          </span>
                          {(site.accessRole ?? "owner") === "owner" &&
                            (site.collaboratorCount ?? 0) > 0 && (
                              <span className="inline-flex items-center gap-1 pl-1 text-caption tabular-nums text-faint">
                                <Users size={12} aria-hidden="true" />
                                协作 {site.collaboratorCount} 人
                              </span>
                            )}
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                          {!isDisabled && (
                            <button
                              type="button"
                              onClick={() => handleVisitSite(site)}
                              className="inline-flex h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                            >
                              <ExternalLink size={12} aria-hidden="true" />
                              访问网站
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCopySiteUrl(site)}
                            className="inline-flex h-8 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-caption font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                          >
                            {isCopied ? (
                              <Check size={12} className="text-success" aria-hidden="true" />
                            ) : (
                              <Copy size={12} aria-hidden="true" />
                            )}
                            {isCopied ? "已复制" : "复制链接"}
                          </button>
                          <button
                            type="button"
                            onClick={() => onSelectSlug(site.slug)}
                            className="inline-flex h-8 items-center gap-1 rounded-xl bg-primary px-2.5 text-caption font-medium text-primary-fg transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                          >
                            <Settings2 size={12} aria-hidden="true" />
                            管理详情
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* 「场景模板灵感」6 张卡片网格 */}
          <section aria-label="场景模板灵感" className="flex flex-col gap-3.5 pt-2">
            <div>
              <h2 className="text-title font-semibold text-fg">场景模板灵感</h2>
              <p className="text-caption text-muted">
                选择任一高质量建站模板，一键带着完整架构提示词发起构建任务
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
                      立即使用此模板构建
                      <ArrowUpRight size={12} aria-hidden="true" />
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </section>
        </div>
      )}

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
    </div>
  );
}
