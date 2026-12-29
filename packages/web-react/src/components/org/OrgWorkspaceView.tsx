import {
  BarChart3,
  Building2,
  CreditCard,
  FileClock,
  LayoutDashboard,
  Lock,
  Network,
  Plus,
  Settings,
  Sparkles,
  UserPlus,
  Users,
  Wand2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useMdViewport } from "../../hooks/useMdViewport";
import { api } from "../../lib/api";
import { canManageOrgBilling } from "../../lib/orgBilling";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../../lib/productCapabilities";
import type {
  AuthSession,
  OrgRole,
  OrgSubscriptionInfo,
  OrgSummary,
  OrgTeam,
  User,
} from "../../lib/types";
import { cn, formatCredits } from "../../lib/utils";
import { Badge, Button, WorkspacePageShell } from "../ui";
import { AuditTab } from "./AuditTab";
import { InvoicesTab } from "./InvoicesTab";
import { MembersTab } from "./MembersTab";
import { OrgOnboardingView } from "./OrgOnboardingView";
import { OrgSubscribeDialog, type OrgSubMode } from "./OrgSubscribeDialog";
import { OrgTopupDialog } from "./OrgTopupDialog";
import {
  type OrgSection,
  getOrgAvatarColorMeta,
  isOrgAdminRole,
  normalizeOrgSectionForRole,
  orgErrText,
  orgInitials,
  orgRoleLabel,
  orgStatusMeta,
} from "./orgShared";
import { OverviewTab } from "./OverviewTab";
import { ReportsTab } from "./ReportsTab";
import { SettingsTab } from "./SettingsTab";
import { SkillsTab } from "./SkillsTab";
import { TeamsTab } from "./TeamsTab";

type NavSectionDef = {
  id: OrgSection;
  label: string;
  group: "workspace" | "governance";
  icon: ReactNode;
};

function buildVisibleSections(role: OrgRole): NavSectionDef[] {
  if (isOrgAdminRole(role)) {
    return [
      { id: "overview", label: "概览", group: "workspace", icon: <LayoutDashboard size={15} strokeWidth={1.75} /> },
      { id: "members", label: "成员与邀请", group: "workspace", icon: <Users size={15} strokeWidth={1.75} /> },
      { id: "teams", label: "部门与团队", group: "workspace", icon: <Network size={15} strokeWidth={1.75} /> },
      { id: "skills", label: "共享能力", group: "workspace", icon: <Wand2 size={15} strokeWidth={1.75} /> },
      { id: "reports", label: "用量洞察", group: "governance", icon: <BarChart3 size={15} strokeWidth={1.75} /> },
      { id: "invoices", label: "账单与发票", group: "governance", icon: <CreditCard size={15} strokeWidth={1.75} /> },
      { id: "audit", label: "审计日志", group: "governance", icon: <FileClock size={15} strokeWidth={1.75} /> },
      { id: "settings", label: "组织设置", group: "governance", icon: <Settings size={15} strokeWidth={1.75} /> },
    ];
  }
  return [
    { id: "overview", label: "概览", group: "workspace", icon: <LayoutDashboard size={15} strokeWidth={1.75} /> },
    { id: "teams", label: "团队与通讯录", group: "workspace", icon: <Network size={15} strokeWidth={1.75} /> },
    { id: "skills", label: "共享能力", group: "workspace", icon: <Wand2 size={15} strokeWidth={1.75} /> },
    { id: "settings", label: "我的配额与设置", group: "governance", icon: <Settings size={15} strokeWidth={1.75} /> },
  ];
}

function readUrlOrgInviteToken(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("orgInvite")?.trim() ?? "";
}

export interface OrgWorkspaceViewProps {
  auth: AuthSession | null;
  user: User | null;
  section: OrgSection;
  onSectionChange: (section: OrgSection) => void;
  onRefreshMe?: () => Promise<void> | void;
  onAskInChat?: (text: string) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  onRequireLogin?: () => void;
}

