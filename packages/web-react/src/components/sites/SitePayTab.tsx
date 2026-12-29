import {
  AlertTriangle,
  ArrowRightLeft,
  Banknote,
  CreditCard,
  Lock,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Wallet,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import {
  type CreatorPayoutRequestDto,
  type SitePayOrderDto,
  type SitePayOverviewResponse,
  type SitePaymentStatus,
  WITHDRAWAL_FEE_PERCENT,
  WITHDRAWAL_MIN_CENTS,
  parseCentsBigInt,
  sitePayApi,
} from "../../lib/sitePayApi";
import type { SiteItem } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { formatCentsYuan } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Select,
  Skeleton,
  type TabItem,
  Tabs,
  TimeAgo,
  useToast,
} from "../ui";
import {
  ApplyPayModal,
  PAYEE_TYPE_LABELS,
  type PendingTransferIntent,
  RefundOrderModal,
  TransferCreditsModal,
  WithdrawModal,
  loadPendingTransferIntent,
} from "./SitePayModals";
import { buildSiteAgentPrompt } from "./siteAgentPrompts";

type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";
type RecordTab = "orders" | "payouts";

const ORDER_FILTER_OPTIONS = [
  { value: "all", label: "全部订单" },
  { value: "paid", label: "已支付" },
  { value: "pending", label: "待支付" },
  { value: "refund_pending", label: "退款处理中" },
  { value: "refunded", label: "已退款" },
  { value: "expired", label: "已过期" },
  { value: "canceled", label: "已取消" },
];

const PAYOUT_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  ai_reviewing: { label: "审核中", tone: "info" },
  pending_admin: { label: "审核中", tone: "warning" },
  paying: { label: "打款中", tone: "info" },
  reconciling: { label: "打款中", tone: "info" },
  settled: { label: "已到账", tone: "success" },
  rejected: { label: "未通过", tone: "danger" },
  frozen: { label: "暂停处理", tone: "danger" },
};

const ONBOARDING_HIGHLIGHTS = [
  { icon: QrCode, title: "微信扫码收款", desc: "访客扫码即可付款，资金由平台托管保障" },
  { icon: Wallet, title: "0% 转积分或满 ¥100 提现", desc: "免费即时转为平台积分，或满额申请提现" },
  { icon: Sparkles, title: "AI 一键完成对接", desc: "开通后交给 AI 自动改造页面与下单流程" },
] as const;

const SITE_PAY_STATUS_META: Record<SitePaymentStatus, { label: string; tone: BadgeTone; desc: string }> = {
  none: { label: "未开通", tone: "neutral", desc: "开启后，访客可在网站内直接扫码付款，收益支持免费转为积分或提现。" },
  pending_review: { label: "审核中", tone: "info", desc: "已收到您的开通申请，审核通过后即可开始收款。" },
  approved: { label: "已开通", tone: "success", desc: "" },
  rejected: { label: "未通过", tone: "danger", desc: "本次开通申请未通过，请根据审核反馈调整后重新提交。" },
  re_review_required: { label: "需重新确认", tone: "warning", desc: "网站内容有较大更新，重新确认后即可继续收款。" },
  suspended: { label: "已暂停", tone: "danger", desc: "当前站点收款已暂停，暂不可创建新订单。" },
  revoked: { label: "已停用", tone: "danger", desc: "当前站点收款已停用，如有疑问请联系客服处理。" },
};

function formatExpectedSettleDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function payoutEtaHint(status: string): string | null {
  if (status === "ai_reviewing" || status === "pending_admin") {
    return "预计 1 个工作日内完成审核，审核通过后 1–3 个工作日到账";
  }
  if (status === "paying" || status === "reconciling") {
    return "审核已通过，打款处理中，预计 1–3 个工作日到账";
  }
  return null;
}

