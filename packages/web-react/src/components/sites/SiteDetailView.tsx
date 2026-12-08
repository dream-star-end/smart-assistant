import {
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Lock,
  MessageSquare,
  MoreHorizontal,
  MousePointerClick,
  PauseCircle,
  RefreshCw,
  Users,
  Wrench,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteEnvVarItem, type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession, UserSiteItem } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Skeleton,
  StatusPill,
  type TabItem,
  Tabs,
  TimeAgo,
  WorkspacePageShell,
  useToast,
} from "../ui";
import type { SiteAdvancedSection } from "./SiteAdvancedTab";
import { SiteAnalyticsTab } from "./SiteAnalyticsTab";
import { SiteDatabaseTab } from "./SiteDatabaseTab";
import { SiteLiveEditModal } from "./SiteLiveEditModal";
import { SiteOverviewTab } from "./SiteOverviewTab";
import { SitePreviewThumb } from "./SitePreviewThumb";
import { SiteSettingsTab, sharingLabel } from "./SiteSettingsTab";
import { SiteShareTab, roleLabel } from "./SiteShareTab";

export type SiteDetailTab = "overview" | "data" | "analytics" | "share" | "settings";

function buildDetailTabs(showDataTab: boolean): TabItem[] {
  const tabs: TabItem[] = [{ value: "overview", label: "概览" }];
  if (showDataTab) {
    tabs.push({ value: "data", label: "数据" });
  }
  tabs.push(
    { value: "analytics", label: "访问数据" },
    { value: "share", label: "协作者" },
    { value: "settings", label: "设置" },
  );
  return tabs;
}

function resolveSiteHostDisplay(site: SiteItem | null, slug: string, baseDomain: string) {
  const verifiedCustomDomain =
    site?.customDomain && site.customDomainStatus === "verified" ? site.customDomain : null;
  const activeHost = site
    ? verifiedCustomDomain || `${site.slug}.${baseDomain}`
    : `${slug}.${baseDomain}`;
  const visitHref = verifiedCustomDomain
    ? `https://${verifiedCustomDomain}`
    : (site?.url ?? `https://${slug}.${baseDomain}`);
  return { activeHost, visitHref };
}

type SiteDetailActivePanelProps = {
  tab: SiteDetailTab;
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  envVars: SiteEnvVarItem[];
  mutationsDisabled: boolean;
  canEdit: boolean;
  developerDrawerOpen: boolean;
  developerInitialSection: SiteAdvancedSection;
  onDeveloperDrawerOpenChange: (open: boolean) => void;
  onSiteUpdated: (site: SiteItem) => void;
  onSiteRenamed: (oldSlug: string, updated: SiteItem) => void;
  onEnvVarsChange: (envVars: SiteEnvVarItem[]) => void;
  onSiteDeleted: (slug: string) => void;
  onCollaboratorCountChange: (count: number) => void;
  onLeftSite: (slug: string) => void;
  onAskAgent: (prompt: string) => void;
  onOpenLiveEdit: () => void;
  onNavigateTab: (tab: SiteDetailTab) => void;
  onHasDbTablesChange: (hasTables: boolean) => void;
};