function OrgWorkspaceLoginPrompt({
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onRequireLogin,
}: Pick<
  OrgWorkspaceViewProps,
  "onOpenMobileNav" | "sidebarCollapsed" | "onExpandSidebar" | "sessionUnreadCount" | "onRequireLogin"
>) {
  return (
    <WorkspacePageShell
      title="组织与团队"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      data-testid="org-workspace-view"
      data-product-feature={PRODUCT_CAPABILITIES.organization.id}
    >
      <div className="py-12">
        <div className="oc-surface-card mx-auto flex max-w-md flex-col items-center gap-3 rounded-2xl px-6 py-9 text-center">
          <span className="oc-icon-badge size-11 rounded-xl" aria-hidden="true">
            <Lock size={18} strokeWidth={1.75} />
          </span>
          <h2 className="text-title font-semibold text-fg">登录后访问组织与团队工作台</h2>
          <p className="text-body text-muted">
            登录后可预览并接受组织邀请、查看你的团队共享配额，或创建全新的企业组织。
          </p>
          {onRequireLogin && (
            <Button variant="primary" size="md" onClick={onRequireLogin} className="mt-1">
              立即登录
            </Button>
          )}
        </div>
      </div>
    </WorkspacePageShell>
  );
}

/**
 * 一级独立组织工作台（`/org` & `/org/<section>`）：
 * - 基于 `WorkspacePageShell` 构建全屏 Clarvy Atelier 工作区（桌面侧边分区导览 + 移动端紧凑横向页签栏）；
 * - 按角色智能裁剪可见分区（`owner`/`admin` 8 大分区，`member` 4 大分区）；
 * - 无组织用户或携带 `?orgInvite=<token>` 访问时自动呈现 `OrgOnboardingView`。
 */
