import {
  AlertTriangle,
  ArrowRightLeft,
  Banknote,
  Bot,
  CheckCircle2,
  Clock,
  Coins,
  CreditCard,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wallet,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, apiErrorMessage } from "../../lib/api";
import {
  WITHDRAWAL_FEE_PERCENT,
  WITHDRAWAL_MIN_CENTS,
  type CreatorPayoutRequestDto,
  type PayeeType,
  type SitePayApplicationDto,
  type SitePayOrderDto,
  type SitePayOverviewResponse,
  type SitePaymentStatus,
  centsBigIntToYuanInput,
  computeCreditTransferPreview,
  computeWithdrawalPreview,
  generateSitePayIdempotencyKey,
  normalizeAiFindings,
  parseCentsBigInt,
  parseYuanInputToCents,
  sitePayApi,
} from "../../lib/sitePayApi";
import type { SiteItem } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { cn, formatCentsYuan, formatCredits } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Skeleton,
  StatCard,
  StatCardRow,
  Textarea,
  TimeAgo,
  useToast,
} from "../ui";

type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

const ORDER_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  pending: { label: "待支付", tone: "warning" },
  paid: { label: "已支付", tone: "success" },
  expired: { label: "已过期", tone: "neutral" },
  refund_pending: { label: "退款处理中", tone: "warning" },
  refunded: { label: "已原路退回", tone: "danger" },
  canceled: { label: "已取消", tone: "neutral" },
};

const EARNING_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  none: { label: "未入账", tone: "neutral" },
  frozen: { label: "T+3 冻结中", tone: "warning" },
  matured: { label: "已解冻可结算", tone: "success" },
  refund_pending: { label: "退款预扣中", tone: "warning" },
  refunded: { label: "已原路退回", tone: "danger" },
  disputed_frozen: { label: "风控冻结", tone: "danger" },
};

const PAYOUT_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  ai_reviewing: { label: "AI 体检中", tone: "info" },
  pending_admin: { label: "待管理员审批", tone: "warning" },
  paying: { label: "管理员打款处理中", tone: "info" },
  reconciling: { label: "管理员打款对账中", tone: "warning" },
  settled: { label: "已打款", tone: "success" },
  rejected: { label: "已驳回（已退回余额）", tone: "danger" },
  frozen: { label: "风控冻结", tone: "danger" },
};

type PendingTransferIntent = {
  idempotencyKey: string;
  amountCents: string;
  memo: string;
  createdAt: string;
};

function transferIntentStorageKey(slug: string): string {
  return `oc_site_pay_transfer_intent:${slug}`;
}

