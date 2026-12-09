/**
 * OCV5-1172 — Site Payment Plan B shared domain types, constants, DTOs & errors.
 *
 * Monetary invariant:
 * - Internal calculations and DB storage use BIGINT cents (`bigint` in TS).
 * - JSON DTOs serialize all monetary cent amounts as decimal strings (`string`),
 *   preventing IEEE-754 precision loss and matching frontend `formatCentsYuan`.
 * - Merchant/runtime/visitor DTOs strictly exclude platform global `buyerUserId`
 *   to preserve pairwise anonymous site SSO isolation (#09).
 */

export const SITE_PAY_MIN_WITHDRAWAL_CENTS = 10_000n // ¥100.00
export const SITE_PAY_DEFAULT_FEE_BPS = 1500 // 15.00%
export const SITE_PAY_DEFAULT_SINGLE_LIMIT_CENTS = 20_000n // ¥200.00
export const SITE_PAY_DEFAULT_DAILY_LIMIT_CENTS = 200_000n // ¥2,000.00
/** Channel-safe single order & limit cap: ¥100,000.00 (10,000,000 cents). */
export const SITE_PAY_MAX_SINGLE_ORDER_CENTS = 10_000_000n
/** Channel-safe daily limit cap: ¥10,000,000.00 (1,000,000,000 cents). */
export const SITE_PAY_MAX_DAILY_LIMIT_CENTS = 1_000_000_000n
export const SITE_PAY_T3_FREEZE_HOURS = 72
export const SITE_PAY_ORDER_TTL_MS = 15 * 60 * 1000
export const SITE_PAY_PAYOUT_CLAIM_TTL_MS = 30 * 60 * 1000
export const SITE_PAY_DEFAULT_AI_MODEL = 'antigravity-gemini-4-hydrogen'
export const SITE_PAY_ALLOWED_AI_MODELS = ['antigravity-gemini-4-hydrogen'] as const

export type SitePaymentStatus =
  | 'none'
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 're_review_required'
  | 'suspended'
  | 'revoked'

export type PendingReReviewState = 'publishing' | 'ready'

export type SitePayApplicationTriggerKind = 'initial' | 'resubmit' | 'publish_diff'

export type SitePayApplicationStatus =
  | 'ai_reviewing'
  | 'pending_admin'
  | 'approved'
  | 'rejected'
  | 'auto_renewed'

export type SitePayOrderStatus =
  | 'pending'
  | 'paid'
  | 'expired'
  | 'refund_pending'
  | 'refunded'
  | 'canceled'

export type SitePayEarningStatus =
  | 'none'
  | 'frozen'
  | 'matured'
  | 'refund_pending'
  | 'refunded'
  | 'disputed_frozen'

export type SitePayRefundStatus = 'refund_pending' | 'refunded' | 'failed'

export type SitePayRefundDispatchState = 'unsent' | 'dispatched' | 'confirmed'

export type SitePayProviderName = 'wechat_v3' | 'hupijiao' | 'dev_mock'

export type PayoutPayeeType = 'wechat' | 'alipay' | 'bank_personal' | 'bank_corporate'

export type PayoutRequestStatus =
  | 'ai_reviewing'
  | 'pending_admin'
  | 'paying'
  | 'reconciling'
  | 'settled'
  | 'rejected'
  | 'frozen'

export type AiRiskLevel = 'green' | 'yellow' | 'red' | 'unavailable'

export type ApplicationAiRecommendation = 'approve' | 'review' | 'reject'

export type PayoutAiRecommendation = 'approve' | 'review' | 'block'

export type PatrolAlertSource = 'l1_realtime' | 'l2_withdrawal' | 'l3_periodic' | 'publish_diff'

export type PatrolAlertSeverity = 'info' | 'warn' | 'high' | 'critical'

export type PatrolAlertStatus = 'open' | 'resolved' | 'dismissed'

export type CreatorEarningLedgerKind =
  | 'order_paid_freeze'
  | 't3_mature'
  | 'order_refund'
  | 'refund_reserve'
  | 'refund_failed_release'
  | 'dispute_freeze'
  | 'dispute_unfreeze'
  | 'transfer_to_credits'
  | 'withdrawal_reserve'
  | 'withdrawal_settled'
  | 'withdrawal_rejected_return'
  | 'withdrawal_risk_frozen'

export interface AdminAuditCtx {
  ip?: string | null
  userAgent?: string | null
}

export class SitePayError extends Error {
  readonly status: number
  readonly code: string
  /**
   * True ONLY when an external provider deterministically rejected the request
   * BEFORE creating any payable/refundable remote resource (e.g. HTTP 400 parameter error).
   * Network/timeout/5xx/429/signature errors ALWAYS leave `deterministicReject = false`
   * so daily usage & refund reserves stay protected until reconciled (#01/#02/#11).
   */
  readonly deterministicReject: boolean

