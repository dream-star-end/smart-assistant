import {
  ArrowRight,
  BarChart3,
  Building2,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CreditCard,
  Crown,
  Globe,
  Layers,
  Network,
  Plus,
  Settings,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Users,
  Wallet,
  Wand2,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { computeSeatTotal, ratioPct, seatsUsage } from "../../lib/orgBilling";
import type { AuthSession, OrgSubscriptionInfo, OrgSummary } from "../../lib/types";
import { cn, formatCredits } from "../../lib/utils";
import { Alert, Badge, Button, CopyChip, Progress, Spinner } from "../ui";
import { OrgTopupDialog } from "./OrgTopupDialog";
import {
  type OrgSection,
  getOrgAvatarColorMeta,
  isOrgAdminRole,
  orgErrText,
  orgInitials,
  orgRoleLabel,
  orgStatusMeta,
} from "./orgShared";

function fmtDate(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "—"
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseBigIntSafe(raw?: string | null): bigint {
  if (!raw) return 0n;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return 0n;
  try {
    return BigInt(trimmed);
  } catch {
    return 0n;
  }
}

function computeBudgetPct(spent: string, budget: string | null): number {
  if (!budget) return 0;
  const b = parseBigIntSafe(budget);
  if (b <= 0n) return 0;
  const s = parseBigIntSafe(spent);
  if (s <= 0n) return 0;
  const pct = Number((s * 10000n) / b) / 100;
  return Math.min(100, Math.max(0, pct));
}

export interface OverviewTabProps {
  auth: AuthSession;
  /** 可选：由父级 OrgWorkspaceView 注入的单一权威组织摘要；未传时组件内部自动请求 GET /api/org。 */
  orgData?: OrgSummary | null;
  orgLoading?: boolean;
  orgErr?: string | null;
  onRetryOrg?: () => void;
  onRefreshMe?: () => void;
  reloadKey?: number;
  subInfo?: OrgSubscriptionInfo | null;
  subLoading?: boolean;
  subErr?: string | null;
  onRetrySub?: () => void;
  canManageBilling?: boolean;
  onOpenTopup?: () => void;
  onSubscribe?: () => void;
  onAddSeats?: () => void;
  onNavigateSection?: (section: OrgSection) => void;
  teamsCount?: number;
  personalCredits?: string | null;
}

function buildOverviewQuickActions(
  isAdmin: boolean,
  effectiveTeamsCount: number,
  directoryOpen: boolean,
): Array<{ id: OrgSection; title: string; desc: string; icon: ReactNode }> {
  if (isAdmin) {
    return [
      {
        id: "members",
        title: "成员与邀请",
        desc: "批量邀请、可分享链接与成员月度预算",
        icon: <Users size={16} strokeWidth={1.75} />,
      },
      {
        id: "teams",
        title: "部门与团队",
        desc: `${effectiveTeamsCount} 个团队架构、负责人与团队预算看板`,
        icon: <Network size={16} strokeWidth={1.75} />,
      },
      {
        id: "skills",
        title: "共享能力",
        desc: "面向全组织一键启用或管理共享技能",
        icon: <Wand2 size={16} strokeWidth={1.75} />,
      },
      {
        id: "reports",
        title: "用量洞察",
        desc: "按成员、团队与模型三维穿透分析与 CSV 导出",
        icon: <BarChart3 size={16} strokeWidth={1.75} />,
      },
      {
        id: "invoices",
        title: "账单与发票",
        desc: "充值订单、积分账本流水与合并申请企业发票",
        icon: <CreditCard size={16} strokeWidth={1.75} />,
      },
      {
        id: "settings",
        title: "组织设置",
        desc: "徽标资料、默认配额护栏、域名白名单与权限",
        icon: <Settings size={16} strokeWidth={1.75} />,
      },
    ];
  }
  return [
    {
      id: "teams",
      title: "团队与通讯录",
      desc: directoryOpen ? "浏览组织部门架构与团队同事名录" : "查看我所在的部门与团队",
      icon: <Network size={16} strokeWidth={1.75} />,
    },
    {
      id: "skills",
      title: "共享能力",
      desc: "查看并在对话中直接使用组织已安装的共享技能",
      icon: <Wand2 size={16} strokeWidth={1.75} />,
    },
    {
      id: "settings",
      title: "我的配额与设置",
      desc: "查看组织安全策略、我的配额详情或自主退出组织",
      icon: <Settings size={16} strokeWidth={1.75} />,
    },
  ];
}

function OverviewMyQuotaCard({
  showSubtitle,
  myBillingEnabled,
  mySpent,
  myBudget,
  myBudgetPct,
  myTeams,
  joinedAt,
}: {
  showSubtitle: boolean;
  myBillingEnabled: boolean;
  mySpent: string;
  myBudget: string | null;
  myBudgetPct: number;
  myTeams: NonNullable<OrgSummary["my_membership"]>["teams"];
  joinedAt?: string | null;
}) {
  return (
    <section
      className="oc-surface-card flex flex-col justify-between rounded-2xl p-4 sm:p-5"
      data-testid="org-my-quota-card"
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="oc-icon-badge oc-icon-badge-success size-8 rounded-lg" aria-hidden="true">
              <UserCheck size={15} strokeWidth={1.75} />
            </span>
            {showSubtitle ? (
              <div>
                <h3 className="text-section font-semibold text-fg">我的本月组织配额</h3>
                <p className="text-caption text-faint">
                  优先展示你本人的组织结算状态、本月用量与所属团队
                </p>
              </div>
            ) : (
              <h3 className="text-section font-semibold text-fg">我的本月组织配额</h3>
            )}
          </div>
          <Badge tone={myBillingEnabled ? "success" : "neutral"} size="sm">
            {myBillingEnabled ? "组织结算已开启" : "个人账户结算"}
          </Badge>
        </div>

        <div className="mt-3.5 flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-1.5 text-2xl font-semibold tracking-tight tabular-nums text-fg">
            {formatCredits(mySpent)}
            <span className="text-meta font-normal text-faint">
              {myBudget ? `/ ${formatCredits(myBudget)} 积分` : "积分（本月已用 · 不限额）"}
            </span>
          </div>
          {myBudget && (
            <span className="font-mono text-caption font-medium tabular-nums text-muted">
              {myBudgetPct.toFixed(0)}%
            </span>
          )}
        </div>

        {myBudget && (
          <Progress value={myBudgetPct} className="mt-2.5" aria-label="本月我的组织配额消耗" />
        )}
      </div>

      <div className="mt-4 border-t border-border/70 pt-3">
        {myTeams.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-caption text-faint">所属团队：</span>
            {myTeams.map((team) => {
              const tm = getOrgAvatarColorMeta(team.color);
              return (
                <span
                  key={team.id}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption font-medium"
                  style={tm.badgeStyle}
                >
                  {team.name}
                  {team.team_role === "lead" && <span className="opacity-80">· 负责人</span>}
                </span>
              );
            })}
          </div>
        ) : (
          <p className="text-caption text-faint">
            暂未分配具体部门团队。
            {joinedAt ? ` 加入于 ${fmtDate(joinedAt)}。` : ""}
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * 组织概览 Bento 仪表盘（兼容独立工作台 OrgWorkspaceView 与旧 OrgCenter 弹窗）：
 * - 组织铭牌、简介、@slug 与治理策略状态胶囊
 * - 三级扣费级联可视化（企业期内订阅池 → 组织共享钱包 → 个人额度池）
 * - 席位占用进度与团队规模
 * - 本人本月组织配额卡片（`my_membership`：支出/月度预算/结算开关/所属团队徽章）
 * - 角色自适应快捷入口跳转矩阵
 */
export function OverviewTab({
  auth,
  orgData,
  orgLoading: externalOrgLoading,
  orgErr: externalOrgErr,
  onRetryOrg,
  onRefreshMe,
  reloadKey = 0,
  subInfo,
  subLoading = false,
  subErr = null,
  onRetrySub,
  canManageBilling = false,
  onOpenTopup,
  onSubscribe,
  onAddSeats,
  onNavigateSection,
  teamsCount,
  personalCredits,
}: OverviewTabProps) {
  const controlled = orgData !== undefined;
  const [internalOrg, setInternalOrg] = useState<OrgSummary | null>(null);
  const [internalLoading, setInternalLoading] = useState(!controlled);
  const [internalErr, setInternalErr] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [topupOpen, setTopupOpen] = useState(false);
  const [memberPoolsOpen, setMemberPoolsOpen] = useState(false);

  useEffect(() => {
    if (controlled) return;
    let alive = true;
    setInternalLoading(true);
    setInternalErr(null);
    api
      .getOrg(auth)
      .then((o) => {
        if (alive) setInternalOrg(o);
      })
      .catch((e) => {
        if (alive) setInternalErr(orgErrText(e, "加载组织信息失败"));
      })
      .finally(() => {
        if (alive) setInternalLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, controlled, reload, reloadKey]);

  const org = controlled ? orgData : internalOrg;
  const loading = controlled ? Boolean(externalOrgLoading && !org) : internalLoading;
  const err = controlled ? (externalOrgErr ?? null) : internalErr;

  const handleRetry = () => {
    if (controlled) onRetryOrg?.();
    else setReload((n) => n + 1);
  };

  const handleTriggerTopup = () => {
    if (onOpenTopup) onOpenTopup();
    else setTopupOpen(true);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载组织信息…
      </div>
    );
  }

  if (err || !org) {
    return (
      <div className="py-4">
        <Alert
          tone="danger"
          className="text-meta"
          action={
            <Button size="sm" variant="secondary" onClick={handleRetry}>
              重试
            </Button>
          }
        >
          {err || "组织信息不可用。"}
        </Alert>
      </div>
    );
  }

  const sm = orgStatusMeta(org.status);
  const suspended = org.status === "suspended";
  const avatarMeta = getOrgAvatarColorMeta(org.avatar_color);
  const isAdmin = isOrgAdminRole(org.role);

  const sub = subInfo?.subscription ?? null;
  const plan = sub ? (subInfo?.plans.find((p) => p.code === sub.planCode) ?? null) : null;
  const grantedPool = plan && sub ? computeSeatTotal(plan, sub.seats).totalCredits : null;
  const poolPct = grantedPool && sub ? ratioPct(sub.periodCredits, grantedPool) : 0;
  const seats = seatsUsage(sub, org.member_count, org.max_members);
  const seatCap = sub ? seats.total : org.max_members;

  const myMembership = org.my_membership;
  const myBillingEnabled = myMembership?.billing_enabled ?? org.billing_enabled;
  const mySpent = myMembership?.month_org_spent ?? "0";
  const myBudget = myMembership?.monthly_org_budget ?? null;
  const myBudgetPct = computeBudgetPct(mySpent, myBudget);
  const myTeams = myMembership?.teams ?? [];

  const effectiveTeamsCount = teamsCount ?? org.team_count ?? myTeams.length;
  const allowedDomains = org.allowed_email_domains ?? [];
  const directoryOpen = org.allow_member_directory !== false;

  const lowThresholdBig = parseBigIntSafe(org.low_balance_threshold);
  const walletBig = parseBigIntSafe(org.credits);
  const isLowWallet = lowThresholdBig > 0n && walletBig < lowThresholdBig;

  const quickActions = buildOverviewQuickActions(isAdmin, effectiveTeamsCount, directoryOpen);

  return (
    <div className="flex flex-col gap-4" data-testid="org-overview-bento">
      {/* 1. 组织铭牌与治理速览头卡 */}
      <section className="oc-surface-card rounded-2xl p-4 sm:p-5">
        <div className="flex flex-col gap-3.5 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-3.5">
            <span
              className="flex size-12 shrink-0 items-center justify-center rounded-xl text-title font-semibold"
              style={avatarMeta.badgeStyle}
              aria-hidden="true"
            >
              {org.name ? orgInitials(org.name) : <Building2 size={20} strokeWidth={1.75} />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-lg font-semibold tracking-tight text-fg">{org.name}</h2>
                {org.slug && (
                  <span className="rounded-md bg-hover px-1.5 py-0.5 font-mono text-caption text-muted">
                    @{org.slug}
                  </span>
                )}
                <Badge tone={sm.tone}>{sm.label}</Badge>
                <Badge tone="neutral">我是{orgRoleLabel(org.role)}</Badge>
              </div>
              <p className="mt-1 text-body leading-relaxed text-muted">
                {org.description?.trim()
                  ? org.description
                  : "通过共享积分池、部门团队治理与共享技能中心，让团队 AI 协作兼具效率与成本可控。"}
              </p>
            </div>
          </div>

          {isAdmin && onNavigateSection && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onNavigateSection("settings")}
              className="shrink-0 self-start gap-1.5 [@media(hover:none)]:min-h-11"
            >
              <Settings size={14} strokeWidth={1.75} />
              编辑资料与护栏
            </Button>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3 text-caption text-muted">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-hover/80 px-2.5 py-1 tabular-nums">
            <Network size={12} strokeWidth={1.75} aria-hidden="true" />
            {effectiveTeamsCount} 个部门团队
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-hover/80 px-2.5 py-1">
            <Globe size={12} strokeWidth={1.75} aria-hidden="true" />
            {allowedDomains.length > 0
              ? `域名白名单：${allowedDomains.map((d) => `@${d}`).join("、")}`
              : "未限制受邀邮箱域名"}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-hover/80 px-2.5 py-1">
            <ShieldCheck size={12} strokeWidth={1.75} aria-hidden="true" />
            {directoryOpen ? "成员通讯录已开放" : "成员通讯录仅管理员可见"}
          </span>
        </div>
      </section>

      {suspended && (
        <Alert
          tone="warning"
          className="text-meta"
          action={
            <CopyChip
              value={`组织暂停恢复咨询｜组织名称：${org.name}｜组织 ID：${org.id}`}
              label="复制组织信息联系客服"
              className="bg-surface text-fg"
            />
          }
        >
          该组织已被暂停，组织钱包与共享技能暂不可用。请复制组织信息联系平台客服协助核查恢复。
        </Alert>
      )}

      {isLowWallet && !suspended && (
        <Alert
          tone="warning"
          className="text-meta"
          action={
            canManageBilling ? (
              <Button size="sm" variant="primary" onClick={handleTriggerTopup}>
                立即充值
              </Button>
            ) : undefined
          }
        >
          组织钱包当前余额（{formatCredits(org.credits)} 积分）低于预警阈值（
          {formatCredits(org.low_balance_threshold ?? "0")} 积分），建议及时补充以免影响团队结算。
        </Alert>
      )}

      {/* 普通成员视角：优先置顶「我的本月组织配额」，降低企业资金池信息噪音 */}
      {!isAdmin && (
        <OverviewMyQuotaCard
          showSubtitle
          myBillingEnabled={myBillingEnabled}
          mySpent={mySpent}
          myBudget={myBudget}
          myBudgetPct={myBudgetPct}
          myTeams={myTeams}
          joinedAt={myMembership?.joined_at}
        />
      )}

      {/* 2. 四池/三级扣费级联可视化（管理员完整展开；普通成员默认折叠为精简状态条） */}
      <section
        className="oc-surface-card rounded-2xl p-4 sm:p-5"
        data-testid="org-billing-cascade-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg" aria-hidden="true">
              <Layers size={15} strokeWidth={1.75} />
            </span>
            <div>
              <h3 className="text-section font-semibold text-fg">
                {isAdmin ? "扣费级联与资金池总览" : "组织资金池状态"}
              </h3>
              <p className="text-caption text-faint">
                开启组织结算的成员按「期内订阅池 → 组织钱包 → 个人池」顺序无缝抵扣
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {sub &&
              (sub.status === "active" ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium tabular-nums text-accent">
                  <CalendarClock size={11} aria-hidden="true" />
                  {plan?.name ?? sub.planName} · 到期 {fmtDate(sub.periodEnd)}
                </span>
              ) : (
                <Badge tone="warning">套餐已到期</Badge>
              ))}
            {!isAdmin && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={memberPoolsOpen}
                onClick={() => setMemberPoolsOpen((v) => !v)}
                className="gap-1 text-muted [@media(hover:none)]:min-h-11"
              >
                {memberPoolsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                {memberPoolsOpen ? "收起池详情" : "查看池详情"}
              </Button>
            )}
          </div>
        </div>

        {subErr && (
          <Alert
            tone="warning"
            className="mt-3 text-meta"
            action={
              onRetrySub ? (
                <Button size="sm" variant="secondary" onClick={onRetrySub}>
                  重试
                </Button>
              ) : undefined
            }
          >
            {subErr}
          </Alert>
        )}

        {(isAdmin || memberPoolsOpen) && (
        <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
          {/* 第一级：企业期内订阅池 */}
          <div className="oc-surface-recessed flex flex-col justify-between rounded-xl p-3.5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-meta font-semibold text-fg">
                  <span className="inline-flex size-5 items-center justify-center rounded-md bg-accent-soft font-mono text-caption font-semibold tabular-nums text-accent">
                    1
                  </span>
                  期内订阅池
                </span>
                <Crown size={14} strokeWidth={1.75} className="text-muted" aria-hidden="true" />
              </div>

              {subLoading ? (
                <div className="mt-3 flex items-center gap-2 text-meta text-faint">
                  <Spinner size={14} /> 加载订阅…
                </div>
              ) : sub ? (
                <>
                  <div className="mt-2.5 flex items-baseline gap-1.5 text-2xl font-semibold tracking-tight tabular-nums text-fg">
                    {formatCredits(sub.periodCredits)}
                    <span className="text-caption font-normal text-faint">
                      {grantedPool ? `/ ${formatCredits(grantedPool)} 积分` : "积分"}
                    </span>
                  </div>
                  {grantedPool && (
                    <Progress
                      value={poolPct}
                      className="mt-2.5"
                      aria-label="期内池余额占比"
                    />
                  )}
                </>
              ) : (
                <div className="mt-2.5 text-body font-medium text-muted">尚未订阅企业套餐</div>
              )}
            </div>

            <div className="mt-3 flex flex-col gap-2">
              <p className="text-caption leading-relaxed text-faint">
                {sub
                  ? "按企业席位汇集共享，扣费第一顺位消耗；周期结束清零。"
                  : "订阅后按席位获得共享期内积分池，闲置席位积分零浪费。"}
              </p>
              {canManageBilling && (
                <div className="flex flex-wrap gap-1.5">
                  {sub ? (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={onSubscribe}
                        disabled={suspended}
                      >
                        续费 / 变更
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={onAddSeats}
                        disabled={suspended}
                      >
                        加席
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={onSubscribe}
                      disabled={suspended}
                    >
                      <Crown size={14} strokeWidth={1.75} />
                      订阅企业套餐
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 第二级：组织共享钱包 */}
          <div className="oc-surface-recessed flex flex-col justify-between rounded-xl p-3.5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-meta font-semibold text-fg">
                  <span className="inline-flex size-5 items-center justify-center rounded-md bg-accent-soft font-mono text-caption font-semibold tabular-nums text-accent">
                    2
                  </span>
                  组织钱包余额
                </span>
                <Wallet size={14} strokeWidth={1.75} className="text-muted" aria-hidden="true" />
              </div>
              <div
                className={cn(
                  "mt-2.5 flex items-baseline gap-1.5 text-2xl font-semibold tracking-tight tabular-nums",
                  isLowWallet ? "text-warning" : "text-fg",
                )}
              >
                {formatCredits(org.credits)}
                <span className="text-caption font-normal text-faint">积分</span>
              </div>
            </div>

            <div className="mt-3 flex flex-col gap-2">
              <p className="text-caption leading-relaxed text-faint">
                承接期内池超额与非订阅用量，充值余额永久有效。成员对话用量可由组织钱包统一结算（按成员的「组织结算」开关生效）。
              </p>
              {canManageBilling ? (
                <div>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleTriggerTopup}
                    disabled={suspended}
                  >
                    <Plus size={14} strokeWidth={1.85} />
                    组织充值
                  </Button>
                </div>
              ) : (
                <span className="text-caption text-faint">
                  如需充值，请联系组织拥有者或财务委派人。
                </span>
              )}
            </div>
          </div>

          {/* 第三级：个人池兜底（含个人套餐池 + 个人钱包） */}
          <div className="oc-surface-recessed flex flex-col justify-between rounded-xl p-3.5">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-meta font-semibold text-fg">
                  <span className="inline-flex size-5 items-center justify-center rounded-md bg-hover font-mono text-caption font-semibold tabular-nums text-muted">
                    3
                  </span>
                  个人池兜底
                </span>
                <Sparkles size={14} strokeWidth={1.75} className="text-muted" aria-hidden="true" />
              </div>
              <div className="mt-2.5 flex items-baseline gap-1.5 text-2xl font-semibold tracking-tight tabular-nums text-fg">
                {personalCredits != null ? (
                  <>
                    {formatCredits(personalCredits)}
                    <span className="text-caption font-normal text-faint">个人积分</span>
                  </>
                ) : (
                  <span className="text-base font-medium text-muted">个人套餐池 → 个人钱包</span>
                )}
              </div>
            </div>

            <p className="mt-3 text-caption leading-relaxed text-faint">
              当组织池耗尽、达到你本人的月度组织限额或未开启组织结算时，自动无缝回落个人套餐池与个人钱包，对话不中断。
            </p>
          </div>
        </div>
        )}
      </section>

      {/* 3. 双列核心 Bento：本人本月组织配额（管理员视角在资金池下方展示） + 席位占用进度 */}
      <div className={cn("grid grid-cols-1 gap-4", isAdmin && "md:grid-cols-2")}>
        {isAdmin && (
          <OverviewMyQuotaCard
            showSubtitle={false}
            myBillingEnabled={myBillingEnabled}
            mySpent={mySpent}
            myBudget={myBudget}
            myBudgetPct={myBudgetPct}
            myTeams={myTeams}
            joinedAt={myMembership?.joined_at}
          />
        )}

        {/* 成员席位与团队占用卡片 */}
        <section className="oc-surface-card flex flex-col justify-between rounded-2xl p-4 sm:p-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="oc-icon-badge oc-icon-badge-info size-8 rounded-lg" aria-hidden="true">
                  <Users size={15} strokeWidth={1.75} />
                </span>
                <h3 className="text-section font-semibold text-fg">席位占用与组织规模</h3>
              </div>
              {seats.full && <Badge tone="warning">席位已满</Badge>}
            </div>

            <div className="mt-3.5 flex items-baseline gap-1.5 text-2xl font-semibold tracking-tight tabular-nums text-fg">
              {org.member_count}
              <span className="text-base font-normal text-faint">/ {seatCap} 席</span>
            </div>

            <Progress
              value={seatCap > 0 ? Math.min(100, (org.member_count / seatCap) * 100) : 0}
              className="mt-2.5"
              aria-label="成员占用"
            />
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
            <p className="text-caption text-faint">
              {sub
                ? seats.full
                  ? "席位已满，如需邀请更多成员请加席。"
                  : `当前已使用 ${seats.used} / ${seats.total} 个企业席位。`
                : `当前组织上限 ${org.max_members} 位成员。`}
            </p>
            {isAdmin && onNavigateSection && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onNavigateSection("members")}
                className="gap-1 text-accent hover:text-accent [@media(hover:none)]:min-h-11"
              >
                管理成员
                <ArrowRight size={13} strokeWidth={1.75} />
              </Button>
            )}
          </div>
        </section>
      </div>

      {/* 4. 快捷入口跳转 Bento 矩阵（独立工作台模式下呈现） */}
      {onNavigateSection && (
        <section aria-label="组织功能快捷入口">
          <div className="mb-2.5 px-0.5 text-caption font-medium tracking-wide text-faint">
            工作台模块直达
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {quickActions.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigateSection(item.id)}
                className="oc-surface-card oc-surface-card-hover group flex min-h-11 items-start gap-3 rounded-xl p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="oc-icon-badge size-8 rounded-lg group-hover:text-fg" aria-hidden="true">
                  {item.icon}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate text-body font-semibold text-fg">{item.title}</span>
                    <ArrowRight
                      size={13}
                      strokeWidth={1.75}
                      aria-hidden="true"
                      className="shrink-0 text-faint transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-fg"
                    />
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-caption text-muted">{item.desc}</p>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {!onOpenTopup && (
        <OrgTopupDialog
          open={topupOpen}
          auth={auth}
          baselineCredits={org.credits}
          onClose={() => setTopupOpen(false)}
          onPaid={() => {
            onRefreshMe?.();
            if (controlled) onRetryOrg?.();
            else setReload((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