function SiteDetailActivePanel({
  tab,
  auth,
  site,
  baseDomain,
  envVars,
  mutationsDisabled,
  canEdit,
  developerDrawerOpen,
  developerInitialSection,
  onDeveloperDrawerOpenChange,
  onSiteUpdated,
  onSiteRenamed,
  onEnvVarsChange,
  onSiteDeleted,
  onCollaboratorCountChange,
  onLeftSite,
  onAskAgent,
  onOpenLiveEdit,
  onNavigateTab,
  onHasDbTablesChange,
}: SiteDetailActivePanelProps) {
  if (tab === "overview") {
    return (
      <SiteOverviewTab
        auth={auth}
        site={site}
        baseDomain={baseDomain}
        canEdit={canEdit}
        readOnly={mutationsDisabled}
        onAskAgent={onAskAgent}
        onOpenLiveEdit={onOpenLiveEdit}
        onNavigateTab={(next) => onNavigateTab(next)}
        onSiteUpdated={onSiteUpdated}
        onHasDbTablesChange={onHasDbTablesChange}
      />
    );
  }
  if (tab === "data") {
    return (
      <SiteDatabaseTab
        key={site.slug}
        auth={auth}
        slug={site.slug}
        site={site}
        canEdit={canEdit}
        onAskAgent={onAskAgent}
      />
    );
  }
  if (tab === "analytics") {
    return (
      <SiteAnalyticsTab
        auth={auth}
        slug={site.slug}
        site={site}
        onAskAgent={onAskAgent}
      />
    );
  }
  if (tab === "share") {
    return (
      <SiteShareTab
        auth={auth}
        site={site}
        readOnly={mutationsDisabled}
        onCollaboratorCountChange={onCollaboratorCountChange}
        onLeftSite={onLeftSite}
        onOpenVisibilitySettings={() => onNavigateTab("settings")}
      />
    );
  }
  return (
    <SiteSettingsTab
      auth={auth}
      site={site}
      baseDomain={baseDomain}
      envVars={envVars}
      readOnly={mutationsDisabled}
      canEdit={canEdit}
      onSiteUpdated={onSiteUpdated}
      onSiteRenamed={onSiteRenamed}
      onEnvVarsChange={onEnvVarsChange}
      onSiteDeleted={onSiteDeleted}
      onAskAgent={onAskAgent}
      developerDrawerOpen={developerDrawerOpen}
      onDeveloperDrawerOpenChange={onDeveloperDrawerOpenChange}
      developerInitialSection={developerInitialSection}
    />
  );
}

export type SiteDetailViewProps = {
  auth: AuthSession;
  slug: string;
  initialSite: SiteItem | null;
  baseDomain: string;
  onBack: () => void;
  onEditSite: (site: UserSiteItem) => void;
  onApplyLiveEdit?: (site: UserSiteItem, prompt: string, opts?: { autoSend?: boolean }) => void;
  onSiteUpdated: (site: UserSiteItem) => void;
  onSiteRenamed: (oldSlug: string, updated: UserSiteItem) => void;
  onSiteDeleted: (slug: string) => void;
  onLeftSite?: (slug: string) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
};