export function OrgWorkspaceView({
  auth,
  user,
  section,
  onSectionChange,
  onRefreshMe,
  onAskInChat,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onRequireLogin,
}: OrgWorkspaceViewProps) {
  const isDesktop = useMdViewport();
  const [urlInviteToken, setUrlInviteToken] = useState<string>(() => readUrlOrgInviteToken());

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-sync URL invite token across route/org transitions
  useEffect(() => {
    const syncInvite = () => setUrlInviteToken(readUrlOrgInviteToken());
    syncInvite();
    window.addEventListener("popstate", syncInvite);
    return () => window.removeEventListener("popstate", syncInvite);
  }, [section, user?.org?.id]);

  const hasOrg = Boolean(user?.org);
  const showOnboarding = Boolean(auth) && (!hasOrg || Boolean(urlInviteToken));

  const [orgSummary, setOrgSummary] = useState<OrgSummary | null>(null);
  const [orgLoading, setOrgLoading] = useState(false);
  const [orgErr, setOrgErr] = useState<string | null>(null);
  const [orgReload, setOrgReload] = useState(0);

  const [subInfo, setSubInfo] = useState<OrgSubscriptionInfo | null>(null);
  const [subLoading, setSubLoading] = useState(false);
  const [subErr, setSubErr] = useState<string | null>(null);
  const [subReload, setSubReload] = useState(0);

  const [teams, setTeams] = useState<OrgTeam[]>([]);
  const [teamsReload, setTeamsReload] = useState(0);

  const [payDialog, setPayDialog] = useState<OrgSubMode | null>(null);
  const [topupOpen, setTopupOpen] = useState(false);

  const callerRole: OrgRole = orgSummary?.role ?? user?.org?.role ?? "member";
  const effectiveDelegate =
    orgSummary?.billing_delegate ??
    orgSummary?.my_membership?.billing_delegate ??
    user?.org?.billing_delegate;
  const canManageBilling = canManageOrgBilling(callerRole, effectiveDelegate);
  const isAdmin = isOrgAdminRole(callerRole);

  const visibleSections = useMemo(() => buildVisibleSections(callerRole), [callerRole]);
  const effectiveSection = normalizeOrgSectionForRole(section, callerRole, hasOrg);

  useEffect(() => {
    if (hasOrg && !showOnboarding && effectiveSection !== section) {
      onSectionChange(effectiveSection);
    }
  }, [effectiveSection, hasOrg, onSectionChange, section, showOnboarding]);

  // 顶层拉取 OrgSummary（单一权威源，供顶栏徽标、概览、成员、账单、设置共享）
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload counter and active org identity trigger refetch
  useEffect(() => {
    if (!auth || !hasOrg || showOnboarding) {
      setOrgSummary(null);
      setOrgErr(null);
      setOrgLoading(false);
      return;
    }
    let alive = true;
    setOrgLoading(true);
    setOrgErr(null);
    api
      .getOrg(auth)
      .then((res) => {
        if (alive) setOrgSummary(res);
      })
      .catch((e) => {
        if (alive) setOrgErr(orgErrText(e, "加载组织信息失败"));
      })
      .finally(() => {
        if (alive) setOrgLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, hasOrg, showOnboarding, orgReload, user?.org?.id]);

  // 顶层拉取订阅信息
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload counter and active org identity trigger refetch
  useEffect(() => {
    if (!auth || !hasOrg || showOnboarding) {
      setSubInfo(null);
      setSubErr(null);
      setSubLoading(false);
      return;
    }
    let alive = true;
    setSubLoading(true);
    setSubErr(null);
    api
      .getOrgSubscription(auth)
      .then((info) => {
        if (alive) setSubInfo(info);
      })
      .catch((e) => {
        if (alive) setSubErr(orgErrText(e, "加载订阅信息失败"));
      })
      .finally(() => {
        if (alive) setSubLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, hasOrg, showOnboarding, subReload, user?.org?.id]);

  // 顶层拉取团队列表（供 MembersTab 团队筛选/入组选择与概览速览共享；失败静默回退空数组）
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload counter and active org identity trigger refetch
  useEffect(() => {
    if (!auth || !hasOrg || showOnboarding) {
      setTeams([]);
      return;
    }
    let alive = true;
    api
      .listOrgTeams(auth)
      .then((list) => {
        if (alive) setTeams(list);
      })
      .catch(() => {
        if (alive) setTeams([]);
      });
    return () => {
      alive = false;
    };
  }, [auth, hasOrg, showOnboarding, teamsReload, user?.org?.id]);

  const reloadOrg = useCallback(() => setOrgReload((n) => n + 1), []);
  const reloadSub = useCallback(() => setSubReload((n) => n + 1), []);
  const reloadTeams = useCallback(() => setTeamsReload((n) => n + 1), []);

  const handleRefreshAll = useCallback(() => {
    void onRefreshMe?.();
    reloadOrg();
    reloadSub();
    reloadTeams();
  }, [onRefreshMe, reloadOrg, reloadSub, reloadTeams]);

  const handleTeamsChanged = useCallback(() => {
    reloadTeams();
    reloadOrg();
  }, [reloadOrg, reloadTeams]);

  const effectiveOrgName = orgSummary?.name ?? user?.org?.name ?? "组织与团队";
  const effectiveStatus = orgSummary?.status ?? user?.org?.status ?? "active";
  const suspended = effectiveStatus === "suspended";
  const statusBadge = orgStatusMeta(effectiveStatus);
  const avatarColorMeta = getOrgAvatarColorMeta(orgSummary?.avatar_color);

  const handleAskAiUsage = useCallback(() => {
    if (!onAskInChat) return;
    const creditsText = orgSummary ? `${formatCredits(orgSummary.credits)} 积分` : "待查询";
    const seatText = orgSummary
      ? `${orgSummary.member_count}/${subInfo?.subscription?.seats ?? orgSummary.max_members} 席`
      : "";
    onAskInChat(
      `请帮我分析组织「${effectiveOrgName}」当前的积分使用效率与成本优化建议（当前组织钱包余额：${creditsText}${seatText ? `，席位占用：${seatText}` : ""}），并给出成员预算护栏与团队配额分配建议。`,
    );
  }, [effectiveOrgName, onAskInChat, orgSummary, subInfo?.subscription?.seats]);

  if (!auth) {
    return (
      <OrgWorkspaceLoginPrompt
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        onRequireLogin={onRequireLogin}
      />
    );
  }

  if (showOnboarding) {
    return (
      <WorkspacePageShell
        title={
          <span className="flex min-w-0 items-center gap-2.5">
            <span
              className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg"
              aria-hidden="true"
            >
              <Building2 size={15} strokeWidth={1.75} />
            </span>
            <span className="truncate text-title font-semibold tracking-tight text-fg">
              组织与团队
            </span>
          </span>
        }
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        data-testid="org-workspace-view"
        data-product-feature={PRODUCT_CAPABILITIES.organization.id}
      >
        <OrgOnboardingView
          auth={auth}
          user={user}
          initialInviteToken={urlInviteToken}
          onRefreshMe={onRefreshMe}
          onClearInviteToken={() => setUrlInviteToken("")}
          onGoToCurrentOrgSettings={() => {
            setUrlInviteToken("");
            onSectionChange("settings");
          }}
        />
      </WorkspacePageShell>
    );
  }

  const workspaceGroup = visibleSections.filter((s) => s.group === "workspace");
  const governanceGroup = visibleSections.filter((s) => s.group === "governance");

  const headerTitle = (
    <div className="flex min-w-0 items-center gap-2.5">
      <span
        className="flex size-7 shrink-0 items-center justify-center rounded-lg text-meta font-semibold"
        style={avatarColorMeta.badgeStyle}
        data-testid="org-workspace-avatar"
        aria-hidden="true"
      >
        {orgInitials(effectiveOrgName)}
      </span>
      <h1 className="min-w-0 truncate text-title font-semibold tracking-tight text-fg">
        {effectiveOrgName}
      </h1>
      <Badge tone={statusBadge.tone} size="sm" className="hidden sm:inline-flex">
        {statusBadge.label}
      </Badge>
      <Badge tone="neutral" size="sm" className="shrink-0">
        {orgRoleLabel(callerRole)}
      </Badge>
      {canManageBilling && callerRole !== "owner" && (
        <Badge tone="accent" size="sm" className="hidden lg:inline-flex">
          财务委派
        </Badge>
      )}
    </div>
  );

  const headerActions = (
    <div className="flex items-center gap-1.5 sm:gap-2">
      {canManageBilling && (
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={suspended}
          onClick={() => setTopupOpen(true)}
          aria-label="组织充值"
          className="gap-1 [@media(hover:none)]:min-h-11"
        >
          <Plus size={14} strokeWidth={1.85} />
          <span className="sm:hidden">充值</span>
          <span className="hidden sm:inline">组织充值</span>
        </Button>
      )}
      {isAdmin && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={suspended}
          onClick={() => onSectionChange("members")}
          aria-label="邀请成员"
          className="gap-1 [@media(hover:none)]:min-h-11"
        >
          <UserPlus size={14} strokeWidth={1.75} />
          <span className="hidden sm:inline">邀请成员</span>
        </Button>
      )}
      {onAskInChat && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={handleAskAiUsage}
          aria-label="让 AI 分析用量"
          className="gap-1 [@media(hover:none)]:min-h-11"
        >
          <Sparkles size={14} strokeWidth={1.75} />
          <span className="hidden lg:inline">让 AI 分析用量</span>
        </Button>
      )}
    </div>
  );

  const mobileTabBar = !isDesktop ? (
    <div className="border-b border-border bg-bg/85 px-3 md:hidden">
      <div
        role="tablist"
        aria-label="组织分区"
        className="no-scrollbar flex items-center gap-1 overflow-x-auto py-1.5"
      >
        {visibleSections.map((item) => {
          const active = item.id === effectiveSection;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`org-ws-tab-${item.id}`}
              aria-selected={active}
              aria-controls={active ? `org-ws-panel-${item.id}` : undefined}
              onClick={() => onSectionChange(item.id)}
              className={cn(
                "oc-btn-tactile inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-meta font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-sidebar-active text-fg shadow-xs"
                  : "text-muted hover:bg-hover hover:text-fg",
              )}
            >
              <span aria-hidden="true" className="shrink-0">
                {item.icon}
              </span>
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  ) : undefined;

  return (
    <WorkspacePageShell
      title={headerTitle}
      headerRight={headerActions}
      subHeader={mobileTabBar}
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      maxWidth="full"
      scrollable={false}
      data-testid="org-workspace-view"
      data-product-feature={PRODUCT_CAPABILITIES.organization.id}
    >
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {/* 桌面端左侧导览栏 */}
        {isDesktop && (
          <aside
            aria-label="组织工作台导览"
            className="hidden w-[216px] shrink-0 flex-col border-r border-border/80 bg-bg/60 px-2.5 py-4 md:flex"
          >
            <div
              role="tablist"
              aria-label="组织分区"
              aria-orientation="vertical"
              className="flex flex-col gap-4"
            >
              <div className="flex flex-col gap-0.5">
                <div className="px-2.5 pb-1 text-caption font-medium tracking-wide text-faint">
                  协作与能力
                </div>
                {workspaceGroup.map((item) => {
                  const active = item.id === effectiveSection;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      id={`org-ws-tab-${item.id}`}
                      aria-selected={active}
                      aria-controls={active ? `org-ws-panel-${item.id}` : undefined}
                      onClick={() => onSectionChange(item.id)}
                      className={cn(
                        "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "bg-sidebar-active font-medium text-fg"
                          : "text-muted hover:bg-hover hover:text-fg",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn("shrink-0", active ? "text-fg" : "text-muted")}
                      >
                        {item.icon}
                      </span>
                      <span className="min-w-0 truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>

              {governanceGroup.length > 0 && (
                <div className="flex flex-col gap-0.5">
                  <div className="px-2.5 pb-1 text-caption font-medium tracking-wide text-faint">
                    {isAdmin ? "运营与治理" : "个人与设置"}
                  </div>
                  {governanceGroup.map((item) => {
                    const active = item.id === effectiveSection;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        id={`org-ws-tab-${item.id}`}
                        aria-selected={active}
                        aria-controls={active ? `org-ws-panel-${item.id}` : undefined}
                        onClick={() => onSectionChange(item.id)}
                        className={cn(
                          "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-body outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                          active
                            ? "bg-sidebar-active font-medium text-fg"
                            : "text-muted hover:bg-hover hover:text-fg",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn("shrink-0", active ? "text-fg" : "text-muted")}
                        >
                          {item.icon}
                        </span>
                        <span className="min-w-0 truncate">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {orgSummary?.slug && (
              <div className="mt-auto border-t border-border/70 px-2.5 pt-3 text-caption text-faint">
                <div className="truncate font-mono">@{orgSummary.slug}</div>
                <div className="mt-0.5 truncate tabular-nums">
                  {orgSummary.member_count} 位成员 · {orgSummary.team_count ?? teams.length} 个团队
                </div>
              </div>
            )}
          </aside>
        )}

        {/* 右侧主画布 */}
        <div
          role="tabpanel"
          id={`org-ws-panel-${effectiveSection}`}
          aria-labelledby={`org-ws-tab-${effectiveSection}`}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
        >
          <div className="mx-auto w-full max-w-[1060px] min-w-0 px-4 py-5 sm:px-6 sm:py-6">
            {effectiveSection === "overview" && (
              <OverviewTab
                auth={auth}
                orgData={orgSummary}
                orgLoading={orgLoading}
                orgErr={orgErr}
                onRetryOrg={reloadOrg}
                onRefreshMe={handleRefreshAll}
                reloadKey={orgReload}
                subInfo={subInfo}
                subLoading={subLoading}
                subErr={subErr}
                onRetrySub={reloadSub}
                canManageBilling={canManageBilling}
                onOpenTopup={() => setTopupOpen(true)}
                onSubscribe={() => setPayDialog("subscribe")}
                onAddSeats={() => setPayDialog("seats")}
                onNavigateSection={onSectionChange}
                teamsCount={orgSummary?.team_count ?? teams.length}
                personalCredits={user?.credits ?? null}
              />
            )}

            {effectiveSection === "members" && isAdmin && (
              <MembersTab
                auth={auth}
                callerRole={callerRole}
                org={orgSummary}
                teams={teams}
                onRefreshMe={handleRefreshAll}
                onTeamsChanged={handleTeamsChanged}
                subscription={subInfo?.subscription ?? null}
                canManageBilling={canManageBilling}
                onAddSeats={() => setPayDialog("seats")}
              />
            )}

            {effectiveSection === "teams" && (
              <TeamsTab
                auth={auth}
                callerRole={callerRole}
                currentUserId={user?.id}
                org={orgSummary}
                onTeamsChanged={handleTeamsChanged}
              />
            )}

            {effectiveSection === "skills" && (
              <SkillsTab
                auth={auth}
                callerRole={callerRole}
                onAskInChat={onAskInChat}
              />
            )}

            {effectiveSection === "reports" && isAdmin && (
              <ReportsTab
                auth={auth}
                orgName={effectiveOrgName}
                onAskInChat={onAskInChat}
              />
            )}

            {effectiveSection === "invoices" && isAdmin && (
              <InvoicesTab
                auth={auth}
                canManageBilling={canManageBilling}
                org={orgSummary}
                subInfo={subInfo}
                onOpenTopup={() => setTopupOpen(true)}
                onSubscribe={() => setPayDialog("subscribe")}
                onAddSeats={() => setPayDialog("seats")}
              />
            )}

            {effectiveSection === "audit" && isAdmin && <AuditTab auth={auth} />}

            {effectiveSection === "settings" && (
              <SettingsTab
                auth={auth}
                callerRole={callerRole}
                currentUserId={user?.id}
                org={orgSummary}
                onOrgUpdated={(updated) => {
                  setOrgSummary(updated);
                  void onRefreshMe?.();
                }}
                onRefreshAll={handleRefreshAll}
              />
            )}
          </div>
        </div>
      </div>

      <OrgTopupDialog
        open={topupOpen}
        auth={auth}
        baselineCredits={orgSummary?.credits ?? "0"}
        onClose={() => setTopupOpen(false)}
        onPaid={() => {
          handleRefreshAll();
        }}
      />

      <OrgSubscribeDialog
        open={payDialog != null}
        auth={auth}
        mode={payDialog ?? "subscribe"}
        subInfo={subInfo}
        activeMemberCount={orgSummary?.member_count}
        onSwitchMode={setPayDialog}
        onClose={() => setPayDialog(null)}
        onPaid={() => {
          handleRefreshAll();
        }}
      />
    </WorkspacePageShell>
  );
}
