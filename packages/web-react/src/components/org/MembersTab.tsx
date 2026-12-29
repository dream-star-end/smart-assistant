import { Search, Users, Wallet } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { budgetView } from "../../lib/orgBilling";
import type {
  AuthSession,
  OrgInvitation,
  OrgInviteLink,
  OrgMember,
  OrgRole,
  OrgSubscriptionView,
  OrgSummary,
  OrgTeam,
} from "../../lib/types";
import { formatCredits } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Input,
  Progress,
  Select,
  Spinner,
  Switch,
  type SelectOption,
  useConfirm,
  useToast,
} from "../ui";
import { shortTime } from "../../lib/billingLabels";
import { TablePager, useTablePage } from "../ui/TablePager";
import { ModuleInvitePanel } from "./module-InvitePanel";
import { TeamBadgeChip } from "./module-orgUi";
import { orgErrText, orgRoleLabel } from "./orgShared";

/** 成员数超过这个值才显示搜索框与分页（小组织一屏看完，不加控件噪音）。 */
export const MEMBER_SEARCH_THRESHOLD = 5;
const MEMBER_PAGE_SIZE = 10;

type RoleFilter = "all" | OrgRole;
type StatusFilter = "all" | "active" | "suspended";

/**
 * 客户端成员搜索：按显示名 / 邮箱大小写不敏感的子串匹配（审计 SET-39：max_members 50，
 * 列表此前无搜索无分页）。空 query 原样返回。
 */
export function filterMembers(members: OrgMember[], query: string): OrgMember[] {
  const q = query.trim().toLowerCase();
  if (!q) return members;
  return members.filter(
    (m) => (m.display_name ?? "").toLowerCase().includes(q) || m.email.toLowerCase().includes(q),
  );
}

const ROLE_OPTIONS: { value: Exclude<OrgRole, "owner">; label: string }[] = [
  { value: "admin", label: "管理员" },
  { value: "member", label: "成员" },
];

const ROLE_FILTER_TABS: { value: RoleFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "owner", label: "拥有者" },
  { value: "admin", label: "管理员" },
  { value: "member", label: "成员" },
];

const STATUS_FILTER_OPTIONS: SelectOption[] = [
  { value: "all", label: "全部状态" },
  { value: "active", label: "正常" },
  { value: "suspended", label: "已暂停" },
];

/** org 角色 → 徽章色调。 */
function roleTone(role: OrgRole): "accent" | "info" | "neutral" {
  return role === "owner" ? "accent" : role === "admin" ? "info" : "neutral";
}

type MembersFilterHeaderProps = {
  totalCount: number;
  filteredCount: number;
  activeMembers: number;
  seatCap: number | null;
  seatFull: boolean;
  seatRemaining: number | null;
  canManageBilling: boolean;
  onAddSeats?: () => void;
  showMemberSearch: boolean;
  memberQuery: string;
  onMemberQueryChange: (next: string) => void;
  roleFilter: RoleFilter;
  onRoleFilterChange: (next: RoleFilter) => void;
  roleCounts: Record<RoleFilter, number>;
  hasTeams: boolean;
  teamFilter: string;
  onTeamFilterChange: (next: string) => void;
  teamFilterOptions: SelectOption[];
  hasSuspended: boolean;
  statusFilter: StatusFilter;
  onStatusFilterChange: (next: StatusFilter) => void;
  hasActiveFilters: boolean;
  onClearFilters: () => void;
};