function loadPendingTransferIntent(slug: string): PendingTransferIntent | null {
  try {
    const raw = sessionStorage.getItem(transferIntentStorageKey(slug));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingTransferIntent>;
    if (
      typeof parsed.idempotencyKey !== "string" ||
      !parsed.idempotencyKey.trim() ||
      typeof parsed.amountCents !== "string" ||
      !/^[1-9]\d*$/.test(parsed.amountCents)
    ) {
      return null;
    }
    return {
      idempotencyKey: parsed.idempotencyKey,
      amountCents: parsed.amountCents,
      memo: typeof parsed.memo === "string" ? parsed.memo : "",
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function savePendingTransferIntent(slug: string, intent: PendingTransferIntent): void {
  try {
    sessionStorage.setItem(transferIntentStorageKey(slug), JSON.stringify(intent));
  } catch {
    // 隐私模式可能拒绝 sessionStorage，内存态仍保持同一 idempotencyKey
  }
}

function clearPendingTransferIntent(slug: string): void {
  try {
    sessionStorage.removeItem(transferIntentStorageKey(slug));
  } catch {
    // 静默忽略
  }
}

const PAYEE_TYPE_LABELS: Record<PayeeType, string> = {
  wechat: "微信零钱 / 微信收款",
  alipay: "支付宝",
  bank_personal: "个人银行卡",
  bank_corporate: "对公银行账户",
};

const PAYEE_TYPE_OPTIONS: Array<{ value: PayeeType; label: string }> = [
  { value: "wechat", label: PAYEE_TYPE_LABELS.wechat },
  { value: "alipay", label: PAYEE_TYPE_LABELS.alipay },
  { value: "bank_personal", label: PAYEE_TYPE_LABELS.bank_personal },
  { value: "bank_corporate", label: PAYEE_TYPE_LABELS.bank_corporate },
];

const ORDER_FILTER_OPTIONS = [
  { value: "all", label: "全部订单" },
  { value: "paid", label: "已支付" },
  { value: "pending", label: "待支付" },
  { value: "refund_pending", label: "退款处理中" },
  { value: "refunded", label: "已原路退回" },
  { value: "expired", label: "已过期" },
  { value: "canceled", label: "已取消" },
];

function resolveSitePayStatusBadge(
  status: SitePaymentStatus,
  latestApp: SitePayApplicationDto | null,
): { label: string; tone: BadgeTone; desc: string } {
  if (status === "pending_review") {
    if (latestApp?.status === "ai_reviewing") {
      return {
        label: "AI 初审中",
        tone: "info",
        desc: "Gemini 4 Hydrogen 正在检视站点内容与申报信息，完成后自动送交管理员终审。",
      };
    }
    return {
      label: "待管理员审批",
      tone: "warning",
      desc: "AI 初审已完成，正在等待平台管理员核验放行。",
    };
  }
  switch (status) {
    case "approved":
      return {
        label: "已开通",
        tone: "success",
        desc: "访客可通过站点收银台按原价直付人民币，收益经 T+3 冷静期后自动解冻。",
      };
    case "rejected":
      return {
        label: "已驳回",
        tone: "danger",
        desc: "上次开通申请未通过，请按审批意见完善站点内容与说明后重新提交。",
      };
    case "re_review_required":
      return {
        label: "需复审",
        tone: "warning",
        desc: "检测到站点内容或服务端代码指纹发生变更，需复审通过后继续收单。",
      };
    case "suspended":
      return {
        label: "已暂停",
        tone: "danger",
        desc: "站点支付能力已被平台暂停，暂不可创建新收款订单。",
      };
    case "revoked":
      return {
        label: "已吊销",
        tone: "danger",
        desc: "站点支付权限已被平台吊销，如有疑问请联系平台管理员。",
      };
    default:
      return {
        label: "未开通",
        tone: "neutral",
        desc: "开通站点收款后，即可在站点内通过 ctx.pay 发起原价微信收款并独立核算收益。",
      };
  }
}

function resolveAiRiskBadge(level: string | null): { label: string; tone: BadgeTone } {
  switch (level) {
    case "green":
      return { label: "AI 绿灯", tone: "success" };
    case "yellow":
      return { label: "AI 黄灯 · 需复核", tone: "warning" };
    case "red":
      return { label: "AI 红灯 · 高风险", tone: "danger" };
    case "unavailable":
      return { label: "AI 暂不可用 · 转人工", tone: "warning" };
    default:
      return { label: "待 AI 初审", tone: "neutral" };
  }
}

export type SitePayTabProps = {
  auth: AuthSession;
  site: SiteItem;
  readOnly?: boolean;
};

export function SitePayTab({ auth, site, readOnly = false }: SitePayTabProps) {
  const toast = useToast();
  const isOwner = (site.accessRole ?? "owner") === "owner";
  const canMutate = isOwner && !readOnly;

  const [overview, setOverview] = useState<SitePayOverviewResponse | null>(null);
  const [orders, setOrders] = useState<SitePayOrderDto[]>([]);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [orderStatusFilter, setOrderStatusFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // 开通申请弹窗
  const [applyOpen, setApplyOpen] = useState(false);
  const [businessSummary, setBusinessSummary] = useState("");
  const [pricingDesc, setPricingDesc] = useState("");
  const [refundPolicy, setRefundPolicy] = useState("");
  const [contactInfo, setContactInfo] = useState("");
  const [applyBusy, setApplyBusy] = useState(false);

  // 0% 单向转入算力钱包弹窗（#13：sessionStorage 持久化待确认意图，刷新/断网重开防双转）
  const [pendingTransferIntent, setPendingTransferIntent] = useState<PendingTransferIntent | null>(
    () => loadPendingTransferIntent(site.slug),
  );
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferYuan, setTransferYuan] = useState("");
  const [transferMemo, setTransferMemo] = useState("");
  const [transferIdempotencyKey, setTransferIdempotencyKey] = useState(
    () => loadPendingTransferIntent(site.slug)?.idempotencyKey ?? generateSitePayIdempotencyKey(),
  );
  const [transferBusy, setTransferBusy] = useState(false);

  // 25% 现金提现弹窗
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawYuan, setWithdrawYuan] = useState("");
  const [payeeType, setPayeeType] = useState<PayeeType>("wechat");
  const [payeeName, setPayeeName] = useState("");
  const [payeeAccount, setPayeeAccount] = useState("");
  const [payeeBankName, setPayeeBankName] = useState("");
  const [creatorNote, setCreatorNote] = useState("");
  const [withdrawBusy, setWithdrawBusy] = useState(false);

  // 退款弹窗
  const [refundTarget, setRefundTarget] = useState<SitePayOrderDto | null>(null);
  const [refundReason, setRefundReason] = useState("");
  const [refundBusy, setRefundBusy] = useState(false);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const data = await sitePayApi.getSitePayOverview(auth, site.slug);
      setOverview(data);
      setOrders(data.recentOrders);
      setOrdersTotal(data.recentOrders.length);
    } catch (e) {
      setErr(apiErrorMessage(e, "加载站点支付与收益数据失败"));
    } finally {
      setLoading(false);
    }
  }, [auth, site.slug]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    const saved = loadPendingTransferIntent(site.slug);
    setPendingTransferIntent(saved);
    if (saved) {
      setTransferIdempotencyKey(saved.idempotencyKey);
    }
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
        toast(apiErrorMessage(e, "加载订单列表失败"), "error");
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

  const config = overview?.config ?? null;
  const latestApp = overview?.latestApplication ?? null;
  const account = overview?.account ?? null;
  const payouts = overview?.recentPayouts ?? [];
  const openAlerts = overview?.openAlerts ?? [];

  const availableCents = parseCentsBigInt(account?.availableCents);
  const riskFrozenCents = parseCentsBigInt(account?.riskFrozenCents);
  const hasInflightPayout = useMemo(
    () =>
      payouts.some(
        (p) =>
          p.status === "ai_reviewing" ||
          p.status === "pending_admin" ||
          p.status === "paying" ||
          p.status === "reconciling",
      ),
    [payouts],
  );

  const canApply =
    canMutate &&
    config !== null &&
    (config.paymentStatus === "none" ||
      config.paymentStatus === "rejected" ||
      config.paymentStatus === "re_review_required");

  // 打开申请弹窗时回填上次申报内容，减少重复录入
  function openApplyModal() {
    if (latestApp) {
      setBusinessSummary((cur) => cur || latestApp.businessSummary);
      setPricingDesc((cur) => cur || latestApp.pricingDesc);
      setRefundPolicy((cur) => cur || latestApp.refundPolicy);
      setContactInfo((cur) => cur || latestApp.contactInfo);
    }
    setApplyOpen(true);
  }

  function openTransferModal() {
    const saved = loadPendingTransferIntent(site.slug);
    setPendingTransferIntent(saved);
    if (saved) {
      setTransferYuan(centsBigIntToYuanInput(parseCentsBigInt(saved.amountCents)));
      setTransferMemo(saved.memo);
      setTransferIdempotencyKey(saved.idempotencyKey);
    } else {
      setTransferYuan(availableCents > 0n ? centsBigIntToYuanInput(availableCents) : "");
      setTransferMemo("");
      setTransferIdempotencyKey(generateSitePayIdempotencyKey());
    }
    setTransferOpen(true);
  }

  function discardPendingTransferIntent() {
    clearPendingTransferIntent(site.slug);
    setPendingTransferIntent(null);
    setTransferIdempotencyKey(generateSitePayIdempotencyKey());
  }

  function openWithdrawModal() {
    setWithdrawYuan(availableCents >= WITHDRAWAL_MIN_CENTS ? centsBigIntToYuanInput(availableCents) : "");
    setPayeeName(account?.lastVerifiedPayeeName ?? "");
    setPayeeAccount(account?.lastVerifiedPayeeAccount ?? "");
    setPayeeBankName("");
    setCreatorNote("");
    setWithdrawOpen(true);
  }

  // 转入算力预览（严格 BigInt）
  const transferCentsParsed = parseYuanInputToCents(transferYuan);
  const transferPreview = useMemo(
    () => computeCreditTransferPreview(transferCentsParsed ?? 0n),
    [transferCentsParsed],
  );
  const transferValidationError = useMemo(() => {
    if (!transferYuan.trim()) return null;
    if (transferCentsParsed === null || transferCentsParsed <= 0n) {
      return "请输入有效的正数金额（最多两位小数）";
    }
    if (!pendingTransferIntent && transferCentsParsed > availableCents) {
      return `超出可结算收益上限（当前可用 ${formatCentsYuan(availableCents.toString())}）`;
    }
    return null;
  }, [transferYuan, transferCentsParsed, availableCents, pendingTransferIntent]);

  // 提现 25% 手续费预览（严格 BigInt）
  const withdrawCentsParsed = parseYuanInputToCents(withdrawYuan);
  const withdrawPreview = useMemo(
    () => computeWithdrawalPreview(withdrawCentsParsed ?? 0n),
    [withdrawCentsParsed],
  );
  const withdrawValidationError = useMemo(() => {
    if (!withdrawYuan.trim()) return null;
    if (withdrawCentsParsed === null || withdrawCentsParsed <= 0n) {
      return "请输入有效的正数金额（最多两位小数）";
    }
    if (withdrawCentsParsed < WITHDRAWAL_MIN_CENTS) {
      return `单笔提现须满 ${formatCentsYuan(WITHDRAWAL_MIN_CENTS.toString())} 起提`;
    }
    if (withdrawCentsParsed > availableCents) {
      return `超出可结算收益上限（当前可用 ${formatCentsYuan(availableCents.toString())}）`;
    }
    return null;
  }, [withdrawYuan, withdrawCentsParsed, availableCents]);

  const payeeNameWillChange = Boolean(
    account?.lastVerifiedPayeeName &&
      payeeName.trim() &&
      payeeName.trim() !== account.lastVerifiedPayeeName,
  );

  async function handleSubmitApplication() {
    if (!businessSummary.trim() || !pricingDesc.trim() || !refundPolicy.trim() || !contactInfo.trim()) {
      toast("请完整填写用途说明、定价说明、退款承诺与实名联系方式", "error");
      return;
    }
    setApplyBusy(true);
    try {
      await sitePayApi.submitApplication(auth, site.slug, {
        businessSummary: businessSummary.trim(),
        pricingDesc: pricingDesc.trim(),
        refundPolicy: refundPolicy.trim(),
        contactInfo: contactInfo.trim(),
      });
      toast("开通申请已提交，AI 初审正在处理中", "success");
      setApplyOpen(false);
      await loadOverview();
    } catch (e) {
      toast(apiErrorMessage(e, "提交支付开通申请失败"), "error");
    } finally {
      setApplyBusy(false);
    }
  }

  async function handleSubmitTransfer() {
    if (!transferCentsParsed || transferCentsParsed <= 0n || transferValidationError) return;
    const trimmedMemo = transferMemo.trim();
    const intent: PendingTransferIntent = {
      idempotencyKey: transferIdempotencyKey,
      amountCents: transferCentsParsed.toString(),
      memo: trimmedMemo,
      createdAt: pendingTransferIntent?.createdAt ?? new Date().toISOString(),
    };
    savePendingTransferIntent(site.slug, intent);
    setPendingTransferIntent(intent);
    setTransferBusy(true);
    try {
      const res = await sitePayApi.transferEarningsToCredits(auth, {
        amountCents: intent.amountCents,
        idempotencyKey: intent.idempotencyKey,
        memo: trimmedMemo || undefined,
      });
      clearPendingTransferIntent(site.slug);
      setPendingTransferIntent(null);
      toast(
        res.idempotentReplay
          ? `已确认原转账结果：+${formatCredits(res.creditsAdded)} 积分已到账算力钱包`
          : `已转入 +${formatCredits(res.creditsAdded)} 积分至算力钱包`,
        "success",
      );
      setTransferIdempotencyKey(generateSitePayIdempotencyKey());
      setTransferOpen(false);
      await loadOverview();
    } catch (e) {
      // 仅当服务端明确返回 4xx 业务拒收时清除待确认意图；断网/超时/5xx 必须保留意图以便安全幂等重试
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        clearPendingTransferIntent(site.slug);
        setPendingTransferIntent(null);
        setTransferIdempotencyKey(generateSitePayIdempotencyKey());
      }
      toast(apiErrorMessage(e, "转入算力钱包失败"), "error");
    } finally {
      setTransferBusy(false);
    }
  }

  async function handleSubmitWithdrawal() {
    if (!withdrawCentsParsed || withdrawValidationError) return;
    if (!payeeName.trim() || !payeeAccount.trim()) {
      toast("请填写收款实名姓名与收款账号", "error");
      return;
    }
    if ((payeeType === "bank_personal" || payeeType === "bank_corporate") && !payeeBankName.trim()) {
      toast("银行卡收款请填写开户行名称", "error");
      return;
    }
    setWithdrawBusy(true);
    try {
      await sitePayApi.requestCashWithdrawal(auth, {
        grossCents: withdrawCentsParsed.toString(),
        payeeType,
        payeeName: payeeName.trim(),
        payeeAccount: payeeAccount.trim(),
        payeeBankName: payeeBankName.trim() || null,
        creatorNote: creatorNote.trim() || null,
      });
      toast("提现申请已提交，AI 放款前体检完成后将交管理员审核", "success");
      setWithdrawOpen(false);
      await loadOverview();
    } catch (e) {
      toast(apiErrorMessage(e, "提交提现申请失败"), "error");
    } finally {
      setWithdrawBusy(false);
    }
  }

  async function handleConfirmRefund() {
    if (!refundTarget) return;
    if (!refundReason.trim()) {
      toast("请填写退款原因", "error");
      return;
    }
    setRefundBusy(true);
    try {
      const res = await sitePayApi.refundSiteOrder(
        auth,
        site.slug,
        refundTarget.orderNo,
        refundReason.trim(),
      );
      const finalStatus = res.refund?.status ?? res.order.status;
      if (finalStatus === "refunded") {
        toast(`订单 ${refundTarget.orderNo} 已确认原路退回`, "success");
      } else {
        toast(
          `订单 ${refundTarget.orderNo} 退款申请已提交（退款处理中），待渠道确认或管理员核验退款凭证后完成`,
          "info",
        );
      }
      setRefundTarget(null);
      setRefundReason("");
      await loadOverview();
      if (orderStatusFilter !== "all") {
        await loadFilteredOrders(orderStatusFilter);
      }
    } catch (e) {
      toast(apiErrorMessage(e, "订单退款失败"), "error");
    } finally {
      setRefundBusy(false);
    }
  }

  if (loading && !overview) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-28 w-full rounded-2xl" />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
        </div>
        <Skeleton className="h-56 w-full rounded-2xl" />
      </div>
    );
  }

  if (err && !overview) {
    return (
      <Alert
        tone="danger"
        title="无法加载支付与收益"
        action={
          <Button variant="secondary" size="sm" onClick={() => void loadOverview()}>
            重试
          </Button>
        }
      >
        {err}
      </Alert>
    );
  }

  if (!config || !account) return null;

  const statusMeta = resolveSitePayStatusBadge(config.paymentStatus, latestApp);
  const latestFindings = normalizeAiFindings(latestApp?.aiFindings);

  return (
    <div className="space-y-5" data-testid="site-pay-tab">
      {/* 1. 顶部支付接入状态横幅 */}
      <Card padding="lg" className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                <CreditCard size={16} aria-hidden="true" />
              </span>
              <h2 className="text-title font-semibold tracking-tight text-fg">站点支付与结算</h2>
              <Badge tone={statusMeta.tone} data-testid="site-pay-status-badge">
                {statusMeta.label}
              </Badge>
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
            <Button
              variant="secondary"
              size="sm"
              loading={loading}
              onClick={() => void loadOverview()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              刷新
            </Button>
            {canApply && (
              <Button
                variant="primary"
                size="sm"
                onClick={openApplyModal}
                data-testid="site-pay-apply-trigger"
              >
                <Sparkles size={14} aria-hidden="true" />
                {config.paymentStatus === "none" ? "申请开通站点支付" : "重新提交审核"}
              </Button>
            )}
          </div>
        </div>

        {/* 限额与核准摘要 */}
        <div className="oc-surface-recessed grid grid-cols-1 gap-3 rounded-xl p-3.5 sm:grid-cols-3">
          <div>
            <p className="text-caption text-faint">单笔收款上限</p>
            <p className="mt-1 text-section font-semibold tabular-nums text-fg">
              {formatCentsYuan(config.singleLimitCents)}
            </p>
          </div>
          <div>
            <p className="text-caption text-faint">单日收款上限</p>
            <p className="mt-1 text-section font-semibold tabular-nums text-fg">
              {formatCentsYuan(config.dailyLimitCents)}
            </p>
          </div>
          <div>
            <p className="text-caption text-faint">结算与冷静期规则</p>
            <p className="mt-1 text-body font-medium text-fg">T+3 自动解冻 · 原价直付</p>
          </div>
        </div>

        {!isOwner && (
          <Alert tone="info" density="compact" live="off" icon={<Lock size={14} />}>
            当前账号为站点协作者，仅可只读查看支付状态与订单流水；开通申请、退款、转算力与提现均仅限站点所有者（Owner）操作。
          </Alert>
        )}

        {config.settlementFrozen && (
          <Alert
            tone="danger"
            icon={<ShieldAlert size={16} />}
            title="当前站点结算已冻结"
            data-testid="site-pay-frozen-alert"
          >
            {config.frozenReason || "检测到风控异常，冻结期内 T+3 资金暂不解冻，请联系管理员复核。"}
          </Alert>
        )}

        {openAlerts.length > 0 && (
          <Alert
            tone="warning"
            density="compact"
            icon={<AlertTriangle size={15} />}
            title={`当前有 ${openAlerts.length} 条待处理风控巡检提示`}
          >
            {openAlerts[0]?.title}：{openAlerts[0]?.plainSummary}
          </Alert>
        )}

        {/* 最新一次开通申请状态与 AI / 管理员意见 */}
        {latestApp && config.paymentStatus !== "approved" && (
          <div className="oc-surface-recessed space-y-2 rounded-xl border border-border/70 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-meta font-semibold text-fg">最近一次开通申请</span>
                {latestApp.aiRiskLevel && (
                  <Badge tone={resolveAiRiskBadge(latestApp.aiRiskLevel).tone} size="sm">
                    <Bot size={11} aria-hidden="true" />
                    {resolveAiRiskBadge(latestApp.aiRiskLevel).label}
                  </Badge>
                )}
              </div>
              <span className="text-caption text-faint">
                提交于 <TimeAgo value={latestApp.createdAt} format="relative" />
              </span>
            </div>
            {latestApp.aiSummary && (
              <p className="text-meta leading-relaxed text-fg">{latestApp.aiSummary}</p>
            )}
            {latestFindings.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-4 text-caption text-muted">
                {latestFindings.map((item, idx) => (
                  <li key={`${idx}-${item}`}>{item}</li>
                ))}
              </ul>
            )}
            {latestApp.adminNote && (
              <p className="text-caption text-danger">管理员审核意见：{latestApp.adminNote}</p>
            )}
          </div>
        )}
      </Card>

      {/* 2. 双池收益概览 + 隔离标注 */}
      <section className="space-y-3" aria-label="创作者收益概览">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-section font-semibold text-fg">创作者现金收益池</h3>
            <p className="mt-0.5 text-caption text-muted">
              站点收益独立核算，与算力套餐桶隔离；仅支持站点访客原价直付人民币入账。
            </p>
          </div>
          <Badge tone="info" size="sm" data-testid="site-pay-isolation-badge">
            <ShieldCheck size={12} aria-hidden="true" />
            站点收益独立核算 · 与算力套餐桶隔离
          </Badge>
        </div>

        <StatCardRow cols={4}>
          <StatCard
            label="冻结中（T+3 冷静期）"
            value={formatCentsYuan(account.frozenCents)}
            hint="支付满 72 小时无退款自动解冻"
            icon={Clock}
            tone="warning"
          />
          <StatCard
            label="可结算收益"
            value={formatCentsYuan(account.availableCents)}
            hint="可 0% 转算力或满 ¥100 提现"
            icon={Wallet}
            tone="success"
          />
          <StatCard
            label="提现审核中"
            value={formatCentsYuan(account.withdrawingCents)}
            hint={hasInflightPayout ? "当前有 1 笔在途提现单" : "当前无在途提现"}
            icon={Banknote}
            tone="info"
          />
          <StatCard
            label="累计已转算力 / 已提现"
            value={formatCentsYuan(
              (
                parseCentsBigInt(account.transferredToCreditsCents) +
                parseCentsBigInt(account.withdrawnCents)
              ).toString(),
            )}
            hint={`转算力 ${formatCentsYuan(account.transferredToCreditsCents)} · 提现 ${formatCentsYuan(account.withdrawnCents)}`}
            icon={Coins}
            tone="accent"
          />
        </StatCardRow>

        {riskFrozenCents > 0n && (
          <Alert tone="danger" density="compact" icon={<ShieldAlert size={15} />}>
            当前有 {formatCentsYuan(account.riskFrozenCents)} 收益处于风控冻结状态，暂不可转出或提现。
          </Alert>
        )}

        {/* 3. 双出口操作区 */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Card padding="md" className="flex flex-col justify-between gap-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="oc-icon-badge oc-icon-badge-success size-8 rounded-lg">
                    <ArrowRightLeft size={15} aria-hidden="true" />
                  </span>
                  <h4 className="text-section font-semibold text-fg">0% 手续费单向转入算力钱包</h4>
                </div>
                <Badge tone="success" size="sm">
                  0% 手续费
                </Badge>
              </div>
              <p className="text-meta leading-relaxed text-muted">
                按 1 分 = 1 积分实时单向转入个人算力钱包用于对话与建站消耗；转入后不可逆、不可再提现。
              </p>
              {pendingTransferIntent && (
                <p className="text-caption font-medium text-warning">
                  存在待确认转账意图（{formatCentsYuan(pendingTransferIntent.amountCents)}），点开可安全幂等重试防双转。
                </p>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-caption text-faint">
                可转余额：{formatCentsYuan(account.availableCents)}
              </span>
              <Button
                variant="secondary"
                size="sm"
                disabled={!canMutate || (availableCents <= 0n && !pendingTransferIntent)}
                onClick={openTransferModal}
                data-testid="site-pay-open-transfer-btn"
              >
                {pendingTransferIntent ? "恢复并确认转入" : "转入算力钱包"}
              </Button>
            </div>
          </Card>

          <Card padding="md" className="flex flex-col justify-between gap-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg">
                    <Banknote size={15} aria-hidden="true" />
                  </span>
                  <h4 className="text-section font-semibold text-fg">
                    申请现金提现（{WITHDRAWAL_FEE_PERCENT}% 全包手续费）
                  </h4>
                </div>
                <Badge tone="warning" size="sm">
                  满 ¥100 起提
                </Badge>
              </div>
              <p className="text-meta leading-relaxed text-muted">
                {WITHDRAWAL_FEE_PERCENT}% 全包手续费含通道结算与税费成本；同时限 1 笔在途提现，经 AI 体检与管理员打款后到账。
              </p>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-caption text-faint">
                {hasInflightPayout
                  ? "已有在途提现单审核中"
                  : availableCents < WITHDRAWAL_MIN_CENTS
                    ? "可结算余额未满 ¥100.00"
                    : `可提余额：${formatCentsYuan(account.availableCents)}`}
              </span>
              <Button
                variant="primary"
                size="sm"
                disabled={!canMutate || hasInflightPayout || availableCents < WITHDRAWAL_MIN_CENTS}
                onClick={openWithdrawModal}
                data-testid="site-pay-open-withdraw-btn"
              >
                申请现金提现
              </Button>
            </div>
          </Card>
        </div>
      </section>

      {/* 4. 站点订单流水表 */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/80 px-4 py-3">
          <div>
            <h3 className="text-title font-semibold text-fg">站点收款订单</h3>
            <p className="mt-0.5 text-caption text-muted">共 {ordersTotal} 笔订单记录</p>
          </div>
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
        </div>
        {ordersLoading ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-10 w-full rounded-lg" />
            <Skeleton className="h-10 w-full rounded-lg" />
          </div>
        ) : orders.length === 0 ? (
          <EmptyState
            icon={CreditCard}
            title="暂无收款订单"
            hint="站点开通支付并通过 ctx.pay 创建订单后，流水将实时展示在此处。"
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-body">
              <thead className="bg-sidebar/70 text-left">
                <tr className="border-b border-border/75 text-caption font-semibold text-faint">
                  <th className="whitespace-nowrap px-4 py-2.5">订单号 / 商品</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right">金额</th>
                  <th className="whitespace-nowrap px-3 py-2.5">订单状态</th>
                  <th className="whitespace-nowrap px-3 py-2.5">收益状态</th>
                  <th className="whitespace-nowrap px-3 py-2.5">时间</th>
                  <th className="whitespace-nowrap px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {orders.map((order) => {
                  const st = ORDER_STATUS_META[order.status] ?? {
                    label: order.status,
                    tone: "neutral" as BadgeTone,
                  };
                  const es = EARNING_STATUS_META[order.earningStatus] ?? {
                    label: order.earningStatus,
                    tone: "neutral" as BadgeTone,
                  };
                  const canRefund = canMutate && order.status === "paid";
                  return (
                    <tr key={order.orderNo} className="transition-colors hover:bg-hover/40">
                      <td className="px-4 py-3">
                        <div className="font-medium text-fg">{order.title}</div>
                        <div className="mt-0.5 font-mono text-caption text-faint">
                          {order.orderNo} · SKU {order.sku}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right font-semibold tabular-nums text-fg">
                        {formatCentsYuan(order.amountCents)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3">
                        <Badge tone={st.tone} size="sm">
                          {st.label}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3">
                        <Badge tone={es.tone} size="sm">
                          {es.label}
                        </Badge>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-caption text-muted">
                        <TimeAgo value={order.paidAt ?? order.createdAt} format="relative" />
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right">
                        {canRefund ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setRefundTarget(order);
                              setRefundReason("");
                            }}
                          >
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
        )}
      </Card>

      {/* 5. 提现记录表 */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 px-4 py-3">
          <div>
            <h3 className="text-title font-semibold text-fg">现金提现记录</h3>
            <p className="mt-0.5 text-caption text-muted">
              展示 AI 体检结论、管理员处理意见与打款流水号
            </p>
          </div>
        </div>
        {payouts.length === 0 ? (
          <EmptyState
            icon={Banknote}
            title="暂无提现记录"
            hint="可结算收益满 ¥100.00 后，即可发起现金提现申请。"
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-body">
              <thead className="bg-sidebar/70 text-left">
                <tr className="border-b border-border/75 text-caption font-semibold text-faint">
                  <th className="whitespace-nowrap px-4 py-2.5">提现单号 / 收款账户</th>
                  <th className="whitespace-nowrap px-3 py-2.5 text-right">申请 / 手续费 / 实得</th>
                  <th className="whitespace-nowrap px-3 py-2.5">状态 & AI 初审</th>
                  <th className="whitespace-nowrap px-3 py-2.5">打款流水号 / 审核意见</th>
                  <th className="whitespace-nowrap px-4 py-2.5 text-right">申请时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {payouts.map((payout: CreatorPayoutRequestDto) => {
                  const st = PAYOUT_STATUS_META[payout.status] ?? {
                    label: payout.status,
                    tone: "neutral" as BadgeTone,
                  };
                  const aiBadge = resolveAiRiskBadge(payout.aiRiskLevel);
                  return (
                    <tr key={payout.id} className="transition-colors hover:bg-hover/40">
                      <td className="px-4 py-3">
                        <div className="font-mono text-meta font-medium text-fg">
                          {payout.requestNo}
                        </div>
                        <div className="mt-0.5 text-caption text-muted">
                          {PAYEE_TYPE_LABELS[payout.payeeType]} · {payout.payeeName}（
                          {payout.payeeAccount}）
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                        <div className="font-semibold text-fg">
                          实得 {formatCentsYuan(payout.netCents)}
                        </div>
                        <div className="mt-0.5 text-caption text-faint">
                          申请 {formatCentsYuan(payout.grossCents)} − 手续费（
                          {(payout.feeBps / 100).toFixed(0)}%）
                          {formatCentsYuan(payout.feeCents)}
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={st.tone} size="sm">
                            {st.label}
                          </Badge>
                          <Badge tone={aiBadge.tone} size="sm">
                            {aiBadge.label}
                          </Badge>
                        </div>
                      </td>
                      <td className="max-w-xs px-3 py-3 text-caption">
                        {payout.payoutReference ? (
                          <div className="font-mono font-medium text-success">
                            流水号：{payout.payoutReference}
                          </div>
                        ) : null}
                        {payout.adminNote ? (
                          <div className="mt-0.5 text-muted">意见：{payout.adminNote}</div>
                        ) : null}
                        {!payout.payoutReference && !payout.adminNote && (
                          <span className="text-faint">等待处理</span>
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
        )}
      </Card>

      {/* 弹窗 A：开通申请 */}
      <Modal
        open={applyOpen}
        onOpenChange={setApplyOpen}
        size="lg"
        title="申请开通站点支付"
        description={`为站点「${site.title}」(${site.slug}) 提交收款开通审核`}
        footer={
          <>
            <Button variant="secondary" disabled={applyBusy} onClick={() => setApplyOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={applyBusy}
              onClick={() => void handleSubmitApplication()}
              data-testid="site-pay-apply-submit"
            >
              提交审核
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Alert tone="info" density="compact" live="off" icon={<Bot size={15} />}>
            提交后将先由 Gemini 4 Hydrogen 初审并交管理员终审，仅支持数字服务/工具，禁止实物商品。
          </Alert>
          <Field
            label="站点业务与收款用途说明"
            required
            hint="请说明站点提供什么数字工具、订阅或内容服务，以及付款后交付方式。"
          >
            <Textarea
              rows={3}
              value={businessSummary}
              onChange={(e) => setBusinessSummary(e.target.value)}
              placeholder="例如：提供在线简历优化与 PDF 导出工具，访客按次付费后立即解锁高清导出。"
            />
          </Field>
          <Field label="定价与 SKU 说明" required hint="请列出主要商品档位与单价范围。">
            <Textarea
              rows={2}
              value={pricingDesc}
              onChange={(e) => setPricingDesc(e.target.value)}
              placeholder="例如：单次导出 ¥9.90，月度会员 ¥29.00。"
            />
          </Field>
          <Field label="退款承诺" required hint="清晰说明不支持/支持退款的条件与响应时效。">
            <Textarea
              rows={2}
              value={refundPolicy}
              onChange={(e) => setRefundPolicy(e.target.value)}
              placeholder="例如：数字服务交付失败或重复扣款 7 天内全额原路退款。"
            />
          </Field>
          <Field label="实名联系方式" required hint="用于紧急客诉或风控核验（微信/手机号/邮箱）。">
            <Input
              value={contactInfo}
              onChange={(e) => setContactInfo(e.target.value)}
              placeholder="例如：张三 · 138****8888 / owner@example.com"
            />
          </Field>
        </div>
      </Modal>

      {/* 弹窗 B：0% 手续费单向转入算力钱包 */}
      <Modal
        open={transferOpen}
        onOpenChange={setTransferOpen}
        size="md"
        title="0% 手续费单向转入算力钱包"
        description="按 1 分 = 1 积分实时到账个人算力钱包"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={transferBusy}
              onClick={() => setTransferOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              loading={transferBusy}
              disabled={!transferCentsParsed || transferCentsParsed <= 0n || Boolean(transferValidationError)}
              onClick={() => void handleSubmitTransfer()}
              data-testid="site-pay-transfer-submit"
            >
              确认单向转入
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {pendingTransferIntent && (
            <Alert
              tone="info"
              density="compact"
              icon={<RefreshCw size={15} />}
              title="已恢复待确认转算力意图（安全防双转）"
              data-testid="site-pay-pending-transfer-banner"
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={transferBusy}
                  onClick={discardPendingTransferIntent}
                  data-testid="site-pay-discard-transfer-intent"
                >
                  放弃旧意图
                </Button>
              }
            >
              上次提交（{formatCentsYuan(pendingTransferIntent.amountCents)}）尚未收到最终确认，继续提交将自动复用原幂等键，即使此前已成功也只会返回原结果、不会重复扣款。
            </Alert>
          )}
          <Alert tone="warning" density="compact" live="off" icon={<AlertTriangle size={15} />}>
            本操作单向不可逆：收益转入算力钱包后仅可用于平台算力消费，不可退回收益池，也不可再申请提现。
          </Alert>
          <Field
            label="转入金额（人民币元）"
            htmlFor="site-pay-transfer-yuan"
            required
            error={transferValidationError ?? undefined}
            hint={`当前可结算余额 ${formatCentsYuan(account.availableCents)}`}
          >
            <div className="flex items-center gap-2">
              <Input
                id="site-pay-transfer-yuan"
                value={transferYuan}
                disabled={Boolean(pendingTransferIntent)}
                onChange={(e) => {
                  setTransferYuan(e.target.value);
                  setTransferIdempotencyKey(generateSitePayIdempotencyKey());
                }}
                placeholder="例如：50.00"
                inputMode="decimal"
                aria-label="转入金额"
                aria-invalid={transferValidationError ? true : undefined}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={Boolean(pendingTransferIntent)}
                onClick={() => {
                  setTransferYuan(centsBigIntToYuanInput(availableCents));
                  setTransferIdempotencyKey(generateSitePayIdempotencyKey());
                }}
              >
                全部转入
              </Button>
            </div>
          </Field>

          <div
            className="oc-surface-recessed space-y-2 rounded-xl border border-border/75 p-3.5"
            data-testid="site-pay-transfer-preview"
          >
            <div className="flex items-center justify-between text-meta">
              <span className="text-muted">转出收益</span>
              <span className="font-medium tabular-nums text-fg">
                {formatCentsYuan(transferPreview.amountCents.toString())}
              </span>
            </div>
            <div className="flex items-center justify-between text-meta">
              <span className="text-muted">手续费</span>
              <span className="font-medium text-success">0%（¥0.00）</span>
            </div>
            <div className="flex items-center justify-between border-t border-border/70 pt-2 text-section font-semibold">
              <span className="text-fg">预计到账算力</span>
              <span className="tabular-nums text-success" data-testid="site-pay-transfer-credits">
                +{formatCredits(transferPreview.creditsAdded.toString())} 积分
              </span>
            </div>
          </div>

          <Field label="备注（可选）">
            <Input
              value={transferMemo}
              disabled={Boolean(pendingTransferIntent)}
              onChange={(e) => {
                setTransferMemo(e.target.value);
                setTransferIdempotencyKey(generateSitePayIdempotencyKey());
              }}
              placeholder="例如：补充本月站点 AI 算力"
            />
          </Field>
        </div>
      </Modal>

      {/* 弹窗 C：25% 全包手续费现金提现 */}
      <Modal
        open={withdrawOpen}
        onOpenChange={setWithdrawOpen}
        size="lg"
        title={`申请现金提现（${WITHDRAWAL_FEE_PERCENT}% 全包手续费）`}
        description="单笔满 ¥100.00 起提，精确按整数分计算手续费与实得打款金额"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={withdrawBusy}
              onClick={() => setWithdrawOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              loading={withdrawBusy}
              disabled={
                !withdrawCentsParsed ||
                Boolean(withdrawValidationError) ||
                hasInflightPayout ||
                !payeeName.trim() ||
                !payeeAccount.trim()
              }
              onClick={() => void handleSubmitWithdrawal()}
              data-testid="site-pay-withdraw-submit"
            >
              提交提现申请
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Alert tone="info" density="compact" live="off" icon={<Clock size={15} />}>
            每周/同时限 1 笔在途提现单；修改收款实名将触发人工复核标黄，请确保收款人为创作者本人。
          </Alert>

          <Field
            label="申请提现金额（人民币元）"
            htmlFor="site-pay-withdraw-yuan"
            required
            error={withdrawValidationError ?? undefined}
            hint={`满 ¥100.00 起提 · 当前可结算余额 ${formatCentsYuan(account.availableCents)}`}
          >
            <div className="flex items-center gap-2">
              <Input
                id="site-pay-withdraw-yuan"
                value={withdrawYuan}
                onChange={(e) => setWithdrawYuan(e.target.value)}
                placeholder="例如：100.00"
                inputMode="decimal"
                aria-label="提现金额"
                aria-invalid={withdrawValidationError ? true : undefined}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setWithdrawYuan(centsBigIntToYuanInput(availableCents))}
              >
                全部提现
              </Button>
            </div>
          </Field>

          {/* 实时精确整数分费用分解卡 */}
          <div
            className="oc-surface-recessed space-y-2 rounded-xl border border-border/75 p-3.5"
            data-testid="site-pay-withdraw-preview"
          >
            <div className="flex items-center justify-between text-meta">
              <span className="text-muted">申请金额</span>
              <span className="font-medium tabular-nums text-fg" data-testid="withdraw-gross-value">
                {formatCentsYuan(withdrawPreview.grossCents.toString())}
              </span>
            </div>
            <div className="flex items-center justify-between text-meta">
              <span className="text-muted">{WITHDRAWAL_FEE_PERCENT}% 全包手续费</span>
              <span
                className="font-medium tabular-nums text-warning"
                data-testid="withdraw-fee-value"
              >
                −{formatCentsYuan(withdrawPreview.feeCents.toString())}
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-border/70 pt-2 text-section font-semibold">
              <span className="text-fg">实得打款金额</span>
              <span className="tabular-nums text-success" data-testid="withdraw-net-value">
                {formatCentsYuan(withdrawPreview.netCents.toString())}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="收款方式" required>
              <Select
                aria-label="收款方式"
                value={payeeType}
                onValueChange={(v) => setPayeeType(v as PayeeType)}
                options={PAYEE_TYPE_OPTIONS}
              />
            </Field>
            <Field label="收款人实名姓名" required>
              <Input
                value={payeeName}
                onChange={(e) => setPayeeName(e.target.value)}
                placeholder="与实名认证一致"
              />
            </Field>
          </div>

          {payeeNameWillChange && (
            <Alert tone="warning" density="compact" icon={<AlertTriangle size={15} />}>
              检测到收款实名与上次核验姓名（{account.lastVerifiedPayeeName}）不一致，提交后将自动标黄并触发管理员重点复核。
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="收款账号" required>
              <Input
                value={payeeAccount}
                onChange={(e) => setPayeeAccount(e.target.value)}
                placeholder="微信号 / 支付宝账号 / 银行卡号"
              />
            </Field>
            <Field
              label="开户行（银行卡必填，其它可选）"
              required={payeeType === "bank_personal" || payeeType === "bank_corporate"}
            >
              <Input
                value={payeeBankName}
                onChange={(e) => setPayeeBankName(e.target.value)}
                placeholder="例如：招商银行北京望京支行"
              />
            </Field>
          </div>

          <Field label="给管理员的说明（可选）">
            <Input
              value={creatorNote}
              onChange={(e) => setCreatorNote(e.target.value)}
              placeholder="如有收款账户变更原因，可在此补充说明"
            />
          </Field>
        </div>
      </Modal>

      {/* 弹窗 D：订单退款确认 */}
      <Modal
        open={Boolean(refundTarget)}
        onOpenChange={(open) => {
          if (!open) setRefundTarget(null);
        }}
        size="sm"
        title="发起订单退款"
        description={
          refundTarget
            ? `订单 ${refundTarget.orderNo} · ${refundTarget.title}（${formatCentsYuan(refundTarget.amountCents)}）`
            : undefined
        }
        footer={
          <>
            <Button
              variant="secondary"
              disabled={refundBusy}
              onClick={() => setRefundTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              loading={refundBusy}
              disabled={!refundReason.trim()}
              onClick={() => void handleConfirmRefund()}
            >
              确认退款
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Alert tone="warning" density="compact" live="off" icon={<AlertTriangle size={14} />}>
            提交后将先从您的站点收益池预扣对应金额并标记为「退款处理中」；仅在支付渠道返回成功回执或管理员核验真实退款凭证后才转为「已原路退回」。
          </Alert>
          <Field label="退款原因" required>
            <Textarea
              rows={3}
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value)}
              placeholder="请简述退款原因，例如：买家误购申请取消。"
            />
          </Field>
        </div>
      </Modal>

      {/* 底部接入提示（仅已开通时精简呈现） */}
      {config.paymentStatus === "approved" && (
        <div
          className={cn(
            "oc-surface-recessed flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 px-4 py-3 text-caption text-muted",
          )}
        >
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 size={14} className="text-success" aria-hidden="true" />
            <span>
              站点服务端 API 可调用 <code className="font-mono text-fg">ctx.pay.createOrder()</code>{" "}
              生成访客收银台链接；发版代码变更后将自动触发 AI 指纹复检。
            </span>
          </span>
        </div>
      )}
    </div>
  );
}