function resolveCombinedOrderStatus(order: SitePayOrderDto): { label: string; tone: BadgeTone } {
  if (order.status === "paid") {
    if (order.earningStatus === "matured") return { label: "已支付 · 已入账", tone: "success" };
    if (order.earningStatus === "disputed_frozen") return { label: "已支付 · 暂缓结算", tone: "danger" };
    return { label: "已支付 · 待结算", tone: "info" };
  }
  const map: Record<string, { label: string; tone: BadgeTone }> = {
    pending: { label: "待支付", tone: "warning" },
    refund_pending: { label: "退款处理中", tone: "warning" },
    refunded: { label: "已退款", tone: "danger" },
    expired: { label: "已过期", tone: "neutral" },
    canceled: { label: "已取消", tone: "neutral" },
  };
  return map[order.status] ?? { label: order.status, tone: "neutral" };
}

export type SitePayTabProps = {
  auth: AuthSession;
  site: SiteItem;
  baseDomain?: string;
  readOnly?: boolean;
  onAskAgent?: (prompt: string) => void;
};

export function SitePayTab({ auth, site, baseDomain, readOnly = false, onAskAgent }: SitePayTabProps) {
  const toast = useToast();
  const isOwner = (site.accessRole ?? "owner") === "owner";
  const canMutate = isOwner && !readOnly;

  const [overview, setOverview] = useState<SitePayOverviewResponse | null>(null);
  const [orders, setOrders] = useState<SitePayOrderDto[]>([]);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [orderStatusFilter, setOrderStatusFilter] = useState("all");
  const [recordTab, setRecordTab] = useState<RecordTab>("orders");
  const [loading, setLoading] = useState(true);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [applyOpen, setApplyOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [refundTarget, setRefundTarget] = useState<SitePayOrderDto | null>(null);
  const [pendingTransferIntent, setPendingTransferIntent] = useState<PendingTransferIntent | null>(
    () => loadPendingTransferIntent(site.slug),
  );

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const data = await sitePayApi.getSitePayOverview(auth, site.slug);
      setOverview(data);
      setOrders(data.recentOrders);
      setOrdersTotal(data.recentOrders.length);
    } catch (e) {
      setErr(apiErrorMessage(e, "加载站点收款与收益失败"));
    } finally {
      setLoading(false);
    }
  }, [auth, site.slug]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    setPendingTransferIntent(loadPendingTransferIntent(site.slug));
  }, [site.slug]);

  const loadFilteredOrders = useCallback(
    async (status: string) => {
      setOrdersLoading(true);
      try {
        const res = await sitePayApi.listSiteOrders(auth, site.slug, {
          status: status === "all" ? undefined : status,
          limit: 50,
          offset: 0,
        });
        setOrders(res.items);
        setOrdersTotal(res.total);
      } catch (e) {
        toast(apiErrorMessage(e, "加载订单列表失败", "toast"), "error");
      } finally {
        setOrdersLoading(false);
      }
    },
    [auth, site.slug, toast],
  );

  const handleOrderFilterChange = (nextStatus: string) => {
    setOrderStatusFilter(nextStatus);
    void loadFilteredOrders(nextStatus);
  };

  const handleAskAgent = () => {
    if (onAskAgent) onAskAgent(buildSiteAgentPrompt(site, "add_site_pay", { baseDomain }));
  };

  const config = overview?.config ?? null;
  const latestApp = overview?.latestApplication ?? null;
  const account = overview?.account ?? null;
  const payouts = overview?.recentPayouts ?? [];
  const openAlerts = overview?.openAlerts ?? [];

  const availableCents = parseCentsBigInt(account?.availableCents);
  const frozenCents = parseCentsBigInt(account?.frozenCents);
  const withdrawingCents = parseCentsBigInt(account?.withdrawingCents);
  const riskFrozenCents = parseCentsBigInt(account?.riskFrozenCents);
  const totalOutCents =
    parseCentsBigInt(account?.transferredToCreditsCents) + parseCentsBigInt(account?.withdrawnCents);

  const hasInflightPayout = useMemo(
    () => payouts.some((p) => ["ai_reviewing", "pending_admin", "paying", "reconciling"].includes(p.status)),
    [payouts],
  );

  const hasAnyFinancialActivity =
    availableCents > 0n ||
    frozenCents > 0n ||
    withdrawingCents > 0n ||
    riskFrozenCents > 0n ||
    totalOutCents > 0n ||
    orders.length > 0 ||
    ordersTotal > 0 ||
    payouts.length > 0 ||
    Boolean(pendingTransferIntent);

  const canApply =
    canMutate &&
    config !== null &&
    (config.paymentStatus === "none" ||
      config.paymentStatus === "rejected" ||
      config.paymentStatus === "re_review_required");

  const recordTabItems: TabItem[] = useMemo(
    () => [
      {
        value: "orders",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>收款订单</span>
            {ordersTotal > 0 && (
              <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption tabular-nums text-muted">
                {ordersTotal}
              </span>
            )}
          </span>
        ),
      },
      {
        value: "payouts",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>提现记录</span>
            {payouts.length > 0 && (
              <span className="rounded-full bg-hover px-1.5 py-0.5 text-caption tabular-nums text-muted">
                {payouts.length}
              </span>
            )}
          </span>
        ),
      },
    ],
    [ordersTotal, payouts.length],
  );

  if (loading && !overview) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-44 w-full rounded-2xl" />
        <Skeleton className="h-56 w-full rounded-2xl" />
      </div>
    );
  }

  if (err && !overview) {
    return (
      <Alert
        tone="danger"
        title="无法加载支付与收益"
        action={<Button variant="secondary" size="sm" onClick={() => void loadOverview()}>重试</Button>}
      >
        {err}
      </Alert>
    );
  }

  if (!config || !account) return null;

  const statusMeta = SITE_PAY_STATUS_META[config.paymentStatus] ?? SITE_PAY_STATUS_META.none;
  const isApproved = config.paymentStatus === "approved";
  const isCleanOnboarding = config.paymentStatus === "none" && !hasAnyFinancialActivity;
  const showFinancialWorkspace = isApproved || hasAnyFinancialActivity;
  const applyButtonLabel =
    config.paymentStatus === "none" ? "申请开通收款" : config.paymentStatus === "re_review_required" ? "重新确认" : "重新申请";

  return (
    <div className="space-y-5" data-testid="site-pay-tab">
      {isCleanOnboarding ? (
        <Card padding="lg" className="space-y-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                  <CreditCard size={16} aria-hidden="true" />
                </span>
                <h2 className="text-title font-semibold tracking-tight text-fg">站点收款</h2>
                <Badge tone={statusMeta.tone} data-testid="site-pay-status-badge">{statusMeta.label}</Badge>
              </div>
              <p className="max-w-xl text-body leading-relaxed text-muted">{statusMeta.desc}</p>
            </div>
            {canApply && (
              <Button variant="primary" size="md" onClick={() => setApplyOpen(true)} data-testid="site-pay-apply-trigger" className="shrink-0">
                申请开通收款
              </Button>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {ONBOARDING_HIGHLIGHTS.map(({ icon: Icon, title, desc }) => (
              <div key={title} className="oc-surface-recessed flex items-start gap-3 rounded-xl px-4 py-3.5">
                <span className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-7 shrink-0 rounded-lg">
                  <Icon size={14} aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <p className="text-meta font-semibold text-fg">{title}</p>
                  <p className="text-caption leading-relaxed text-muted">{desc}</p>
                </div>
              </div>
            ))}
          </div>

          {!isOwner && (
            <Alert tone="info" density="compact" live="off" icon={<Lock size={14} />}>
              当前为协作者视图，仅网站所有者可申请开通收款与管理收益。
            </Alert>
          )}

          <p className="text-caption text-faint">
            仅支持线上数字服务 · 付款 3 天后自动结算至可用余额 · 满 ¥100 起提（{WITHDRAWAL_FEE_PERCENT}% 综合手续费，含通道与税费）
          </p>
        </Card>
      ) : (
        <>
          {!isApproved && (
            <Card padding="lg" className="space-y-3.5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                      <CreditCard size={16} aria-hidden="true" />
                    </span>
                    <h2 className="text-title font-semibold tracking-tight text-fg">站点收款</h2>
                    <Badge tone={statusMeta.tone} data-testid="site-pay-status-badge">{statusMeta.label}</Badge>
                    {config.settlementFrozen && (
                      <Badge tone="danger" data-testid="site-pay-frozen-badge">
                        <Lock size={12} aria-hidden="true" />
                        结算已冻结
                      </Badge>
                    )}
                  </div>
                  <p className="text-body leading-relaxed text-muted">{statusMeta.desc}</p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button variant="ghost" size="sm" loading={loading} onClick={() => void loadOverview()}>
                    <RefreshCw size={14} aria-hidden="true" />
                    刷新
                  </Button>
                  {canApply && (
                    <Button variant="primary" size="sm" onClick={() => setApplyOpen(true)} data-testid="site-pay-apply-trigger">
                      {applyButtonLabel}
                    </Button>
                  )}
                </div>
              </div>

              {latestApp && (latestApp.adminNote || config.paymentStatus === "pending_review") && (
                <div className="oc-surface-recessed flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-3 text-meta">
                  {latestApp.adminNote ? (
                    <span className="text-danger">审核反馈：{latestApp.adminNote}</span>
                  ) : (
                    <span className="text-muted">已提交开通申请，审核结果将同步显示在这里。</span>
                  )}
                  <span className="text-caption text-faint">
                    提交于 <TimeAgo value={latestApp.createdAt} format="relative" />
                  </span>
                </div>
              )}

              {!showFinancialWorkspace && !isOwner && (
                <Alert tone="info" density="compact" live="off" icon={<Lock size={14} />}>
                  当前为协作者视图，仅网站所有者可申请开通收款与管理收益。
                </Alert>
              )}

              {!showFinancialWorkspace && config.settlementFrozen && (
                <Alert tone="danger" icon={<ShieldAlert size={16} />} title="当前站点结算已冻结" data-testid="site-pay-frozen-alert">
                  {config.frozenReason || "检测到异常交易，冻结期间收益暂缓结算，请联系客服处理。"}
                </Alert>
              )}
            </Card>
          )}

          {showFinancialWorkspace && (
            <>
              <Card padding="lg" className="space-y-5">
                {isApproved && (
                  <div className="flex flex-col gap-3 border-b border-border/75 pb-4 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                        <Wallet size={16} aria-hidden="true" />
                      </span>
                      <h2 className="text-title font-semibold tracking-tight text-fg">站点收款</h2>
                      <Badge tone={statusMeta.tone} data-testid="site-pay-status-badge">{statusMeta.label}</Badge>
                      {config.settlementFrozen && (
                        <Badge tone="danger" data-testid="site-pay-frozen-badge">
                          <Lock size={12} aria-hidden="true" />
                          结算已冻结
                        </Badge>
                      )}
                      <span className="text-caption tabular-nums text-faint">
                        单笔上限 {formatCentsYuan(config.singleLimitCents)} · 单日 {formatCentsYuan(config.dailyLimitCents)}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {isOwner && onAskAgent && (
                        <Button variant="secondary" size="sm" disabled={readOnly} onClick={handleAskAgent} data-testid="site-pay-ask-agent-btn">
                          <Sparkles size={14} aria-hidden="true" />
                          让 AI 接入收款
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" loading={loading} onClick={() => void loadOverview()}>
                        <RefreshCw size={14} aria-hidden="true" />
                        刷新
                      </Button>
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-meta font-medium text-muted">可用余额</span>
                      <span className="text-caption text-faint">可转积分或提现</span>
                    </div>
                    <p className="text-3xl font-semibold tracking-tight tabular-nums text-fg">
                      {formatCentsYuan(account.availableCents)}
                    </p>
                    <p className="text-caption text-faint">
                      ¥1 = 100 积分（0% 手续费，即时到账） · 满 ¥100 起提（{WITHDRAWAL_FEE_PERCENT}% 综合手续费）
                    </p>
                  </div>

                  <div className="flex flex-col items-stretch gap-1.5 sm:items-end">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        size="md"
                        disabled={!canMutate || (availableCents <= 0n && !pendingTransferIntent)}
                        onClick={() => setTransferOpen(true)}
                        data-testid="site-pay-open-transfer-btn"
                      >
                        <ArrowRightLeft size={14} aria-hidden="true" />
                        <span>{pendingTransferIntent ? "继续确认转入" : "转为积分"}</span>
                        {!pendingTransferIntent && (
                          <span className="rounded-full bg-success-soft px-1.5 py-0.5 text-caption font-medium text-success">0%</span>
                        )}
                      </Button>
                      <Button
                        variant="primary"
                        size="md"
                        disabled={!canMutate || hasInflightPayout || availableCents < WITHDRAWAL_MIN_CENTS}
                        onClick={() => setWithdrawOpen(true)}
                        data-testid="site-pay-open-withdraw-btn"
                      >
                        <Banknote size={14} aria-hidden="true" />
                        申请提现
                      </Button>
                    </div>
                    <span className="text-caption text-faint">
                      {hasInflightPayout
                        ? "当前有 1 笔提现处理中，每次限 1 笔在途"
                        : availableCents < WITHDRAWAL_MIN_CENTS
                          ? "满 ¥100 可申请提现 · 25% 综合手续费"
                          : `满 ¥100 · ${WITHDRAWAL_FEE_PERCENT}% 综合手续费`}
                    </span>
                  </div>
                </div>

                <div className="oc-surface-recessed grid grid-cols-1 gap-4 rounded-xl px-4 py-3.5 sm:grid-cols-3">
                  <div className="space-y-0.5">
                    <p className="text-caption text-faint">待结算（3 天后可用）</p>
                    <p className="text-section font-semibold tabular-nums text-fg">{formatCentsYuan(account.frozenCents)}</p>
                    <p className="text-caption text-muted">付款 3 天后自动可用</p>
                  </div>
                  <div className="space-y-0.5">
                    <p className="text-caption text-faint">提现中</p>
                    <p className="text-section font-semibold tabular-nums text-fg">{formatCentsYuan(account.withdrawingCents)}</p>
                    <p className="text-caption text-muted">{hasInflightPayout ? "1 笔在途处理中" : "当前无在途提现"}</p>
                  </div>
                  <div className="space-y-0.5">
                    <p className="text-caption text-faint">累计转出</p>
                    <p className="text-section font-semibold tabular-nums text-fg">{formatCentsYuan(totalOutCents.toString())}</p>
                    <p className="text-caption tabular-nums text-muted">
                      转积分 {formatCentsYuan(account.transferredToCreditsCents)} · 提现 {formatCentsYuan(account.withdrawnCents)}
                    </p>
                  </div>
                </div>

                {!isOwner && (
                  <Alert tone="info" density="compact" live="off" icon={<Lock size={14} />}>
                    当前为协作者视图，仅可只读查看收款与订单记录；开通设置、退款、转积分与提现仅限网站所有者操作。
                  </Alert>
                )}

                {config.settlementFrozen && (
                  <Alert tone="danger" icon={<ShieldAlert size={16} />} title="当前站点结算已冻结" data-testid="site-pay-frozen-alert">
                    {config.frozenReason || "检测到异常交易，冻结期间收益暂缓结算，请联系客服处理。"}
                  </Alert>
                )}

                {riskFrozenCents > 0n && (
                  <Alert tone="danger" density="compact" icon={<ShieldAlert size={15} />}>
                    当前有 {formatCentsYuan(account.riskFrozenCents)} 暂不可转出或提现，核验完成后自动恢复。
                  </Alert>
                )}

                {openAlerts.length > 0 && (
                  <Alert
                    tone="warning"
                    density="compact"
                    icon={<AlertTriangle size={15} />}
                    title={openAlerts.length === 1 ? openAlerts[0]!.title : `有 ${openAlerts.length} 条收款提醒需要关注`}
                  >
                    {openAlerts[0]?.plainSummary}
                  </Alert>
                )}

                {pendingTransferIntent && canMutate && (
                  <Alert
                    tone="warning"
                    density="compact"
                    icon={<RefreshCw size={15} />}
                    action={<Button variant="secondary" size="sm" onClick={() => setTransferOpen(true)}>继续确认转入</Button>}
                  >
                    有一笔 {formatCentsYuan(pendingTransferIntent.amountCents)} 的积分转入尚未收到确认结果，点击继续核对即可，不会重复扣款。
                  </Alert>
                )}
              </Card>

              <Card className="overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/80 px-4 py-3">
                  <Tabs
                    variant="pill"
                    idBase="site-pay-records"
                    aria-label="收款与提现记录"
                    value={recordTab}
                    onValueChange={(v) => setRecordTab(v as RecordTab)}
                    items={recordTabItems}
                  />
                  {recordTab === "orders" && (
                    <div className="w-36">
                      <Select
                        aria-label="订单状态筛选"
                        variant="subtle"
                        inputSize="sm"
                        value={orderStatusFilter}
                        onValueChange={handleOrderFilterChange}
                        options={ORDER_FILTER_OPTIONS}
                      />
                    </div>
                  )}
                </div>

                <div role="tabpanel" id={`site-pay-records-panel-${recordTab}`} aria-labelledby={`site-pay-records-tab-${recordTab}`}>
                  {recordTab === "orders" ? (
                    ordersLoading ? (
                      <div className="space-y-2 p-4">
                        <Skeleton className="h-10 w-full rounded-lg" />
                        <Skeleton className="h-10 w-full rounded-lg" />
                      </div>
                    ) : orders.length === 0 ? (
                      <EmptyState
                        icon={CreditCard}
                        title="暂无收款订单"
                        hint="网站接入收款并产生访客付款后，订单记录会实时显示在这里。"
                        action={
                          isApproved && isOwner && onAskAgent ? (
                            <Button variant="secondary" size="sm" disabled={readOnly} onClick={handleAskAgent} data-testid="site-pay-empty-ask-agent-btn">
                              <Sparkles size={14} aria-hidden="true" />
                              让 AI 接入收款
                            </Button>
                          ) : undefined
                        }
                      />
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-body">
                          <thead className="bg-sidebar/70 text-left">
                            <tr className="border-b border-border/75 text-caption font-semibold text-faint">
                              <th className="whitespace-nowrap px-4 py-2.5">商品与订单</th>
                              <th className="whitespace-nowrap px-3 py-2.5 text-right">金额</th>
                              <th className="whitespace-nowrap px-3 py-2.5">状态</th>
                              <th className="whitespace-nowrap px-3 py-2.5">时间</th>
                              <th className="whitespace-nowrap px-4 py-2.5 text-right">操作</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border/60">
                            {orders.map((order) => {
                              const st = resolveCombinedOrderStatus(order);
                              return (
                                <tr key={order.orderNo} className="transition-colors hover:bg-hover/40">
                                  <td className="px-4 py-3">
                                    <div className="font-medium text-fg">{order.title}</div>
                                    <div className="mt-0.5 font-mono text-caption text-faint">{order.orderNo}</div>
                                  </td>
                                  <td className="whitespace-nowrap px-3 py-3 text-right font-semibold tabular-nums text-fg">
                                    {formatCentsYuan(order.amountCents)}
                                  </td>
                                  <td className="whitespace-nowrap px-3 py-3">
                                    <Badge tone={st.tone} size="sm">{st.label}</Badge>
                                    {order.status === "paid" && order.earningStatus === "frozen" && (
                                      <div className="mt-1 text-micro text-faint">
                                        {formatExpectedSettleDate(order.matureAt)
                                          ? `预计 ${formatExpectedSettleDate(order.matureAt)} 可用`
                                          : "结算期满后自动转为可用余额"}
                                      </div>
                                    )}
                                  </td>
                                  <td className="whitespace-nowrap px-3 py-3 text-caption text-muted">
                                    <TimeAgo value={order.paidAt ?? order.createdAt} format="relative" />
                                  </td>
                                  <td className="whitespace-nowrap px-4 py-3 text-right">
                                    {canMutate && order.status === "paid" ? (
                                      <Button variant="ghost" size="sm" onClick={() => setRefundTarget(order)}>
                                        <RotateCcw size={13} aria-hidden="true" />
                                        退款
                                      </Button>
                                    ) : (
                                      <span className="text-caption text-faint">—</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )
                  ) : payouts.length === 0 ? (
                    <EmptyState
                      icon={Banknote}
                      title="暂无提现记录"
                      hint={`可用余额满 ¥100 后即可申请提现，${WITHDRAWAL_FEE_PERCENT}% 综合手续费（含通道与税费），审核通过后预计 1–3 个工作日打款。`}
                    />
                  ) : (
                    <SitePayPayoutsTable payouts={payouts} />
                  )}
                </div>
              </Card>
            </>
          )}
        </>
      )}

      <ApplyPayModal open={applyOpen} onOpenChange={setApplyOpen} auth={auth} site={site} latestApp={latestApp} onSubmitted={loadOverview} />
      <TransferCreditsModal
        open={transferOpen}
        onOpenChange={setTransferOpen}
        auth={auth}
        slug={site.slug}
        account={account}
        pendingIntent={pendingTransferIntent}
        onPendingIntentChange={setPendingTransferIntent}
        onTransferred={loadOverview}
      />
      <WithdrawModal
        open={withdrawOpen}
        onOpenChange={setWithdrawOpen}
        auth={auth}
        account={account}
        recentPayouts={payouts}
        hasInflightPayout={hasInflightPayout}
        onSubmitted={loadOverview}
      />
      <RefundOrderModal
        order={refundTarget}
        onClose={() => setRefundTarget(null)}
        auth={auth}
        slug={site.slug}
        onRefunded={async () => {
          await loadOverview();
          if (orderStatusFilter !== "all") await loadFilteredOrders(orderStatusFilter);
        }}
      />
    </div>
  );
}

function SitePayPayoutsTable({ payouts }: { payouts: CreatorPayoutRequestDto[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-body">
        <thead className="bg-sidebar/70 text-left">
          <tr className="border-b border-border/75 text-caption font-semibold text-faint">
            <th className="whitespace-nowrap px-4 py-2.5">提现单号 / 收款账户</th>
            <th className="whitespace-nowrap px-3 py-2.5 text-right">提现与到账</th>
            <th className="whitespace-nowrap px-3 py-2.5">状态</th>
            <th className="whitespace-nowrap px-3 py-2.5">说明</th>
            <th className="whitespace-nowrap px-4 py-2.5 text-right">申请时间</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {payouts.map((payout: CreatorPayoutRequestDto) => {
            const st = PAYOUT_STATUS_META[payout.status] ?? { label: payout.status, tone: "neutral" as BadgeTone };
            return (
              <tr key={payout.id} className="transition-colors hover:bg-hover/40">
                <td className="px-4 py-3">
                  <div className="font-mono text-meta font-medium text-fg">{payout.requestNo}</div>
                  <div className="mt-0.5 text-caption text-muted">
                    {PAYEE_TYPE_LABELS[payout.payeeType]} · {payout.payeeName}（{payout.payeeAccount}）
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                  <div className="font-semibold text-fg">到账 {formatCentsYuan(payout.netCents)}</div>
                  <div className="mt-0.5 text-caption text-faint">
                    申请 {formatCentsYuan(payout.grossCents)} · 手续费 {formatCentsYuan(payout.feeCents)}
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-3">
                  <Badge tone={st.tone} size="sm">{st.label}</Badge>
                </td>
                <td className="max-w-xs px-3 py-3 text-caption">
                  {payout.payoutReference && (
                    <div className="font-mono font-medium text-success">流水号：{payout.payoutReference}</div>
                  )}
                  {payout.adminNote && <div className="mt-0.5 text-muted">{payout.adminNote}</div>}
                  {!payout.payoutReference && !payout.adminNote && (
                    payoutEtaHint(payout.status) ? (
                      <div className="text-muted">{payoutEtaHint(payout.status)}</div>
                    ) : (
                      <span className="text-faint">—</span>
                    )
                  )}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-right text-caption text-muted">
                  <TimeAgo value={payout.createdAt} format="relative" />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
