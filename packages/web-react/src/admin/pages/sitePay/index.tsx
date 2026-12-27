import {
  AlertTriangle,
  Banknote,
  Bot,
  CheckCircle2,
  Clock,
  CreditCard,
  FileCode2,
  HandCoins,
  Lock,
  Radar,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Unlock,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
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
  StatusPill,
  Tabs,
  Textarea,
  TimeAgo,
  useToast,
} from "../../../components/ui";
import {
  type AdminPatrolResolveAction,
  type AdminReconcileStalePayoutInput,
  type AdminSiteStatusAction,
  type AiRiskLevel,
  type CreatorPayoutRequestDto,
  type PayeeType,
  type SitePayApplicationDto,
  type SitePayConfigDto,
  type SitePayOrderDto,
  type SitePayPatrolAlertDto,
  type SitePayRefundDto,
  centsBigIntToYuanInput,
  normalizeAiFindings,
  parseCentsBigInt,
  parseYuanInputToCents,
  sitePayChannel,
} from "../../../lib/sitePayApi";
import type { SemanticTone } from "../../../lib/ui/statusTone";
import { cn, formatCentsYuan } from "../../../lib/utils";
import {
  CopyChip,
  FilterBar,
  LevelBadge,
  PageHeader,
  SelectFilter,
  StatCard,
  StatCardRow,
} from "../../components";
import { adminGet, adminSend, apiErrorMessage } from "../../lib/adminApi";
import { getAdminPage } from "../../routesMeta";

const adminSitePayApi = {
  listApplications(opts?: {
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: SitePayApplicationDto[]; total: number }> {
    return adminGet<{ items: SitePayApplicationDto[]; total: number }>(
      "/site-pay/applications",
      opts,
    );
  },
  triggerApplicationAiReview(id: string): Promise<{ application: SitePayApplicationDto }> {
    return adminSend<{ application: SitePayApplicationDto }>(
      "POST",
      `/site-pay/applications/${encodeURIComponent(id)}/ai-review`,
    );
  },
  decideApplication(
    id: string,
    input: {
      decision: "approve" | "reject";
      note?: string;
      singleLimitCents?: string;
      dailyLimitCents?: string;
    },
  ): Promise<{ application: SitePayApplicationDto }> {
    return adminSend<{ application: SitePayApplicationDto }>(
      "POST",
      `/site-pay/applications/${encodeURIComponent(id)}/decide`,
      input,
    );
  },
  updateSiteStatus(
    siteId: string,
    input: {
      action: AdminSiteStatusAction;
      note: string;
      singleLimitCents?: string;
      dailyLimitCents?: string;
    },
  ): Promise<{ config: SitePayConfigDto }> {
    return adminSend<{ config: SitePayConfigDto }>(
      "POST",
      `/site-pay/sites/${encodeURIComponent(siteId)}/status`,
      input,
    );
  },
  runSitePatrol(
    siteId: string,
  ): Promise<{ clean?: boolean; summary?: string; alert?: SitePayPatrolAlertDto }> {
    return adminSend<{ clean?: boolean; summary?: string; alert?: SitePayPatrolAlertDto }>(
      "POST",
      `/site-pay/sites/${encodeURIComponent(siteId)}/patrol`,
    );
  },
  listPayouts(opts?: {
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: CreatorPayoutRequestDto[]; total: number }> {
    return adminGet<{ items: CreatorPayoutRequestDto[]; total: number }>("/site-pay/payouts", opts);
  },
  triggerPayoutAiReview(id: string): Promise<{ payout: CreatorPayoutRequestDto }> {
    return adminSend<{ payout: CreatorPayoutRequestDto }>(
      "POST",
      `/site-pay/payouts/${encodeURIComponent(id)}/ai-review`,
    );
  },
  decidePayout(
    id: string,
    input: {
      decision: "approve" | "reject" | "freeze";
      note?: string;
      payoutReference?: string;
    },
  ): Promise<{ payout: CreatorPayoutRequestDto }> {
    return adminSend<{ payout: CreatorPayoutRequestDto }>(
      "POST",
      `/site-pay/payouts/${encodeURIComponent(id)}/decide`,
      input,
    );
  },
  claimPayout(id: string): Promise<{ payout: CreatorPayoutRequestDto }> {
    return adminSend<{ payout: CreatorPayoutRequestDto }>(
      "POST",
      `/site-pay/payouts/${encodeURIComponent(id)}/claim`,
    );
  },
  reconcileStalePayout(
    id: string,
    input: AdminReconcileStalePayoutInput,
  ): Promise<{ payout: CreatorPayoutRequestDto }> {
    return adminSend<{ payout: CreatorPayoutRequestDto }>(
      "POST",
      `/site-pay/payouts/${encodeURIComponent(id)}/reconcile`,
      input,
    );
  },
  listRefunds(opts?: {
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: SitePayRefundDto[]; total: number }> {
    return adminGet<{ items: SitePayRefundDto[]; total: number }>("/site-pay/refunds", opts);
  },
  confirmManualRefund(
    refundNo: string,
    input: { decision: "confirm" | "fail"; manualReceiptNo?: string; note: string },
  ): Promise<{ order: SitePayOrderDto; refund: SitePayRefundDto }> {
    return adminSend<{ order: SitePayOrderDto; refund: SitePayRefundDto }>(
      "POST",
      `/site-pay/refunds/${encodeURIComponent(refundNo)}/confirm`,
      input,
    );
  },
  initiateOrderRefund(
    orderNo: string,
    reason: string,
  ): Promise<{ order: SitePayOrderDto; refund: SitePayRefundDto }> {
    return adminSend<{ order: SitePayOrderDto; refund: SitePayRefundDto }>(
      "POST",
      `/site-pay/orders/${encodeURIComponent(orderNo)}/refund`,
      { reason },
    );
  },
  listPatrolAlerts(opts?: {
    status?: string;
    severity?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: SitePayPatrolAlertDto[]; total: number }> {
    return adminGet<{ items: SitePayPatrolAlertDto[]; total: number }>("/site-pay/alerts", opts);
  },
  resolvePatrolAlert(
    id: string,
    input: { action: AdminPatrolResolveAction; note: string },
  ): Promise<{ alert: SitePayPatrolAlertDto }> {
    return adminSend<{ alert: SitePayPatrolAlertDto }>(
      "POST",
      `/site-pay/alerts/${encodeURIComponent(id)}/resolve`,
      input,
    );
  },
};

type AdminSitePaySubTab = "applications" | "payouts" | "refunds" | "alerts";
type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

const AI_RISK_STYLE: Record<
  AiRiskLevel,
  { label: string; tone: BadgeTone; dotTone: SemanticTone; boxClass: string }
> = {
  green: {
    label: "绿灯 · 低风险",
    tone: "success",
    dotTone: "done",
    boxClass: "border-success/25 bg-success-soft/30",
  },
  yellow: {
    label: "黄灯 · 需重点复核",
    tone: "warning",
    dotTone: "attention",
    boxClass: "border-warning/35 bg-warning-soft/35",
  },
  red: {
    label: "红灯 · 高风险拦截",
    tone: "danger",
    dotTone: "failed",
    boxClass: "border-danger/35 bg-danger-soft/35",
  },
  unavailable: {
    label: "AI 暂不可用 · 强制人工复审",
    tone: "warning",
    dotTone: "attention",
    boxClass: "border-warning/35 bg-warning-soft/35",
  },
};

const APP_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  ai_reviewing: { label: "AI 初审中", tone: "info" },
  pending_admin: { label: "待管理员审批", tone: "warning" },
  approved: { label: "已批准", tone: "success" },
  auto_renewed: { label: "AI 自动续期", tone: "success" },
  rejected: { label: "已驳回", tone: "danger" },
};

const TRIGGER_KIND_LABELS: Record<string, string> = {
  initial: "首次开通申请",
  resubmit: "修改后重提",
  publish_diff: "发版变更复检",
};

const APP_REC_META: Record<string, { label: string; tone: BadgeTone }> = {
  approve: { label: "AI 建议批准", tone: "success" },
  review: { label: "AI 建议人工复核", tone: "warning" },
  reject: { label: "AI 建议驳回", tone: "danger" },
};

const PAYOUT_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  ai_reviewing: { label: "AI 体检中", tone: "info" },
  pending_admin: { label: "待管理员认领", tone: "warning" },
  paying: { label: "已认领 · 打款中", tone: "info" },
  reconciling: { label: "待对账（认领已超时）", tone: "danger" },
  settled: { label: "已打款", tone: "success" },
  rejected: { label: "已驳回（退回余额）", tone: "danger" },
  frozen: { label: "风控冻结", tone: "danger" },
};

const REFUND_DISPATCH_LABELS: Record<string, string> = {
  unsent: "待发渠道指令",
  dispatched: "已发渠道待回执",
  confirmed: "已获渠道确认",
};

const REFUND_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  refund_pending: { label: "退款处理中（待核验凭证）", tone: "warning" },
  refunded: { label: "已原路退回", tone: "success" },
  failed: { label: "退款失败（已释放预扣）", tone: "danger" },
};

const REFUND_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "refund_pending", label: "退款处理中" },
  { value: "refunded", label: "已原路退回" },
  { value: "failed", label: "退款失败" },
];

const PAYOUT_REC_META: Record<string, { label: string; tone: BadgeTone }> = {
  approve: { label: "建议放款", tone: "success" },
  review: { label: "建议复核", tone: "warning" },
  block: { label: "建议拦截冻结", tone: "danger" },
};

const PAYEE_TYPE_LABELS: Record<PayeeType, string> = {
  wechat: "微信收款",
  alipay: "支付宝",
  bank_personal: "个人银行卡",
  bank_corporate: "对公银行账户",
};

const ALERT_SOURCE_LABELS: Record<string, string> = {
  l1_realtime: "交易波动巡检",
  l2_withdrawal: "提现前 AI 体检",
  l3_periodic: "定期巡检",
  publish_diff: "发版变更巡检",
};

const AUTO_ACTION_LABELS: Record<string, string> = {
  downgraded_to_re_review_required: "历史自动处置：曾暂停收款待复审（现已改为仅提醒）",
  settlement_frozen: "历史自动处置：曾自动冻结结算（现已改为仅提醒）",
  refund_reconciliation_required: "需人工核对渠道退款回执",
  callback_rejected_conflict: "支付回调冲突，已留存待人工核对",
  amount_mismatch_held: "实付金额与订单不一致，已留存待核对",
  late_payment_compensated: "订单超时后到账，已补记待确认",
};

const RISK_LEVEL_LABELS: Record<string, string> = {
  green: "低风险",
  yellow: "中风险（建议关注）",
  red: "高风险（建议核查）",
  unavailable: "AI 检查暂不可用",
};

const ALERT_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  open: { label: "待处理", tone: "warning" },
  resolved: { label: "已解决", tone: "success" },
  dismissed: { label: "已忽略", tone: "neutral" },
};

