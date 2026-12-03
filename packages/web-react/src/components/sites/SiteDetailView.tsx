import {
  ArrowLeft,
  ExternalLink,
  Globe,
  Lock,
  Monitor,
  PauseCircle,
  Pencil,
  RefreshCw,
  Users,
} from "lucide-react";
import { useEffect, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { type SiteEnvVarItem, type SiteItem, sitesApi } from "../../lib/sitesApi";
import type { AuthSession, UserSiteItem } from "../../lib/types";
import { Alert, Button, Skeleton, type TabItem, Tabs, WorkspacePageShell, useToast } from "../ui";
import { SiteAnalyticsTab } from "./SiteAnalyticsTab";
import { SiteCronTab } from "./SiteCronTab";
import { SiteDatabaseTab } from "./SiteDatabaseTab";
import { SiteLiveEditModal } from "./SiteLiveEditModal";
import { SiteLogsTab } from "./SiteLogsTab";
import { SitePreviewThumb } from "./SitePreviewThumb";
import { SiteSettingsTab } from "./SiteSettingsTab";
import { SiteShareTab, roleLabel } from "./SiteShareTab";

export type SiteDetailTab =
  | "settings"
  | "share"
  | "analytics"
  | "database"
  | "logs"
  | "cron";

const DETAIL_TABS: TabItem[] = [
  { value: "settings", label: "设置" },
  { value: "share", label: "共享" },
  { value: "analytics", label: "分析" },
  { value: "database", label: "数据库" },
  { value: "logs", label: "运行日志" },
  { value: "cron", label: "定时任务" },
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
        envVars={envVars}
        readOnly={mutationsDisabled}
        onSiteUpdated={onSiteUpdated}
        onSiteRenamed={onSiteRenamed}
        onEnvVarsChange={onEnvVarsChange}
        onSiteDeleted={onSiteDeleted}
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
      />
    );
  }
  if (tab === "analytics") return <SiteAnalyticsTab auth={auth} slug={site.slug} />;
  if (tab === "database") return <SiteDatabaseTab auth={auth} slug={site.slug} />;
  if (tab === "logs") return <SiteLogsTab auth={auth} slug={site.slug} />;
  return <SiteCronTab auth={auth} slug={site.slug} readOnly={mutationsDisabled || !canEdit} />;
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
  const [tab, setTab] = useState<SiteDetailTab>("settings");
  const [site, setSite] = useState<SiteItem | null>(initialSite);
  const [envVars, setEnvVars] = useState<SiteEnvVarItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [liveEditOpen, setLiveEditOpen] = useState(false);
  const [thumbVersion, setThumbVersion] = useState(0);
  const [refreshingThumb, setRefreshingThumb] = useState(false);

  useEffect(() => {
    setThumbVersion(0);
    setRefreshingThumb(false);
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
        setErr(apiErrorMessage(e, "加载站点详情失败"));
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
    setRefreshingThumb(true);
    try {
      const res = await sitesApi.refreshSiteThumbnail(auth, site.slug);
      setThumbVersion((v) => v + 1);
      setSite((cur) =>
        cur && cur.slug === site.slug
          ? { ...cur, hasThumbnail: true, thumbnailUpdatedAt: res.capturedAt }
          : cur,
      );
      toast("网站封面已刷新", "success");
    } catch (e) {
      toast(apiErrorMessage(e, "刷新网站封面失败"), "error");
    } finally {
      setRefreshingThumb(false);
    }
  }

  const visibilityStatus =
    site?.visibility === "public"
      ? { label: "公开", icon: <Globe size={12} className="shrink-0 text-success" aria-hidden="true" /> }
      : site?.visibility === "password"
        ? { label: "口令保护", icon: <Lock size={12} className="shrink-0 text-warning" aria-hidden="true" /> }
        : site
          ? { label: "已下线", icon: <PauseCircle size={12} className="shrink-0 text-faint" aria-hidden="true" /> }
          : null;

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
            站点
          </Button>
          {site && (
            <>
              <span aria-hidden="true" className="text-border-strong">
                /
              </span>
              <h1 className="truncate text-title font-semibold tracking-tight text-fg">
                {site.title}
              </h1>
              {visibilityStatus && (
                <span className="hidden shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted sm:inline-flex">
                  {visibilityStatus.icon}
                  <span>{visibilityStatus.label}</span>
                </span>
              )}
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
              className="oc-btn-secondary-craft oc-btn-tactile inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-surface px-3 text-body font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <ExternalLink size={14} aria-hidden="true" />
              访问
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
                  <Monitor size={14} aria-hidden="true" />
                  实时编辑
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onEditSite(site)}
                  className="shrink-0"
                >
                  <Pencil size={14} aria-hidden="true" />
                  编辑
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
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-64 w-full rounded-xl" />
        </div>
      ) : site ? (
        <>
          <div className="oc-surface-card flex flex-col gap-4 rounded-2xl p-5 sm:flex-row sm:items-center sm:gap-5">
            <div className="flex w-32 shrink-0 flex-col gap-1.5 sm:w-40">
              <SitePreviewThumb
                site={site}
                baseDomain={baseDomain}
                auth={auth}
                thumbnailVersion={thumbVersion}
              />
              {canEdit && site.visibility !== "disabled" && (
                <button
                  type="button"
                  data-testid="refresh-site-thumbnail-btn"
                  disabled={mutationsDisabled || refreshingThumb}
                  onClick={() => void handleRefreshThumbnail()}
                  className="inline-flex h-7 items-center justify-center gap-1 rounded-lg border border-border/80 bg-surface px-2 text-micro font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                >
                  <RefreshCw
                    size={11}
                    aria-hidden="true"
                    className={refreshingThumb ? "animate-spin" : undefined}
                  />
                  {refreshingThumb ? "刷新封面中…" : "刷新封面"}
                </button>
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <p className="truncate text-lg font-semibold tracking-tight text-fg sm:text-xl">
                  {site.title}
                </p>
                {site.hasServerApi && (
                  <span className="oc-badge-craft rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent">
                    全栈 API
                  </span>
                )}
                {accessRole !== "owner" && (
                  <span className="oc-badge-craft inline-flex items-center gap-1 rounded-full bg-info-soft px-2.5 py-0.5 text-caption font-medium text-info">
                    <Users size={12} aria-hidden="true" />
                    共享 · {roleLabel(accessRole)}
                  </span>
                )}
              </div>
              <p className="flex flex-wrap items-center gap-2 text-body text-muted">
                <span className="oc-surface-recessed inline-flex max-w-full items-center gap-1.5 rounded-full px-3 py-1 font-mono text-meta text-fg">
                  {site.visibility === "public" ? (
                    <Globe size={13} className="shrink-0 text-success" aria-hidden="true" />
                  ) : site.visibility === "password" ? (
                    <Lock size={13} className="shrink-0 text-warning" aria-hidden="true" />
                  ) : (
                    <PauseCircle size={13} className="shrink-0 text-faint" aria-hidden="true" />
                  )}
                  <span className="truncate">{activeHost}</span>
                </span>
                {accessRole !== "owner" && site.ownerEmail && (
                  <span className="text-caption text-faint">· 所有者 {site.ownerEmail}</span>
                )}
              </p>
            </div>
          </div>

          <Tabs
            variant="underline"
            size="md"
            idBase="site-detail"
            aria-label="站点详情标签页"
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