  constructor(status: number, code: string, message: string, deterministicReject = false) {
    super(message)
    this.name = 'SitePayError'
    this.status = status
    this.code = code
    this.deterministicReject = deterministicReject
  }
}

export interface AiReviewFinding {
  severity: PatrolAlertSeverity
  category: string
  title: string
  detail: string
}

export interface SitePayConfigDto {
  siteId: string
  slug: string
  ownerUserId: number
  paymentStatus: SitePaymentStatus
  settlementFrozen: boolean
  frozenReason: string | null
  singleLimitCents: string
  dailyLimitCents: string
  approvedApplicationId: string | null
  approvedContentSha256: string | null
  approvedServerApiSha256: string | null
  approvedContentSummary: string | null
  approvedScriptSha256: string | null
  approvedPurpose: string | null
  approvedAt: string | null
  lastPatrolAt: string | null
  lastPatrolStatus: string | null
  pendingReReviewRevision: number | null
  pendingReReviewState: PendingReReviewState | null
  reReviewAttempts: number
  reReviewLastError: string | null
  retiring: boolean
  createdAt: string
  updatedAt: string
}

export interface SitePayApplicationDto {
  id: string
  siteId: string
  slug: string
  ownerUserId: number
  triggerKind: SitePayApplicationTriggerKind
  businessSummary: string
  pricingDesc: string
  refundPolicy: string
  contactInfo: string
  contentSha256: string
  serverApiSha256: string
  edgeRevision: number
  reviewVersion: number
  status: SitePayApplicationStatus
  aiModel: string | null
  aiRiskLevel: AiRiskLevel | null
  aiRecommendation: ApplicationAiRecommendation | null
  aiSummary: string | null
  aiFindings: AiReviewFinding[]
  aiSuggestedSingleLimitCents: string | null
  aiSuggestedDailyLimitCents: string | null
  aiReviewedAt: string | null
  adminUserId: number | null
  adminDecision: string | null
  adminNote: string | null
  decidedAt: string | null
  createdAt: string
  updatedAt: string
}

/**
 * Merchant & runtime order DTO.
 * Strictly omits platform global `buyerUserId` to preserve pairwise site SSO anonymity (#09).
 */
export interface SitePayOrderDto {
  id: string
  orderNo: string
  siteId: string
  slug: string
  ownerUserId: number
  buyerSub: string | null
  sku: string
  title: string
  amountCents: string
  provider: SitePayProviderName
  prepayRef: string | null
  providerOrder: string | null
  qrcodeUrl: string | null
  h5Url: string | null
  returnUrl: string | null
  metadata: Record<string, unknown>
  status: SitePayOrderStatus
  earningStatus: SitePayEarningStatus
  paidAt: string | null
  providerPaidAt: string | null
  matureAt: string | null
  maturedAt: string | null
  refundedAt: string | null
  expiresAt: string
  createdAt: string
  updatedAt: string
}

/**
 * Minimal public visitor order status DTO (#09).
 * Exposes zero internal IDs, buyer identity, metadata, or provider trade references.
 */
export interface VisitorOrderStatusDto {
  orderNo: string
  status: SitePayOrderStatus
  title: string
  amountCents: string
  paidAt: string | null
  expiresAt: string
}

export interface PublicCheckoutDto {
  orderNo: string
  slug: string
  siteTitle: string
  title: string
  amountCents: string
  status: SitePayOrderStatus
  provider: SitePayProviderName
  qrcodeUrl: string | null
  h5Url: string | null
  returnUrl: string | null
  expiresAt: string
  paidAt: string | null
  devMockAvailable: boolean
}

export interface SitePayRefundDto {
  id: string
  refundNo: string
  orderNo: string
  siteId: string
  ownerUserId: number
  provider: SitePayProviderName
  amountCents: string
  sourceBucket: 'frozen' | 'available'
  status: SitePayRefundStatus
  dispatchState: SitePayRefundDispatchState
  lastPolledAt: string | null
  providerRefundId: string | null
  manualReceiptNo: string | null
  reason: string
  requestedBy: number
  confirmedBy: number | null
  failureReason: string | null
  createdAt: string
  completedAt: string | null
  updatedAt: string
}

export interface CreatorAccountDto {
  userId: number
  frozenCents: string
  availableCents: string
  withdrawingCents: string
  riskFrozenCents: string
  withdrawnCents: string
  transferredToCreditsCents: string
  lastVerifiedPayeeName: string | null
  lastVerifiedPayeeAccount: string | null
  updatedAt: string
}

export interface CreatorEarningLedgerDto {
  id: string
  userId: number
  siteId: string | null
  kind: CreatorEarningLedgerKind
  deltaFrozenCents: string
  deltaAvailableCents: string
  deltaWithdrawingCents: string
  deltaRiskFrozenCents: string
  balanceFrozenAfter: string
  balanceAvailableAfter: string
  refType: string | null
  refId: string | null
  memo: string | null
  createdAt: string
}

