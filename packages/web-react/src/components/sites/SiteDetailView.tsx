import {
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Lock,
  MessageSquare,
  MousePointerClick,
  PauseCircle,
  Users,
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
  Skeleton,
  StatusPill,
  type TabItem,
  Tabs,
  TimeAgo,
  WorkspacePageShell,
  useToast,
} from "../ui";
import { SiteAdvancedTab } from "./SiteAdvancedTab";
import { SiteAnalyticsTab } from "./SiteAnalyticsTab";
import { SiteLiveEditModal } from "./SiteLiveEditModal";
import { SitePreviewThumb } from "./SitePreviewThumb";
import { SiteSettingsTab, sharingLabel } from "./SiteSettingsTab";
import { SiteShareTab, roleLabel } from "./SiteShareTab";

export type SiteDetailTab = "settings" | "analytics" | "share" | "advanced";

const DETAIL_TABS: TabItem[] = [
  { value: "settings", label: "设置" },
  { value: "analytics", label: "访问数据" },
  { value: "share", label: "协作" },
  { value: "advanced", label: "高级" },
];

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
  onSiteUpdated: (site: SiteItem) => void;
  onSiteRenamed: (oldSlug: string, updated: SiteItem) => void;
  onEnvVarsChange: (envVars: SiteEnvVarItem[]) => void;
  onSiteDeleted: (slug: string) => void;
  onCollaboratorCountChange: (count: number) => void;
  onLeftSite: (slug: string) => void;
};

function SiteDetailActivePanel({
  tab,
  auth,
  site,
  baseDomain,
  envVars,
  mutationsDisabled,
  canEdit,
  onSiteUpdated,
  onSiteRenamed,
  onEnvVarsChange,
  onSiteDeleted,
  onCollaboratorCountChange,
  onLeftSite,
}: SiteDetailActivePanelProps) {
  if (tab === "settings") {
    return (
      <SiteSettingsTab
        auth={auth}
        site={site}
        baseDomain={baseDomain}
        readOnly={mutationsDisabled}
        onSiteUpdated={onSiteUpdated}
        onSiteRenamed={onSiteRenamed}
        onSiteDeleted={onSiteDeleted}
      />
    );
  }
  if (tab === "analytics") {
    return <SiteAnalyticsTab auth={auth} slug={site.slug} />;
  }
  if (tab === "share") {
    return (
      <SiteShareTab
        auth={auth}
        site={site}
        readOnly={mutationsDisabled}
        onCollaboratorCountChange={onCollaboratorCountChange}
        onLeftSite={onLeftSite}
      />
    );
  }
  return (
    <SiteAdvancedTab
      auth={auth}
      site={site}
      baseDomain={baseDomain}
      envVars={envVars}
      readOnly={mutationsDisabled}
      canEdit={canEdit}
      onSiteUpdated={onSiteUpdated}
      onEnvVarsChange={onEnvVarsChange}
    />
  );
}