const SITE_STATUS_ACTION_OPTIONS: Array<{ value: AdminSiteStatusAction; label: string }> = [
  { value: "suspend", label: "暂停站点收款" },
  { value: "revoke", label: "吊销支付权限" },
  { value: "restore", label: "恢复站点收款" },
  { value: "freeze_settlement", label: "冻结站点结算" },
  { value: "unfreeze_settlement", label: "解除结算冻结" },
  { value: "update_limits", label: "仅调整单笔/单日限额" },
];

const APP_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "pending_admin", label: "待管理员审批" },
  { value: "ai_reviewing", label: "AI 初审中" },
  { value: "approved", label: "已批准" },
  { value: "auto_renewed", label: "AI 自动续期" },
  { value: "rejected", label: "已驳回" },
];

const PAYOUT_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "pending_admin", label: "待管理员认领" },
  { value: "paying", label: "已认领 · 打款中" },
  { value: "reconciling", label: "待对账（认领已超时）" },
  { value: "ai_reviewing", label: "AI 体检中" },
  { value: "settled", label: "已打款" },
  { value: "rejected", label: "已驳回" },
  { value: "frozen", label: "风控冻结" },
];

const ALERT_STATUS_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "open", label: "待处理" },
  { value: "resolved", label: "已解决" },
  { value: "dismissed", label: "已忽略" },
];

const ALERT_SEVERITY_FILTER_OPTIONS = [
  { value: "", label: "全部级别" },
  { value: "critical", label: "严重 (critical)" },
  { value: "high", label: "高危 (high)" },
  { value: "warn", label: "警告 (warn)" },
  { value: "info", label: "提示 (info)" },
];

const SNAPSHOT_KEY_LABELS: Record<string, string> = {
  uniqueBuyers30d: "近 30 天独立买家",
  uniqueBuyers: "独立买家数",
  paidOrders30d: "近 30 天成交单数",
  orderCount30d: "近 30 天订单数",
  refundCount30d: "近 30 天退款单数",
  refundRate30d: "近 30 天退款率",
  topBuyerSharePct: "最大单买家占比",
  topBuyerRatio: "最大单买家占比",
  openAlertsCount: "未处理告警数",
  disputeCount30d: "近 30 天争议数",
};

function formatSnapshotEntries(snapshot: Record<string, unknown> | null | undefined): Array<{
  key: string;
  label: string;
  value: string;
}> {
  if (!snapshot || typeof snapshot !== "object") return [];
  const entries: Array<{ key: string; label: string; value: string }> = [];
  for (const [key, raw] of Object.entries(snapshot)) {
    if (raw === null || raw === undefined || raw === "") continue;
    const label = SNAPSHOT_KEY_LABELS[key] ?? key;
    let value: string;
    if (typeof raw === "boolean") {
      value = raw ? "是" : "否";
    } else if (typeof raw === "number") {
      value = String(raw);
    } else if (typeof raw === "string") {
      value = /cents$/i.test(key) && /^-?\d+$/.test(raw) ? formatCentsYuan(raw) : raw;
    } else {
      value = JSON.stringify(raw);
    }
    entries.push({ key, label, value });
    if (entries.length >= 8) break;
  }
  return entries;
}

function shortHash(hash: string | null | undefined): string {
  if (!hash) return "无";
  return hash.length > 14 ? `${hash.slice(0, 14)}…` : hash;
}

const ALERT_TECHNICAL_KEY_LABELS: Record<string, string> = {
  contentSha256: "当前页面指纹",
  previousContentSha256: "上次页面指纹",
  serverApiSha256: "当前接口指纹",
  previousServerApiSha256: "上次接口指纹",
  scriptSha256: "当前脚本指纹",
  previousScriptSha256: "上次脚本指纹",
  hasSubstantiveEvidence: "发版比对材料完整",
  orderNo: "触发订单号",
  eventSeq: "风控序号",
};

export interface PartitionedAlertEvidence {
  summaryItems: Array<{ key: string; label: string; value: string }>;
  findings: Array<{ title: string; detail: string }>;
  technicalItems: Array<{ key: string; label: string; value: string }>;
}

export function partitionAlertEvidence(
  evidence: Record<string, unknown> | null | undefined,
): PartitionedAlertEvidence {
  const summaryItems: Array<{ key: string; label: string; value: string }> = [];
  const findings: Array<{ title: string; detail: string }> = [];
  const technicalItems: Array<{ key: string; label: string; value: string }> = [];
  if (!evidence || typeof evidence !== "object") {
    return { summaryItems, findings, technicalItems };
  }

  const pushSummary = (key: string, label: string, value: string) => {
    summaryItems.push({ key, label, value });
  };

  for (const [key, raw] of Object.entries(evidence)) {
    if (raw === null || raw === undefined || raw === "") continue;

    if (key === "findings" && Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const title = typeof rec.title === "string" ? rec.title.trim() : "";
        const detail = typeof rec.detail === "string" ? rec.detail.trim() : "";
        if (title || detail) {
          findings.push({ title: title || "关注项", detail });
        }
      }
      continue;
    }

    if (key === "metrics30d" && typeof raw === "object" && !Array.isArray(raw)) {
      const m = raw as Record<string, unknown>;
      if (typeof m.paidOrderCount === "number") {
        pushSummary("m30_orders", "近 30 天订单", `${m.paidOrderCount} 笔`);
      }
      if (typeof m.paidGrossCents === "string" && /^-?\d+$/.test(m.paidGrossCents)) {
        pushSummary("m30_gross", "近 30 天成交", formatCentsYuan(m.paidGrossCents));
      }
      if (typeof m.uniqueBuyerCount === "number") {
        pushSummary("m30_buyers", "近 30 天买家", `${m.uniqueBuyerCount} 人`);
      }
      if (typeof m.refundOrderCount === "number") {
        pushSummary("m30_refunds", "近 30 天退款", `${m.refundOrderCount} 笔`);
      }
      continue;
    }

    if (key === "aiRiskLevel" || key === "riskLevel") {
      const val = String(raw);
      pushSummary(key, "风险参考", RISK_LEVEL_LABELS[val] ?? val);
      continue;
    }
    if (key === "contentChanged" && typeof raw === "boolean") {
      pushSummary(key, "页面内容变更", raw ? "是" : "否");
      continue;
    }
    if (key === "serverApiChanged" && typeof raw === "boolean") {
      pushSummary(key, "服务端接口变更", raw ? "是" : "否");
      continue;
    }
    if (key === "scriptChanged" && typeof raw === "boolean") {
      pushSummary(key, "前端脚本变更", raw ? "是" : "否");
      continue;
    }
    if (key === "sameBuyerCount24h" && typeof raw === "number") {
      pushSummary(key, "同买家 24h 下单", `${raw} 笔`);
      continue;
    }
    if (key === "sameBuyerAmountCents24h" && typeof raw === "string" && /^-?\d+$/.test(raw)) {
      pushSummary(key, "同买家 24h 金额", formatCentsYuan(raw));
      continue;
    }
    if (key === "todayPaidCents" && typeof raw === "string" && /^-?\d+$/.test(raw)) {
      pushSummary(key, "今日成交额", formatCentsYuan(raw));
      continue;
    }
    if (key === "prev7dDailyAvgCents" && typeof raw === "string" && /^-?\d+$/.test(raw)) {
      pushSummary(key, "前 7 日日均", formatCentsYuan(raw));
      continue;
    }
    if (key === "refundCount30d" && typeof raw === "number") {
      pushSummary(key, "近 30 天退款", `${raw} 笔`);
      continue;
    }

    const techLabel = ALERT_TECHNICAL_KEY_LABELS[key] ?? SNAPSHOT_KEY_LABELS[key] ?? key;
    let techValue: string;
    if (typeof raw === "boolean") {
      techValue = raw ? "是" : "否";
    } else if (typeof raw === "number") {
      techValue = String(raw);
    } else if (typeof raw === "string") {
      if (/cents$/i.test(key) && /^-?\d+$/.test(raw)) {
        techValue = formatCentsYuan(raw);
      } else if (/sha256$/i.test(key)) {
        techValue = shortHash(raw);
      } else {
        techValue = raw;
      }
    } else {
      techValue = JSON.stringify(raw);
    }
    technicalItems.push({ key, label: techLabel, value: techValue });
  }

  return { summaryItems, findings, technicalItems };
}

// ─── AI 白话检视卡：入口关（站点支付申请） ───────────────────────────────