function MembersFilterBar({
  roleFilter,
  onRoleFilterChange,
  roleCounts,
  hasTeams,
  teamFilter,
  onTeamFilterChange,
  teamFilterOptions,
  hasSuspended,
  statusFilter,
  onStatusFilterChange,
}: Pick<
  MembersFilterHeaderProps,
  | "roleFilter"
  | "onRoleFilterChange"
  | "roleCounts"
  | "hasTeams"
  | "teamFilter"
  | "onTeamFilterChange"
  | "teamFilterOptions"
  | "hasSuspended"
  | "statusFilter"
  | "onStatusFilterChange"
>) {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA filter pill group */}
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按角色筛选">
        {ROLE_FILTER_TABS.map((tab) => {
          const active = roleFilter === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              aria-pressed={active}
              onClick={() => onRoleFilterChange(tab.value)}
              className={
                active
                  ? "inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-1 text-caption font-medium text-accent tabular-nums [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                  : "inline-flex items-center gap-1 rounded-full bg-hover/60 px-2.5 py-1 text-caption text-muted tabular-nums hover:bg-hover [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
              }
            >
              <span>{tab.label}</span>
              <span className="opacity-75">{roleCounts[tab.value]}</span>
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {hasTeams && (
          <Select
            aria-label="按团队筛选"
            inputSize="sm"
            className="w-auto min-w-[8rem]"
            value={teamFilter}
            onValueChange={onTeamFilterChange}
            options={teamFilterOptions}
          />
        )}
        {hasSuspended && (
          <Select
            aria-label="按状态筛选"
            inputSize="sm"
            className="w-auto min-w-[7.5rem]"
            value={statusFilter}
            onValueChange={(v) => onStatusFilterChange(v as StatusFilter)}
            options={STATUS_FILTER_OPTIONS}
          />
        )}
      </div>
    </div>
  );
}

function MembersFilterHeader(props: MembersFilterHeaderProps) {
  const { totalCount, filteredCount, activeMembers, seatCap, seatFull, seatRemaining } = props;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2.5 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-caption font-semibold uppercase tracking-wide text-faint tabular-nums">
            成员（{totalCount}）
          </span>
          {seatCap != null && (
            <span
              className="oc-badge-craft inline-flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium tabular-nums text-muted"
              data-testid="member-seat-capsule"
            >
              <Users size={12} aria-hidden="true" />
              席位 {activeMembers} / {seatCap}
              {seatRemaining !== null && (
                <span className={seatFull ? "text-warning" : "text-faint"}>
                  · {seatFull ? "已满" : `余 ${seatRemaining}`}
                </span>
              )}
            </span>
          )}
          {props.canManageBilling && props.onAddSeats && seatCap != null && (
            <Button variant="secondary" size="sm" onClick={props.onAddSeats}>
              扩容席位
            </Button>
          )}
        </div>
        {props.showMemberSearch && (
          <div className="relative w-full sm:w-64">
            <Search
              size={14}
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
            />
            <Input
              type="search"
              inputSize="sm"
              value={props.memberQuery}
              onChange={(e) => props.onMemberQueryChange(e.target.value)}
              placeholder="搜索姓名或邮箱"
              aria-label="搜索成员"
              className="pl-9"
            />
          </div>
        )}
      </div>

      {/* 角色 / 状态 / 团队多维快捷筛选栏（即使 ≤10 人也支持按角色与团队筛选） */}
      <MembersFilterBar {...props} />

      {props.hasActiveFilters && (
        <div className="flex items-center justify-between gap-2 pb-2">
          <p className="text-caption tabular-nums text-faint" data-testid="member-search-summary">
            匹配 {filteredCount} / {totalCount} 位成员
          </p>
          <Button variant="ghost" size="sm" onClick={props.onClearFilters}>
            清空筛选
          </Button>
        </div>
      )}
    </>
  );
}

/**
 * 成员治理：多维筛选 + 席位余量胶囊 + 成员列表（角色/团队徽章/月度预算进度/组织结算/财务委派）
 * + 双模式邀请面板（邮箱与批量邀请 / 可分享邀请链接）。
 */
export function MembersTab({
  auth,
  callerRole,
  org = null,
  teams: teamsProp,
  onRefreshMe,
  onTeamsChanged,
  subscription = null,
  canManageBilling = false,
  onAddSeats,
}: {
  auth: AuthSession;
  callerRole: OrgRole;
  org?: OrgSummary | null;
  teams?: OrgTeam[];
  onRefreshMe?: () => void;
  onTeamsChanged?: () => void;
  /** 当前订阅(席位闸:有订阅时以 seats 为上限,来自顶层单一权威)。 */
  subscription?: OrgSubscriptionView;
  /** owner∥财务委派才可加席。 */
  canManageBilling?: boolean;
  onAddSeats?: () => void;
}) {
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [invitations, setInvitations] = useState<OrgInvitation[]>([]);
  const [inviteLinks, setInviteLinks] = useState<OrgInviteLink[]>([]);
  const [fetchedTeams, setFetchedTeams] = useState<OrgTeam[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [busyUid, setBusyUid] = useState<string | null>(null);

  // 月度限额内联编辑:同一时刻仅一行可编辑。draft 空串=清空=不限。
  const [budgetEditUid, setBudgetEditUid] = useState<string | null>(null);
  const [budgetDraft, setBudgetDraft] = useState("");
  const [savingBudget, setSavingBudget] = useState(false);

  // 多维筛选 + 搜索 + 分页
  const [memberQuery, setMemberQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [teamFilter, setTeamFilter] = useState("all");

  const [confirm, confirmEl] = useConfirm();
  const toast = useToast();
  const isOwner = callerRole === "owner";
  const canEditBudget = callerRole === "owner" || callerRole === "admin";

  const teams = teamsProp ?? fetchedTeams;

  // 首次挂载拉成员 + 邀请 + 邀请链接 + 团队（兼容测试桩缺失新方法时静默降级）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick triggers manual refresh
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);

    const linksPromise =
      typeof api.listOrgInviteLinks === "function"
        ? api.listOrgInviteLinks(auth).catch(() => [] as OrgInviteLink[])
        : Promise.resolve([] as OrgInviteLink[]);
    const teamsPromise =
      teamsProp !== undefined || typeof api.listOrgTeams !== "function"
        ? Promise.resolve(null as OrgTeam[] | null)
        : api.listOrgTeams(auth).catch(() => [] as OrgTeam[]);

    Promise.all([api.listOrgMembers(auth), api.listOrgInvitations(auth), linksPromise, teamsPromise])
      .then(([ms, invs, links, tms]) => {
        if (!alive) return;
        setMembers(ms);
        setInvitations(invs);
        setInviteLinks(links);
        if (tms !== null) setFetchedTeams(tms);
      })
      .catch((e) => {
        if (alive) setErr(orgErrText(e, "加载成员失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, reloadTick, teamsProp]);

  const roleCounts = useMemo(() => {
    const counts: Record<RoleFilter, number> = { all: members.length, owner: 0, admin: 0, member: 0 };
    for (const m of members) {
      counts[m.org_role] = (counts[m.org_role] ?? 0) + 1;
    }
    return counts;
  }, [members]);

  const teamFilterOptions: SelectOption[] = useMemo(
    () => [
      { value: "all", label: "全部团队" },
      ...teams.map((t) => ({ value: t.id, label: t.name })),
      { value: "__unassigned__", label: "未分组" },
    ],
    [teams],
  );

  const showMemberSearch = members.length > MEMBER_SEARCH_THRESHOLD;
  const hasSuspended = useMemo(() => members.some((m) => m.status === "suspended"), [members]);

  const filteredMembers = useMemo(() => {
    let list = showMemberSearch ? filterMembers(members, memberQuery) : members;
    if (roleFilter !== "all") {
      list = list.filter((m) => m.org_role === roleFilter);
    }
    if (statusFilter !== "all") {
      list = list.filter((m) => m.status === statusFilter);
    }
    if (teamFilter === "__unassigned__") {
      list = list.filter((m) => !m.teams || m.teams.length === 0);
    } else if (teamFilter !== "all") {
      list = list.filter((m) => m.teams?.some((t) => t.id === teamFilter));
    }
    return list;
  }, [members, memberQuery, showMemberSearch, roleFilter, statusFilter, teamFilter]);

  const memberPage = useTablePage(filteredMembers, MEMBER_PAGE_SIZE);
  const hasActiveFilters =
    roleFilter !== "all" ||
    statusFilter !== "all" ||
    teamFilter !== "all" ||
    (showMemberSearch && memberQuery.trim().length > 0);

  async function reloadMembers() {
    try {
      setMembers(await api.listOrgMembers(auth));
    } catch (e) {
      toast(orgErrText(e, "刷新成员列表失败"), "error");
    }
  }

  async function reloadInvitations() {
    try {
      setInvitations(await api.listOrgInvitations(auth));
    } catch (e) {
      toast(orgErrText(e, "刷新邀请列表失败"), "error");
    }
  }

  async function reloadInviteLinks() {
    if (typeof api.listOrgInviteLinks !== "function") return;
    try {
      setInviteLinks(await api.listOrgInviteLinks(auth));
    } catch (e) {
      toast(orgErrText(e, "刷新邀请链接失败"), "error");
    }
  }

  async function toggleBilling(m: OrgMember, next: boolean) {
    setBusyUid(m.user_id);
    setMembers((prev) =>
      prev.map((x) => (x.user_id === m.user_id ? { ...x, billing_enabled: next } : x)),
    );
    try {
      await api.patchOrgMember(auth, m.user_id, { billing_enabled: next });
    } catch (e) {
      setMembers((prev) =>
        prev.map((x) =>
          x.user_id === m.user_id ? { ...x, billing_enabled: m.billing_enabled } : x,
        ),
      );
      toast(orgErrText(e, "修改组织结算失败"), "error");
    } finally {
      setBusyUid(null);
    }
  }

  async function toggleDelegate(m: OrgMember, next: boolean) {
    const ok = await confirm({
      title: next
        ? `授予「${m.display_name || m.email}」财务委派权限？`
        : `回收「${m.display_name || m.email}」的财务委派权限？`,
      body: next
        ? "授予后，该成员可执行组织充值、企业套餐订阅、加席与发票管理等计费操作。"
        : "回收后，该成员将无法再执行组织计费操作。",
      danger: !next,
      confirmText: next ? "确认授予" : "确认回收",
    });
    if (ok !== true) return;
    setBusyUid(m.user_id);
    setMembers((prev) =>
      prev.map((x) => (x.user_id === m.user_id ? { ...x, billing_delegate: next } : x)),
    );
    try {
      await api.patchOrgMember(auth, m.user_id, { billing_delegate: next });
      toast(next ? "已授予财务委派" : "已回收财务委派", "success");
    } catch (e) {
      setMembers((prev) =>
        prev.map((x) =>
          x.user_id === m.user_id ? { ...x, billing_delegate: m.billing_delegate } : x,
        ),
      );
      toast(orgErrText(e, "修改财务委派失败"), "error");
    } finally {
      setBusyUid(null);
    }
  }

  async function saveBudget(m: OrgMember, overrideValue?: string | null) {
    const next: string | null =
      overrideValue !== undefined ? overrideValue : budgetDraft.trim() === "" ? null : budgetDraft.trim();
    if (next != null && !/^\d+$/.test(next)) {
      toast("限额须为非负整数积分，或清空表示不限", "error");
      return;
    }
    setSavingBudget(true);
    setBusyUid(m.user_id);
    try {
      await api.patchOrgMember(auth, m.user_id, { monthly_org_budget: next });
      setMembers((prev) =>
        prev.map((x) => (x.user_id === m.user_id ? { ...x, monthly_org_budget: next } : x)),
      );
      setBudgetEditUid(null);
      toast(next == null ? "已设为不限额度" : "已更新月度限额", "success");
    } catch (e) {
      toast(orgErrText(e, "修改月度限额失败"), "error");
    } finally {
      setSavingBudget(false);
      setBusyUid(null);
    }
  }

  async function changeRole(m: OrgMember, role: Exclude<OrgRole, "owner">) {
    if (role === m.org_role) return;
    const label = m.display_name || m.email;
    const promotingToAdmin = role === "admin";
    const ok = await confirm({
      title: promotingToAdmin
        ? `将「${label}」设为组织管理员？`
        : `将「${label}」降级为普通成员？`,
      body: promotingToAdmin
        ? "管理员可管理组织成员、部门团队、共享技能、组织设置并查看全组织用量与审计日志，请确认授权。"
        : "降级后，该成员将不再拥有成员管理、团队配置、共享技能管理与组织设置权限。",
      danger: !promotingToAdmin,
      confirmText: promotingToAdmin ? "确认设为管理员" : "确认降为成员",
    });
    if (ok !== true) return;
    setBusyUid(m.user_id);
    try {
      await api.patchOrgMember(auth, m.user_id, { org_role: role });
      await reloadMembers();
      toast("已更新成员角色", "success");
    } catch (e) {
      toast(orgErrText(e, "修改角色失败"), "error");
    } finally {
      setBusyUid(null);
    }
  }

  async function removeMember(m: OrgMember) {
    const ok = await confirm({
      title: `移除成员「${m.display_name || m.email}」？`,
      body: "移除后该成员将退出组织，用量不再由组织钱包结算。",
      danger: true,
      confirmText: "移除",
    });
    if (ok !== true) return;
    setBusyUid(m.user_id);
    try {
      await api.removeOrgMember(auth, m.user_id);
      await reloadMembers();
      onRefreshMe?.();
      onTeamsChanged?.();
      toast("已移除成员", "success");
    } catch (e) {
      toast(orgErrText(e, "移除成员失败"), "error");
    } finally {
      setBusyUid(null);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载成员…
      </div>
    );
  }
  if (err) {
    return (
      <div className="px-5 py-4">
        <Alert
          tone="danger"
          className="text-meta"
          action={
            <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      </div>
    );
  }

  const activeMembers = members.filter((m) => m.status === "active").length;
  const seatCap = subscription ? subscription.seats : org?.max_members ?? null;
  const seatFull = subscription != null && activeMembers >= subscription.seats;
  const seatRemaining = seatCap != null ? Math.max(0, seatCap - activeMembers) : null;

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-5">
      {/* 成员列表与多维筛选 */}
      <div className="min-w-0">
        <MembersFilterHeader
          totalCount={members.length}
          filteredCount={filteredMembers.length}
          activeMembers={activeMembers}
          seatCap={seatCap}
          seatFull={seatFull}
          seatRemaining={seatRemaining}
          canManageBilling={canManageBilling}
          onAddSeats={onAddSeats}
          showMemberSearch={showMemberSearch}
          memberQuery={memberQuery}
          onMemberQueryChange={setMemberQuery}
          roleFilter={roleFilter}
          onRoleFilterChange={setRoleFilter}
          roleCounts={roleCounts}
          hasTeams={teams.length > 0}
          teamFilter={teamFilter}
          onTeamFilterChange={setTeamFilter}
          teamFilterOptions={teamFilterOptions}
          hasSuspended={hasSuspended}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={() => {
            setMemberQuery("");
            setRoleFilter("all");
            setStatusFilter("all");
            setTeamFilter("all");
          }}
        />

        {filteredMembers.length === 0 ? (
          <p className="oc-surface-recessed rounded-xl py-6 text-center text-meta text-faint">
            没有匹配的成员。
          </p>
        ) : null}

        <ul className="flex flex-col gap-2.5">
          {memberPage.pageRows.map((m) => {
            const ownerRow = m.org_role === "owner";
            const busy = busyUid === m.user_id;
            const initial = (m.display_name || m.email || "?").trim().charAt(0).toUpperCase();
            return (
              <li key={m.user_id} className="oc-surface-card min-w-0 rounded-xl p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      aria-hidden="true"
                      className={
                        ownerRow
                          ? "oc-avatar-ring flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-meta font-semibold text-accent"
                          : "oc-avatar-ring flex size-9 shrink-0 items-center justify-center rounded-full bg-hover text-meta font-semibold text-muted"
                      }
                    >
                      {initial}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-section font-semibold text-fg">
                        {m.display_name || m.email}
                      </div>
                      {/* 邮箱与加入时间分两行（审计 SET-38）。 */}
                      <div className="truncate text-caption text-muted">{m.email}</div>
                      <div className="text-caption tabular-nums text-faint">
                        加入 {shortTime(m.joined_at)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    <Badge tone={roleTone(m.org_role)} size="sm">
                      {orgRoleLabel(m.org_role)}
                    </Badge>
                    {m.billing_delegate && (
                      <Badge tone="accent" size="sm">
                        财务
                      </Badge>
                    )}
                    {m.status === "suspended" && (
                      <Badge tone="warning" size="sm">
                        已暂停
                      </Badge>
                    )}
                  </div>
                </div>

                {m.teams && m.teams.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    {m.teams.map((t) => (
                      <TeamBadgeChip key={t.id} team={t} compact />
                    ))}
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/60 pt-2.5">
                  <label
                    htmlFor={`org-billing-${m.user_id}`}
                    className="flex items-center gap-2 text-meta text-muted"
                    title={isOwner ? undefined : "仅组织拥有者可更改组织结算"}
                  >
                    <Switch
                      id={`org-billing-${m.user_id}`}
                      checked={m.billing_enabled}
                      onCheckedChange={(v) => toggleBilling(m, v)}
                      disabled={busy || !isOwner}
                      aria-label="组织结算"
                      aria-describedby={isOwner ? undefined : `billing-readonly-${m.user_id}`}
                    />
                    组织结算
                    {!isOwner && (
                      <span id={`billing-readonly-${m.user_id}`} className="text-caption text-faint">
                        （仅拥有者可改）
                      </span>
                    )}
                  </label>

                  {isOwner && !ownerRow && (
                    <label htmlFor={`org-delegate-${m.user_id}`} className="flex items-center gap-2 text-meta text-muted">
                      <Switch
                        id={`org-delegate-${m.user_id}`}
                        checked={m.billing_delegate}
                        onCheckedChange={(v) => toggleDelegate(m, v)}
                        disabled={busy}
                        aria-label="财务委派"
                      />
                      财务委派
                    </label>
                  )}

                  {isOwner && !ownerRow && (
                    <label
                      htmlFor={`org-member-role-${m.user_id}`}
                      className="flex items-center gap-1.5 text-meta text-muted"
                    >
                      角色
                      <Select
                        id={`org-member-role-${m.user_id}`}
                        aria-label={`角色 · ${m.display_name || m.email}`}
                        inputSize="sm"
                        className="w-auto"
                        value={m.org_role}
                        disabled={busy}
                        onValueChange={(v) => changeRole(m, v as Exclude<OrgRole, "owner">)}
                        options={ROLE_OPTIONS}
                      />
                    </label>
                  )}

                  {ownerRow ? (
                    <span className="ml-auto text-caption text-faint">拥有者不可变更</span>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => removeMember(m)}
                      disabled={busy}
                      className="ml-auto text-danger hover:bg-hover"
                    >
                      移除
                    </Button>
                  )}
                </div>

                {!ownerRow && (
                  <MemberUsageRow
                    member={m}
                    busy={busy}
                    canEditBudget={canEditBudget}
                    editing={budgetEditUid === m.user_id}
                    draft={budgetDraft}
                    saving={savingBudget}
                    onEditStart={() => {
                      setBudgetEditUid(m.user_id);
                      setBudgetDraft(m.monthly_org_budget ?? "");
                    }}
                    onEditCancel={() => setBudgetEditUid(null)}
                    onDraftChange={setBudgetDraft}
                    onSave={() => void saveBudget(m)}
                    onClearBudget={() => void saveBudget(m, null)}
                  />
                )}
              </li>
            );
          })}
        </ul>
        <TablePager
          page={memberPage.page}
          pageCount={memberPage.pageCount}
          onPageChange={memberPage.setPage}
          label="成员"
        />
      </div>

      {/* 双模式邀请面板 */}
      <ModuleInvitePanel
        auth={auth}
        callerRole={callerRole}
        teams={teams}
        invitations={invitations}
        inviteLinks={inviteLinks}
        seatFull={seatFull}
        activeMembers={activeMembers}
        seatLimit={seatCap}
        canManageBilling={canManageBilling}
        allowedDomains={org?.allowed_email_domains ?? []}
        onAddSeats={onAddSeats}
        onReloadInvitations={reloadInvitations}
        onReloadInviteLinks={reloadInviteLinks}
        confirm={confirm}
      />

      {confirmEl}
    </div>
  );
}

function MemberUsageRow({
  member,
  busy,
  canEditBudget,
  editing,
  draft,
  saving,
  onEditStart,
  onEditCancel,
  onDraftChange,
  onSave,
  onClearBudget,
}: {
  member: OrgMember;
  busy: boolean;
  canEditBudget: boolean;
  editing: boolean;
  draft: string;
  saving: boolean;
  onEditStart: () => void;
  onEditCancel: () => void;
  onDraftChange: (v: string) => void;
  onSave: () => void;
  onClearBudget: () => void;
}) {
  const bv = budgetView(member.monthly_org_budget, member.month_org_spent);
  const budgetLabel =
    member.monthly_org_budget == null ? "不限" : formatCredits(member.monthly_org_budget);

  return (
    <div className="oc-surface-recessed mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg px-3 py-2">
      <div className="min-w-[11rem] flex-1">
        <div className="flex items-center justify-between text-caption">
          <span className="flex items-center gap-1 text-muted">
            <Wallet size={12} /> 本月组织用量
          </span>
          <span className="font-medium tabular-nums text-fg">
            {formatCredits(member.month_org_spent)}
            {bv.hasBudget && <span className="font-normal text-faint"> / {budgetLabel}</span>}
          </span>
        </div>
        {bv.hasBudget && <Progress value={bv.pct} className="mt-1.5" aria-label="月度限额用量" />}
        {bv.over && <p className="mt-1 text-caption text-faint">本月已达限额，正用个人余额。</p>}
      </div>

      {canEditBudget ? (
        editing ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              placeholder="不限"
              inputMode="numeric"
              aria-label="月度限额"
              className="h-8 w-24"
            />
            <Button size="sm" variant="primary" onClick={onSave} disabled={saving}>
              {saving ? <Spinner size={13} /> : null}
              保存
            </Button>
            {member.monthly_org_budget != null && (
              <Button size="sm" variant="secondary" onClick={onClearBudget} disabled={saving}>
                设为不限
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={onEditCancel} disabled={saving}>
              取消
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-meta text-muted">
            限额 <span className="font-medium tabular-nums text-fg">{budgetLabel}</span>
            <Button size="sm" variant="ghost" onClick={onEditStart} disabled={busy}>
              编辑
            </Button>
          </div>
        )
      ) : (
        <span className="text-caption tabular-nums text-faint">限额 {budgetLabel}</span>
      )}
    </div>
  );
}