export interface CreatorPayoutRequestDto {
  id: string
  requestNo: string
  userId: number
  grossCents: string
  feeBps: number
  feeCents: string
  netCents: string
  payeeType: PayoutPayeeType
  payeeName: string
  payeeAccount: string
  payeeBankName: string | null
  payeeNameChanged: boolean
  creatorNote: string | null
  reviewVersion: number
  status: PayoutRequestStatus
  claimedByAdminId: number | null
  claimedAt: string | null
  claimExpiresAt: string | null
  aiModel: string | null
  aiRiskLevel: AiRiskLevel | null
  aiRecommendation: PayoutAiRecommendation | null
  aiSummary: string | null
  aiFindings: AiReviewFinding[]
  aiSnapshot: Record<string, unknown>
  aiReviewedAt: string | null
  adminUserId: number | null
  adminDecision: string | null
  adminNote: string | null
  payoutReference: string | null
  decidedAt: string | null
  settledAt: string | null
  createdAt: string
  updatedAt: string
}

export interface SitePayPatrolAlertDto {
  id: string
  siteId: string
  slug: string
  ownerUserId: number
  source: PatrolAlertSource
  severity: PatrolAlertSeverity
  status: PatrolAlertStatus
  title: string
  plainSummary: string
  evidence: Record<string, unknown>
  autoAction: string | null
  resolvedBy: number | null
  resolutionNote: string | null
  resolvedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface SitePayBeforePublishInput {
  siteId: string
  slug: string
  contentSha256: string
  serverApiSha256: string
  edgeRevision: number
}

export interface SitePayPublishHookInput {
  siteId: string
  slug: string
  ownerUserId: number
  title: string
  previousContentSha256: string | null
  previousServerApiSha256: string | null
  contentSha256: string
  serverApiSha256: string
  edgeRevision: number
  hasServerApi: boolean
  fileSummary?: string[]
  serverApiSnippet?: string | null
  contentSummary?: string | null
  previousContentSummary?: string | null
  scriptSha256?: string | null
  previousScriptSha256?: string | null
}

export interface SitePaySweeperTickResult {
  expiredOrders: number
  maturedOrders: number
  patrolledSites: number
  reconciledRefunds: number
  retriedL1Orders: number
  retriedReReviews: number
}

/**
 * Pure BigInt cent-to-yuan decimal formatter (`1990n -> "19.90"`, zero floating-point conversion).
 */
export function formatCentsToYuanDecimal(cents: bigint): string {
  if (cents <= 0n) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', '金额必须大于 0 分')
  }
  const yuan = cents / 100n
  const rem = (cents % 100n).toString().padStart(2, '0')
  return `${yuan.toString()}.${rem}`
}

/**
 * Exact integer-cent withdrawal fee calculation (half-up rounding).
 * Default 15% (1500 bps): `feeCents = (grossCents * 15n + 50n) / 100n`, `netCents = grossCents - feeCents`.
 */
export function calculateWithdrawalFeeCents(
  grossCents: bigint,
  feeBps: number = SITE_PAY_DEFAULT_FEE_BPS,
): { grossCents: bigint; feeBps: number; feeCents: bigint; netCents: bigint } {
  if (grossCents <= 0n) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', '提现金额必须大于 0')
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 5000) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_FEE_BPS', '手续费比例不合法')
  }
  const feeCents =
    feeBps === 1500
      ? (grossCents * 15n + 50n) / 100n
      : (grossCents * BigInt(feeBps) + 5000n) / 10000n
  const netCents = grossCents - feeCents
  if (netCents <= 0n) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', '扣除手续费后实得金额必须大于 0')
  }
  return { grossCents, feeBps, feeCents, netCents }
}

/**
 * Parses a positive cent integer from string | number | bigint without floating-point drift.
 */
export function parsePositiveCents(
  raw: string | number | bigint,
  fieldName = 'amountCents',
  maxCents?: bigint,
): bigint {
  let val: bigint
  if (typeof raw === 'bigint') {
    val = raw
  } else if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', `${fieldName} 必须是正整数（单位：分）`)
    }
    val = BigInt(raw)
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!/^[1-9]\d{0,15}$/.test(trimmed)) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', `${fieldName} 必须是正整数分字符串`)
    }
    val = BigInt(trimmed)
  } else {
    throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', `${fieldName} 类型不合法`)
  }
  if (val <= 0n) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', `${fieldName} 必须大于 0`)
  }
  if (maxCents !== undefined && val > maxCents) {
    throw new SitePayError(
      400,
      'SITE_PAY_AMOUNT_TOO_LARGE',
      `${fieldName} 超出通道允许上限（最大 ${maxCents.toString()} 分）`,
    )
  }
  return val
}