export function ApplicationAiReviewCard({
  application,
  busy = false,
  onRetriggerAi,
  onApprove,
  onReject,
  onManageSite,
}: {
  application: SitePayApplicationDto;
  busy?: boolean;
  onRetriggerAi?: () => void;
  onApprove?: () => void;
  onReject?: () => void;
  onManageSite?: () => void;
}) {
  const appStatus = APP_STATUS_META[application.status] ?? {
    label: application.status,
    tone: "neutral" as BadgeTone,
  };
  const riskLevel: AiRiskLevel = application.aiRiskLevel ?? "unavailable";
  const riskStyle = AI_RISK_STYLE[riskLevel] ?? AI_RISK_STYLE.unavailable;
  const recMeta = application.aiRecommendation ? APP_REC_META[application.aiRecommendation] : null;
  const findings = normalizeAiFindings(application.aiFindings);
  const isAiReviewing = application.status === "ai_reviewing";
  const canDecide = application.status === "pending_admin";
  const canRetriggerAi =
    application.status === "ai_reviewing" || application.status === "pending_admin";

  return (
    <Card padding="lg" className="space-y-4" data-testid="admin-app-ai-card">
      {/* 头部信息 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-title font-semibold text-fg">{application.slug}</span>
            <Badge tone="neutral" size="sm">
              {TRIGGER_KIND_LABELS[application.triggerKind] ?? application.triggerKind}
            </Badge>
            <Badge tone={appStatus.tone} size="sm">
              {appStatus.label}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-faint">
            <span>站长 UID #{application.ownerUserId}</span>
            <span>申请单 {application.id.slice(0, 8)}</span>
            {application.reviewVersion !== undefined && (
              <span>审核版本 v{application.reviewVersion}</span>
            )}
            <span>
              提交于 <TimeAgo value={application.createdAt} format="relative" />
            </span>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {onRetriggerAi && canRetriggerAi && (
            <Button variant="secondary" size="sm" loading={busy} onClick={onRetriggerAi}>
              <Bot size={14} aria-hidden="true" />
              重新 AI 初审
            </Button>
          )}
          {onManageSite && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={onManageSite}>
              <SlidersHorizontal size={14} aria-hidden="true" />
              站点管控
            </Button>
          )}
        </div>
      </div>

      {/* 站长申报信息 */}
      <dl className="oc-surface-recessed grid grid-cols-1 gap-3 rounded-xl p-3.5 text-meta sm:grid-cols-2">
        <div>
          <dt className="text-caption font-medium text-faint">用途说明</dt>
          <dd className="mt-1 leading-relaxed text-fg">{application.businessSummary}</dd>
        </div>
        <div>
          <dt className="text-caption font-medium text-faint">定价说明</dt>
          <dd className="mt-1 leading-relaxed text-fg">{application.pricingDesc}</dd>
        </div>
        <div>
          <dt className="text-caption font-medium text-faint">退款承诺</dt>
          <dd className="mt-1 leading-relaxed text-fg">{application.refundPolicy}</dd>
        </div>
        <div>
          <dt className="text-caption font-medium text-faint">实名联系方式</dt>
          <dd className="mt-1 leading-relaxed text-fg">{application.contactInfo}</dd>
        </div>
      </dl>

      {/* AI 白话检视区 */}
      <div className={cn("space-y-3 rounded-xl border p-3.5", riskStyle.boxClass)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-meta font-semibold text-fg">
              <StatusPill tone={riskStyle.dotTone} variant="dot" decorative />
              <span>AI 白话初审结论</span>
            </span>
            <Badge tone={riskStyle.tone} size="sm" data-testid="admin-app-risk-badge">
              {riskStyle.label}
            </Badge>
            {recMeta && (
              <Badge tone={recMeta.tone} size="sm">
                {recMeta.label}
              </Badge>
            )}
          </div>
          <span className="inline-flex items-center gap-1 font-mono text-caption text-muted">
            <Bot size={12} aria-hidden="true" />
            {application.aiModel || "antigravity-gemini-4-neon"}
          </span>
        </div>

        <p className="text-body leading-relaxed text-fg">
          {application.aiSummary?.trim() ||
            "尚未生成 AI 白话摘要（或 AI 通道暂不可用），请按 fail-closed 原则由管理员人工核查站点后决策。"}
        </p>

        {findings.length > 0 && (
          <div className="space-y-1">
            <p className="text-caption font-semibold text-muted">风险与核验要点</p>
            <ul className="list-disc space-y-1 pl-4 text-meta leading-relaxed text-fg">
              {findings.map((finding, idx) => (
                <li key={`${idx}-${finding}`}>{finding}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/60 pt-2.5 text-caption text-muted">
          <span className="inline-flex items-center gap-1 font-mono">
            <FileCode2 size={12} aria-hidden="true" />
            静态指纹 {shortHash(application.contentSha256)}
          </span>
          <span className="font-mono">服务端指纹 {shortHash(application.serverApiSha256)}</span>
          <span className="font-mono">Edge Rev #{application.edgeRevision}</span>
          {(application.aiSuggestedSingleLimitCents || application.aiSuggestedDailyLimitCents) && (
            <span className="font-medium text-fg">
              建议限额：单笔{" "}
              {application.aiSuggestedSingleLimitCents
                ? formatCentsYuan(application.aiSuggestedSingleLimitCents)
                : "¥200.00"}{" "}
              / 单日{" "}
              {application.aiSuggestedDailyLimitCents
                ? formatCentsYuan(application.aiSuggestedDailyLimitCents)
                : "¥2,000.00"}
            </span>
          )}
        </div>
      </div>

      {/* 审批操作或已裁决摘要（#03：ai_reviewing 态严禁直接批准） */}
      {isAiReviewing ? (
        <Alert
          tone="info"
          density="compact"
          live="off"
          icon={<Clock size={15} />}
          data-testid="admin-app-ai-pending-notice"
        >
          本轮 AI 初审尚未完成，须等待 AI 结论落盘为「待管理员审批」后再执行批准或驳回。
        </Alert>
      ) : canDecide ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/70 pt-3">
          {onReject && (
            <Button variant="danger" size="sm" disabled={busy} onClick={onReject}>
              <XCircle size={14} aria-hidden="true" />
              驳回申请
            </Button>
          )}
          {onApprove && (
            <Button variant="primary" size="sm" disabled={busy} onClick={onApprove}>
              <CheckCircle2 size={14} aria-hidden="true" />
              批准并设置限额
            </Button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5 text-caption text-muted">
          <span>
            终审结论：{application.adminDecision || appStatus.label}
            {application.adminNote ? ` · 备注：${application.adminNote}` : ""}
          </span>
          {application.decidedAt && (
            <span>
              处理于 <TimeAgo value={application.decidedAt} format="relative" />
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

// ─── AI 白话检视卡：出口关（创作者提现审批） ─────────────────────────────

export function PayoutAiReviewCard({
  payout,
  currentAdminId = null,
  busy = false,
  onRetriggerAi,
  onClaim,
  onApprove,
  onReject,
  onFreeze,
  onReconcileConfirmPaid,
  onReconcileUnpaidReopen,
}: {
  payout: CreatorPayoutRequestDto;
  currentAdminId?: number | null;
  busy?: boolean;
  onRetriggerAi?: () => void;
  onClaim?: () => void;
  onApprove?: () => void;
  onReject?: () => void;
  onFreeze?: () => void;
  onReconcileConfirmPaid?: () => void;
  onReconcileUnpaidReopen?: () => void;
}) {
  const statusMeta = PAYOUT_STATUS_META[payout.status] ?? {
    label: payout.status,
    tone: "neutral" as BadgeTone,
  };
  const riskLevel: AiRiskLevel = payout.aiRiskLevel ?? "unavailable";
  const riskStyle = AI_RISK_STYLE[riskLevel] ?? AI_RISK_STYLE.unavailable;
  const recMeta = payout.aiRecommendation ? PAYOUT_REC_META[payout.aiRecommendation] : null;
  const findings = normalizeAiFindings(payout.aiFindings);
  const snapshotItems = formatSnapshotEntries(payout.aiSnapshot);

  const isAiReviewing = payout.status === "ai_reviewing";
  const isPendingAdmin = payout.status === "pending_admin";
  const isPaying = payout.status === "paying";
  const canRetriggerAi = isAiReviewing || isPendingAdmin;
  const claimExpired = Boolean(
    payout.claimExpiresAt && new Date(payout.claimExpiresAt).getTime() <= Date.now(),
  );
  const isReconciling = payout.status === "reconciling" || (isPaying && claimExpired);
  const claimedByMe = Boolean(
    isPaying &&
      !claimExpired &&
      payout.claimedByAdminId != null &&
      currentAdminId != null &&
      payout.claimedByAdminId === currentAdminId,
  );
  const claimedByOtherActive = Boolean(isPaying && !claimExpired && !claimedByMe);

  return (
    <Card padding="lg" className="space-y-4" data-testid="admin-payout-ai-card">
      {/* 头部 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CopyChip value={payout.requestNo} />
            <Badge tone={statusMeta.tone} size="sm">
              {statusMeta.label}
            </Badge>
            {payout.payeeNameChanged && (
              <Badge tone="warning" size="sm">
                <AlertTriangle size={11} aria-hidden="true" />
                收款实名变更
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-faint">
            <span>创作者 UID #{payout.userId}</span>
            {payout.reviewVersion !== undefined && <span>体检版本 v{payout.reviewVersion}</span>}
            <span>
              申请于 <TimeAgo value={payout.createdAt} format="relative" />
            </span>
          </div>
        </div>
        {onRetriggerAi && canRetriggerAi && (
          <Button variant="secondary" size="sm" loading={busy} onClick={onRetriggerAi}>
            <Bot size={14} aria-hidden="true" />
            重新 AI 体检
          </Button>
        )}
      </div>

      {/* 收款实名变更标黄预警 */}
      {payout.payeeNameChanged && (
        <Alert
          tone="warning"
          density="compact"
          icon={<AlertTriangle size={15} />}
          title="收款实名突变预警"
          data-testid="admin-payout-name-changed-alert"
        >
          本次提现填写的实名姓名（{payout.payeeName}）与历史已核验收款姓名不一致，请人工核验本人身份与收款凭证后再决定是否放款。
        </Alert>
      )}

      {/* 一行金额核对条：申请 / 手续费 / 实付打款 */}
      <div
        className="oc-surface-recessed grid grid-cols-1 gap-3 rounded-xl border border-border/75 p-3.5 sm:grid-cols-3"
        data-testid="admin-payout-reconcile"
      >
        <div>
          <p className="text-caption text-faint">申请提现金额</p>
          <p className="mt-1 text-title font-semibold tabular-nums text-fg">
            {formatCentsYuan(payout.grossCents)}
          </p>
        </div>
        <div>
          <p className="text-caption text-faint">
            全包手续费（{(payout.feeBps / 100).toFixed(0)}%）
          </p>
          <p className="mt-1 text-title font-semibold tabular-nums text-warning">
            −{formatCentsYuan(payout.feeCents)}
          </p>
        </div>
        <div>
          <p className="text-caption text-faint">实付打款金额</p>
          <p className="mt-1 text-title font-semibold tabular-nums text-success">
            {formatCentsYuan(payout.netCents)}
          </p>
        </div>
      </div>

      {/* 收款账户详情 */}
      <div className="oc-surface-recessed flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl px-3.5 py-2.5 text-meta">
        <span>
          <span className="text-faint">渠道：</span>
          <span className="font-medium text-fg">{PAYEE_TYPE_LABELS[payout.payeeType]}</span>
        </span>
        <span>
          <span className="text-faint">实名：</span>
          <span className="font-medium text-fg">{payout.payeeName}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="text-faint">账号：</span>
          <CopyChip value={payout.payeeAccount} />
        </span>
        {payout.payeeBankName && (
          <span>
            <span className="text-faint">开户行：</span>
            <span className="text-fg">{payout.payeeBankName}</span>
          </span>
        )}
        {payout.creatorNote && (
          <span className="text-muted">创作者备注：{payout.creatorNote}</span>
        )}
      </div>

      {/* AI 白话体检检视卡 */}
      <div className={cn("space-y-3 rounded-xl border p-3.5", riskStyle.boxClass)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-meta font-semibold text-fg">
              <StatusPill tone={riskStyle.dotTone} variant="dot" decorative />
              <span>AI 放款前体检（出口关）</span>
            </span>
            <Badge tone={riskStyle.tone} size="sm" data-testid="admin-payout-risk-badge">
              {riskStyle.label}
            </Badge>
            {recMeta && (
              <Badge tone={recMeta.tone} size="sm" data-testid="admin-payout-rec-badge">
                {recMeta.label}
              </Badge>
            )}
          </div>
          <span className="inline-flex items-center gap-1 font-mono text-caption text-muted">
            <Bot size={12} aria-hidden="true" />
            {payout.aiModel || "antigravity-gemini-4-neon"}
          </span>
        </div>

        <p className="text-body leading-relaxed text-fg">
          {payout.aiSummary?.trim() ||
            "尚未完成 AI 放款前体检（或 AI 暂不可用），请人工核查近 30 天买家分散度、退款率及站点现况后处理。"}
        </p>

        {findings.length > 0 && (
          <ul className="list-disc space-y-1 pl-4 text-meta leading-relaxed text-fg">
            {findings.map((finding, idx) => (
              <li key={`${idx}-${finding}`}>{finding}</li>
            ))}
          </ul>
        )}

        {snapshotItems.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5">
            {snapshotItems.map((item) => (
              <span
                key={item.key}
                className="rounded-lg border border-border/70 bg-surface/80 px-2.5 py-1 text-caption text-muted"
              >
                {item.label}：<strong className="tabular-nums text-fg">{item.value}</strong>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 两步打款状态区（#03 禁 ai_reviewing 直接批准；#04 先认领 paying 再由本人录入唯一流水号） */}
      {isAiReviewing ? (
        <Alert
          tone="info"
          density="compact"
          live="off"
          icon={<Clock size={15} />}
          data-testid="admin-payout-ai-pending-notice"
        >
          AI 放款前体检进行中，须等待本轮体检落盘后方可认领打款或驳回。
        </Alert>
      ) : isPendingAdmin ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
          <span className="text-caption text-muted">
            第一步：请先原子认领锁定本单，确认归属您名下后再执行线下打款。
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {onFreeze && (
              <Button variant="danger" size="sm" disabled={busy} onClick={onFreeze}>
                <ShieldOff size={14} aria-hidden="true" />
                风控冻结并熔断站点
              </Button>
            )}
            {onReject && (
              <Button variant="secondary" size="sm" disabled={busy} onClick={onReject}>
                <XCircle size={14} aria-hidden="true" />
                一般驳回（退回余额）
              </Button>
            )}
            {onClaim && (
              <Button
                variant="primary"
                size="sm"
                loading={busy}
                onClick={onClaim}
                data-testid="admin-payout-claim-btn"
              >
                <HandCoins size={14} aria-hidden="true" />
                认领打款（锁定本单）
              </Button>
            )}
          </div>
        </div>
      ) : isReconciling ? (
        <div className="space-y-3 border-t border-border/70 pt-3">
          <Alert
            tone="danger"
            density="compact"
            live="off"
            icon={<AlertTriangle size={15} />}
            title="认领已超时 · 已进入待对账态"
            data-testid="admin-payout-reconcile-banner"
          >
            原认领人（管理员 #{payout.claimedByAdminId ?? "未知"}）未在锁定期内回填打款结果。此时线下是否已出款状态未知，严禁第二人直接重新认领打款或直接驳回退回余额；请先核对银行/支付渠道账单，再选择对账结案或核实未出款解锁。
          </Alert>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {onReconcileUnpaidReopen && (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={onReconcileUnpaidReopen}
                data-testid="admin-payout-reconcile-reopen-btn"
              >
                <Unlock size={14} aria-hidden="true" />
                核实未出款 · 解锁重开
              </Button>
            )}
            {onReconcileConfirmPaid && (
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={onReconcileConfirmPaid}
                data-testid="admin-payout-reconcile-paid-btn"
              >
                <CheckCircle2 size={14} aria-hidden="true" />
                确认银行已打款（填唯一流水号结案）
              </Button>
            )}
          </div>
        </div>
      ) : isPaying ? (
        <div className="space-y-3 border-t border-border/70 pt-3">
          <Alert
            tone={claimedByMe ? "info" : "warning"}
            density="compact"
            live="off"
            icon={<Lock size={15} />}
            data-testid="admin-payout-claim-banner"
          >
            {claimedByMe ? (
              <span>
                已由您（管理员 #{payout.claimedByAdminId}）排他认领打款；请完成线下打款后在锁定期内录入唯一流水号核销。
              </span>
            ) : (
              <span>
                该笔提现正由管理员 #{payout.claimedByAdminId ?? "未知"} 排他认领打款中，锁定期间禁止重复线下打款或核销。
              </span>
            )}
          </Alert>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {claimedByMe && !claimedByOtherActive ? (
              <>
                {onFreeze && (
                  <Button variant="danger" size="sm" disabled={busy} onClick={onFreeze}>
                    <ShieldOff size={14} aria-hidden="true" />
                    风控冻结并熔断站点
                  </Button>
                )}
                {onReject && (
                  <Button variant="secondary" size="sm" disabled={busy} onClick={onReject}>
                    <XCircle size={14} aria-hidden="true" />
                    一般驳回（退回余额）
                  </Button>
                )}
                {onApprove && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy}
                    onClick={onApprove}
                    data-testid="admin-payout-confirm-btn"
                  >
                    <CheckCircle2 size={14} aria-hidden="true" />
                    录入唯一流水号并确认打款
                  </Button>
                )}
              </>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5 text-caption text-muted">
          <div className="flex flex-wrap items-center gap-3">
            {payout.payoutReference && (
              <span className="font-mono font-medium text-success">
                打款流水号：{payout.payoutReference}
              </span>
            )}
            {payout.adminNote && <span>处理备注：{payout.adminNote}</span>}
          </div>
          {payout.decidedAt && (
            <span>
              处理于 <TimeAgo value={payout.decidedAt} format="relative" />
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

// ─── 退款凭证核验卡（修 #01 P0） ─────────────────────────────────────────

export function RefundVerifyCard({
  refund,
  busy = false,
  onConfirm,
  onMarkFailed,
}: {
  refund: SitePayRefundDto;
  busy?: boolean;
  onConfirm?: () => void;
  onMarkFailed?: () => void;
}) {
  const stMeta = REFUND_STATUS_META[refund.status] ?? {
    label: refund.status,
    tone: "neutral" as BadgeTone,
  };
  const isPending = refund.status === "refund_pending";
  const isManualProvider = sitePayChannel(refund.provider)?.manualRefund;

  return (
    <Card padding="lg" className="space-y-3" data-testid="admin-refund-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CopyChip value={refund.refundNo} />
            <Badge tone={stMeta.tone} size="sm" data-testid="admin-refund-status-badge">
              {stMeta.label}
            </Badge>
            <Badge tone="neutral" size="sm">
              渠道 {refund.provider}
            </Badge>
            {refund.dispatchState && (
              <Badge tone="info" size="sm">
                {REFUND_DISPATCH_LABELS[refund.dispatchState] ?? refund.dispatchState}
              </Badge>
            )}
            <Badge tone="neutral" size="sm">
              预扣池 {refund.sourceBucket === "frozen" ? "T+3 冻结池" : "可结算余额"}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-faint">
            <span className="font-mono">订单号：{refund.orderNo}</span>
            <span>站长 UID #{refund.ownerUserId}</span>
            <span>
              发起于 <TimeAgo value={refund.createdAt} format="relative" />
            </span>
          </div>
        </div>
        <div className="text-right">
          <p className="text-caption text-faint">退款金额</p>
          <p className="text-title font-semibold tabular-nums text-fg">
            {formatCentsYuan(refund.amountCents)}
          </p>
        </div>
      </div>

      <div className="oc-surface-recessed space-y-1.5 rounded-xl p-3 text-meta">
        <div>
          <span className="text-faint">退款原因：</span>
          <span className="text-fg">{refund.reason}</span>
        </div>
        {refund.providerRefundId && (
          <div className="font-mono text-caption text-muted">
            渠道退款单号：{refund.providerRefundId}
          </div>
        )}
        {refund.manualReceiptNo && (
          <div className="font-mono text-caption text-success">
            人工退款凭证号：{refund.manualReceiptNo}
          </div>
        )}
        {refund.failureReason && (
          <div className="text-caption text-danger">失败说明：{refund.failureReason}</div>
        )}
      </div>

      {isPending ? (
        isManualProvider ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
            <span className="text-caption text-muted">
              虎皮椒人工退款单须在渠道完成退款并录入唯一回执凭证后，方可确认落终态「已原路退回」。
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {onMarkFailed && (
                <Button variant="secondary" size="sm" disabled={busy} onClick={onMarkFailed}>
                  <XCircle size={14} aria-hidden="true" />
                  标记退款失败（释放预扣）
                </Button>
              )}
              {onConfirm && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={onConfirm}
                  data-testid="admin-refund-confirm-btn"
                >
                  <Receipt size={14} aria-hidden="true" />
                  录入凭证并确认已退款
                </Button>
              )}
            </div>
          </div>
        ) : (
          <Alert
            tone="info"
            density="compact"
            live="off"
            icon={<Clock size={15} />}
            data-testid="admin-refund-auto-provider-notice"
          >
            自动渠道（{refund.provider}）对账中：系统将通过定时任务自动向支付渠道查单/幂等补发，等待渠道真实退款回执，不可通过常规人工按钮随意释放预扣余额。
          </Alert>
        )
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2 text-caption text-muted">
          <span>
            {refund.confirmedBy ? `核验管理员 UID #${refund.confirmedBy}` : "渠道自动同步完成"}
          </span>
          {refund.completedAt && (
            <span>
              完成于 <TimeAgo value={refund.completedAt} format="relative" />
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

// ─── 管理后台主页面：站点支付与结算 ──────────────────────────────────────

export function SitePayAdminPage() {
  const toast = useToast();
  const pageMeta = getAdminPage("sitePay");
  const [subTab, setSubTab] = useState<AdminSitePaySubTab>("applications");
  const [currentAdminId, setCurrentAdminId] = useState<number | null>(null);

  // Tab 1: 站点支付申请
  const [apps, setApps] = useState<SitePayApplicationDto[]>([]);
  const [appsTotal, setAppsTotal] = useState(0);
  const [appStatusFilter, setAppStatusFilter] = useState("");
  const [appsLoading, setAppsLoading] = useState(true);

  // Tab 2: 创作者提现
  const [payouts, setPayouts] = useState<CreatorPayoutRequestDto[]>([]);
  const [payoutsTotal, setPayoutsTotal] = useState(0);
  const [payoutStatusFilter, setPayoutStatusFilter] = useState("");
  const [payoutsLoading, setPayoutsLoading] = useState(true);

  // Tab 3: 退款凭证核验
  const [refunds, setRefunds] = useState<SitePayRefundDto[]>([]);
  const [refundsTotal, setRefundsTotal] = useState(0);
  const [refundStatusFilter, setRefundStatusFilter] = useState("refund_pending");
  const [refundsLoading, setRefundsLoading] = useState(true);

  // Tab 4: 巡检告警
  const [alerts, setAlerts] = useState<SitePayPatrolAlertDto[]>([]);
  const [alertsTotal, setAlertsTotal] = useState(0);
  const [alertStatusFilter, setAlertStatusFilter] = useState("open");
  const [alertSeverityFilter, setAlertSeverityFilter] = useState("");
  const [alertsLoading, setAlertsLoading] = useState(true);

  const [busyId, setBusyId] = useState<string | null>(null);

  // 弹窗状态：审批申请
  const [approveAppTarget, setApproveAppTarget] = useState<SitePayApplicationDto | null>(null);
  const [approveSingleYuan, setApproveSingleYuan] = useState("200");
  const [approveDailyYuan, setApproveDailyYuan] = useState("2000");
  const [approveAppNote, setApproveAppNote] = useState("");

  const [rejectAppTarget, setRejectAppTarget] = useState<SitePayApplicationDto | null>(null);
  const [rejectAppNote, setRejectAppNote] = useState("");

  // 弹窗状态：站点管控（暂停/吊销/限额/冻结）
  const [manageSiteTarget, setManageSiteTarget] = useState<{
    siteId: string;
    slug: string;
  } | null>(null);
  const [siteAction, setSiteAction] = useState<AdminSiteStatusAction>("suspend");
  const [siteActionNote, setSiteActionNote] = useState("");
  const [siteSingleYuan, setSiteSingleYuan] = useState("200");
  const [siteDailyYuan, setSiteDailyYuan] = useState("2000");

  // 弹窗状态：提现审批（approve / reject / freeze）
  const [payoutActionModal, setPayoutActionModal] = useState<{
    payout: CreatorPayoutRequestDto;
    decision: "approve" | "reject" | "freeze";
  } | null>(null);
  const [payoutRefInput, setPayoutRefInput] = useState("");
  const [payoutNoteInput, setPayoutNoteInput] = useState("");

  // 弹窗状态：超时认领提现对账（#04 confirm_paid / confirm_unpaid_reopen）
  const [reconcileModal, setReconcileModal] = useState<{
    payout: CreatorPayoutRequestDto;
    action: "confirm_paid" | "confirm_unpaid_reopen";
  } | null>(null);
  const [reconcileRefInput, setReconcileRefInput] = useState("");
  const [reconcileNoteInput, setReconcileNoteInput] = useState("");

  // 弹窗状态：退款凭证核验与管理员发起退款
  const [refundActionModal, setRefundActionModal] = useState<{
    refund: SitePayRefundDto;
    decision: "confirm" | "fail";
  } | null>(null);
  const [refundReceiptInput, setRefundReceiptInput] = useState("");
  const [refundNoteInput, setRefundNoteInput] = useState("");
  const [adminRefundModalOpen, setAdminRefundModalOpen] = useState(false);
  const [adminRefundOrderNo, setAdminRefundOrderNo] = useState("");
  const [adminRefundReason, setAdminRefundReason] = useState("");

  // 弹窗状态：告警处置
  const [alertActionModal, setAlertActionModal] = useState<{
    alert: SitePayPatrolAlertDto;
    action: AdminPatrolResolveAction;
  } | null>(null);
  const [alertNoteInput, setAlertNoteInput] = useState("");

  useEffect(() => {
    let alive = true;
    adminGet<{ id?: string | number; user?: { id?: string | number } }>("/api/me")
      .then((me) => {
        if (!alive) return;
        const rawId = me?.user?.id ?? me?.id;
        const num = Number(rawId);
        if (Number.isSafeInteger(num) && num > 0) setCurrentAdminId(num);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const loadApplications = useCallback(async () => {
    setAppsLoading(true);
    try {
      const res = await adminSitePayApi.listApplications({
        status: appStatusFilter || undefined,
        limit: 50,
        offset: 0,
      });
      setApps(res.items);
      setAppsTotal(res.total);
    } catch (e) {
      toast(apiErrorMessage(e, "加载站点支付审批列表失败"), "error");
    } finally {
      setAppsLoading(false);
    }
  }, [appStatusFilter, toast]);

  const loadPayouts = useCallback(async () => {
    setPayoutsLoading(true);
    try {
      const res = await adminSitePayApi.listPayouts({
        status: payoutStatusFilter || undefined,
        limit: 50,
        offset: 0,
      });
      setPayouts(res.items);
      setPayoutsTotal(res.total);
    } catch (e) {
      toast(apiErrorMessage(e, "加载创作者提现审批列表失败"), "error");
    } finally {
      setPayoutsLoading(false);
    }
  }, [payoutStatusFilter, toast]);

  const loadRefunds = useCallback(async () => {
    setRefundsLoading(true);
    try {
      const res = await adminSitePayApi.listRefunds({
        status: refundStatusFilter || undefined,
        limit: 50,
        offset: 0,
      });
      setRefunds(res.items);
      setRefundsTotal(res.total);
    } catch (e) {
      toast(apiErrorMessage(e, "加载退款凭证队列失败"), "error");
    } finally {
      setRefundsLoading(false);
    }
  }, [refundStatusFilter, toast]);

  const loadAlerts = useCallback(async () => {
    setAlertsLoading(true);
    try {
      const res = await adminSitePayApi.listPatrolAlerts({
        status: alertStatusFilter || undefined,
        severity: alertSeverityFilter || undefined,
        limit: 50,
        offset: 0,
      });
      setAlerts(res.items);
      setAlertsTotal(res.total);
    } catch (e) {
      toast(apiErrorMessage(e, "加载巡检告警队列失败"), "error");
    } finally {
      setAlertsLoading(false);
    }
  }, [alertStatusFilter, alertSeverityFilter, toast]);

  useEffect(() => {
    void loadApplications();
  }, [loadApplications]);

  useEffect(() => {
    void loadPayouts();
  }, [loadPayouts]);

  useEffect(() => {
    void loadRefunds();
  }, [loadRefunds]);

  useEffect(() => {
    void loadAlerts();
  }, [loadAlerts]);

  function refreshAll() {
    void loadApplications();
    void loadPayouts();
    void loadRefunds();
    void loadAlerts();
  }

  function openApproveAppModal(app: SitePayApplicationDto) {
    const suggestedSingle = parseCentsBigInt(app.aiSuggestedSingleLimitCents);
    const suggestedDaily = parseCentsBigInt(app.aiSuggestedDailyLimitCents);
    setApproveSingleYuan(suggestedSingle > 0n ? centsBigIntToYuanInput(suggestedSingle) : "200");
    setApproveDailyYuan(suggestedDaily > 0n ? centsBigIntToYuanInput(suggestedDaily) : "2000");
    setApproveAppNote("");
    setApproveAppTarget(app);
  }

  async function handleRetriggerAppAi(appId: string) {
    setBusyId(appId);
    try {
      await adminSitePayApi.triggerApplicationAiReview(appId);
      toast("已重新完成 AI 初审", "success");
      await loadApplications();
    } catch (e) {
      toast(apiErrorMessage(e, "触发 AI 初审失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmApproveApp() {
    if (!approveAppTarget) return;
    const singleCents = parseYuanInputToCents(approveSingleYuan);
    const dailyCents = parseYuanInputToCents(approveDailyYuan);
    if (!singleCents || singleCents <= 0n || !dailyCents || dailyCents <= 0n) {
      toast("请填写有效的正数单笔与单日限额", "error");
      return;
    }
    setBusyId(approveAppTarget.id);
    try {
      await adminSitePayApi.decideApplication(approveAppTarget.id, {
        decision: "approve",
        note: approveAppNote.trim() || undefined,
        singleLimitCents: singleCents.toString(),
        dailyLimitCents: dailyCents.toString(),
      });
      toast(`已批准站点 ${approveAppTarget.slug} 开通支付`, "success");
      setApproveAppTarget(null);
      await loadApplications();
    } catch (e) {
      toast(apiErrorMessage(e, "批准站点支付申请失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmRejectApp() {
    if (!rejectAppTarget || !rejectAppNote.trim()) {
      toast("请填写驳回原因", "error");
      return;
    }
    setBusyId(rejectAppTarget.id);
    try {
      await adminSitePayApi.decideApplication(rejectAppTarget.id, {
        decision: "reject",
        note: rejectAppNote.trim(),
      });
      toast(`已驳回站点 ${rejectAppTarget.slug} 支付申请`, "success");
      setRejectAppTarget(null);
      setRejectAppNote("");
      await loadApplications();
    } catch (e) {
      toast(apiErrorMessage(e, "驳回站点支付申请失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmSiteManage() {
    if (!manageSiteTarget) return;
    if (!siteActionNote.trim()) {
      toast("请填写管理操作原因（将记入管理员审计日志）", "error");
      return;
    }
    let singleLimitCents: string | undefined;
    let dailyLimitCents: string | undefined;
    if (siteAction === "update_limits") {
      const s = parseYuanInputToCents(siteSingleYuan);
      const d = parseYuanInputToCents(siteDailyYuan);
      if (!s || s <= 0n || !d || d <= 0n) {
        toast("请填写有效的正数限额", "error");
        return;
      }
      singleLimitCents = s.toString();
      dailyLimitCents = d.toString();
    }
    setBusyId(manageSiteTarget.siteId);
    try {
      await adminSitePayApi.updateSiteStatus(manageSiteTarget.siteId, {
        action: siteAction,
        note: siteActionNote.trim(),
        singleLimitCents,
        dailyLimitCents,
      });
      toast(`已更新站点 ${manageSiteTarget.slug} 支付风控状态`, "success");
      setManageSiteTarget(null);
      setSiteActionNote("");
      await loadApplications();
    } catch (e) {
      toast(apiErrorMessage(e, "更新站点支付状态失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRetriggerPayoutAi(payoutId: string) {
    setBusyId(payoutId);
    try {
      await adminSitePayApi.triggerPayoutAiReview(payoutId);
      toast("已重新完成提现 AI 体检", "success");
      await loadPayouts();
    } catch (e) {
      toast(apiErrorMessage(e, "触发提现 AI 体检失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleClaimPayout(payout: CreatorPayoutRequestDto) {
    setBusyId(payout.id);
    try {
      const res = await adminSitePayApi.claimPayout(payout.id);
      if (res.payout.claimedByAdminId != null) {
        setCurrentAdminId(res.payout.claimedByAdminId);
      }
      toast(`已排他认领提现单 ${payout.requestNo}，请线下打款后录入唯一流水号`, "success");
      await loadPayouts();
    } catch (e) {
      toast(apiErrorMessage(e, "认领提现单失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmManualRefund() {
    if (!refundActionModal) return;
    const { refund, decision } = refundActionModal;
    if (decision === "confirm" && !refundReceiptInput.trim()) {
      toast("确认已退款必须填写唯一外部退款凭证号", "error");
      return;
    }
    if (!refundNoteInput.trim()) {
      toast("请填写核验说明（记入管理员审计）", "error");
      return;
    }
    setBusyId(refund.refundNo);
    try {
      await adminSitePayApi.confirmManualRefund(refund.refundNo, {
        decision,
        manualReceiptNo: decision === "confirm" ? refundReceiptInput.trim() : undefined,
        note: refundNoteInput.trim(),
      });
      toast(
        decision === "confirm"
          ? `退款单 ${refund.refundNo} 已确认原路退回`
          : `退款单 ${refund.refundNo} 已标记失败并释放预扣余额`,
        "success",
      );
      setRefundActionModal(null);
      setRefundReceiptInput("");
      setRefundNoteInput("");
      await loadRefunds();
    } catch (e) {
      toast(apiErrorMessage(e, "提交退款核验结果失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleAdminInitiateRefund() {
    if (!adminRefundOrderNo.trim() || !adminRefundReason.trim()) {
      toast("请填写订单号与退款原因", "error");
      return;
    }
    setBusyId("admin-initiate-refund");
    try {
      const res = await adminSitePayApi.initiateOrderRefund(
        adminRefundOrderNo.trim(),
        adminRefundReason.trim(),
      );
      toast(
        res.refund.status === "refunded"
          ? `订单 ${res.order.orderNo} 已确认原路退回`
          : `订单 ${res.order.orderNo} 已发起退款（退款单 ${res.refund.refundNo} 处理中）`,
        "success",
      );
      setAdminRefundModalOpen(false);
      setAdminRefundOrderNo("");
      setAdminRefundReason("");
      await loadRefunds();
    } catch (e) {
      toast(apiErrorMessage(e, "发起管理员订单退款失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmReconcilePayout() {
    if (!reconcileModal) return;
    const { payout, action } = reconcileModal;
    if (action === "confirm_paid" && !reconcileRefInput.trim()) {
      toast("确认银行已打款必须填写唯一打款流水号", "error");
      return;
    }
    if (reconcileNoteInput.trim().length < 10) {
      toast("请填写至少 10 字的银行/渠道对账核验说明", "error");
      return;
    }
    setBusyId(payout.id);
    try {
      await adminSitePayApi.reconcileStalePayout(payout.id, {
        action,
        payoutReference: action === "confirm_paid" ? reconcileRefInput.trim() : undefined,
        reconciliationNote: reconcileNoteInput.trim(),
      });
      toast(
        action === "confirm_paid"
          ? `提现单 ${payout.requestNo} 已通过银行流水对账结案`
          : `提现单 ${payout.requestNo} 已核实未出款并解锁重开待审`,
        "success",
      );
      setReconcileModal(null);
      setReconcileRefInput("");
      setReconcileNoteInput("");
      await loadPayouts();
    } catch (e) {
      toast(apiErrorMessage(e, "提交超时提现对账结果失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmPayoutDecision() {
    if (!payoutActionModal) return;
    const { payout, decision } = payoutActionModal;
    if (decision === "approve" && !payoutRefInput.trim()) {
      toast("批准放款必须登记打款流水号", "error");
      return;
    }
    if ((decision === "reject" || decision === "freeze") && !payoutNoteInput.trim()) {
      toast("请填写处理说明（将同步给创作者并记入审计）", "error");
      return;
    }
    setBusyId(payout.id);
    try {
      await adminSitePayApi.decidePayout(payout.id, {
        decision,
        payoutReference: decision === "approve" ? payoutRefInput.trim() : undefined,
        note: payoutNoteInput.trim() || undefined,
      });
      const doneMsg =
        decision === "approve"
          ? `提现单 ${payout.requestNo} 已登记打款`
          : decision === "reject"
            ? `提现单 ${payout.requestNo} 已驳回并退回可用余额`
            : `提现单 ${payout.requestNo} 已风控冻结并熔断站点`;
      toast(doneMsg, "success");
      setPayoutActionModal(null);
      setPayoutRefInput("");
      setPayoutNoteInput("");
      await loadPayouts();
      if (decision === "freeze") await loadAlerts();
    } catch (e) {
      toast(apiErrorMessage(e, "提交提现审批决策失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRunSitePatrol(siteId: string, slug: string) {
    setBusyId(siteId);
    try {
      const res = await adminSitePayApi.runSitePatrol(siteId);
      if (res.clean) {
        toast(`站点 ${slug} 巡检无异常：${res.summary || "状态健康"}`, "success");
      } else {
        toast(`站点 ${slug} 巡检发现新异常，已写入告警队列`, "info");
      }
      await loadAlerts();
    } catch (e) {
      toast(apiErrorMessage(e, "执行单站巡检失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmAlertAction() {
    if (!alertActionModal) return;
    if (!alertNoteInput.trim()) {
      toast("请填写处置说明", "error");
      return;
    }
    setBusyId(alertActionModal.alert.id);
    try {
      await adminSitePayApi.resolvePatrolAlert(alertActionModal.alert.id, {
        action: alertActionModal.action,
        note: alertNoteInput.trim(),
      });
      toast("告警处置已完成", "success");
      setAlertActionModal(null);
      setAlertNoteInput("");
      await loadAlerts();
    } catch (e) {
      toast(apiErrorMessage(e, "处置巡检告警失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  const pendingAppsCount = apps.filter(
    (a) => a.status === "pending_admin" || a.status === "ai_reviewing",
  ).length;
  const pendingPayoutsCount = payouts.filter(
    (p) =>
      p.status === "pending_admin" ||
      p.status === "ai_reviewing" ||
      p.status === "paying" ||
      p.status === "reconciling",
  ).length;
  const pendingRefundsCount = refunds.filter((r) => r.status === "refund_pending").length;
  const openAlertsCount = alerts.filter((a) => a.status === "open").length;

  return (
    <div className="space-y-5" data-testid="admin-site-pay-page">
      <PageHeader
        icon={pageMeta.icon}
        title={pageMeta.title}
        desc="双关口 AI 白话初审（Gemini 4 Neon）与管理员终审工作台：入口开通、出口提现、退款凭证核验、三层巡检熔断。"
        actions={
          <Button variant="secondary" size="sm" onClick={refreshAll}>
            <RefreshCw size={14} aria-hidden="true" />
            刷新全部
          </Button>
        }
      />

      <StatCardRow cols={4}>
        <StatCard
          label="入口关待审批"
          value={pendingAppsCount}
          hint={`当前列表共 ${appsTotal} 条申请`}
          icon={CreditCard}
          tone={pendingAppsCount > 0 ? "warning" : "success"}
          onClick={() => setSubTab("applications")}
        />
        <StatCard
          label="出口关待处理提现"
          value={pendingPayoutsCount}
          hint={`当前列表共 ${payoutsTotal} 笔提现单`}
          icon={Banknote}
          tone={pendingPayoutsCount > 0 ? "warning" : "success"}
          onClick={() => setSubTab("payouts")}
        />
        <StatCard
          label="待核验退款凭证"
          value={pendingRefundsCount}
          hint={`当前列表共 ${refundsTotal} 笔退款单`}
          icon={Receipt}
          tone={pendingRefundsCount > 0 ? "warning" : "success"}
          onClick={() => setSubTab("refunds")}
        />
        <StatCard
          label="待处理巡检告警"
          value={openAlertsCount}
          hint={`当前列表共 ${alertsTotal} 条告警`}
          icon={Radar}
          tone={openAlertsCount > 0 ? "danger" : "success"}
          onClick={() => setSubTab("alerts")}
        />
      </StatCardRow>

      <Tabs
        variant="underline"
        size="md"
        idBase="admin-site-pay"
        aria-label="站点支付管理视图"
        value={subTab}
        onValueChange={(next) => setSubTab(next as AdminSitePaySubTab)}
        items={[
          { value: "applications", label: "站点支付审批（入口关）" },
          { value: "payouts", label: "创作者提现审批（出口关）" },
          { value: "refunds", label: "退款凭证核验" },
          { value: "alerts", label: "巡检告警队列" },
        ]}
      />

      {/* Tab 1: 站点支付审批（入口关） */}
      {subTab === "applications" && (
        <div className="space-y-4" data-testid="admin-site-pay-apps-panel">
          <FilterBar>
            <SelectFilter
              label="状态"
              value={appStatusFilter}
              onChange={setAppStatusFilter}
              options={APP_FILTER_OPTIONS}
            />
            <span className="ml-auto px-2 text-caption text-muted">共 {appsTotal} 条申请</span>
          </FilterBar>

          {appsLoading ? (
            <div className="space-y-3">
              <Skeleton className="h-48 w-full rounded-xl" />
              <Skeleton className="h-48 w-full rounded-xl" />
            </div>
          ) : apps.length === 0 ? (
            <Card>
              <EmptyState
                icon={ShieldCheck}
                title="暂无匹配的站点支付申请"
                hint="切换状态筛选或等待站长提交新的开通审核。"
              />
            </Card>
          ) : (
            <div className="space-y-4">
              {apps.map((app) => (
                <ApplicationAiReviewCard
                  key={app.id}
                  application={app}
                  busy={busyId === app.id || busyId === app.siteId}
                  onRetriggerAi={() => void handleRetriggerAppAi(app.id)}
                  onApprove={() => openApproveAppModal(app)}
                  onReject={() => {
                    setRejectAppTarget(app);
                    setRejectAppNote("");
                  }}
                  onManageSite={() => {
                    setManageSiteTarget({ siteId: app.siteId, slug: app.slug });
                    setSiteAction("suspend");
                    setSiteActionNote("");
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 2: 创作者提现审批（出口关） */}
      {subTab === "payouts" && (
        <div className="space-y-4" data-testid="admin-site-pay-payouts-panel">
          <FilterBar>
            <SelectFilter
              label="状态"
              value={payoutStatusFilter}
              onChange={setPayoutStatusFilter}
              options={PAYOUT_FILTER_OPTIONS}
            />
            <span className="ml-auto px-2 text-caption text-muted">共 {payoutsTotal} 笔提现单</span>
          </FilterBar>

          {payoutsLoading ? (
            <div className="space-y-3">
              <Skeleton className="h-52 w-full rounded-xl" />
              <Skeleton className="h-52 w-full rounded-xl" />
            </div>
          ) : payouts.length === 0 ? (
            <Card>
              <EmptyState
                icon={Banknote}
                title="暂无匹配的提现申请"
                hint="创作者可结算余额满 ¥100 发起提现后，将经 AI 放款前体检汇入此队列。"
              />
            </Card>
          ) : (
            <div className="space-y-4">
              {payouts.map((payout) => (
                <PayoutAiReviewCard
                  key={payout.id}
                  payout={payout}
                  currentAdminId={currentAdminId}
                  busy={busyId === payout.id}
                  onRetriggerAi={() => void handleRetriggerPayoutAi(payout.id)}
                  onClaim={() => void handleClaimPayout(payout)}
                  onApprove={() => {
                    setPayoutActionModal({ payout, decision: "approve" });
                    setPayoutRefInput("");
                    setPayoutNoteInput("");
                  }}
                  onReject={() => {
                    setPayoutActionModal({ payout, decision: "reject" });
                    setPayoutRefInput("");
                    setPayoutNoteInput("");
                  }}
                  onFreeze={() => {
                    setPayoutActionModal({ payout, decision: "freeze" });
                    setPayoutRefInput("");
                    setPayoutNoteInput("");
                  }}
                  onReconcileConfirmPaid={() => {
                    setReconcileModal({ payout, action: "confirm_paid" });
                    setReconcileRefInput("");
                    setReconcileNoteInput("");
                  }}
                  onReconcileUnpaidReopen={() => {
                    setReconcileModal({ payout, action: "confirm_unpaid_reopen" });
                    setReconcileRefInput("");
                    setReconcileNoteInput("");
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: 退款凭证核验（修 #01 P0 & #08） */}
      {subTab === "refunds" && (
        <div className="space-y-4" data-testid="admin-site-pay-refunds-panel">
          <FilterBar>
            <SelectFilter
              label="状态"
              value={refundStatusFilter}
              onChange={setRefundStatusFilter}
              options={REFUND_FILTER_OPTIONS}
            />
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setAdminRefundOrderNo("");
                setAdminRefundReason("");
                setAdminRefundModalOpen(true);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              按订单号发起退款
            </Button>
            <span className="ml-auto px-2 text-caption text-muted">共 {refundsTotal} 笔退款单</span>
          </FilterBar>

          {refundsLoading ? (
            <div className="space-y-3">
              <Skeleton className="h-40 w-full rounded-xl" />
              <Skeleton className="h-40 w-full rounded-xl" />
            </div>
          ) : refunds.length === 0 ? (
            <Card>
              <EmptyState
                icon={Receipt}
                title="暂无匹配的退款单"
                hint="虎皮椒人工退款或异步待确认的微信退款单将汇入此处进行凭证核验。"
              />
            </Card>
          ) : (
            <div className="space-y-3">
              {refunds.map((refund) => (
                <RefundVerifyCard
                  key={refund.id}
                  refund={refund}
                  busy={busyId === refund.refundNo}
                  onConfirm={() => {
                    setRefundActionModal({ refund, decision: "confirm" });
                    setRefundReceiptInput("");
                    setRefundNoteInput("");
                  }}
                  onMarkFailed={() => {
                    setRefundActionModal({ refund, decision: "fail" });
                    setRefundReceiptInput("");
                    setRefundNoteInput("");
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: 巡检告警队列 */}
      {subTab === "alerts" && (
        <div className="space-y-4" data-testid="admin-site-pay-alerts-panel">
          <FilterBar>
            <SelectFilter
              label="状态"
              value={alertStatusFilter}
              onChange={setAlertStatusFilter}
              options={ALERT_STATUS_FILTER_OPTIONS}
            />
            <SelectFilter
              label="级别"
              value={alertSeverityFilter}
              onChange={setAlertSeverityFilter}
              options={ALERT_SEVERITY_FILTER_OPTIONS}
            />
            <span className="ml-auto px-2 text-caption text-muted">共 {alertsTotal} 条告警</span>
          </FilterBar>

          {alertsLoading ? (
            <div className="space-y-3">
              <Skeleton className="h-36 w-full rounded-xl" />
              <Skeleton className="h-36 w-full rounded-xl" />
            </div>
          ) : alerts.length === 0 ? (
            <Card>
              <EmptyState
                icon={Radar}
                title="暂无匹配的巡检告警"
                hint="发版变更巡检、交易波动与定期巡检提醒将统一汇入此队列；系统仅提供建议，所有操作均由人工判断。"
              />
            </Card>
          ) : (
            <div className="space-y-3">
              {alerts.map((alert) => {
                const stMeta = ALERT_STATUS_META[alert.status] ?? {
                  label: alert.status,
                  tone: "neutral" as BadgeTone,
                };
                const { summaryItems, findings, technicalItems } = partitionAlertEvidence(
                  alert.evidence,
                );
                const isBusy = busyId === alert.id || busyId === alert.siteId;

                return (
                  <Card
                    key={alert.id}
                    padding="lg"
                    className="min-w-0 space-y-3 overflow-hidden"
                    data-testid="admin-patrol-alert-card"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <LevelBadge level={alert.severity} />
                          <Badge tone="info" size="sm">
                            {ALERT_SOURCE_LABELS[alert.source] ?? alert.source}
                          </Badge>
                          <Badge tone={stMeta.tone} size="sm">
                            {stMeta.label}
                          </Badge>
                          <span className="break-all font-mono text-meta font-semibold text-fg">
                            {alert.slug}
                          </span>
                        </div>
                        <h3 className="break-words text-section font-semibold text-fg">
                          {alert.title}
                        </h3>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <span className="text-caption text-faint">
                          <TimeAgo value={alert.createdAt} format="relative" />
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={busyId === alert.siteId}
                          disabled={isBusy}
                          onClick={() => void handleRunSitePatrol(alert.siteId, alert.slug)}
                        >
                          <Radar size={13} aria-hidden="true" />
                          触发单站巡检
                        </Button>
                      </div>
                    </div>

                    <p className="break-words text-body leading-relaxed text-muted">
                      {alert.plainSummary}
                    </p>

                    {alert.autoAction && (
                      <div className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-warning/30 bg-warning-soft/40 px-2.5 py-1 text-caption font-medium text-warning">
                        <ShieldAlert size={13} className="shrink-0" aria-hidden="true" />
                        <span className="break-words">
                          {AUTO_ACTION_LABELS[alert.autoAction] ?? `系统记录：${alert.autoAction}`}
                        </span>
                      </div>
                    )}

                    {summaryItems.length > 0 && (
                      <div className="oc-surface-recessed flex flex-wrap gap-x-4 gap-y-1.5 rounded-xl p-2.5">
                        {summaryItems.map((ev) => (
                          <span
                            key={ev.key}
                            className="min-w-0 break-words text-caption text-muted"
                          >
                            {ev.label}：<strong className="text-fg">{ev.value}</strong>
                          </span>
                        ))}
                      </div>
                    )}

                    {findings.length > 0 && (
                      <ul className="space-y-1 rounded-xl border border-border/60 bg-surface-subtle/60 px-3 py-2 text-caption text-muted">
                        {findings.slice(0, 4).map((f, idx) => (
                          <li key={`${alert.id}-finding-${idx}`} className="break-words">
                            <strong className="text-fg">{f.title}</strong>
                            {f.detail ? `：${f.detail}` : ""}
                          </li>
                        ))}
                      </ul>
                    )}

                    {technicalItems.length > 0 && (
                      <details className="rounded-xl border border-border/50 px-3 py-2 text-caption text-muted">
                        <summary className="cursor-pointer select-none font-medium text-faint hover:text-muted">
                          查看技术细节（{technicalItems.length} 项）
                        </summary>
                        <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {technicalItems.map((ev) => (
                            <div
                              key={ev.key}
                              className="min-w-0 break-all text-caption text-muted"
                            >
                              {ev.label}：<strong className="font-mono text-fg">{ev.value}</strong>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}

                    {alert.status === "open" ? (
                      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/70 pt-3">
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => {
                            setAlertActionModal({ alert, action: "trip_breaker" });
                            setAlertNoteInput("");
                          }}
                        >
                          <Lock size={13} aria-hidden="true" />
                          一键熔断
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => {
                            setAlertActionModal({ alert, action: "unfreeze" });
                            setAlertNoteInput("");
                          }}
                        >
                          <Unlock size={13} aria-hidden="true" />
                          解除冻结
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => {
                            setAlertActionModal({ alert, action: "dismiss" });
                            setAlertNoteInput("");
                          }}
                        >
                          忽略
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => {
                            setAlertActionModal({ alert, action: "resolve" });
                            setAlertNoteInput("");
                          }}
                        >
                          <CheckCircle2 size={13} aria-hidden="true" />
                          标记解决
                        </Button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5 text-caption text-muted">
                        <span>处置备注：{alert.resolutionNote || "无"}</span>
                        {alert.resolvedAt && (
                          <span>
                            处理于 <TimeAgo value={alert.resolvedAt} format="relative" />
                          </span>
                        )}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 弹窗 1：批准站点支付申请 */}
      <Modal
        open={Boolean(approveAppTarget)}
        onOpenChange={(open) => {
          if (!open) setApproveAppTarget(null);
        }}
        size="md"
        title="批准开通站点支付"
        description={
          approveAppTarget
            ? `站点 ${approveAppTarget.slug} · 批准后即可开始收款；后续发版与定期巡检仅提供建议，不自动暂停`
            : undefined
        }
        footer={
          <>
            <Button
              variant="secondary"
              disabled={Boolean(busyId)}
              onClick={() => setApproveAppTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              loading={Boolean(approveAppTarget && busyId === approveAppTarget.id)}
              onClick={() => void handleConfirmApproveApp()}
            >
              确认批准开通
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="单笔收款上限（元）" required hint="默认 ¥200">
              <Input
                value={approveSingleYuan}
                onChange={(e) => setApproveSingleYuan(e.target.value)}
                inputMode="decimal"
              />
            </Field>
            <Field label="单日收款上限（元）" required hint="默认 ¥2,000">
              <Input
                value={approveDailyYuan}
                onChange={(e) => setApproveDailyYuan(e.target.value)}
                inputMode="decimal"
              />
            </Field>
          </div>
          <Field label="审批备注（可选）">
            <Textarea
              rows={2}
              value={approveAppNote}
              onChange={(e) => setApproveAppNote(e.target.value)}
              placeholder="例如：数字工具定位清晰，按默认限额放行。"
            />
          </Field>
        </div>
      </Modal>

      {/* 弹窗 2：驳回站点支付申请 */}
      <Modal
        open={Boolean(rejectAppTarget)}
        onOpenChange={(open) => {
          if (!open) setRejectAppTarget(null);
        }}
        size="sm"
        title="驳回站点支付申请"
        description={rejectAppTarget ? `站点 ${rejectAppTarget.slug}` : undefined}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={Boolean(busyId)}
              onClick={() => setRejectAppTarget(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              loading={Boolean(rejectAppTarget && busyId === rejectAppTarget.id)}
              disabled={!rejectAppNote.trim()}
              onClick={() => void handleConfirmRejectApp()}
            >
              确认驳回
            </Button>
          </>
        }
      >
        <Field label="驳回原因（将展示给站长）" required>
          <Textarea
            rows={3}
            value={rejectAppNote}
            onChange={(e) => setRejectAppNote(e.target.value)}
            placeholder="请清晰说明驳回理由及整改建议，例如：疑似实物商品售卖，暂不支持开通。"
          />
        </Field>
      </Modal>

      {/* 弹窗 3：站点风控状态管控 */}
      <Modal
        open={Boolean(manageSiteTarget)}
        onOpenChange={(open) => {
          if (!open) setManageSiteTarget(null);
        }}
        size="md"
        title="站点支付风控管控"
        description={manageSiteTarget ? `站点 ${manageSiteTarget.slug}` : undefined}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={Boolean(busyId)}
              onClick={() => setManageSiteTarget(null)}
            >
              取消
            </Button>
            <Button
              variant={siteAction === "revoke" || siteAction === "suspend" ? "danger" : "primary"}
              loading={Boolean(manageSiteTarget && busyId === manageSiteTarget.siteId)}
              disabled={!siteActionNote.trim()}
              onClick={() => void handleConfirmSiteManage()}
            >
              执行管控操作
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="管控动作" required>
            <Select
              aria-label="管控动作"
              value={siteAction}
              onValueChange={(v) => setSiteAction(v as AdminSiteStatusAction)}
              options={SITE_STATUS_ACTION_OPTIONS}
            />
          </Field>
          {siteAction === "update_limits" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="新单笔上限（元）" required>
                <Input
                  value={siteSingleYuan}
                  onChange={(e) => setSiteSingleYuan(e.target.value)}
                  inputMode="decimal"
                />
              </Field>
              <Field label="新单日上限（元）" required>
                <Input
                  value={siteDailyYuan}
                  onChange={(e) => setSiteDailyYuan(e.target.value)}
                  inputMode="decimal"
                />
              </Field>
            </div>
          )}
          <Field label="操作说明（必填，记入审计日志）" required>
            <Textarea
              rows={3}
              value={siteActionNote}
              onChange={(e) => setSiteActionNote(e.target.value)}
              placeholder="请填写执行该风控操作的具体依据。"
            />
          </Field>
        </div>
      </Modal>

      {/* 弹窗 4：提现审批决策（批准打款 / 一般驳回 / 风控冻结熔断） */}
      <Modal
        open={Boolean(payoutActionModal)}
        onOpenChange={(open) => {
          if (!open) setPayoutActionModal(null);
        }}
        size="md"
        title={
          payoutActionModal?.decision === "approve"
            ? "批准提现并登记打款流水号"
            : payoutActionModal?.decision === "reject"
              ? "一般驳回提现（退回可用余额）"
              : "风控冻结提现并熔断站点"
        }
        description={
          payoutActionModal
            ? `提现单 ${payoutActionModal.payout.requestNo} · 实付 ${formatCentsYuan(payoutActionModal.payout.netCents)}（${payoutActionModal.payout.payeeName}）`
            : undefined
        }
        footer={
          <>
            <Button
              variant="secondary"
              disabled={Boolean(busyId)}
              onClick={() => setPayoutActionModal(null)}
            >
              取消
            </Button>
            <Button
              variant={payoutActionModal?.decision === "freeze" ? "danger" : "primary"}
              loading={Boolean(payoutActionModal && busyId === payoutActionModal.payout.id)}
              disabled={
                payoutActionModal?.decision === "approve"
                  ? !payoutRefInput.trim()
                  : !payoutNoteInput.trim()
              }
              onClick={() => void handleConfirmPayoutDecision()}
            >
              {payoutActionModal?.decision === "approve"
                ? "确认已打款"
                : payoutActionModal?.decision === "reject"
                  ? "确认驳回退回"
                  : "确认冻结并熔断"}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {payoutActionModal?.decision === "approve" && (
            <>
              <Alert tone="info" density="compact" live="off">
                请确认线下已向 <strong>{payoutActionModal.payout.payeeName}</strong>（
                {payoutActionModal.payout.payeeAccount}）打款{" "}
                <strong>{formatCentsYuan(payoutActionModal.payout.netCents)}</strong> 后登记流水号。
              </Alert>
              <Field label="银行/支付渠道打款流水号" required>
                <Input
                  value={payoutRefInput}
                  onChange={(e) => setPayoutRefInput(e.target.value)}
                  placeholder="例如：WX202612090001234567"
                />
              </Field>
            </>
          )}
          {payoutActionModal?.decision === "reject" && (
            <Alert tone="warning" density="compact" live="off">
              一般驳回会将提现中资金（{formatCentsYuan(payoutActionModal.payout.grossCents)}）全额退回创作者可结算余额，站点收款不受影响。
            </Alert>
          )}
          {payoutActionModal?.decision === "freeze" && (
            <Alert tone="danger" density="compact" live="off">
              高危风控操作：该笔资金将转入风控冻结池，并同步冻结关联站点结算。
            </Alert>
          )}
          <Field
            label={payoutActionModal?.decision === "approve" ? "备注（可选）" : "处理原因（必填）"}
            required={payoutActionModal?.decision !== "approve"}
          >
            <Textarea
              rows={3}
              value={payoutNoteInput}
              onChange={(e) => setPayoutNoteInput(e.target.value)}
              placeholder={
                payoutActionModal?.decision === "approve"
                  ? "可选打款附言或核验记录"
                  : "请填写原因（将写入审计并通知创作者）"
              }
            />
          </Field>
        </div>
      </Modal>

      {/* 弹窗 5：巡检告警处置 */}
      <Modal
        open={Boolean(alertActionModal)}
        onOpenChange={(open) => {
          if (!open) setAlertActionModal(null);
        }}
        size="sm"
        title={
          alertActionModal?.action === "trip_breaker"
            ? "一键熔断站点"
            : alertActionModal?.action === "unfreeze"
              ? "解除站点结算冻结"
              : alertActionModal?.action === "dismiss"
                ? "忽略该条告警"
                : "标记告警已解决"
        }
        description={
          alertActionModal
            ? `${alertActionModal.alert.slug} · ${alertActionModal.alert.title}`
            : undefined
        }
        footer={
          <>
            <Button
              variant="secondary"
              disabled={Boolean(busyId)}
              onClick={() => setAlertActionModal(null)}
            >
              取消
            </Button>
            <Button
              variant={alertActionModal?.action === "trip_breaker" ? "danger" : "primary"}
              loading={Boolean(alertActionModal && busyId === alertActionModal.alert.id)}
              disabled={!alertNoteInput.trim()}
              onClick={() => void handleConfirmAlertAction()}
            >
              确认执行
            </Button>
          </>
        }
      >
        <Field label="处置说明（必填）" required>
          <Textarea
            rows={3}
            value={alertNoteInput}
            onChange={(e) => setAlertNoteInput(e.target.value)}
            placeholder="请记录核查结果与处置依据。"
          />
        </Field>
      </Modal>
      {/* 弹窗 6：人工退款凭证确认 / 标记失败（修 #01 P0） */}
      <Modal
        open={Boolean(refundActionModal)}
        onOpenChange={(open) => {
          if (!open) setRefundActionModal(null);
        }}
        size="md"
        title={
          refundActionModal?.decision === "confirm"
            ? "录入外部退款凭证并确认已退款"
            : "标记退款失败（释放预扣余额）"
        }
        description={
          refundActionModal
            ? `退款单 ${refundActionModal.refund.refundNo} · 订单 ${refundActionModal.refund.orderNo} · ${formatCentsYuan(refundActionModal.refund.amountCents)}`
            : undefined
        }
        footer={
          <>
            <Button
              variant="secondary"
              disabled={Boolean(busyId)}
              onClick={() => setRefundActionModal(null)}
            >
              取消
            </Button>
            <Button
              variant={refundActionModal?.decision === "confirm" ? "primary" : "danger"}
              loading={Boolean(refundActionModal && busyId === refundActionModal.refund.refundNo)}
              disabled={
                !refundNoteInput.trim() ||
                (refundActionModal?.decision === "confirm" && !refundReceiptInput.trim())
              }
              onClick={() => void handleConfirmManualRefund()}
            >
              {refundActionModal?.decision === "confirm" ? "确认已原路退回" : "确认标记失败"}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {refundActionModal?.decision === "confirm" ? (
            <>
              <Alert tone="info" density="compact" live="off">
                请确认已在支付渠道（{refundActionModal.refund.provider}）向买家原路退回{" "}
                <strong>{formatCentsYuan(refundActionModal.refund.amountCents)}</strong> 后录入唯一退款回执号。
              </Alert>
              <Field label="唯一外部退款凭证号（不可复用）" required>
                <Input
                  value={refundReceiptInput}
                  onChange={(e) => setRefundReceiptInput(e.target.value)}
                  placeholder="例如：HPJ-REFUND-20261209-001"
                />
              </Field>
            </>
          ) : (
            <Alert tone="warning" density="compact" live="off">
              标记退款失败后，预扣的资金将退回创作者原收益桶，订单恢复为「已支付」状态。
            </Alert>
          )}
          <Field label="核验说明（必填，记入审计日志）" required>
            <Textarea
              rows={3}
              value={refundNoteInput}
              onChange={(e) => setRefundNoteInput(e.target.value)}
              placeholder="请记录核验依据或失败原因。"
            />
          </Field>
        </div>
      </Modal>

      {/* 弹窗 7：管理员跨站发起订单退款（修 #08） */}
      <Modal
        open={adminRefundModalOpen}
        onOpenChange={setAdminRefundModalOpen}
        size="sm"
        title="管理员发起订单退款"
        description="走管理员实时数据库鉴权并同步记入审计日志"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={busyId === "admin-initiate-refund"}
              onClick={() => setAdminRefundModalOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              loading={busyId === "admin-initiate-refund"}
              disabled={!adminRefundOrderNo.trim() || !adminRefundReason.trim()}
              onClick={() => void handleAdminInitiateRefund()}
            >
              提交退款申请
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="站点支付订单号" required>
            <Input
              value={adminRefundOrderNo}
              onChange={(e) => setAdminRefundOrderNo(e.target.value)}
              placeholder="例如：SP-20261209-001"
            />
          </Field>
          <Field label="退款原因" required>
            <Textarea
              rows={3}
              value={adminRefundReason}
              onChange={(e) => setAdminRefundReason(e.target.value)}
              placeholder="请填写客诉或风控退款原因。"
            />
          </Field>
        </div>
      </Modal>
      {/* 弹窗 8：超时认领提现对账（修 #04） */}
      <Modal
        open={Boolean(reconcileModal)}
        onOpenChange={(open) => {
          if (!open) setReconcileModal(null);
        }}
        size="md"
        title={
          reconcileModal?.action === "confirm_paid"
            ? "对账结案：确认银行已打款"
            : "对账解锁：核实未出款并重开待审"
        }
        description={
          reconcileModal
            ? `提现单 ${reconcileModal.payout.requestNo} · 实付 ${formatCentsYuan(reconcileModal.payout.netCents)}（${reconcileModal.payout.payeeName}）`
            : undefined
        }
        footer={
          <>
            <Button
              variant="secondary"
              disabled={Boolean(busyId)}
              onClick={() => setReconcileModal(null)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              loading={Boolean(reconcileModal && busyId === reconcileModal.payout.id)}
              disabled={
                reconcileNoteInput.trim().length < 10 ||
                (reconcileModal?.action === "confirm_paid" && !reconcileRefInput.trim())
              }
              onClick={() => void handleConfirmReconcilePayout()}
            >
              {reconcileModal?.action === "confirm_paid"
                ? "确认已打款并结案"
                : "确认未出款并解锁重开"}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {reconcileModal?.action === "confirm_paid" ? (
            <>
              <Alert tone="info" density="compact" live="off">
                请核验银行/支付渠道已实际向 <strong>{reconcileModal.payout.payeeName}</strong>（
                {reconcileModal.payout.payeeAccount}）出款{" "}
                <strong>{formatCentsYuan(reconcileModal.payout.netCents)}</strong> 后填入唯一流水号结案。
              </Alert>
              <Field label="唯一银行/支付渠道打款流水号" required>
                <Input
                  value={reconcileRefInput}
                  onChange={(e) => setReconcileRefInput(e.target.value)}
                  placeholder="例如：BANK-20261209-998877"
                />
              </Field>
            </>
          ) : (
            <Alert tone="warning" density="compact" live="off">
              请务必先核对银行/支付渠道流水确认原认领人（管理员 #{reconcileModal?.payout.claimedByAdminId ?? "未知"}）确未出款；解锁后本单将回到「待管理员认领」态并完整记入审计日志。
            </Alert>
          )}
          <Field
            label="银行/渠道对账核验说明（必填，至少 10 字）"
            required
            hint="例如：已核对招行网银 12-09 10:00–12:00 支出明细，确认无向该收款人打款记录。"
          >
            <Textarea
              rows={3}
              value={reconcileNoteInput}
              onChange={(e) => setReconcileNoteInput(e.target.value)}
              placeholder="请详细记录核对时间段、银行/支付账户与凭证结论（≥10 字）。"
            />
          </Field>
        </div>
      </Modal>
    </div>
  );
}

export default SitePayAdminPage;
