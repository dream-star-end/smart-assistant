import { fetchWithExecutionGuard } from './api/browserTransport'
import { bearerHeaders, callWithRefresh, jsonOrThrow } from "./api";
import type { AuthSession } from "./types";

export type SitePaymentStatus =
  | "none"
  | "pending_review"
  | "approved"
  | "rejected"
  | "re_review_required"
  | "suspended"
  | "revoked";

export type SitePayApplicationStatus =
  | "ai_reviewing"
  | "pending_admin"
  | "approved"
  | "rejected"
  | "auto_renewed";

export type SitePayApplicationTriggerKind = "initial" | "resubmit" | "publish_diff";

export type SitePayOrderStatus =
  | "pending"
  | "paid"
  | "expired"
  | "refund_pending"
  | "refunded"
  | "canceled";

export type SitePayEarningStatus =
  | "none"
  | "frozen"
  | "matured"
  | "refund_pending"
  | "refunded"
  | "disputed_frozen";

export type SitePayRefundStatus = "refund_pending" | "refunded" | "failed";

export type SitePayRefundDispatchState = "unsent" | "dispatched" | "confirmed";

export type SitePayProvider = "wechat_v3" | "hupijiao" | "dev_mock";

// Display policy only: the server still authorizes refunds and creates payment URLs.
// Every new channel must declare both surfaces. Undeclared wire values get neither.
type SitePayChannel = { readonly h5Domains: readonly string[] | null; readonly manualRefund: boolean };
const SITE_PAY_CHANNELS: Record<SitePayProvider, SitePayChannel> = {
  wechat_v3: { h5Domains: ["tenpay.com", "weixin.qq.com"], manualRefund: false },
  hupijiao: { h5Domains: ["xunhupay.com", "dpweixin.com", "tenpay.com", "weixin.qq.com"], manualRefund: true },
  dev_mock: { h5Domains: null, manualRefund: false },
};

export function sitePayChannel(provider: string | null | undefined): SitePayChannel | undefined {
  return typeof provider === "string" && Object.hasOwn(SITE_PAY_CHANNELS, provider)
    ? SITE_PAY_CHANNELS[provider as SitePayProvider]
    : undefined;
}

export type PayoutRequestStatus =
  | "ai_reviewing"
  | "pending_admin"
  | "paying"
  | "reconciling"
  | "settled"
  | "rejected"
  | "frozen";

export type PayeeType = "wechat" | "alipay" | "bank_personal" | "bank_corporate";

export type AiRiskLevel = "green" | "yellow" | "red" | "unavailable";

export type PatrolAlertSource = "l1_realtime" | "l2_withdrawal" | "l3_periodic" | "publish_diff";

export type PatrolAlertSeverity = "info" | "warn" | "high" | "critical";

export type PatrolAlertStatus = "open" | "resolved" | "dismissed";

export type SitePayAiFinding =
  | string
  | {
      severity?: string;
      category?: string;
      title?: string;
      detail?: string;
      message?: string;
    };

