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
import {
  SITE_TEMPLATES,
  type SiteTemplateItem,
  buildSiteTemplatePrompt,
} from "../../lib/siteTemplates";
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
import { SiteTemplateGallery } from "./SiteTemplateGallery";
import { SiteTemplatePreviewModal } from "./SiteTemplatePreviewModal";

export { SITE_TEMPLATES, type SiteTemplateItem };

type SiteFilter = "all" | "shared" | UserSiteVisibility;
type ViewMode = "list" | "grid";

/** 网站列表桌面 3 列对齐轨道：表头与每一行严格共享同一套固定列宽，避免 auto 列导致表头错位。 */
const SITES_LIST_DESKTOP_COLS = "xl:grid-cols-[minmax(0,1fr)_136px_268px]";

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
        <StatusPill tone="idle" size="md" decorative />
      </span>
    );
  }
  return (
    <span
      title="公开访问"
      aria-label="公开访问"
      className="inline-flex size-5 shrink-0 items-center justify-center"
    >
      <StatusPill tone="done" size="md" decorative />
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
          "group/composer flex w-full items-center gap-2 rounded-xl2 border border-border-strong/80 bg-surface shadow-soft transition-all duration-200 ease-standard hover:border-border-strong focus-within:border-fg/25 focus-within:shadow-pop",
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
  const [previewTemplate, setPreviewTemplate] = useState<SiteTemplateItem | null>(null);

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

                        {/* 触屏设备（hover:none）下常驻的网格卡片快捷操作栏，不遮挡封面图 */}
                        <div
                          data-testid="site-card-touch-actions"
                          className="hidden items-center gap-2 border-t border-border/50 pt-2 [@media(hover:none)]:flex"
                        >
                          {!isDisabled && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleVisitSite(site);
                              }}
                              className="inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border/80 bg-bg/60 px-2.5 text-caption font-medium text-fg transition-colors active:bg-hover"
                            >
                              <ExternalLink size={12} aria-hidden="true" />
                              <span>访问网站</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCopySiteUrl(site);
                            }}
                            className="inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border/80 bg-bg/60 px-2.5 text-caption font-medium text-fg transition-colors active:bg-hover"
                          >
                            {isCopied ? (
                              <Check size={12} className="text-success" aria-hidden="true" />
                            ) : (
                              <Copy size={12} aria-hidden="true" />
                            )}
                            <span>{isCopied ? "已复制" : "复制链接"}</span>
                          </button>
                        </div>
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
                  {filtered.map((site) => (
                    <SiteListRow
                      key={site.id}
                      site={site}
                      baseDomain={baseDomain}
                      auth={auth}
                      isCopied={copiedSiteId === site.id}
                      onSelectSlug={onSelectSlug}
                      onVisitSite={handleVisitSite}
                      onCopySiteUrl={handleCopySiteUrl}
                    />
                  ))}
                </div>
              </div>
            )}
          </section>
        ) : null}

        {!isWorkspaceDisabled && (
          <SiteTemplateGallery
            onPreviewTemplate={setPreviewTemplate}
            onUseTemplate={(tpl) => onCreateInChat(buildSiteTemplatePrompt(tpl))}
          />
        )}
      </WorkspacePageShell>
      {inviteModal}
      <SiteTemplatePreviewModal
        template={previewTemplate}
        onClose={() => setPreviewTemplate(null)}
        onCreateFromTemplate={onCreateInChat}
      />
    </>
  );
}

function SiteListRow({
  site,
  baseDomain,
  auth,
  isCopied,
  onSelectSlug,
  onVisitSite,
  onCopySiteUrl,
}: {
  site: UserSiteItem;
  baseDomain: string;
  auth: AuthSession;
  isCopied: boolean;
  onSelectSlug: (slug: string) => void;
  onVisitSite: (site: UserSiteItem) => void;
  onCopySiteUrl: (site: UserSiteItem) => Promise<void>;
}) {
  const isDisabled = site.visibility === "disabled";
  const isShared = (site.accessRole ?? "owner") !== "owner";
  const hostLabel = site.customDomain || `${site.slug}.${baseDomain}`;
  const updatedLabel = formatUpdatedLabel(site.updatedAt);

  return (
    <div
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
              <p className="min-w-0 truncate text-section font-semibold text-fg">{site.title}</p>
              {isShared && (
                <span className="oc-badge-craft inline-flex shrink-0 items-center gap-1 rounded-full bg-info-soft px-2 py-0.5 text-micro font-medium text-info">
                  <Users size={11} aria-hidden="true" />
                  共享 · {roleLabel(site.accessRole ?? "editor")}
                </span>
              )}
            </div>
            <p className="truncate text-caption text-muted">
              <span className="font-mono">{hostLabel}</span>
              {updatedLabel && <span className="text-faint"> · {updatedLabel}</span>}
              {isShared && site.ownerEmail && <span className="text-faint"> · 来自 {site.ownerEmail}</span>}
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

      <SiteListRowActions
        isDisabled={isDisabled}
        isCopied={isCopied}
        onVisit={() => onVisitSite(site)}
        onCopy={() => void onCopySiteUrl(site)}
        onManage={() => onSelectSlug(site.slug)}
      />
    </div>
  );
}

function SiteListRowActions({
  isDisabled,
  isCopied,
  onVisit,
  onCopy,
  onManage,
}: {
  isDisabled: boolean;
  isCopied: boolean;
  onVisit: () => void;
  onCopy: () => void;
  onManage: () => void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 border-t border-border/40 pt-2.5 xl:flex-nowrap xl:border-t-0 xl:pt-0">
      {!isDisabled && (
        <Button
          variant="secondary"
          size="sm"
          onClick={onVisit}
          className="gap-1 px-2.5 text-caption [@media(hover:none)]:min-h-10"
        >
          <ExternalLink size={12} aria-hidden="true" />
          访问网站
        </Button>
      )}
      <Button
        variant="secondary"
        size="sm"
        onClick={onCopy}
        className="gap-1 px-2.5 text-caption [@media(hover:none)]:min-h-10"
      >
        {isCopied ? <Check size={12} className="text-success" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
        {isCopied ? "已复制" : "复制链接"}
      </Button>
      <Button
        variant="primary"
        size="sm"
        onClick={onManage}
        className="gap-1 px-2.5 text-caption [@media(hover:none)]:min-h-10"
      >
        <Settings2 size={12} aria-hidden="true" />
        管理
      </Button>
    </div>
  );
}