type SiteDetailViewProps = {
  auth: AuthSession;
  slug: string;
  initialSite: SiteItem | null;
  baseDomain: string;
  onBack: () => void;
  onEditSite: (site: UserSiteItem) => void;
  onApplyLiveEdit?: (site: UserSiteItem, prompt: string) => void;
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

  const [tab, setTab] = useState<SiteDetailTab>("settings");
  const [site, setSite] = useState<SiteItem | null>(initialSite);
  const [envVars, setEnvVars] = useState<SiteEnvVarItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [liveEditOpen, setLiveEditOpen] = useState(false);
  const [thumbVersion, setThumbVersion] = useState(0);
  const [refreshingThumb, setRefreshingThumb] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset per-site transient state when slug changes
  useEffect(() => {
    setThumbVersion(0);
    setRefreshingThumb(false);
    setCopiedUrl(false);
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

  async function handleRefreshThumbnail() {
    if (!site || refreshingThumb || mutationsDisabled || !canEdit || site.visibility === "disabled") {
      return;
    }
    const targetSlug = site.slug;
    setRefreshingThumb(true);
    try {
      const res = await sitesApi.refreshSiteThumbnail(auth, targetSlug);
      if (!mountedRef.current) return;
      setThumbVersion((v) => v + 1);
      setSite((cur) =>
        cur && cur.slug === targetSlug
          ? { ...cur, hasThumbnail: true, thumbnailUpdatedAt: res.capturedAt }
          : cur,
      );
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

  return (
    <WorkspacePageShell
      data-testid="site-detail-workspace"
      maxWidth="reading"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      headerLeft={
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="shrink-0 gap-1.5 px-2 text-muted hover:text-fg"
          >
            <ArrowLeft size={15} aria-hidden="true" />
            网站
          </Button>
          {site && (
            <>
              <span aria-hidden="true" className="text-border-strong">
                /
              </span>
              <h1 className="truncate text-title font-semibold tracking-tight text-fg">
                {site.title}
              </h1>
              <span className="hidden shrink-0 items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted sm:inline-flex">
                <StatusPill tone={visibilityTone} variant="dot" decorative />
                <span>{sharingLabel(site.visibility)}</span>
              </span>
            </>
          )}
        </div>
      }
      headerRight={
        site ? (
          <>
            <a
              href={visitHref}
              target="_blank"
              rel="noopener noreferrer"
              title={site.visibility === "disabled" ? "网站当前已暂停访问" : undefined}
              className={cn(
                "oc-btn-secondary-craft oc-btn-tactile inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-surface px-3 text-body font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                site.visibility === "disabled" && "opacity-60",
              )}
            >
              <ExternalLink size={14} aria-hidden="true" />
              打开网站
            </a>
            {canEdit && (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!detailReady}
                  onClick={() => setLiveEditOpen(true)}
                  className="shrink-0"
                >
                  <MousePointerClick size={14} aria-hidden="true" />
                  点选修改
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onEditSite(site)}
                  className="shrink-0"
                >
                  <MessageSquare size={14} aria-hidden="true" />
                  对话修改
                </Button>
              </>
            )}
          </>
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
          <Skeleton className="h-28 w-full rounded-xl" />
          <Skeleton className="h-64 w-full rounded-xl" />
        </div>
      ) : site ? (
        <>
          <div className="oc-surface-card flex flex-col gap-4 rounded-2xl p-5 sm:flex-row sm:items-center sm:gap-5">
            <div className="w-36 shrink-0 sm:w-44">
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

            <div className="min-w-0 flex-1 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <p className="truncate text-lg font-semibold tracking-tight text-fg sm:text-xl">
                  {site.title}
                </p>
                {accessRole !== "owner" && (
                  <Badge tone="info" size="sm">
                    <Users size={12} aria-hidden="true" />
                    共享 · {roleLabel(accessRole)}
                  </Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={visitHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="oc-surface-recessed inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 font-mono text-meta text-fg transition-colors hover:border-border-strong hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  onClick={() => void handleCopySiteUrl()}
                >
                  {copiedUrl ? (
                    <Check size={13} className="text-success" aria-hidden="true" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )}
                  {copiedUrl ? "已复制" : "复制链接"}
                </Button>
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
            </div>
          </div>

          <Tabs
            variant="underline"
            size="md"
            idBase="site-detail"
            aria-label="网站详情标签页"
            value={tab}
            onValueChange={(next) => setTab(next as SiteDetailTab)}
            items={DETAIL_TABS}
          />

          <div
            role="tabpanel"
            id={`site-detail-panel-${tab}`}
            aria-labelledby={`site-detail-tab-${tab}`}
          >
            <SiteDetailActivePanel
              tab={tab}
              auth={auth}
              site={site}
              baseDomain={baseDomain}
              envVars={envVars}
              mutationsDisabled={mutationsDisabled}
              canEdit={canEdit}
              onSiteUpdated={(updated) => {
                if (updated.slug !== slug) return;
                setSite(updated);
                onSiteUpdated(updated);
              }}
              onSiteRenamed={(oldSlug, updated) => {
                if (oldSlug !== slug) return;
                setSite(updated);
                onSiteRenamed(oldSlug, updated);
              }}
              onEnvVarsChange={setEnvVars}
              onSiteDeleted={onSiteDeleted}
              onCollaboratorCountChange={(count) => {
                if (!site || site.collaboratorCount === count) return;
                const next = { ...site, collaboratorCount: count };
                setSite(next);
                onSiteUpdated(next);
              }}
              onLeftSite={(leftSlug) => {
                onLeftSite?.(leftSlug);
              }}
            />
          </div>

          {liveEditOpen && canEdit && (
            <SiteLiveEditModal
              open
              site={site}
              auth={auth}
              onClose={() => setLiveEditOpen(false)}
              onApplyPrompt={(prompt) => {
                setLiveEditOpen(false);
                if (onApplyLiveEdit) {
                  onApplyLiveEdit(site, prompt);
                } else {
                  onEditSite(site);
                }
              }}
            />
          )}
        </>
      ) : null}
    </WorkspacePageShell>
  );
}