export type SitePayConfigDto = {
  siteId: string;
  slug: string;
  ownerUserId: number;
  paymentStatus: SitePaymentStatus;
  settlementFrozen: boolean;
  frozenReason: string | null;
  singleLimitCents: string;
  dailyLimitCents: string;
  approvedApplicationId: string | null;
  approvedContentSha256: string | null;
  approvedServerApiSha256: string | null;
  approvedPurpose: string | null;
  approvedAt: string | null;
  lastPatrolAt: string | null;
  lastPatrolStatus: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SitePayApplicationDto = {
  id: string;
  siteId: string;
  slug: string;
  ownerUserId: number;
  triggerKind: SitePayApplicationTriggerKind;
  businessSummary: string;
  pricingDesc: string;
  refundPolicy: string;
  contactInfo: string;
  contentSha256: string;
  serverApiSha256: string;
  edgeRevision: number;
  reviewVersion?: number;
  status: SitePayApplicationStatus;
  aiModel: string | null;
  aiRiskLevel: AiRiskLevel | null;
  aiRecommendation: "approve" | "review" | "reject" | null;
  aiSummary: string | null;
  aiFindings: SitePayAiFinding[];
  aiSuggestedSingleLimitCents: string | null;
  aiSuggestedDailyLimitCents: string | null;
  aiReviewedAt: string | null;
  adminUserId: number | null;
  adminDecision: string | null;
  adminNote: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SitePayOrderDto = {
  id: string;
  orderNo: string;
  siteId: string;
  slug: string;
  ownerUserId: number;
  buyerSub: string | null;
  sku: string;
  title: string;
  amountCents: string;
  provider: SitePayProvider;
  providerOrder: string | null;
  qrcodeUrl: string | null;
  h5Url: string | null;
  returnUrl: string | null;
  metadata?: Record<string, unknown>;
  status: SitePayOrderStatus;
  earningStatus: SitePayEarningStatus;
  paidAt: string | null;
  matureAt: string | null;
  maturedAt: string | null;
  refundedAt: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

export type SitePayRefundDto = {
  id: string;
  refundNo: string;
  orderNo: string;
  siteId: string;
  ownerUserId: number;
  provider: SitePayProvider;
  amountCents: string;
  sourceBucket: "frozen" | "available";
  status: SitePayRefundStatus;
  dispatchState?: SitePayRefundDispatchState;
  lastPolledAt?: string | null;
  providerRefundId: string | null;
  manualReceiptNo: string | null;
  reason: string;
  requestedBy: number;
  confirmedBy: number | null;
  failureReason: string | null;
  createdAt: string;
  completedAt: string | null;
  updatedAt: string;
};

export type PublicCheckoutDto = {
  orderNo: string;
  slug: string;
  siteTitle: string;
  title: string;
  amountCents: string;
  status: SitePayOrderStatus;
  provider: SitePayProvider;
  qrcodeUrl: string | null;
  h5Url: string | null;
  returnUrl: string | null;
  expiresAt: string;
  paidAt: string | null;
  devMockAvailable: boolean;
};

export type CreatorAccountDto = {
  userId: number;
  frozenCents: string;
  availableCents: string;
  withdrawingCents: string;
  riskFrozenCents: string;
  withdrawnCents: string;
  transferredToCreditsCents: string;
  lastVerifiedPayeeName: string | null;
  lastVerifiedPayeeAccount: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export type CreatorEarningLedgerDto = {
  id: string;
  userId: number;
  siteId: string | null;
  kind: string;
  deltaFrozenCents: string;
  deltaAvailableCents: string;
  deltaWithdrawingCents: string;
  deltaRiskFrozenCents: string;
  balanceFrozenAfter: string;
  balanceAvailableAfter: string;
  refType: string | null;
  refId: string | null;
  memo: string | null;
  createdAt: string;
};

export type CreatorPayoutRequestDto = {
  id: string;
  requestNo: string;
  userId: number;
  grossCents: string;
  feeBps: number;
  feeCents: string;
  netCents: string;
  payeeType: PayeeType;
  payeeName: string;
  payeeAccount: string;
  payeeBankName: string | null;
  payeeNameChanged: boolean;
  creatorNote: string | null;
  reviewVersion?: number;
  status: PayoutRequestStatus;
  claimedByAdminId?: number | null;
  claimedAt?: string | null;
  claimExpiresAt?: string | null;
  payoutIdempotencyKey?: string | null;
  aiModel: string | null;
  aiRiskLevel: AiRiskLevel | null;
  aiRecommendation: "approve" | "review" | "block" | null;
  aiSummary: string | null;
  aiFindings: SitePayAiFinding[];
  aiSnapshot: Record<string, unknown>;
  aiReviewedAt: string | null;
  adminUserId: number | null;
  adminDecision: string | null;
  adminNote: string | null;
  payoutReference: string | null;
  decidedAt: string | null;
  settledAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SitePayPatrolAlertDto = {
  id: string;
  siteId: string;
  slug: string;
  ownerUserId: number;
  source: PatrolAlertSource;
  severity: PatrolAlertSeverity;
  status: PatrolAlertStatus;
  title: string;
  plainSummary: string;
  evidence: Record<string, unknown>;
  autoAction: string | null;
  resolvedBy: number | null;
  resolutionNote: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SitePayOverviewResponse = {
  config: SitePayConfigDto;
  latestApplication: SitePayApplicationDto | null;
  account: CreatorAccountDto;
  recentOrders: SitePayOrderDto[];
  recentPayouts: CreatorPayoutRequestDto[];
  openAlerts: SitePayPatrolAlertDto[];
};

export type SubmitSitePayApplicationInput = {
  businessSummary?: string;
  pricingDesc?: string;
  refundPolicy?: string;
  contactInfo?: string;
};

export type TransferToCreditsResponse = {
  transferId: string;
  amountCents: string;
  creditsAdded: string;
  walletBalanceAfter: string;
  account: CreatorAccountDto;
  idempotentReplay?: boolean;
};

export type RequestCashWithdrawalInput = {
  grossCents: string;
  payeeType: PayeeType;
  payeeName: string;
  payeeAccount: string;
  payeeBankName?: string | null;
  creatorNote?: string | null;
};

export type AdminSiteStatusAction =
  | "suspend"
  | "revoke"
  | "restore"
  | "update_limits"
  | "freeze_settlement"
  | "unfreeze_settlement";

export type AdminPatrolResolveAction = "resolve" | "dismiss" | "trip_breaker" | "unfreeze";

export type AdminReconcileStalePayoutInput = {
  action: "confirm_paid" | "confirm_unpaid_reopen";
  payoutReference?: string;
  reconciliationNote: string;
};

// ─── 精确整数分工具（全程 BigInt，禁止浮点精度漂移） ────────────────────

export const WITHDRAWAL_MIN_CENTS = 10000n;
export const WITHDRAWAL_FEE_BPS = 2500;
export const WITHDRAWAL_FEE_PERCENT = WITHDRAWAL_FEE_BPS / 100;

/** 生成用于单向转算力重试保护的业务幂等键（UUID v4 优先）。 */
export function generateSitePayIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sp-idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * 解析人民币元字符串（如 "100" / "100.5" / "100.50"）为整数分 BigInt。
 * 非法格式、负数或超过两位小数返回 null。
 */
export function parseYuanInputToCents(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!m) return null;
  const yuan = BigInt(m[1]!);
  const fracStr = (m[2] ?? "").padEnd(2, "0");
  const frac = BigInt(fracStr || "0");
  return yuan * 100n + frac;
}

/** 分字符串安全转 BigInt（非法输入返回 0n）。 */
export function parseCentsBigInt(centsStr: string | null | undefined): bigint {
  if (!centsStr || !/^-?\d+$/.test(centsStr)) return 0n;
  try {
    return BigInt(centsStr);
  } catch {
    return 0n;
  }
}

/** 分 BigInt 转元输入字符串（用于表单预填，如 12345n -> "123.45"）。 */
export function centsBigIntToYuanInput(cents: bigint): string {
  if (cents <= 0n) return "";
  const yuan = cents / 100n;
  const frac = cents % 100n;
  if (frac === 0n) return yuan.toString();
  return `${yuan.toString()}.${frac.toString().padStart(2, "0")}`;
}

/**
 * 25% 全包提现手续费精确整数分预览（严格对齐契约公式）：
 * `feeCents = (grossCents * 25n + 50n) / 100n`
 * `netCents = grossCents - feeCents`
 */
export function computeWithdrawalPreview(grossCents: bigint): {
  grossCents: bigint;
  feeCents: bigint;
  netCents: bigint;
  feeBps: number;
} {
  if (grossCents <= 0n) {
    return { grossCents: 0n, feeCents: 0n, netCents: 0n, feeBps: WITHDRAWAL_FEE_BPS };
  }
  const feeCents = (grossCents * BigInt(WITHDRAWAL_FEE_BPS) + 5000n) / 10000n;
  const netCents = grossCents - feeCents;
  return { grossCents, feeCents, netCents, feeBps: WITHDRAWAL_FEE_BPS };
}

/**
 * 0% 手续费单向转入算力钱包精确预览（1 分 = 1 积分，不可逆）。
 */
export function computeCreditTransferPreview(amountCents: bigint): {
  amountCents: bigint;
  feeCents: bigint;
  creditsAdded: bigint;
} {
  if (amountCents <= 0n) {
    return { amountCents: 0n, feeCents: 0n, creditsAdded: 0n };
  }
  return { amountCents, feeCents: 0n, creditsAdded: amountCents };
}

/** 将后端可能返回的混合格式 aiFindings 归一化为可读文本条目。 */
export function normalizeAiFindings(findings: readonly SitePayAiFinding[] | null | undefined): string[] {
  if (!Array.isArray(findings)) return [];
  const out: string[] = [];
  for (const item of findings) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (item && typeof item === "object") {
      const parts = [item.title, item.detail ?? item.message]
        .map((p) => (typeof p === "string" ? p.trim() : ""))
        .filter(Boolean);
      if (parts.length > 0) out.push(parts.join("："));
    }
  }
  return out;
}

// ─── API 客户端封装 ──────────────────────────────────────────────────────

function buildQuery(params?: Record<string, string | number | undefined>): string {
  if (!params) return "";
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "") continue;
    sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

export const sitePayApi = {
  // ── 站长工作台 API (§4.1) ──

  getSitePayOverview(auth: AuthSession, slug: string): Promise<SitePayOverviewResponse> {
    return jsonOrThrow<SitePayOverviewResponse>(
      callWithRefresh(auth, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/pay`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  submitApplication(
    auth: AuthSession,
    slug: string,
    input: SubmitSitePayApplicationInput,
  ): Promise<{ application: SitePayApplicationDto }> {
    return jsonOrThrow<{ application: SitePayApplicationDto }>(
      callWithRefresh(auth, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/pay/apply`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    );
  },

  listSiteOrders(
    auth: AuthSession,
    slug: string,
    opts?: { status?: string; limit?: number; offset?: number },
  ): Promise<{ items: SitePayOrderDto[]; total: number }> {
    const qs = buildQuery(opts);
    return jsonOrThrow<{ items: SitePayOrderDto[]; total: number }>(
      callWithRefresh(auth, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/pay/orders${qs}`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  refundSiteOrder(
    auth: AuthSession,
    slug: string,
    orderNo: string,
    reason: string,
  ): Promise<{ order: SitePayOrderDto; refund?: SitePayRefundDto }> {
    return jsonOrThrow<{ order: SitePayOrderDto; refund?: SitePayRefundDto }>(
      callWithRefresh(auth, (t) =>
        fetchWithExecutionGuard(
          `/api/sites/${encodeURIComponent(slug)}/pay/orders/${encodeURIComponent(orderNo)}/refund`,
          {
            method: "POST",
            credentials: "include",
            headers: bearerHeaders(t, true),
            body: JSON.stringify({ reason }),
          },
        ),
      ),
    );
  },

  getCreatorEarnings(auth: AuthSession): Promise<{
    account: CreatorAccountDto;
    ledger: CreatorEarningLedgerDto[];
    payouts: CreatorPayoutRequestDto[];
  }> {
    return jsonOrThrow(
      callWithRefresh(auth, (t) =>
        fetchWithExecutionGuard("/api/creator/earnings", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    );
  },

  transferEarningsToCredits(
    auth: AuthSession,
    input: { amountCents: string; idempotencyKey: string; memo?: string },
  ): Promise<TransferToCreditsResponse> {
    return jsonOrThrow<TransferToCreditsResponse>(
      callWithRefresh(auth, (t) =>
        fetchWithExecutionGuard("/api/creator/earnings/transfer-credits", {
          method: "POST",
          credentials: "include",
          headers: {
            ...bearerHeaders(t, true),
            "Idempotency-Key": input.idempotencyKey,
          },
          body: JSON.stringify({
            amountCents: input.amountCents,
            idempotencyKey: input.idempotencyKey,
            memo: input.memo,
          }),
        }),
      ),
    );
  },

  requestCashWithdrawal(
    auth: AuthSession,
    input: RequestCashWithdrawalInput,
  ): Promise<{ payout: CreatorPayoutRequestDto }> {
    return jsonOrThrow<{ payout: CreatorPayoutRequestDto }>(
      callWithRefresh(auth, (t) =>
        fetchWithExecutionGuard("/api/creator/earnings/withdraw", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    );
  },

  // ── 公开访客收银台 API (§4.3，免主站登录，不带 auth) ──

  getPublicCheckout(orderNo: string): Promise<{ checkout: PublicCheckoutDto }> {
    return jsonOrThrow<{ checkout: PublicCheckoutDto }>(
      fetchWithExecutionGuard(`/api/site-pay/checkout/${encodeURIComponent(orderNo)}`, {
        method: "GET",
      }),
    );
  },

  mockPayOrder(orderNo: string): Promise<{ order: SitePayOrderDto }> {
    return jsonOrThrow<{ order: SitePayOrderDto }>(
      fetchWithExecutionGuard(`/api/site-pay/checkout/${encodeURIComponent(orderNo)}/mock-pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
  },
};