export function SiteDetailView({
  auth,
  slug,
  initialSite,
  baseDomain,
  onBack,
  onEditSite,
  onApplyLiveEdit,
  onSiteUpdated,
  onSiteRenamed,
  onSiteDeleted,
  onLeftSite,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
}: SiteDetailViewProps) {
  const toast = useToast();
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [tab, setTab] = useState<SiteDetailTab>("overview");
  const [site, setSite] = useState<SiteItem | null>(initialSite);
  const [envVars, setEnvVars] = useState<SiteEnvVarItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [liveEditOpen, setLiveEditOpen] = useState(false);
  const [developerDrawerOpen, setDeveloperDrawerOpen] = useState(false);
  const [developerInitialSection, setDeveloperInitialSection] =
    useState<SiteAdvancedSection>("database");
  const [thumbVersion, setThumbVersion] = useState(0);
  const [refreshingThumb, setRefreshingThumb] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [hasDbTables, setHasDbTables] = useState(false);
  const siteRef = useRef<SiteItem | null>(site);
  siteRef.current = site;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset per-site transient state when slug changes
  useEffect(() => {
    setTab("overview");
    setDeveloperDrawerOpen(false);
    setDeveloperInitialSection("database");
    setThumbVersion(0);
    setRefreshingThumb(false);
    setCopiedUrl(false);
    setHasDbTables(false);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [slug]);

  useEffect(() => {
    setLiveEditOpen(false);
    if (initialSite && initialSite.slug === slug) {
      setSite((cur) => cur ?? initialSite);
    } else {
      setSite((cur) => (cur && cur.slug === slug ? cur : null));
    }
  }, [initialSite, slug]);

  useEffect(() => {
    let alive = true;
    const reqSlug = slug;
    setLoading(true);
    setErr(null);
    sitesApi
      .getSiteDetail(auth, reqSlug)
      .then((res) => {
        if (!alive || res.site.slug !== reqSlug) return;
        setSite(res.site);
        setEnvVars(res.envVars);
      })
      .catch((e) => {
        if (!alive) return;
        setErr(apiErrorMessage(e, "加载网站详情失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, slug]);

  const { activeHost, visitHref } = resolveSiteHostDisplay(site, slug, baseDomain);
  const detailReady = Boolean(site && site.slug === slug);
  const mutationsDisabled = !detailReady || loading;
  const accessRole = site?.accessRole ?? "owner";
  const canEdit = accessRole === "owner" || accessRole === "editor";

  const triggerAgentPrompt = (prompt: string, opts?: { autoSend?: boolean }) => {
    if (!site) return;
    if (onApplyLiveEdit) {
      if (opts !== undefined) {
        onApplyLiveEdit(site, prompt, opts);
      } else {
        onApplyLiveEdit(site, prompt);
      }
    } else {
      onEditSite(site);
    }
  };

  const openDeveloperDrawer = (section: SiteAdvancedSection = "database") => {
    setDeveloperInitialSection(section);
    setTab("settings");
    setDeveloperDrawerOpen(true);
  };

  async function handleRefreshThumbnail() {
    if (
      !site ||
      refreshingThumb ||
      mutationsDisabled ||
      !canEdit ||
      site.visibility === "disabled"
    ) {
      return;
    }
    const targetSlug = site.slug;
    const baseSite = site;
    setRefreshingThumb(true);
    try {
      const res = await sitesApi.refreshSiteThumbnail(auth, targetSlug);
      const nextCapturedAt = res.capturedAt || new Date().toISOString();
      const latestSite =
        siteRef.current && siteRef.current.slug === targetSlug ? siteRef.current : baseSite;
      const updatedSite: SiteItem = {
        ...latestSite,
        hasThumbnail: true,
        thumbnailUpdatedAt: nextCapturedAt,
      };
      onSiteUpdated(updatedSite);
      if (!mountedRef.current) return;
      setThumbVersion((v) => v + 1);
      setSite((cur) => (cur && cur.slug === targetSlug ? updatedSite : cur));
      toast("网站封面已刷新", "success");
    } catch (e) {
      if (!mountedRef.current) return;
      toast(apiErrorMessage(e, "刷新网站封面失败"), "error");
    } finally {
      if (mountedRef.current) setRefreshingThumb(false);
    }
  }

  async function handleCopySiteUrl() {
    try {
      await navigator.clipboard.writeText(visitHref);
      setCopiedUrl(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedUrl(false);
      }, 2000);
      toast("已复制网站链接", "success");
    } catch {
      toast("复制失败，请手动复制网址", "error");
    }
  }

  const visibilityTone =
    site?.visibility === "public"
      ? "done"
      : site?.visibility === "password"
        ? "attention"
        : "idle";
  const updatedTimestamp = site?.lastPublishedAt ?? site?.updatedAt ?? null;

  const showDataTab = Boolean(site?.hasServerApi || hasDbTables);
  const detailTabs = buildDetailTabs(showDataTab);
  const effectiveTab: SiteDetailTab = tab === "data" && !showDataTab ? "overview" : tab;

  return (
    <WorkspacePageShell
      data-testid="site-detail-workspace"
      maxWidth="reading"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      headerContentClassName="gap-x-1.5 sm:gap-x-3"
      headerLeft={
        <div
          data-testid="site-detail-header-left"
          className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2"
        >
          <Button
            variant="ghost"
            size="sm"
            onClick={onBack}
            aria-label="网站"
            className="shrink-0 gap-1.5 whitespace-nowrap px-1.5 text-muted hover:text-fg sm:px-2"
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span className="hidden sm:inline">网站</span>
          </Button>
          {site && (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
              <span aria-hidden="true" className="hidden shrink-0 text-border-strong sm:inline">
                /
              </span>
              <span
                data-testid="site-detail-header-title"
                className="min-w-0 truncate text-body font-semibold tracking-tight text-fg sm:text-title"
              >
                {site.title}
              </span>
              <span className="hidden shrink-0 items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted md:inline-flex">
                <StatusPill tone={visibilityTone} variant="dot" decorative />
                <span>{sharingLabel(site.visibility)}</span>
              </span>
            </div>
          )}
        </div>
      }
      headerRight={
        site ? (
          <div
            data-testid="site-detail-header-actions"
            className="flex shrink-0 items-center gap-1 sm:gap-2"
          >
            <a
              href={visitHref}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="打开网站"
              title={site.visibility === "disabled" ? "网站当前已暂停访问" : "打开网站"}
              className={cn(
                "oc-btn-secondary-craft oc-btn-tactile inline-flex size-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-surface text-body font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-auto sm:px-3 [@media(hover:none)]:size-10 sm:[@media(hover:none)]:h-10 sm:[@media(hover:none)]:w-auto",
                site.visibility === "disabled" && "opacity-60",
              )}
            >
              <ExternalLink size={14} aria-hidden="true" />
              <span className="hidden sm:inline">打开网站</span>
            </a>
            {canEdit && (
              <Button
                variant="primary"
                size="sm"
                disabled={!detailReady}
                onClick={() => setLiveEditOpen(true)}
                data-testid="site-detail-header-live-edit"
                className="hidden shrink-0 sm:inline-flex"
              >
                <MousePointerClick size={14} aria-hidden="true" />
                点选修改
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  variant="ghost"
                  size="sm"
                  shape="square"
                  aria-label="更多操作"
                  title="更多操作"
                  data-testid="site-detail-more-menu"
                  className="size-8 rounded-lg border border-border/80 bg-surface text-muted hover:border-border-strong hover:text-fg [@media(hover:none)]:size-10"
                >
                  <MoreHorizontal size={16} aria-hidden="true" />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                {canEdit && (
                  <DropdownMenuItem
                    disabled={!detailReady}
                    onSelect={() => setLiveEditOpen(true)}
                    className="sm:hidden"
                  >
                    <MousePointerClick size={15} aria-hidden="true" />
                    <span>点选修改</span>
                  </DropdownMenuItem>
                )}
                {canEdit && (
                  <DropdownMenuItem onSelect={() => onEditSite(site)}>
                    <MessageSquare size={15} aria-hidden="true" />
                    <span>对话修改</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => void handleCopySiteUrl()}>
                  <Copy size={15} aria-hidden="true" />
                  <span>复制链接</span>
                </DropdownMenuItem>
                {canEdit && site.visibility !== "disabled" && (
                  <DropdownMenuItem
                    disabled={refreshingThumb || mutationsDisabled}
                    onSelect={() => void handleRefreshThumbnail()}
                  >
                    <RefreshCw
                      size={15}
                      aria-hidden="true"
                      className={cn(refreshingThumb && "animate-spin")}
                    />
                    <span>刷新封面</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => openDeveloperDrawer("database")}>
                  <Wrench size={15} aria-hidden="true" />
                  <span>开发者与运维工具</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : undefined
      }
    >
      {err ? (
        <Alert tone="danger">
          <div className="flex items-center justify-between gap-3">
            <span>{err}</span>
            <Button size="sm" variant="secondary" onClick={onBack}>
              返回列表
            </Button>
          </div>
        </Alert>
      ) : !site && loading ? (
        <div className="space-y-4">
          <Skeleton className="h-36 w-full rounded-2xl" />
          <Skeleton className="h-64 w-full rounded-2xl" />
        </div>
      ) : site ? (
        <>
          <section
            data-testid="site-detail-hero"
            className="oc-surface-card flex flex-col gap-4 rounded-2xl p-4 sm:flex-row sm:items-center sm:gap-5 sm:p-5"
          >
            <div className="w-full shrink-0 sm:w-56 md:w-64">
              <SitePreviewThumb
                site={site}
                baseDomain={baseDomain}
                auth={auth}
                thumbnailVersion={thumbVersion}
                onRefresh={
                  canEdit && site.visibility !== "disabled" && !mutationsDisabled
                    ? () => void handleRefreshThumbnail()
                    : undefined
                }
                refreshing={refreshingThumb}
              />
            </div>

            <div className="min-w-0 flex-1 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="truncate text-lg font-semibold tracking-tight text-fg sm:text-xl">
                  {site.title}
                </h1>
                <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted">
                  <StatusPill tone={visibilityTone} variant="dot" decorative />
                  <span>{sharingLabel(site.visibility)}</span>
                </span>
                {accessRole !== "owner" && (
                  <Badge tone="info" size="sm">
                    <Users size={12} aria-hidden="true" />
                    共享 · {roleLabel(accessRole)}
                  </Badge>
                )}
              </div>

              {/* 一体化域名与复制条 */}
              <div className="oc-surface-recessed inline-flex max-w-full items-center overflow-hidden rounded-full border border-border/75">
                <a
                  href={visitHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-w-0 items-center gap-1.5 py-1.5 pl-3 pr-2 font-mono text-meta text-fg transition-colors hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-10"
                >
                  {site.visibility === "public" ? (
                    <Globe size={13} className="shrink-0 text-success" aria-hidden="true" />
                  ) : site.visibility === "password" ? (
                    <Lock size={13} className="shrink-0 text-warning" aria-hidden="true" />
                  ) : (
                    <PauseCircle size={13} className="shrink-0 text-faint" aria-hidden="true" />
                  )}
                  <span className="truncate">{activeHost}</span>
                </a>
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border/80" />
                <button
                  type="button"
                  onClick={() => void handleCopySiteUrl()}
                  aria-label={copiedUrl ? "已复制" : "复制链接"}
                  title={copiedUrl ? "已复制网站链接" : "复制网站链接"}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 py-1.5 pl-2 pr-3 text-caption font-medium transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-10",
                    copiedUrl ? "text-success" : "text-muted hover:text-fg",
                  )}
                >
                  {copiedUrl ? (
                    <>
                      <Check size={13} className="shrink-0" aria-hidden="true" />
                      <span>已复制</span>
                    </>
                  ) : (
                    <Copy size={13} className="shrink-0" aria-hidden="true" />
                  )}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-faint">
                {updatedTimestamp && (
                  <span>
                    最近更新 <TimeAgo value={updatedTimestamp} format="relative" />
                  </span>
                )}
                {accessRole !== "owner" && site.ownerEmail && (
                  <span>· 所有者 {site.ownerEmail}</span>
                )}
              </div>

              {canEdit && (
                <div className="grid grid-cols-2 gap-2.5 pt-0.5 sm:flex sm:flex-wrap sm:items-center sm:gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!detailReady}
                    onClick={() => setLiveEditOpen(true)}
                    data-testid="site-detail-hero-live-edit"
                    className="w-full sm:hidden"
                  >
                    <MousePointerClick size={14} aria-hidden="true" />
                    点选修改
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onEditSite(site)}
                    data-testid="site-detail-hero-chat-edit"
                    className="w-full sm:w-auto"
                  >
                    <MessageSquare size={14} aria-hidden="true" />
                    对话修改
                  </Button>
                </div>
              )}
            </div>
          </section>

          <Tabs
            variant="underline"
            size="md"
            idBase="site-detail"
            aria-label="网站详情标签页"
            value={effectiveTab}
            onValueChange={(next) => setTab(next as SiteDetailTab)}
            items={detailTabs}
          />

          <div
            role="tabpanel"
            id={`site-detail-panel-${effectiveTab}`}
            aria-labelledby={`site-detail-tab-${effectiveTab}`}
          >
            <SiteDetailActivePanel
              tab={effectiveTab}
              auth={auth}
              site={site}
              baseDomain={baseDomain}
              envVars={envVars}
              mutationsDisabled={mutationsDisabled}
              canEdit={canEdit}
              developerDrawerOpen={developerDrawerOpen}
              developerInitialSection={developerInitialSection}
              onDeveloperDrawerOpenChange={setDeveloperDrawerOpen}
              onSiteUpdated={(updated) => {
                if (updated.slug !== slug) return;
                if (mountedRef.current) {
                  setSite((prev) => {
                    if (prev && updated.edgeRevision !== prev.edgeRevision) {
                      setThumbVersion((v) => v + 1);
                    }
                    return updated;
                  });
                }
                onSiteUpdated(updated);
              }}
              onSiteRenamed={(oldSlug, updated) => {
                if (oldSlug !== slug) return;
                if (mountedRef.current) setSite(updated);
                onSiteRenamed(oldSlug, updated);
              }}
              onEnvVarsChange={(nextEnvVars) => {
                if (mountedRef.current) setEnvVars(nextEnvVars);
              }}
              onSiteDeleted={onSiteDeleted}
              onCollaboratorCountChange={(count) => {
                if (!site || site.collaboratorCount === count) return;
                const next = { ...site, collaboratorCount: count };
                if (mountedRef.current) setSite(next);
                onSiteUpdated(next);
              }}
              onLeftSite={(leftSlug) => {
                onLeftSite?.(leftSlug);
              }}
              onAskAgent={triggerAgentPrompt}
              onOpenLiveEdit={() => setLiveEditOpen(true)}
              onNavigateTab={(next) => setTab(next)}
              onHasDbTablesChange={(has) => {
                if (mountedRef.current) setHasDbTables(has);
              }}
            />
          </div>

          {liveEditOpen && canEdit && (
            <SiteLiveEditModal
              open
              site={site}
              auth={auth}
              onClose={() => setLiveEditOpen(false)}
              onApplyPrompt={(prompt, opts) => {
                setLiveEditOpen(false);
                triggerAgentPrompt(prompt, opts);
              }}
            />
          )}
        </>
      ) : null}
    </WorkspacePageShell>
  );
}
