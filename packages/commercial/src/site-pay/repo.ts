/**
 * OCV5-1172 — Site Payment Plan B PostgreSQL Repository.
 *
 * Concurrency, locking & financial invariants (#01–#23):
 * - Every SQL query uses static parameterized `$1, $2, ...` placeholders (zero string interpolation).
 * - All monetary amounts are stored as PG `BIGINT` cents and read/written via `::text` -> `bigint`.
 * - Global lock order across all multi-table write transactions (#12):
 *     1) `site_creator_accounts`
 *     2) `site_payment_configs`
 *     3) `site_pay_daily_usage`
 *     4) `site_payment_orders`
 *     5) `users` (inside `creditWalletFromSiteEarningsTx`)
 * - Append-only `creator_earning_ledger` is INSERT-only.
 * - All admin write/trigger/patrol/reconcile actions write `admin_audit` inside the same transaction.
 */

import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { getPool } from '../db/index.js'
import { tx } from '../db/queries.js'
import { creditWalletFromSiteEarningsTx } from '../billing/ledger.js'
import { writeAdminAudit } from '../admin/audit.js'
import {
  SITE_PAY_DEFAULT_DAILY_LIMIT_CENTS,
  SITE_PAY_DEFAULT_SINGLE_LIMIT_CENTS,
  SITE_PAY_PAYOUT_CLAIM_TTL_MS,
  SITE_PAY_T3_FREEZE_HOURS,
  SitePayError,
  type AiReviewFinding,
  type AiRiskLevel,
  type ApplicationAiRecommendation,
  type CreatorEarningLedgerKind,
  type PatrolAlertSeverity,
  type PatrolAlertSource,
  type PatrolAlertStatus,
  type PayoutAiRecommendation,
  type PayoutPayeeType,
  type PayoutRequestStatus,
  type PendingReReviewState,
  type SitePayApplicationStatus,
  type SitePayApplicationTriggerKind,
  type SitePayEarningStatus,
  type SitePayOrderStatus,
  type SitePayProviderName,
  type SitePayRefundDispatchState,
  type SitePayRefundStatus,
  type SitePaymentStatus,
} from './types.js'

// ─── Internal Row Types ──────────────────────────────────────────────────────

export interface SiteLookupRow {
  siteId: string
  slug: string
  ownerUserId: number
  title: string
  customDomain: string | null
  customDomainVerified: boolean
  contentSha256: string
  serverApiSha256: string
  hasServerApi: boolean
  edgeRevision: number
  visibility: string
}

export interface SitePayConfigRow {
  siteId: string
  slug: string
  ownerUserId: number
  paymentStatus: SitePaymentStatus
  settlementFrozen: boolean
  frozenReason: string | null
  singleLimitCents: bigint
  dailyLimitCents: bigint
  approvedApplicationId: string | null
  approvedContentSha256: string | null
  approvedServerApiSha256: string | null
  approvedContentSummary: string | null
  approvedScriptSha256: string | null
  approvedPurpose: string | null
  approvedAt: Date | null
  lastPatrolAt: Date | null
  lastPatrolStatus: string | null
  pendingReReviewRevision: number | null
  pendingReReviewState: PendingReReviewState | null
  reReviewAttempts: number
  reReviewLastError: string | null
  retiring: boolean
  createdAt: Date
  updatedAt: Date
}

export interface SitePayApplicationRow {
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
  aiSuggestedSingleLimitCents: bigint | null
  aiSuggestedDailyLimitCents: bigint | null
  aiReviewedAt: Date | null
  adminUserId: number | null
  adminDecision: string | null
  adminNote: string | null
  decidedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface SitePayOrderRow {
  id: bigint
  orderNo: string
  siteId: string
  slug: string
  ownerUserId: number
  buyerUserId: number | null
  buyerSub: string | null
  buyerIp: string | null
  sku: string
  title: string
  amountCents: bigint
  provider: SitePayProviderName
  prepayRef: string | null
  providerOrder: string | null
  qrcodeUrl: string | null
  h5Url: string | null
  returnUrl: string | null
  metadata: Record<string, unknown>
  approvedContentSha256: string | null
  approvedServerApiSha256: string | null
  status: SitePayOrderStatus
  earningStatus: SitePayEarningStatus
  paidAt: Date | null
  providerPaidAt: Date | null
  matureAt: Date | null
  maturedAt: Date | null
  refundedAt: Date | null
  l1EventSeq: number
  l1CheckedSeq: number
  l1CheckedAt: Date | null
  expiresAt: Date
  callbackPayload: Record<string, unknown> | null
  createdAt: Date
  updatedAt: Date
}

export interface SitePayRefundRow {
  id: string
  refundNo: string
  orderNo: string
  siteId: string
  ownerUserId: number
  provider: SitePayProviderName
  amountCents: bigint
  sourceBucket: 'frozen' | 'available'
  status: SitePayRefundStatus
  dispatchState: SitePayRefundDispatchState
  lastPolledAt: Date | null
  providerRefundId: string | null
  manualReceiptNo: string | null
  reason: string
  requestedBy: number
  confirmedBy: number | null
  failureReason: string | null
  providerPayload: Record<string, unknown> | null
  createdAt: Date
  completedAt: Date | null
  updatedAt: Date
}

export interface CreatorAccountRow {
  userId: number
  frozenCents: bigint
  availableCents: bigint
  withdrawingCents: bigint
  riskFrozenCents: bigint
  withdrawnCents: bigint
  transferredToCreditsCents: bigint
  lastVerifiedPayeeName: string | null
  lastVerifiedPayeeAccount: string | null
  createdAt: Date
  updatedAt: Date
}

export interface CreatorEarningLedgerRow {
  id: bigint
  userId: number
  siteId: string | null
  kind: CreatorEarningLedgerKind
  deltaFrozenCents: bigint
  deltaAvailableCents: bigint
  deltaWithdrawingCents: bigint
  deltaRiskFrozenCents: bigint
  balanceFrozenAfter: bigint
  balanceAvailableAfter: bigint
  refType: string | null
  refId: string | null
  memo: string | null
  createdAt: Date
}

export interface CreatorPayoutRequestRow {
  id: string
  requestNo: string
  userId: number
  grossCents: bigint
  feeBps: number
  feeCents: bigint
  netCents: bigint
  payeeType: PayoutPayeeType
  payeeName: string
  payeeAccount: string
  payeeBankName: string | null
  payeeNameChanged: boolean
  creatorNote: string | null
  reviewVersion: number
  status: PayoutRequestStatus
  claimedByAdminId: number | null
  claimedAt: Date | null
  claimExpiresAt: Date | null
  payoutIdempotencyKey: string | null
  aiModel: string | null
  aiRiskLevel: AiRiskLevel | null
  aiRecommendation: PayoutAiRecommendation | null
  aiSummary: string | null
  aiFindings: AiReviewFinding[]
  aiSnapshot: Record<string, unknown>
  aiReviewedAt: Date | null
  adminUserId: number | null
  adminDecision: string | null
  adminNote: string | null
  payoutReference: string | null
  decidedAt: Date | null
  settledAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface SitePayPatrolAlertRow {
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
  resolvedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface L1RiskMetrics {
  sameBuyerCount24h: number
  sameBuyerAmountCents24h: bigint
  todayPaidCents: bigint
  prev7dDailyAvgCents: bigint
  refundCount30d: number
}

export interface Site30dMetrics {
  paidOrderCount: number
  paidGrossCents: bigint
  uniqueBuyerCount: number
  refundOrderCount: number
  openAlertCount: number
}

export interface Creator30dMetrics {
  paidOrderCount: number
  paidGrossCents: bigint
  uniqueBuyerCount: number
  topBuyerShareRatio: number
  refundOrderCount: number
  refundRatio: number
  openAlertCount: number
}

// ─── Repository Input Types ──────────────────────────────────────────────────

export interface CreateApplicationInput {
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
  now: Date
}

export interface UpdateApplicationAiInput {
  applicationId: string
  expectedReviewVersion: number
  status: SitePayApplicationStatus
  aiModel: string
  aiRiskLevel: AiRiskLevel
  aiRecommendation: ApplicationAiRecommendation
  aiSummary: string
  aiFindings: AiReviewFinding[]
  aiSuggestedSingleLimitCents: bigint | null
  aiSuggestedDailyLimitCents: bigint | null
  now: Date
}

export interface ReserveOrderTxInput {
  orderNo: string
  siteId: string
  slug: string
  ownerUserId: number
  edgeRevision: number
  edgeContentSha256: string
  buyerUserId: number | null
  buyerSub: string | null
  buyerIp: string | null
  sku: string
  title: string
  amountCents: bigint
  provider: SitePayProviderName
  returnUrl: string | null
  metadata: Record<string, unknown>
  expiresAt: Date
  now: Date
}

export interface MarkOrderPaidInput {
  orderNo: string
  provider: SitePayProviderName
  providerOrder: string | null
  expectedAmountCents: bigint
  providerPaidAt?: Date | null
  allowLateExpiredOrCanceledCompensation?: boolean
  callbackPayload: Record<string, unknown>
  now: Date
}

export interface ReserveRefundTxInput {
  orderNo: string
  refundNo: string
  actorUserId: number
  isAdmin: boolean
  expectedSiteId?: string | null
  reason: string
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface FinalizeRefundTxInput {
  refundNo: string
  outcome: 'refunded' | 'failed'
  providerRefundId?: string | null
  manualReceiptNo?: string | null
  failureReason?: string | null
  providerPayload?: Record<string, unknown> | null
  adminId?: number | null
  adminNote?: string | null
  forceReconcile?: boolean
  reconciliationEvidence?: string | null
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface TransferToCreditsTxInput {
  userId: number
  amountCents: bigint
  idempotencyKey: string
  memo?: string | null
  now: Date
}

export interface ReserveWithdrawalTxInput {
  userId: number
  requestNo: string
  grossCents: bigint
  feeBps: number
  feeCents: bigint
  netCents: bigint
  payeeType: PayoutPayeeType
  payeeName: string
  payeeAccount: string
  payeeBankName: string | null
  creatorNote: string | null
  now: Date
}

export interface UpdatePayoutAiInput {
  payoutId: string
  expectedReviewVersion: number
  status: PayoutRequestStatus
  aiModel: string
  aiRiskLevel: AiRiskLevel
  aiRecommendation: PayoutAiRecommendation
  aiSummary: string
  aiFindings: AiReviewFinding[]
  aiSnapshot: Record<string, unknown>
  now: Date
}

export interface DecideApplicationTxInput {
  adminId: number
  applicationId: string
  decision: 'approve' | 'reject'
  note: string | null
  singleLimitCents?: bigint
  dailyLimitCents?: bigint
  approvedContentSummary?: string | null
  approvedScriptSha256?: string | null
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface UpdateSitePayStatusTxInput {
  adminId: number
  siteId: string
  action:
    | 'suspend'
    | 'revoke'
    | 'restore'
    | 'update_limits'
    | 'freeze_settlement'
    | 'unfreeze_settlement'
  note: string
  singleLimitCents?: bigint
  dailyLimitCents?: bigint
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface ClaimPayoutTxInput {
  adminId: number
  payoutId: string
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface ReconcileStalePayoutTxInput {
  adminId: number
  payoutId: string
  action: 'confirm_paid' | 'confirm_unpaid_reopen'
  payoutReference?: string | null
  reconciliationNote: string
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface DecidePayoutTxInput {
  adminId: number
  payoutId: string
  decision: 'approve' | 'reject' | 'freeze'
  note: string | null
  payoutReference?: string | null
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface CreatePatrolAlertInput {
  siteId: string
  slug: string
  ownerUserId: number
  source: PatrolAlertSource
  severity: PatrolAlertSeverity
  title: string
  plainSummary: string
  evidence: Record<string, unknown>
  autoAction: string | null
  now: Date
}

export interface ResolvePatrolAlertTxInput {
  adminId: number
  alertId: string
  action: 'resolve' | 'dismiss' | 'trip_breaker' | 'unfreeze'
  note: string
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface RecordL1EvaluationTxInput {
  orderId: bigint
  targetSeq: number
  siteId: string
  slug: string
  ownerUserId: number
  shouldAlert: boolean
  freezeReason?: string
  alertTitle?: string
  alertSummary?: string
  alertEvidence?: Record<string, unknown>
  now: Date
}

export interface RecordPatrolOutcomeTxInput {
  siteId: string
  slug: string
  ownerUserId: number
  riskLevel: AiRiskLevel
  shouldAlert: boolean
  severity: PatrolAlertSeverity
  shouldFreezeSettlement: boolean
  title: string
  plainSummary: string
  evidence: Record<string, unknown>
  adminId?: number | null
  ip?: string | null
  userAgent?: string | null
  now: Date
}

export interface PublishDiffDecisionTxInput {
  siteId: string
  slug: string
  ownerUserId: number
  approvedPurpose: string | null
  contentSha256: string
  serverApiSha256: string
  contentSummary?: string | null
  scriptSha256?: string | null
  edgeRevision: number
  autoRenew: boolean
  aiModel: string
  aiRiskLevel: AiRiskLevel
  aiRecommendation: ApplicationAiRecommendation
  aiSummary: string
  aiFindings: AiReviewFinding[]
  alertTitle?: string
  alertSummary?: string
  alertEvidence?: Record<string, unknown>
  now: Date
}

// ─── Repository Interface ────────────────────────────────────────────────────

export interface SitePayRepo {
  getSiteBySlug(slug: string): Promise<SiteLookupRow | null>
  getSiteById(siteId: string): Promise<SiteLookupRow | null>
  isSiteCollaborator(siteId: string, userId: number): Promise<boolean>
  listSitesByOwner(ownerUserId: number): Promise<Array<{ site: SiteLookupRow; config: SitePayConfigRow | null }>>

  getConfigBySiteId(siteId: string): Promise<SitePayConfigRow | null>
  ensureConfig(input: { siteId: string; slug: string; ownerUserId: number }): Promise<SitePayConfigRow>
  markBeforePublishTx(input: {
    siteId: string
    contentSha256: string
    serverApiSha256: string
    edgeRevision: number
    now: Date
  }): Promise<boolean>
  markPublishReadyForReReviewTx(input: {
    siteId: string
    edgeRevision: number
    now: Date
  }): Promise<void>
  recordReReviewFailure(siteId: string, errorMessage: string, now: Date): Promise<void>
  listPendingReReviewSites(limit: number): Promise<Array<{ site: SiteLookupRow; config: SitePayConfigRow }>>
  listSitesDueForPatrol(
    now: Date,
    activeIntervalDays: number,
    silentIntervalDays: number,
    limit: number,
  ): Promise<Array<{ site: SiteLookupRow; config: SitePayConfigRow }>>
  assertSiteCanDeleteTx(siteId: string, now: Date): Promise<void>

  getLatestApplicationBySiteId(siteId: string): Promise<SitePayApplicationRow | null>
  getApplicationById(id: string): Promise<SitePayApplicationRow | null>
  createApplicationAndSetPending(input: CreateApplicationInput): Promise<SitePayApplicationRow>
  bumpApplicationForReReviewTx(input: {
    adminId: number
    applicationId: string
    ip?: string | null
    userAgent?: string | null
    now: Date
  }): Promise<SitePayApplicationRow>
  updateApplicationAiResultCas(input: UpdateApplicationAiInput): Promise<SitePayApplicationRow | null>
  listApplications(opts: {
    status?: string | null
    limit: number
    offset: number
  }): Promise<{ items: SitePayApplicationRow[]; total: number }>

  reserveDailyUsageAndCreateOrderTx(input: ReserveOrderTxInput): Promise<SitePayOrderRow>
  attachOrderCheckoutResult(input: {
    orderNo: string
    prepayRef: string | null
    providerOrder: string | null
    qrcodeUrl: string | null
    h5Url: string | null
    now: Date
  }): Promise<SitePayOrderRow>
  cancelOrderAndReleaseDailyUsageTx(orderNo: string, now: Date): Promise<void>
  getOrderByNo(orderNo: string): Promise<SitePayOrderRow | null>
  listSiteOrders(
    siteId: string,
    opts: { status?: string | null; buyerSub?: string | null; sku?: string | null; limit: number; offset: number },
  ): Promise<{ items: SitePayOrderRow[]; total: number }>
  getL1OrderRiskMetrics(
    siteId: string,
    buyerKey: { buyerUserId: number | null; buyerSub: string | null; buyerIp: string | null },
    now: Date,
  ): Promise<L1RiskMetrics>
  getSite30dMetrics(siteId: string, now: Date): Promise<Site30dMetrics>
  getCreator30dMetrics(ownerUserId: number, now: Date): Promise<Creator30dMetrics>
  findExpiredPendingOrders(now: Date, limit: number): Promise<SitePayOrderRow[]>
  expirePendingOrderTx(orderNo: string, releaseUsage: boolean, now: Date): Promise<boolean>
  findPendingL1Orders(limit: number): Promise<SitePayOrderRow[]>
  recordL1EvaluationTx(input: RecordL1EvaluationTxInput): Promise<SitePayPatrolAlertRow | null>
  findDueFrozenOrders(now: Date, limit: number): Promise<SitePayOrderRow[]>

  getRefundByNo(refundNo: string): Promise<SitePayRefundRow | null>
  listRefunds(opts: { status?: string | null; limit: number; offset: number }): Promise<{ items: SitePayRefundRow[]; total: number }>
  findPendingProviderRefunds(limit: number): Promise<SitePayRefundRow[]>
  markRefundDispatched(input: {
    refundNo: string
    providerRefundId?: string | null
    failureReason?: string | null
    providerPayload?: Record<string, unknown> | null
    now: Date
  }): Promise<void>
  touchRefundPolled(refundNo: string, failureReason: string | null, now: Date): Promise<void>
  reserveOrderRefundTx(input: ReserveRefundTxInput): Promise<{ order: SitePayOrderRow; refund: SitePayRefundRow; account: CreatorAccountRow }>
  finalizeOrderRefundTx(input: FinalizeRefundTxInput): Promise<{ order: SitePayOrderRow; refund: SitePayRefundRow; account: CreatorAccountRow }>

  getOrCreateCreatorAccount(userId: number): Promise<CreatorAccountRow>
  listCreatorLedger(userId: number, limit: number): Promise<CreatorEarningLedgerRow[]>

  getPayoutById(id: string): Promise<CreatorPayoutRequestRow | null>
  listPayoutsByUser(userId: number, limit: number): Promise<CreatorPayoutRequestRow[]>
  listPayouts(opts: {
    status?: string | null
    limit: number
    offset: number
  }): Promise<{ items: CreatorPayoutRequestRow[]; total: number }>
  bumpPayoutForReReviewTx(input: {
    adminId: number
    payoutId: string
    ip?: string | null
    userAgent?: string | null
    now: Date
  }): Promise<CreatorPayoutRequestRow>
  updatePayoutAiResultCas(input: UpdatePayoutAiInput): Promise<CreatorPayoutRequestRow | null>
  claimPayoutTx(input: ClaimPayoutTxInput): Promise<CreatorPayoutRequestRow>
  markExpiredPayingClaimsReconciling(now: Date): Promise<number>
  reconcileStalePayoutTx(input: ReconcileStalePayoutTxInput): Promise<{ payout: CreatorPayoutRequestRow; account: CreatorAccountRow }>

  createPatrolAlert(input: CreatePatrolAlertInput): Promise<SitePayPatrolAlertRow>
  getPatrolAlertById(id: string): Promise<SitePayPatrolAlertRow | null>
  listOpenAlertsBySite(siteId: string, limit: number): Promise<SitePayPatrolAlertRow[]>
  listPatrolAlerts(opts: {
    status?: string | null
    severity?: string | null
    limit: number
    offset: number
  }): Promise<{ items: SitePayPatrolAlertRow[]; total: number }>
  recordPatrolOutcomeTx(input: RecordPatrolOutcomeTxInput): Promise<SitePayPatrolAlertRow | null>

  markOrderPaidAndFreezeTx(
    input: MarkOrderPaidInput,
  ): Promise<{ order: SitePayOrderRow; newlyPaid: boolean; compensatedFromClosedState: boolean; account: CreatorAccountRow }>
  matureSingleFrozenOrderTx(orderId: bigint, now: Date): Promise<boolean>
  transferAvailableToCreditsTx(
    input: TransferToCreditsTxInput,
  ): Promise<{ transferId: string; walletBalanceAfter: bigint; account: CreatorAccountRow; idempotentReplay: boolean }>
  reserveWithdrawalTx(
    input: ReserveWithdrawalTxInput,
  ): Promise<{ payout: CreatorPayoutRequestRow; account: CreatorAccountRow }>
  decideApplicationTx(
    input: DecideApplicationTxInput,
  ): Promise<{ application: SitePayApplicationRow; config: SitePayConfigRow }>
  updateSitePayStatusTx(input: UpdateSitePayStatusTxInput): Promise<SitePayConfigRow>
  decidePayoutTx(
    input: DecidePayoutTxInput,
  ): Promise<{ payout: CreatorPayoutRequestRow; account: CreatorAccountRow }>
  resolvePatrolAlertTx(input: ResolvePatrolAlertTxInput): Promise<SitePayPatrolAlertRow>
  applyPublishDiffDecisionTx(
    input: PublishDiffDecisionTxInput,
  ): Promise<{ config: SitePayConfigRow; application: SitePayApplicationRow; alert: SitePayPatrolAlertRow | null }>
}

// ─── Row Mappers & Helpers ───────────────────────────────────────────────────

function asDate(v: unknown): Date {
  if (v instanceof Date) return v
  return new Date(String(v))
}

function asNullableDate(v: unknown): Date | null {
  if (v === null || v === undefined) return null
  return asDate(v)
}

function asRecord(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return v as Record<string, unknown>
  }
  return {}
}

function asFindings(v: unknown): AiReviewFinding[] {
  return Array.isArray(v) ? (v as AiReviewFinding[]) : []
}

function toUtcBizDay(d: Date): string {
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function mapSiteRow(r: Record<string, unknown>): SiteLookupRow {
  return {
    siteId: String(r.id),
    slug: String(r.slug),
    ownerUserId: Number(r.user_id),
    title: String(r.title ?? ''),
    customDomain: r.custom_domain ? String(r.custom_domain) : null,
    customDomainVerified: Boolean(r.custom_domain_verified),
    contentSha256: String(r.content_sha256 ?? ''),
    serverApiSha256: String(r.server_api_sha256 ?? ''),
    hasServerApi: Boolean(r.has_server_api),
    edgeRevision: Number(r.edge_revision ?? 0),
    visibility: String(r.visibility ?? 'public'),
  }
}

function mapConfigRow(r: Record<string, unknown>): SitePayConfigRow {
  return {
    siteId: String(r.site_id),
    slug: String(r.slug),
    ownerUserId: Number(r.owner_user_id),
    paymentStatus: r.payment_status as SitePaymentStatus,
    settlementFrozen: Boolean(r.settlement_frozen),
    frozenReason: r.frozen_reason ? String(r.frozen_reason) : null,
    singleLimitCents: BigInt(String(r.single_limit_cents)),
    dailyLimitCents: BigInt(String(r.daily_limit_cents)),
    approvedApplicationId: r.approved_application_id ? String(r.approved_application_id) : null,
    approvedContentSha256: r.approved_content_sha256 ? String(r.approved_content_sha256) : null,
    approvedServerApiSha256: r.approved_server_api_sha256 ? String(r.approved_server_api_sha256) : null,
    approvedContentSummary: r.approved_content_summary ? String(r.approved_content_summary) : null,
    approvedScriptSha256: r.approved_script_sha256 ? String(r.approved_script_sha256) : null,
    approvedPurpose: r.approved_purpose ? String(r.approved_purpose) : null,
    approvedAt: asNullableDate(r.approved_at),
    lastPatrolAt: asNullableDate(r.last_patrol_at),
    lastPatrolStatus: r.last_patrol_status ? String(r.last_patrol_status) : null,
    pendingReReviewRevision:
      r.pending_re_review_revision !== null && r.pending_re_review_revision !== undefined
        ? Number(r.pending_re_review_revision)
        : null,
    pendingReReviewState: (r.pending_re_review_state as PendingReReviewState | null) ?? null,
    reReviewAttempts: Number(r.re_review_attempts ?? 0),
    reReviewLastError: r.re_review_last_error ? String(r.re_review_last_error) : null,
    retiring: Boolean(r.retiring),
    createdAt: asDate(r.created_at),
    updatedAt: asDate(r.updated_at),
  }
}

function mapApplicationRow(r: Record<string, unknown>): SitePayApplicationRow {
  return {
    id: String(r.id),
    siteId: String(r.site_id),
    slug: String(r.slug),
    ownerUserId: Number(r.owner_user_id),
    triggerKind: r.trigger_kind as SitePayApplicationTriggerKind,
    businessSummary: String(r.business_summary),
    pricingDesc: String(r.pricing_desc),
    refundPolicy: String(r.refund_policy),
    contactInfo: String(r.contact_info),
    contentSha256: String(r.content_sha256 ?? ''),
    serverApiSha256: String(r.server_api_sha256 ?? ''),
    edgeRevision: Number(r.edge_revision ?? 0),
    reviewVersion: Number(r.review_version ?? 1),
    status: r.status as SitePayApplicationStatus,
    aiModel: r.ai_model ? String(r.ai_model) : null,
    aiRiskLevel: (r.ai_risk_level as AiRiskLevel | null) ?? null,
    aiRecommendation: (r.ai_recommendation as ApplicationAiRecommendation | null) ?? null,
    aiSummary: r.ai_summary ? String(r.ai_summary) : null,
    aiFindings: asFindings(r.ai_findings),
    aiSuggestedSingleLimitCents:
      r.ai_suggested_single_limit_cents !== null && r.ai_suggested_single_limit_cents !== undefined
        ? BigInt(String(r.ai_suggested_single_limit_cents))
        : null,
    aiSuggestedDailyLimitCents:
      r.ai_suggested_daily_limit_cents !== null && r.ai_suggested_daily_limit_cents !== undefined
        ? BigInt(String(r.ai_suggested_daily_limit_cents))
        : null,
    aiReviewedAt: asNullableDate(r.ai_reviewed_at),
    adminUserId: r.admin_user_id !== null && r.admin_user_id !== undefined ? Number(r.admin_user_id) : null,
    adminDecision: r.admin_decision ? String(r.admin_decision) : null,
    adminNote: r.admin_note ? String(r.admin_note) : null,
    decidedAt: asNullableDate(r.decided_at),
    createdAt: asDate(r.created_at),
    updatedAt: asDate(r.updated_at),
  }
}

function mapOrderRow(r: Record<string, unknown>): SitePayOrderRow {
  return {
    id: BigInt(String(r.id)),
    orderNo: String(r.order_no),
    siteId: String(r.site_id),
    slug: String(r.slug),
    ownerUserId: Number(r.owner_user_id),
    buyerUserId: r.buyer_user_id !== null && r.buyer_user_id !== undefined ? Number(r.buyer_user_id) : null,
    buyerSub: r.buyer_sub ? String(r.buyer_sub) : null,
    buyerIp: r.buyer_ip ? String(r.buyer_ip) : null,
    sku: String(r.sku),
    title: String(r.title),
    amountCents: BigInt(String(r.amount_cents)),
    provider: r.provider as SitePayProviderName,
    prepayRef: r.prepay_ref ? String(r.prepay_ref) : null,
    providerOrder: r.provider_order ? String(r.provider_order) : null,
    qrcodeUrl: r.qrcode_url ? String(r.qrcode_url) : null,
    h5Url: r.h5_url ? String(r.h5_url) : null,
    returnUrl: r.return_url ? String(r.return_url) : null,
    metadata: asRecord(r.metadata),
    approvedContentSha256: r.approved_content_sha256 ? String(r.approved_content_sha256) : null,
    approvedServerApiSha256: r.approved_server_api_sha256 ? String(r.approved_server_api_sha256) : null,
    status: r.status as SitePayOrderStatus,
    earningStatus: r.earning_status as SitePayEarningStatus,
    paidAt: asNullableDate(r.paid_at),
    providerPaidAt: asNullableDate(r.provider_paid_at),
    matureAt: asNullableDate(r.mature_at),
    maturedAt: asNullableDate(r.matured_at),
    refundedAt: asNullableDate(r.refunded_at),
    l1EventSeq: Number(r.l1_event_seq ?? 0),
    l1CheckedSeq: Number(r.l1_checked_seq ?? 0),
    l1CheckedAt: asNullableDate(r.l1_checked_at),
    expiresAt: asDate(r.expires_at),
    callbackPayload: r.callback_payload ? asRecord(r.callback_payload) : null,
    createdAt: asDate(r.created_at),
    updatedAt: asDate(r.updated_at),
  }
}

function mapRefundRow(r: Record<string, unknown>): SitePayRefundRow {
  return {
    id: String(r.id),
    refundNo: String(r.refund_no),
    orderNo: String(r.order_no),
    siteId: String(r.site_id),
    ownerUserId: Number(r.owner_user_id),
    provider: r.provider as SitePayProviderName,
    amountCents: BigInt(String(r.amount_cents)),
    sourceBucket: r.source_bucket as 'frozen' | 'available',
    status: r.status as SitePayRefundStatus,
    dispatchState: (r.dispatch_state as SitePayRefundDispatchState) ?? 'unsent',
    lastPolledAt: asNullableDate(r.last_polled_at),
    providerRefundId: r.provider_refund_id ? String(r.provider_refund_id) : null,
    manualReceiptNo: r.manual_receipt_no ? String(r.manual_receipt_no) : null,
    reason: String(r.reason),
    requestedBy: Number(r.requested_by),
    confirmedBy: r.confirmed_by !== null && r.confirmed_by !== undefined ? Number(r.confirmed_by) : null,
    failureReason: r.failure_reason ? String(r.failure_reason) : null,
    providerPayload: r.provider_payload ? asRecord(r.provider_payload) : null,
    createdAt: asDate(r.created_at),
    completedAt: asNullableDate(r.completed_at),
    updatedAt: asDate(r.updated_at),
  }
}

function mapAccountRow(r: Record<string, unknown>): CreatorAccountRow {
  return {
    userId: Number(r.user_id),
    frozenCents: BigInt(String(r.frozen_cents)),
    availableCents: BigInt(String(r.available_cents)),
    withdrawingCents: BigInt(String(r.withdrawing_cents)),
    riskFrozenCents: BigInt(String(r.risk_frozen_cents)),
    withdrawnCents: BigInt(String(r.withdrawn_cents)),
    transferredToCreditsCents: BigInt(String(r.transferred_to_credits_cents)),
    lastVerifiedPayeeName: r.last_verified_payee_name ? String(r.last_verified_payee_name) : null,
    lastVerifiedPayeeAccount: r.last_verified_payee_account ? String(r.last_verified_payee_account) : null,
    createdAt: asDate(r.created_at),
    updatedAt: asDate(r.updated_at),
  }
}

function mapLedgerRow(r: Record<string, unknown>): CreatorEarningLedgerRow {
  return {
    id: BigInt(String(r.id)),
    userId: Number(r.user_id),
    siteId: r.site_id ? String(r.site_id) : null,
    kind: r.kind as CreatorEarningLedgerKind,
    deltaFrozenCents: BigInt(String(r.delta_frozen_cents)),
    deltaAvailableCents: BigInt(String(r.delta_available_cents)),
    deltaWithdrawingCents: BigInt(String(r.delta_withdrawing_cents)),
    deltaRiskFrozenCents: BigInt(String(r.delta_risk_frozen_cents)),
    balanceFrozenAfter: BigInt(String(r.balance_frozen_after)),
    balanceAvailableAfter: BigInt(String(r.balance_available_after)),
    refType: r.ref_type ? String(r.ref_type) : null,
    refId: r.ref_id ? String(r.ref_id) : null,
    memo: r.memo ? String(r.memo) : null,
    createdAt: asDate(r.created_at),
  }
}

function mapPayoutRow(r: Record<string, unknown>): CreatorPayoutRequestRow {
  return {
    id: String(r.id),
    requestNo: String(r.request_no),
    userId: Number(r.user_id),
    grossCents: BigInt(String(r.gross_cents)),
    feeBps: Number(r.fee_bps),
    feeCents: BigInt(String(r.fee_cents)),
    netCents: BigInt(String(r.net_cents)),
    payeeType: r.payee_type as PayoutPayeeType,
    payeeName: String(r.payee_name),
    payeeAccount: String(r.payee_account),
    payeeBankName: r.payee_bank_name ? String(r.payee_bank_name) : null,
    payeeNameChanged: Boolean(r.payee_name_changed),
    creatorNote: r.creator_note ? String(r.creator_note) : null,
    reviewVersion: Number(r.review_version ?? 1),
    status: r.status as PayoutRequestStatus,
    claimedByAdminId:
      r.claimed_by_admin_id !== null && r.claimed_by_admin_id !== undefined
        ? Number(r.claimed_by_admin_id)
        : null,
    claimedAt: asNullableDate(r.claimed_at),
    claimExpiresAt: asNullableDate(r.claim_expires_at),
    payoutIdempotencyKey: r.payout_idempotency_key ? String(r.payout_idempotency_key) : null,
    aiModel: r.ai_model ? String(r.ai_model) : null,
    aiRiskLevel: (r.ai_risk_level as AiRiskLevel | null) ?? null,
    aiRecommendation: (r.ai_recommendation as PayoutAiRecommendation | null) ?? null,
    aiSummary: r.ai_summary ? String(r.ai_summary) : null,
    aiFindings: asFindings(r.ai_findings),
    aiSnapshot: asRecord(r.ai_snapshot),
    aiReviewedAt: asNullableDate(r.ai_reviewed_at),
    adminUserId: r.admin_user_id !== null && r.admin_user_id !== undefined ? Number(r.admin_user_id) : null,
    adminDecision: r.admin_decision ? String(r.admin_decision) : null,
    adminNote: r.admin_note ? String(r.admin_note) : null,
    payoutReference: r.payout_reference ? String(r.payout_reference) : null,
    decidedAt: asNullableDate(r.decided_at),
    settledAt: asNullableDate(r.settled_at),
    createdAt: asDate(r.created_at),
    updatedAt: asDate(r.updated_at),
  }
}

function mapAlertRow(r: Record<string, unknown>): SitePayPatrolAlertRow {
  return {
    id: String(r.id),
    siteId: String(r.site_id),
    slug: String(r.slug),
    ownerUserId: Number(r.owner_user_id),
    source: r.source as PatrolAlertSource,
    severity: r.severity as PatrolAlertSeverity,
    status: r.status as PatrolAlertStatus,
    title: String(r.title),
    plainSummary: String(r.plain_summary),
    evidence: asRecord(r.evidence),
    autoAction: r.auto_action ? String(r.auto_action) : null,
    resolvedBy: r.resolved_by !== null && r.resolved_by !== undefined ? Number(r.resolved_by) : null,
    resolutionNote: r.resolution_note ? String(r.resolution_note) : null,
    resolvedAt: asNullableDate(r.resolved_at),
    createdAt: asDate(r.created_at),
    updatedAt: asDate(r.updated_at),
  }
}

// ─── PostgreSQL Implementation ───────────────────────────────────────────────

export interface PgSitePayRepoDeps {
  pool?: Pool
  creditWalletTx?: typeof creditWalletFromSiteEarningsTx
  writeAudit?: typeof writeAdminAudit
}

async function lockOrCreateCreatorAccountTx(
  client: PoolClient,
  userId: number,
): Promise<CreatorAccountRow> {
  await client.query(
    `INSERT INTO site_creator_accounts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
    [String(userId)],
  )
  const r = await client.query(
    `SELECT user_id::text AS user_id,
            frozen_cents::text AS frozen_cents,
            available_cents::text AS available_cents,
            withdrawing_cents::text AS withdrawing_cents,
            risk_frozen_cents::text AS risk_frozen_cents,
            withdrawn_cents::text AS withdrawn_cents,
            transferred_to_credits_cents::text AS transferred_to_credits_cents,
            last_verified_payee_name,
            last_verified_payee_account,
            created_at,
            updated_at
       FROM site_creator_accounts
      WHERE user_id = $1
        FOR UPDATE`,
    [String(userId)],
  )
  return mapAccountRow(r.rows[0] as Record<string, unknown>)
}

async function insertEarningLedgerTx(
  client: PoolClient,
  entry: {
    userId: number
    siteId: string | null
    kind: CreatorEarningLedgerKind
    deltaFrozenCents?: bigint
    deltaAvailableCents?: bigint
    deltaWithdrawingCents?: bigint
    deltaRiskFrozenCents?: bigint
    balanceFrozenAfter: bigint
    balanceAvailableAfter: bigint
    refType: string | null
    refId: string | null
    memo: string | null
  },
): Promise<void> {
  await client.query(
    `INSERT INTO creator_earning_ledger (
       user_id, site_id, kind,
       delta_frozen_cents, delta_available_cents, delta_withdrawing_cents, delta_risk_frozen_cents,
       balance_frozen_after, balance_available_after,
       ref_type, ref_id, memo
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      String(entry.userId),
      entry.siteId,
      entry.kind,
      (entry.deltaFrozenCents ?? 0n).toString(),
      (entry.deltaAvailableCents ?? 0n).toString(),
      (entry.deltaWithdrawingCents ?? 0n).toString(),
      (entry.deltaRiskFrozenCents ?? 0n).toString(),
      entry.balanceFrozenAfter.toString(),
      entry.balanceAvailableAfter.toString(),
      entry.refType,
      entry.refId,
      entry.memo,
    ],
  )
}

export function createPgSitePayRepo(deps: PgSitePayRepoDeps = {}): SitePayRepo {
  const resolvePool = (): Pool => deps.pool ?? getPool()
  const creditWalletFn = deps.creditWalletTx ?? creditWalletFromSiteEarningsTx
  const auditFn = deps.writeAudit ?? writeAdminAudit

  return {
    async getSiteBySlug(slug: string): Promise<SiteLookupRow | null> {
      const r = await resolvePool().query(
        `SELECT id, slug, user_id, title, custom_domain, custom_domain_verified,
                content_sha256, server_api_sha256, has_server_api, edge_revision, visibility
           FROM user_sites
          WHERE slug = $1
          LIMIT 1`,
        [slug],
      )
      return r.rows.length > 0 ? mapSiteRow(r.rows[0] as Record<string, unknown>) : null
    },

    async getSiteById(siteId: string): Promise<SiteLookupRow | null> {
      const r = await resolvePool().query(
        `SELECT id, slug, user_id, title, custom_domain, custom_domain_verified,
                content_sha256, server_api_sha256, has_server_api, edge_revision, visibility
           FROM user_sites
          WHERE id = $1
          LIMIT 1`,
        [siteId],
      )
      return r.rows.length > 0 ? mapSiteRow(r.rows[0] as Record<string, unknown>) : null
    },

    async isSiteCollaborator(siteId: string, userId: number): Promise<boolean> {
      const r = await resolvePool().query(
        `SELECT 1 FROM user_site_collaborators WHERE site_id = $1 AND user_id = $2 LIMIT 1`,
        [siteId, userId],
      )
      return r.rows.length > 0
    },

    async listSitesByOwner(ownerUserId: number) {
      const r = await resolvePool().query(
        `SELECT s.id, s.slug, s.user_id, s.title, s.custom_domain, s.custom_domain_verified,
                s.content_sha256, s.server_api_sha256, s.has_server_api, s.edge_revision, s.visibility,
                c.site_id AS cfg_site_id, c.slug AS cfg_slug, c.owner_user_id::text AS cfg_owner_user_id,
                c.payment_status, c.settlement_frozen, c.frozen_reason,
                c.single_limit_cents::text AS single_limit_cents,
                c.daily_limit_cents::text AS daily_limit_cents,
                c.approved_application_id, c.approved_content_sha256, c.approved_server_api_sha256,
                c.approved_content_summary, c.approved_script_sha256,
                c.approved_purpose, c.approved_at, c.last_patrol_at, c.last_patrol_status,
                c.pending_re_review_revision, c.pending_re_review_state,
                c.re_review_attempts, c.re_review_last_error, c.retiring,
                c.created_at AS cfg_created_at, c.updated_at AS cfg_updated_at
           FROM user_sites s
           LEFT JOIN site_payment_configs c ON c.site_id = s.id
          WHERE s.user_id = $1
          ORDER BY s.updated_at DESC
          LIMIT 50`,
        [ownerUserId],
      )
      return r.rows.map((row) => {
        const rec = row as Record<string, unknown>
        const site = mapSiteRow(rec)
        const config = rec.cfg_site_id
          ? mapConfigRow({
              site_id: rec.cfg_site_id,
              slug: rec.cfg_slug,
              owner_user_id: rec.cfg_owner_user_id,
              payment_status: rec.payment_status,
              settlement_frozen: rec.settlement_frozen,
              frozen_reason: rec.frozen_reason,
              single_limit_cents: rec.single_limit_cents,
              daily_limit_cents: rec.daily_limit_cents,
              approved_application_id: rec.approved_application_id,
              approved_content_sha256: rec.approved_content_sha256,
              approved_server_api_sha256: rec.approved_server_api_sha256,
              approved_content_summary: rec.approved_content_summary,
              approved_script_sha256: rec.approved_script_sha256,
              approved_purpose: rec.approved_purpose,
              approved_at: rec.approved_at,
              last_patrol_at: rec.last_patrol_at,
              last_patrol_status: rec.last_patrol_status,
              pending_re_review_revision: rec.pending_re_review_revision,
              pending_re_review_state: rec.pending_re_review_state,
              re_review_attempts: rec.re_review_attempts,
              re_review_last_error: rec.re_review_last_error,
              retiring: rec.retiring,
              created_at: rec.cfg_created_at,
              updated_at: rec.cfg_updated_at,
            })
          : null
        return { site, config }
      })
    },

    async getConfigBySiteId(siteId: string): Promise<SitePayConfigRow | null> {
      const r = await resolvePool().query(
        `SELECT site_id, slug, owner_user_id::text AS owner_user_id,
                payment_status, settlement_frozen, frozen_reason,
                single_limit_cents::text AS single_limit_cents,
                daily_limit_cents::text AS daily_limit_cents,
                approved_application_id, approved_content_sha256, approved_server_api_sha256,
                approved_content_summary, approved_script_sha256,
                approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                pending_re_review_revision, pending_re_review_state,
                re_review_attempts, re_review_last_error, retiring,
                created_at, updated_at
           FROM site_payment_configs
          WHERE site_id = $1
          LIMIT 1`,
        [siteId],
      )
      return r.rows.length > 0 ? mapConfigRow(r.rows[0] as Record<string, unknown>) : null
    },

    async ensureConfig(input): Promise<SitePayConfigRow> {
      const r = await resolvePool().query(
        `INSERT INTO site_payment_configs (site_id, slug, owner_user_id, single_limit_cents, daily_limit_cents)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (site_id) DO UPDATE SET slug = EXCLUDED.slug, updated_at = NOW()
         RETURNING site_id, slug, owner_user_id::text AS owner_user_id,
                   payment_status, settlement_frozen, frozen_reason,
                   single_limit_cents::text AS single_limit_cents,
                   daily_limit_cents::text AS daily_limit_cents,
                   approved_application_id, approved_content_sha256, approved_server_api_sha256,
                   approved_content_summary, approved_script_sha256,
                   approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                   pending_re_review_revision, pending_re_review_state,
                   re_review_attempts, re_review_last_error, retiring,
                   created_at, updated_at`,
        [
          input.siteId,
          input.slug,
          String(input.ownerUserId),
          SITE_PAY_DEFAULT_SINGLE_LIMIT_CENTS.toString(),
          SITE_PAY_DEFAULT_DAILY_LIMIT_CENTS.toString(),
        ],
      )
      return mapConfigRow(r.rows[0] as Record<string, unknown>)
    },

    async markBeforePublishTx(input): Promise<boolean> {
      return tx(async (client) => {
        const cfgRes = await client.query(
          `SELECT site_id, payment_status, approved_content_sha256, approved_server_api_sha256, retiring
             FROM site_payment_configs
            WHERE site_id = $1
              FOR UPDATE`,
          [input.siteId],
        )
        if (cfgRes.rows.length === 0) return false
        const row = cfgRes.rows[0] as Record<string, unknown>
        if (Boolean(row.retiring)) return false
        const status = String(row.payment_status)
        if (status !== 'approved' && status !== 're_review_required') return false
        const contentChanged = String(row.approved_content_sha256 ?? '') !== input.contentSha256
        const serverApiChanged = String(row.approved_server_api_sha256 ?? '') !== input.serverApiSha256
        if (!contentChanged && !serverApiChanged) return false

        // #05: Mark pending_re_review_state='publishing' so sweeper does NOT review old PG revision before commit
        await client.query(
          `UPDATE site_payment_configs
              SET payment_status = 're_review_required',
                  pending_re_review_revision = $2,
                  pending_re_review_state = 'publishing',
                  re_review_attempts = 0,
                  re_review_last_error = NULL,
                  updated_at = $3
            WHERE site_id = $1`,
          [input.siteId, String(input.edgeRevision), input.now.toISOString()],
        )
        return true
      }, resolvePool())
    },

    async markPublishReadyForReReviewTx(input): Promise<void> {
      await tx(async (client) => {
        const cfgRes = await client.query<{
          payment_status: string
          pending_re_review_revision: string | null
          retiring: boolean
        }>(
          `SELECT payment_status, pending_re_review_revision::text AS pending_re_review_revision, retiring
             FROM site_payment_configs
            WHERE site_id = $1
              FOR UPDATE`,
          [input.siteId],
        )
        if (cfgRes.rows.length === 0) return
        const row = cfgRes.rows[0]!
        if (row.retiring) return
        if (row.payment_status !== 'approved' && row.payment_status !== 're_review_required') return
        const curRev = row.pending_re_review_revision !== null ? Number(row.pending_re_review_revision) : null
        // Never overwrite a newer publish revision already in flight
        if (curRev !== null && curRev > input.edgeRevision) return

        await client.query(
          `UPDATE site_payment_configs
              SET pending_re_review_revision = $2,
                  pending_re_review_state = 'ready',
                  updated_at = $3
            WHERE site_id = $1`,
          [input.siteId, String(input.edgeRevision), input.now.toISOString()],
        )
      }, resolvePool())
    },

    async recordReReviewFailure(siteId: string, errorMessage: string, now: Date): Promise<void> {
      await resolvePool().query(
        `UPDATE site_payment_configs
            SET re_review_attempts = re_review_attempts + 1,
                re_review_last_error = $2,
                updated_at = $3
          WHERE site_id = $1`,
        [siteId, errorMessage.slice(0, 400), now.toISOString()],
      )
    },

    async listPendingReReviewSites(limit: number) {
      // #05: Only pick committed revisions in state='ready' (never in-flight 'publishing')
      const r = await resolvePool().query(
        `SELECT s.id, s.slug, s.user_id, s.title, s.custom_domain, s.custom_domain_verified,
                s.content_sha256, s.server_api_sha256, s.has_server_api, s.edge_revision, s.visibility,
                c.site_id AS cfg_site_id, c.slug AS cfg_slug, c.owner_user_id::text AS cfg_owner_user_id,
                c.payment_status, c.settlement_frozen, c.frozen_reason,
                c.single_limit_cents::text AS single_limit_cents,
                c.daily_limit_cents::text AS daily_limit_cents,
                c.approved_application_id, c.approved_content_sha256, c.approved_server_api_sha256,
                c.approved_content_summary, c.approved_script_sha256,
                c.approved_purpose, c.approved_at, c.last_patrol_at, c.last_patrol_status,
                c.pending_re_review_revision, c.pending_re_review_state,
                c.re_review_attempts, c.re_review_last_error, c.retiring,
                c.created_at AS cfg_created_at, c.updated_at AS cfg_updated_at
           FROM site_payment_configs c
           JOIN user_sites s ON s.id = c.site_id
          WHERE c.pending_re_review_revision IS NOT NULL
            AND c.pending_re_review_state = 'ready'
            AND c.retiring = FALSE
            AND c.payment_status IN ('approved', 're_review_required')
            AND c.re_review_attempts < 5
          ORDER BY c.updated_at ASC
          LIMIT $1`,
        [limit],
      )
      return r.rows.map((row) => {
        const rec = row as Record<string, unknown>
        return {
          site: mapSiteRow(rec),
          config: mapConfigRow({
            site_id: rec.cfg_site_id,
            slug: rec.cfg_slug,
            owner_user_id: rec.cfg_owner_user_id,
            payment_status: rec.payment_status,
            settlement_frozen: rec.settlement_frozen,
            frozen_reason: rec.frozen_reason,
            single_limit_cents: rec.single_limit_cents,
            daily_limit_cents: rec.daily_limit_cents,
            approved_application_id: rec.approved_application_id,
            approved_content_sha256: rec.approved_content_sha256,
            approved_server_api_sha256: rec.approved_server_api_sha256,
            approved_content_summary: rec.approved_content_summary,
            approved_script_sha256: rec.approved_script_sha256,
            approved_purpose: rec.approved_purpose,
            approved_at: rec.approved_at,
            last_patrol_at: rec.last_patrol_at,
            last_patrol_status: rec.last_patrol_status,
            pending_re_review_revision: rec.pending_re_review_revision,
            pending_re_review_state: rec.pending_re_review_state,
            re_review_attempts: rec.re_review_attempts,
            re_review_last_error: rec.re_review_last_error,
            retiring: rec.retiring,
            created_at: rec.cfg_created_at,
            updated_at: rec.cfg_updated_at,
          }),
        }
      })
    },

    async listSitesDueForPatrol(now, activeIntervalDays, silentIntervalDays, limit) {
      const activeCutoff = new Date(now.getTime() - activeIntervalDays * 86_400_000).toISOString()
      const silentCutoff = new Date(now.getTime() - silentIntervalDays * 86_400_000).toISOString()
      const recentOrderWindow = new Date(now.getTime() - 30 * 86_400_000).toISOString()

      const r = await resolvePool().query(
        `SELECT s.id, s.slug, s.user_id, s.title, s.custom_domain, s.custom_domain_verified,
                s.content_sha256, s.server_api_sha256, s.has_server_api, s.edge_revision, s.visibility,
                c.site_id AS cfg_site_id, c.slug AS cfg_slug, c.owner_user_id::text AS cfg_owner_user_id,
                c.payment_status, c.settlement_frozen, c.frozen_reason,
                c.single_limit_cents::text AS single_limit_cents,
                c.daily_limit_cents::text AS daily_limit_cents,
                c.approved_application_id, c.approved_content_sha256, c.approved_server_api_sha256,
                c.approved_content_summary, c.approved_script_sha256,
                c.approved_purpose, c.approved_at, c.last_patrol_at, c.last_patrol_status,
                c.pending_re_review_revision, c.pending_re_review_state,
                c.re_review_attempts, c.re_review_last_error, c.retiring,
                c.created_at AS cfg_created_at, c.updated_at AS cfg_updated_at
           FROM site_payment_configs c
           JOIN user_sites s ON s.id = c.site_id
          WHERE c.payment_status = 'approved'
            AND c.retiring = FALSE
            AND (
              (EXISTS (
                 SELECT 1 FROM site_payment_orders o
                  WHERE o.site_id = c.site_id AND o.status = 'paid' AND o.paid_at >= $1
               ) AND (c.last_patrol_at IS NULL OR c.last_patrol_at <= $2))
              OR (c.last_patrol_at IS NULL OR c.last_patrol_at <= $3)
            )
          ORDER BY c.last_patrol_at ASC NULLS FIRST
          LIMIT $4`,
        [recentOrderWindow, activeCutoff, silentCutoff, limit],
      )
      return r.rows.map((row) => {
        const rec = row as Record<string, unknown>
        return {
          site: mapSiteRow(rec),
          config: mapConfigRow({
            site_id: rec.cfg_site_id,
            slug: rec.cfg_slug,
            owner_user_id: rec.cfg_owner_user_id,
            payment_status: rec.payment_status,
            settlement_frozen: rec.settlement_frozen,
            frozen_reason: rec.frozen_reason,
            single_limit_cents: rec.single_limit_cents,
            daily_limit_cents: rec.daily_limit_cents,
            approved_application_id: rec.approved_application_id,
            approved_content_sha256: rec.approved_content_sha256,
            approved_server_api_sha256: rec.approved_server_api_sha256,
            approved_content_summary: rec.approved_content_summary,
            approved_script_sha256: rec.approved_script_sha256,
            approved_purpose: rec.approved_purpose,
            approved_at: rec.approved_at,
            last_patrol_at: rec.last_patrol_at,
            last_patrol_status: rec.last_patrol_status,
            pending_re_review_revision: rec.pending_re_review_revision,
            pending_re_review_state: rec.pending_re_review_state,
            re_review_attempts: rec.re_review_attempts,
            re_review_last_error: rec.re_review_last_error,
            retiring: rec.retiring,
            created_at: rec.cfg_created_at,
            updated_at: rec.cfg_updated_at,
          }),
        }
      })
    },

    async assertSiteCanDeleteTx(siteId: string, now: Date): Promise<void> {
      try {
        await tx(async (client) => {
          const cfgRes = await client.query(
            `SELECT site_id FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
            [siteId],
          )
          const hasFin = await client.query<{ blocked: boolean }>(
            `SELECT (
               EXISTS (SELECT 1 FROM site_payment_orders WHERE site_id = $1)
               OR EXISTS (SELECT 1 FROM site_pay_refunds WHERE site_id = $1)
               OR EXISTS (SELECT 1 FROM site_pay_daily_usage WHERE site_id = $1)
             ) AS blocked`,
            [siteId],
          )
          if (hasFin.rows[0]?.blocked) {
            throw new SitePayError(
              409,
              'SITE_PAY_DELETE_BLOCKED_HAS_ORDERS',
              '该站点存在历史支付订单或财务账务记录，禁止删除站点（可将站点设为停用或联系管理员归档）',
            )
          }
          // #18: Persist retiring=TRUE + revoked so no concurrent approval/restore/checkout can reopen it
          if (cfgRes.rows.length > 0) {
            await client.query(
              `UPDATE site_payment_configs
                  SET retiring = TRUE,
                      payment_status = 'revoked',
                      updated_at = $2
                WHERE site_id = $1`,
              [siteId, now.toISOString()],
            )
          }
        }, resolvePool())
      } catch (err) {
        // Safe ignore only when site-pay tables haven't been migrated yet (PG 42P01)
        if ((err as { code?: string })?.code === '42P01') return
        throw err
      }
    },

    async getLatestApplicationBySiteId(siteId: string): Promise<SitePayApplicationRow | null> {
      const r = await resolvePool().query(
        `SELECT * FROM site_payment_applications
          WHERE site_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [siteId],
      )
      return r.rows.length > 0 ? mapApplicationRow(r.rows[0] as Record<string, unknown>) : null
    },

    async getApplicationById(id: string): Promise<SitePayApplicationRow | null> {
      const r = await resolvePool().query(
        `SELECT * FROM site_payment_applications WHERE id = $1 LIMIT 1`,
        [id],
      )
      return r.rows.length > 0 ? mapApplicationRow(r.rows[0] as Record<string, unknown>) : null
    },

    async createApplicationAndSetPending(input): Promise<SitePayApplicationRow> {
      return tx(async (client) => {
        const existingCfg = await client.query<{ retiring: boolean }>(
          `SELECT retiring FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [input.siteId],
        )
        if (existingCfg.rows[0]?.retiring) {
          throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '该站点已进入退役删站流程，无法申请支付')
        }
        await client.query(
          `INSERT INTO site_payment_configs (site_id, slug, owner_user_id, payment_status, updated_at)
           VALUES ($1, $2, $3, 'pending_review', $4)
           ON CONFLICT (site_id) DO UPDATE
              SET slug = EXCLUDED.slug,
                  payment_status = 'pending_review',
                  updated_at = $4`,
          [input.siteId, input.slug, String(input.ownerUserId), input.now.toISOString()],
        )
        const r = await client.query(
          `INSERT INTO site_payment_applications (
             site_id, slug, owner_user_id, trigger_kind,
             business_summary, pricing_desc, refund_policy, contact_info,
             content_sha256, server_api_sha256, edge_revision, review_version,
             status, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, 'ai_reviewing', $12, $12)
           RETURNING *`,
          [
            input.siteId,
            input.slug,
            String(input.ownerUserId),
            input.triggerKind,
            input.businessSummary,
            input.pricingDesc,
            input.refundPolicy,
            input.contactInfo,
            input.contentSha256,
            input.serverApiSha256,
            input.edgeRevision,
            input.now.toISOString(),
          ],
        )
        return mapApplicationRow(r.rows[0] as Record<string, unknown>)
      }, resolvePool())
    },

    async bumpApplicationForReReviewTx(input): Promise<SitePayApplicationRow> {
      return tx(async (client) => {
        const cur = await client.query(
          `SELECT * FROM site_payment_applications WHERE id = $1 FOR UPDATE`,
          [input.applicationId],
        )
        if (cur.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_APPLICATION_NOT_FOUND', '申请单不存在')
        }
        const app = mapApplicationRow(cur.rows[0] as Record<string, unknown>)
        if (app.status !== 'ai_reviewing' && app.status !== 'pending_admin') {
          throw new SitePayError(
            409,
            'SITE_PAY_APPLICATION_TERMINAL',
            '已完成终审的申请单不可重新触发 AI 初审',
          )
        }
        // #03: Clear previous round AI fields when incrementing review_version!
        const upd = await client.query(
          `UPDATE site_payment_applications
              SET status = 'ai_reviewing',
                  review_version = review_version + 1,
                  ai_risk_level = NULL,
                  ai_recommendation = NULL,
                  ai_summary = NULL,
                  ai_findings = '[]'::jsonb,
                  ai_reviewed_at = NULL,
                  updated_at = $2
            WHERE id = $1
            RETURNING *`,
          [app.id, input.now.toISOString()],
        )
        const updated = mapApplicationRow(upd.rows[0] as Record<string, unknown>)
        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_ai_review_trigger',
          target: `site_pay_application:${app.id}`,
          before: { status: app.status, reviewVersion: app.reviewVersion },
          after: { status: updated.status, reviewVersion: updated.reviewVersion },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })
        return updated
      }, resolvePool())
    },

    async updateApplicationAiResultCas(input): Promise<SitePayApplicationRow | null> {
      const r = await resolvePool().query(
        `UPDATE site_payment_applications
            SET status = $3,
                ai_model = $4,
                ai_risk_level = $5,
                ai_recommendation = $6,
                ai_summary = $7,
                ai_findings = $8::jsonb,
                ai_suggested_single_limit_cents = $9,
                ai_suggested_daily_limit_cents = $10,
                ai_reviewed_at = $11,
                updated_at = $11
          WHERE id = $1
            AND status = 'ai_reviewing'
            AND review_version = $2
          RETURNING *`,
        [
          input.applicationId,
          input.expectedReviewVersion,
          input.status,
          input.aiModel,
          input.aiRiskLevel,
          input.aiRecommendation,
          input.aiSummary,
          JSON.stringify(input.aiFindings),
          input.aiSuggestedSingleLimitCents !== null
            ? input.aiSuggestedSingleLimitCents.toString()
            : null,
          input.aiSuggestedDailyLimitCents !== null
            ? input.aiSuggestedDailyLimitCents.toString()
            : null,
          input.now.toISOString(),
        ],
      )
      return r.rows.length > 0 ? mapApplicationRow(r.rows[0] as Record<string, unknown>) : null
    },

    async listApplications(opts) {
      const statusParam = opts.status ?? null
      const countRes = await resolvePool().query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
           FROM site_payment_applications
          WHERE ($1::text IS NULL OR status = $1)`,
        [statusParam],
      )
      const listRes = await resolvePool().query(
        `SELECT *
           FROM site_payment_applications
          WHERE ($1::text IS NULL OR status = $1)
          ORDER BY created_at DESC
          LIMIT $2 OFFSET $3`,
        [statusParam, opts.limit, opts.offset],
      )
      return {
        items: listRes.rows.map((row) => mapApplicationRow(row as Record<string, unknown>)),
        total: Number(countRes.rows[0]?.total ?? 0),
      }
    },

    async reserveDailyUsageAndCreateOrderTx(input): Promise<SitePayOrderRow> {
      return tx(async (client) => {
        // Lock order: 2) site_payment_configs -> 3) site_pay_daily_usage -> insert order
        const cfgRes = await client.query(
          `SELECT site_id, slug, owner_user_id::text AS owner_user_id,
                  payment_status, settlement_frozen, frozen_reason,
                  single_limit_cents::text AS single_limit_cents,
                  daily_limit_cents::text AS daily_limit_cents,
                  approved_application_id, approved_content_sha256, approved_server_api_sha256,
                  approved_content_summary, approved_script_sha256,
                  approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                  pending_re_review_revision, pending_re_review_state,
                  re_review_attempts, re_review_last_error, retiring,
                  created_at, updated_at
             FROM site_payment_configs
            WHERE site_id = $1
              FOR UPDATE`,
          [input.siteId],
        )
        if (cfgRes.rows.length === 0) {
          throw new SitePayError(403, 'SITE_PAY_NOT_APPROVED', '该站点尚未开通支付')
        }
        const cfg = mapConfigRow(cfgRes.rows[0] as Record<string, unknown>)
        if (cfg.retiring) {
          throw new SitePayError(403, 'SITE_PAY_SITE_RETIRING', '该站点已进入退役删站流程，无法收款')
        }
        if (cfg.paymentStatus !== 'approved' || cfg.pendingReReviewRevision !== null) {
          throw new SitePayError(
            403,
            'SITE_PAY_RE_REVIEW_REQUIRED',
            '该站点尚未通过支付审批或当前有待复审版本，无法创建收款单',
          )
        }

        // #05: Re-read authoritative site row inside tx and verify Edge revision/hash + PG hashes == approved hashes
        const siteRes = await client.query<{
          content_sha256: string
          server_api_sha256: string
          edge_revision: string
          visibility: string
        }>(
          `SELECT content_sha256, server_api_sha256, edge_revision::text AS edge_revision, visibility
             FROM user_sites WHERE id = $1 LIMIT 1`,
          [input.siteId],
        )
        const curSite = siteRes.rows[0]
        if (!curSite || curSite.visibility === 'disabled') {
          throw new SitePayError(404, 'SITE_NOT_FOUND', '站点不存在或已停用')
        }
        const pgEdgeRev = Number(curSite.edge_revision)
        if (
          !cfg.approvedContentSha256 ||
          input.edgeRevision !== pgEdgeRev ||
          input.edgeContentSha256 !== cfg.approvedContentSha256 ||
          curSite.content_sha256 !== cfg.approvedContentSha256 ||
          curSite.server_api_sha256 !== (cfg.approvedServerApiSha256 ?? '')
        ) {
          throw new SitePayError(
            403,
            'SITE_PAY_RE_REVIEW_REQUIRED',
            '运行中的 Edge 版本或站点指纹与核准版本不一致，需重新完成支付复审后才可收款',
          )
        }

        if (input.amountCents > cfg.singleLimitCents) {
          throw new SitePayError(
            400,
            'SITE_PAY_SINGLE_LIMIT_EXCEEDED',
            `订单金额超出站点单笔限额（当前上限 ${cfg.singleLimitCents.toString()} 分）`,
          )
        }

        const bizDay = toUtcBizDay(input.now)
        await client.query(
          `INSERT INTO site_pay_daily_usage (site_id, biz_day, reserved_cents, updated_at)
           VALUES ($1, $2::date, 0, $3)
           ON CONFLICT (site_id, biz_day) DO NOTHING`,
          [input.siteId, bizDay, input.now.toISOString()],
        )
        const usageRes = await client.query<{ reserved_cents: string }>(
          `SELECT reserved_cents::text AS reserved_cents
             FROM site_pay_daily_usage
            WHERE site_id = $1 AND biz_day = $2::date
              FOR UPDATE`,
          [input.siteId, bizDay],
        )
        const currentReserved = BigInt(usageRes.rows[0]?.reserved_cents ?? '0')
        const nextReserved = currentReserved + input.amountCents
        if (nextReserved > cfg.dailyLimitCents) {
          throw new SitePayError(
            400,
            'SITE_PAY_DAILY_LIMIT_EXCEEDED',
            '今日收款额已达站点单日上限，请明日再试或联系管理员调整限额',
          )
        }

        await client.query(
          `UPDATE site_pay_daily_usage
              SET reserved_cents = $3,
                  updated_at = $4
            WHERE site_id = $1 AND biz_day = $2::date`,
          [input.siteId, bizDay, nextReserved.toString(), input.now.toISOString()],
        )

        const r = await client.query(
          `INSERT INTO site_payment_orders (
             order_no, site_id, slug, owner_user_id,
             buyer_user_id, buyer_sub, buyer_ip,
             sku, title, amount_cents, provider,
             return_url, metadata,
             approved_content_sha256, approved_server_api_sha256,
             status, earning_status, expires_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4,
             $5, $6, $7,
             $8, $9, $10, $11,
             $12, $13::jsonb,
             $14, $15,
             'pending', 'none', $16, $17, $17
           )
           RETURNING id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                     buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                     sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                     qrcode_url, h5_url, return_url, metadata,
                     approved_content_sha256, approved_server_api_sha256,
                     status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                     l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at`,
          [
            input.orderNo,
            input.siteId,
            input.slug,
            String(input.ownerUserId),
            input.buyerUserId !== null ? String(input.buyerUserId) : null,
            input.buyerSub,
            input.buyerIp,
            input.sku,
            input.title,
            input.amountCents.toString(),
            input.provider,
            input.returnUrl,
            JSON.stringify(input.metadata),
            cfg.approvedContentSha256,
            cfg.approvedServerApiSha256,
            input.expiresAt.toISOString(),
            input.now.toISOString(),
          ],
        )
        return mapOrderRow(r.rows[0] as Record<string, unknown>)
      }, resolvePool())
    },

    async attachOrderCheckoutResult(input): Promise<SitePayOrderRow> {
      // #14: prepay_ref stored separately; provider_order strictly COALESCE(provider_order, $3) — never overwrite!
      const r = await resolvePool().query(
        `UPDATE site_payment_orders
            SET prepay_ref = COALESCE(prepay_ref, $2),
                provider_order = COALESCE(provider_order, $3),
                qrcode_url = $4,
                h5_url = $5,
                updated_at = $6
          WHERE order_no = $1
          RETURNING id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                    buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                    sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                    qrcode_url, h5_url, return_url, metadata,
                    approved_content_sha256, approved_server_api_sha256,
                    status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                    l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at`,
        [
          input.orderNo,
          input.prepayRef,
          input.providerOrder,
          input.qrcodeUrl,
          input.h5Url,
          input.now.toISOString(),
        ],
      )
      if (r.rows.length === 0) {
        throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
      }
      return mapOrderRow(r.rows[0] as Record<string, unknown>)
    },

    async cancelOrderAndReleaseDailyUsageTx(orderNo: string, now: Date): Promise<void> {
      const meta = await resolvePool().query<{ site_id: string; created_at: Date }>(
        `SELECT site_id, created_at FROM site_payment_orders WHERE order_no = $1 LIMIT 1`,
        [orderNo],
      )
      if (meta.rows.length === 0) return
      const siteId = meta.rows[0]!.site_id
      const bizDay = toUtcBizDay(asDate(meta.rows[0]!.created_at))

      await tx(async (client) => {
        await client.query(
          `SELECT reserved_cents FROM site_pay_daily_usage WHERE site_id = $1 AND biz_day = $2::date FOR UPDATE`,
          [siteId, bizDay],
        )
        const ordRes = await client.query<{ status: string; amount_cents: string }>(
          `SELECT status, amount_cents::text AS amount_cents
             FROM site_payment_orders
            WHERE order_no = $1
              FOR UPDATE`,
          [orderNo],
        )
        if (ordRes.rows.length === 0 || ordRes.rows[0]!.status !== 'pending') return
        const amount = BigInt(ordRes.rows[0]!.amount_cents)
        await client.query(
          `UPDATE site_payment_orders
              SET status = 'canceled', updated_at = $2
            WHERE order_no = $1`,
          [orderNo, now.toISOString()],
        )
        await client.query(
          `UPDATE site_pay_daily_usage
              SET reserved_cents = GREATEST(0, reserved_cents - $3),
                  updated_at = $4
            WHERE site_id = $1 AND biz_day = $2::date`,
          [siteId, bizDay, amount.toString(), now.toISOString()],
        )
      }, resolvePool())
    },

    async getOrderByNo(orderNo: string): Promise<SitePayOrderRow | null> {
      const r = await resolvePool().query(
        `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                qrcode_url, h5_url, return_url, metadata,
                approved_content_sha256, approved_server_api_sha256,
                status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
           FROM site_payment_orders
          WHERE order_no = $1
          LIMIT 1`,
        [orderNo],
      )
      return r.rows.length > 0 ? mapOrderRow(r.rows[0] as Record<string, unknown>) : null
    },

    async listSiteOrders(siteId, opts) {
      const statusParam = opts.status ?? null
      const buyerSubParam = opts.buyerSub ?? null
      const skuParam = opts.sku ?? null
      const countRes = await resolvePool().query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
           FROM site_payment_orders
          WHERE site_id = $1
            AND ($2::text IS NULL OR status = $2)
            AND ($3::text IS NULL OR buyer_sub = $3)
            AND ($4::text IS NULL OR sku = $4)`,
        [siteId, statusParam, buyerSubParam, skuParam],
      )
      const listRes = await resolvePool().query(
        `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                qrcode_url, h5_url, return_url, metadata,
                approved_content_sha256, approved_server_api_sha256,
                status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
           FROM site_payment_orders
          WHERE site_id = $1
            AND ($2::text IS NULL OR status = $2)
            AND ($3::text IS NULL OR buyer_sub = $3)
            AND ($4::text IS NULL OR sku = $4)
          ORDER BY site_payment_orders.id DESC
          LIMIT $5 OFFSET $6`,
        [siteId, statusParam, buyerSubParam, skuParam, opts.limit, opts.offset],
      )
      return {
        items: listRes.rows.map((row) => mapOrderRow(row as Record<string, unknown>)),
        total: Number(countRes.rows[0]?.total ?? 0),
      }
    },

    async getL1OrderRiskMetrics(siteId, buyerKey, now): Promise<L1RiskMetrics> {
      const since24h = new Date(now.getTime() - 24 * 3600_000).toISOString()
      const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
      const since7d = new Date(now.getTime() - 8 * 86_400_000).toISOString()
      const since30d = new Date(now.getTime() - 30 * 86_400_000).toISOString()

      const buyerRes =
        buyerKey.buyerUserId !== null || buyerKey.buyerSub || buyerKey.buyerIp
          ? await resolvePool().query<{ cnt: string; total: string }>(
              `SELECT COUNT(*)::text AS cnt, COALESCE(SUM(amount_cents), 0)::text AS total
                 FROM site_payment_orders
                WHERE site_id = $1
                  AND status IN ('paid', 'refund_pending', 'refunded')
                  AND paid_at >= $2
                  AND (
                    ($3::bigint IS NOT NULL AND buyer_user_id = $3::bigint)
                    OR ($4::text IS NOT NULL AND buyer_sub = $4)
                    OR ($3::bigint IS NULL AND $4::text IS NULL AND $5::text IS NOT NULL AND buyer_ip = $5)
                  )`,
              [
                siteId,
                since24h,
                buyerKey.buyerUserId !== null ? String(buyerKey.buyerUserId) : null,
                buyerKey.buyerSub,
                buyerKey.buyerIp,
              ],
            )
          : { rows: [{ cnt: '0', total: '0' }] }

      const volRes = await resolvePool().query<{ today_cents: string; prev7d_cents: string; refund_cnt: string }>(
        `SELECT
           COALESCE(SUM(amount_cents) FILTER (WHERE status = 'paid' AND paid_at >= $2), 0)::text AS today_cents,
           COALESCE(SUM(amount_cents) FILTER (WHERE status = 'paid' AND paid_at >= $3 AND paid_at < $2), 0)::text AS prev7d_cents,
           COUNT(*) FILTER (WHERE status IN ('refund_pending', 'refunded') AND COALESCE(refunded_at, updated_at) >= $4)::text AS refund_cnt
         FROM site_payment_orders
        WHERE site_id = $1`,
        [siteId, dayStart, since7d, since30d],
      )

      const prev7d = BigInt(volRes.rows[0]?.prev7d_cents ?? '0')
      return {
        sameBuyerCount24h: Number(buyerRes.rows[0]?.cnt ?? 0),
        sameBuyerAmountCents24h: BigInt(buyerRes.rows[0]?.total ?? '0'),
        todayPaidCents: BigInt(volRes.rows[0]?.today_cents ?? '0'),
        prev7dDailyAvgCents: prev7d / 7n,
        refundCount30d: Number(volRes.rows[0]?.refund_cnt ?? 0),
      }
    },

    async getSite30dMetrics(siteId: string, now: Date): Promise<Site30dMetrics> {
      const since30d = new Date(now.getTime() - 30 * 86_400_000).toISOString()
      const ordRes = await resolvePool().query<{
        paid_cnt: string
        paid_gross: string
        unique_buyers: string
        refund_cnt: string
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'paid' AND paid_at >= $2)::text AS paid_cnt,
           COALESCE(SUM(amount_cents) FILTER (WHERE status = 'paid' AND paid_at >= $2), 0)::text AS paid_gross,
           COUNT(DISTINCT COALESCE('u:' || buyer_user_id::text, 's:' || buyer_sub, 'ip:' || buyer_ip))
             FILTER (WHERE status = 'paid' AND paid_at >= $2)::text AS unique_buyers,
           COUNT(*) FILTER (WHERE status IN ('refund_pending', 'refunded') AND COALESCE(refunded_at, updated_at) >= $2)::text AS refund_cnt
         FROM site_payment_orders
        WHERE site_id = $1`,
        [siteId, since30d],
      )
      const alertRes = await resolvePool().query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
           FROM site_pay_patrol_alerts
          WHERE site_id = $1 AND status = 'open'`,
        [siteId],
      )
      return {
        paidOrderCount: Number(ordRes.rows[0]?.paid_cnt ?? 0),
        paidGrossCents: BigInt(ordRes.rows[0]?.paid_gross ?? '0'),
        uniqueBuyerCount: Number(ordRes.rows[0]?.unique_buyers ?? 0),
        refundOrderCount: Number(ordRes.rows[0]?.refund_cnt ?? 0),
        openAlertCount: Number(alertRes.rows[0]?.cnt ?? 0),
      }
    },

    async getCreator30dMetrics(ownerUserId: number, now: Date): Promise<Creator30dMetrics> {
      const since30d = new Date(now.getTime() - 30 * 86_400_000).toISOString()
      const ordRes = await resolvePool().query<{
        paid_cnt: string
        paid_gross: string
        unique_buyers: string
        refund_cnt: string
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'paid' AND paid_at >= $2)::text AS paid_cnt,
           COALESCE(SUM(amount_cents) FILTER (WHERE status = 'paid' AND paid_at >= $2), 0)::text AS paid_gross,
           COUNT(DISTINCT COALESCE('u:' || buyer_user_id::text, 's:' || buyer_sub, 'ip:' || buyer_ip))
             FILTER (WHERE status = 'paid' AND paid_at >= $2)::text AS unique_buyers,
           COUNT(*) FILTER (WHERE status IN ('refund_pending', 'refunded') AND COALESCE(refunded_at, updated_at) >= $2)::text AS refund_cnt
         FROM site_payment_orders
        WHERE owner_user_id = $1`,
        [String(ownerUserId), since30d],
      )
      const topRes = await resolvePool().query<{ top_gross: string }>(
        `SELECT COALESCE(MAX(buyer_gross), 0)::text AS top_gross
           FROM (
             SELECT COALESCE('u:' || buyer_user_id::text, 's:' || buyer_sub, 'ip:' || buyer_ip, 'anon') AS bkey,
                    SUM(amount_cents) AS buyer_gross
               FROM site_payment_orders
              WHERE owner_user_id = $1 AND status = 'paid' AND paid_at >= $2
              GROUP BY 1
           ) sub`,
        [String(ownerUserId), since30d],
      )
      const alertRes = await resolvePool().query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
           FROM site_pay_patrol_alerts
          WHERE owner_user_id = $1 AND status = 'open'`,
        [String(ownerUserId)],
      )

      const paidOrderCount = Number(ordRes.rows[0]?.paid_cnt ?? 0)
      const paidGrossCents = BigInt(ordRes.rows[0]?.paid_gross ?? '0')
      const topGross = BigInt(topRes.rows[0]?.top_gross ?? '0')
      const refundOrderCount = Number(ordRes.rows[0]?.refund_cnt ?? 0)
      const topBuyerShareRatio =
        paidGrossCents > 0n ? Number((topGross * 10000n) / paidGrossCents) / 10000 : 0
      const totalDecided = paidOrderCount + refundOrderCount
      const refundRatio = totalDecided > 0 ? Number((refundOrderCount / totalDecided).toFixed(4)) : 0

      return {
        paidOrderCount,
        paidGrossCents,
        uniqueBuyerCount: Number(ordRes.rows[0]?.unique_buyers ?? 0),
        topBuyerShareRatio,
        refundOrderCount,
        refundRatio,
        openAlertCount: Number(alertRes.rows[0]?.cnt ?? 0),
      }
    },

    async findExpiredPendingOrders(now: Date, limit: number): Promise<SitePayOrderRow[]> {
      const r = await resolvePool().query(
        `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                qrcode_url, h5_url, return_url, metadata,
                approved_content_sha256, approved_server_api_sha256,
                status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
           FROM site_payment_orders
          WHERE status = 'pending' AND expires_at <= $1
          ORDER BY expires_at ASC
          LIMIT $2`,
        [now.toISOString(), limit],
      )
      return r.rows.map((row) => mapOrderRow(row as Record<string, unknown>))
    },

    async expirePendingOrderTx(orderNo: string, releaseUsage: boolean, now: Date): Promise<boolean> {
      const meta = await resolvePool().query<{ site_id: string; created_at: Date }>(
        `SELECT site_id, created_at FROM site_payment_orders WHERE order_no = $1 LIMIT 1`,
        [orderNo],
      )
      if (meta.rows.length === 0) return false
      const siteId = meta.rows[0]!.site_id
      const bizDay = toUtcBizDay(asDate(meta.rows[0]!.created_at))

      return tx(async (client) => {
        if (releaseUsage) {
          await client.query(
            `SELECT reserved_cents FROM site_pay_daily_usage WHERE site_id = $1 AND biz_day = $2::date FOR UPDATE`,
            [siteId, bizDay],
          )
        }
        const ordRes = await client.query<{ status: string; amount_cents: string; expires_at: Date }>(
          `SELECT status, amount_cents::text AS amount_cents, expires_at
             FROM site_payment_orders
            WHERE order_no = $1
              FOR UPDATE`,
          [orderNo],
        )
        if (ordRes.rows.length === 0) return false
        const row = ordRes.rows[0]!
        if (row.status !== 'pending' || asDate(row.expires_at).getTime() > now.getTime()) {
          return false
        }
        const amount = BigInt(row.amount_cents)
        await client.query(
          `UPDATE site_payment_orders SET status = 'expired', updated_at = $2 WHERE order_no = $1`,
          [orderNo, now.toISOString()],
        )
        if (releaseUsage) {
          await client.query(
            `UPDATE site_pay_daily_usage
                SET reserved_cents = GREATEST(0, reserved_cents - $3),
                    updated_at = $4
              WHERE site_id = $1 AND biz_day = $2::date`,
            [siteId, bizDay, amount.toString(), now.toISOString()],
          )
        }
        return true
      }, resolvePool())
    },

    async findPendingL1Orders(limit: number): Promise<SitePayOrderRow[]> {
      // #15: Strictly sequence-based pending L1 queue
      const r = await resolvePool().query(
        `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                qrcode_url, h5_url, return_url, metadata,
                approved_content_sha256, approved_server_api_sha256,
                status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
           FROM site_payment_orders
          WHERE l1_event_seq > l1_checked_seq
          ORDER BY updated_at ASC
          LIMIT $1`,
        [limit],
      )
      return r.rows.map((row) => mapOrderRow(row as Record<string, unknown>))
    },

    async recordL1EvaluationTx(input): Promise<SitePayPatrolAlertRow | null> {
      return tx(async (client) => {
        // #15: Lock order 2) site_payment_configs -> 4) site_payment_orders; consume idempotently by event seq
        await client.query(
          `SELECT site_id FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [input.siteId],
        )
        const claimed = await client.query<{ id: string }>(
          `UPDATE site_payment_orders
              SET l1_checked_seq = $2,
                  l1_checked_at = $3,
                  updated_at = $3
            WHERE id = $1
              AND l1_checked_seq < $2
            RETURNING id::text AS id`,
          [input.orderId.toString(), input.targetSeq, input.now.toISOString()],
        )
        if (claimed.rows.length === 0) {
          // Already consumed by another worker or superseded by newer sequence -> idempotent no-op
          return null
        }
        if (!input.shouldAlert) return null

        await client.query(
          `UPDATE site_payment_configs
              SET settlement_frozen = TRUE,
                  frozen_reason = $2,
                  updated_at = $3
            WHERE site_id = $1`,
          [input.siteId, input.freezeReason || 'L1 实时风控命中', input.now.toISOString()],
        )
        const alertRes = await client.query(
          `INSERT INTO site_pay_patrol_alerts (
             site_id, slug, owner_user_id, source, severity, status,
             title, plain_summary, evidence, auto_action, created_at, updated_at
           ) VALUES ($1, $2, $3, 'l1_realtime', 'high', 'open', $4, $5, $6::jsonb, 'settlement_frozen', $7, $7)
           RETURNING *`,
          [
            input.siteId,
            input.slug,
            String(input.ownerUserId),
            input.alertTitle || 'L1 实时风控异常',
            input.alertSummary || input.freezeReason || 'L1 实时风控命中',
            JSON.stringify(input.alertEvidence ?? {}),
            input.now.toISOString(),
          ],
        )
        return mapAlertRow(alertRes.rows[0] as Record<string, unknown>)
      }, resolvePool())
    },

    async findDueFrozenOrders(now: Date, limit: number): Promise<SitePayOrderRow[]> {
      const r = await resolvePool().query(
        `SELECT o.id::text AS id, o.order_no, o.site_id, o.slug, o.owner_user_id::text AS owner_user_id,
                o.buyer_user_id::text AS buyer_user_id, o.buyer_sub, o.buyer_ip,
                o.sku, o.title, o.amount_cents::text AS amount_cents, o.provider, o.prepay_ref, o.provider_order,
                o.qrcode_url, o.h5_url, o.return_url, o.metadata,
                o.approved_content_sha256, o.approved_server_api_sha256,
                o.status, o.earning_status, o.paid_at, o.provider_paid_at, o.mature_at, o.matured_at, o.refunded_at,
                o.l1_event_seq, o.l1_checked_seq, o.l1_checked_at, o.expires_at, o.callback_payload, o.created_at, o.updated_at
           FROM site_payment_orders o
           JOIN site_payment_configs c ON c.site_id = o.site_id
          WHERE o.status = 'paid'
            AND o.earning_status = 'frozen'
            AND o.mature_at <= $1
            AND c.settlement_frozen = FALSE
            AND c.payment_status = 'approved'
          ORDER BY o.mature_at ASC
          LIMIT $2`,
        [now.toISOString(), limit],
      )
      return r.rows.map((row) => mapOrderRow(row as Record<string, unknown>))
    },

    async getRefundByNo(refundNo: string): Promise<SitePayRefundRow | null> {
      const r = await resolvePool().query(
        `SELECT * FROM site_pay_refunds WHERE refund_no = $1 LIMIT 1`,
        [refundNo],
      )
      return r.rows.length > 0 ? mapRefundRow(r.rows[0] as Record<string, unknown>) : null
    },

    async listRefunds(opts) {
      const statusParam = opts.status ?? null
      const countRes = await resolvePool().query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM site_pay_refunds WHERE ($1::text IS NULL OR status = $1)`,
        [statusParam],
      )
      const listRes = await resolvePool().query(
        `SELECT * FROM site_pay_refunds
          WHERE ($1::text IS NULL OR status = $1)
          ORDER BY created_at DESC
          LIMIT $2 OFFSET $3`,
        [statusParam, opts.limit, opts.offset],
      )
      return {
        items: listRes.rows.map((row) => mapRefundRow(row as Record<string, unknown>)),
        total: Number(countRes.rows[0]?.total ?? 0),
      }
    },

    async findPendingProviderRefunds(limit: number): Promise<SitePayRefundRow[]> {
      // #01: Round-robin poll order by COALESCE(last_polled_at, created_at) ASC to prevent starvation
      const r = await resolvePool().query(
        `SELECT * FROM site_pay_refunds
          WHERE status = 'refund_pending' AND provider = 'wechat_v3'
          ORDER BY COALESCE(last_polled_at, created_at) ASC
          LIMIT $1`,
        [limit],
      )
      return r.rows.map((row) => mapRefundRow(row as Record<string, unknown>))
    },

    async markRefundDispatched(input): Promise<void> {
      await resolvePool().query(
        `UPDATE site_pay_refunds
            SET dispatch_state = CASE WHEN dispatch_state = 'unsent' THEN 'dispatched' ELSE dispatch_state END,
                provider_refund_id = COALESCE(provider_refund_id, $2),
                failure_reason = COALESCE($3, failure_reason),
                provider_payload = COALESCE($4::jsonb, provider_payload),
                last_polled_at = $5,
                updated_at = $5
          WHERE refund_no = $1 AND status = 'refund_pending'`,
        [
          input.refundNo,
          input.providerRefundId ?? null,
          input.failureReason ?? null,
          input.providerPayload ? JSON.stringify(input.providerPayload) : null,
          input.now.toISOString(),
        ],
      )
    },

    async touchRefundPolled(refundNo: string, failureReason: string | null, now: Date): Promise<void> {
      await resolvePool().query(
        `UPDATE site_pay_refunds
            SET last_polled_at = $2,
                failure_reason = COALESCE($3, failure_reason),
                updated_at = $2
          WHERE refund_no = $1 AND status = 'refund_pending'`,
        [refundNo, now.toISOString(), failureReason],
      )
    },

    async reserveOrderRefundTx(input) {
      const meta = await resolvePool().query<{ owner_user_id: string; site_id: string }>(
        `SELECT owner_user_id::text AS owner_user_id, site_id FROM site_payment_orders WHERE order_no = $1 LIMIT 1`,
        [input.orderNo],
      )
      if (meta.rows.length === 0) {
        throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
      }
      const ownerUserId = Number(meta.rows[0]!.owner_user_id)
      const siteId = meta.rows[0]!.site_id

      return tx(async (client) => {
        // Global lock order: 1) site_creator_accounts -> 2) site_payment_configs -> 4) site_payment_orders
        const account = await lockOrCreateCreatorAccountTx(client, ownerUserId)
        await client.query(
          `SELECT site_id FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [siteId],
        )
        const ordRes = await client.query(
          `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                  buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                  sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                  qrcode_url, h5_url, return_url, metadata,
                  approved_content_sha256, approved_server_api_sha256,
                  status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                  l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
             FROM site_payment_orders
            WHERE order_no = $1
              FOR UPDATE`,
          [input.orderNo],
        )
        if (ordRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
        }
        const order = mapOrderRow(ordRes.rows[0] as Record<string, unknown>)
        if (!input.isAdmin) {
          if (order.ownerUserId !== input.actorUserId) {
            throw new SitePayError(403, 'SITE_PAY_FORBIDDEN', '仅站点所有者或管理员可发起退款')
          }
          // #08: Owner route MUST match the immutable site_id of the requested site route
          if (!input.expectedSiteId || order.siteId !== input.expectedSiteId) {
            throw new SitePayError(403, 'SITE_PAY_SITE_MISMATCH', '该订单不属于当前站点，禁止跨站退款')
          }
        }
        if (order.status === 'refund_pending') {
          throw new SitePayError(409, 'SITE_PAY_REFUND_IN_PROGRESS', '该订单已有退款正在处理中')
        }
        if (order.status === 'refunded') {
          throw new SitePayError(409, 'SITE_PAY_ORDER_ALREADY_REFUNDED', '该订单已完成退款')
        }
        if (order.status !== 'paid') {
          throw new SitePayError(409, 'SITE_PAY_ORDER_NOT_REFUNDABLE', '仅已支付订单支持发起退款')
        }

        let sourceBucket: 'frozen' | 'available'
        let newFrozen = account.frozenCents
        let newAvailable = account.availableCents
        let deltaFrozen = 0n
        let deltaAvailable = 0n

        if (order.earningStatus === 'frozen') {
          if (account.frozenCents < order.amountCents) {
            throw new SitePayError(409, 'SITE_PAY_INSUFFICIENT_FROZEN_BALANCE', '冻结余额不足，无法预扣退款')
          }
          sourceBucket = 'frozen'
          newFrozen = account.frozenCents - order.amountCents
          deltaFrozen = -order.amountCents
        } else if (order.earningStatus === 'matured') {
          if (account.availableCents < order.amountCents) {
            throw new SitePayError(
              409,
              'SITE_PAY_INSUFFICIENT_AVAILABLE_BALANCE',
              '可结算余额不足以抵扣退款（部分资金已转算力或提现）',
            )
          }
          sourceBucket = 'available'
          newAvailable = account.availableCents - order.amountCents
          deltaAvailable = -order.amountCents
        } else {
          throw new SitePayError(
            409,
            'SITE_PAY_ORDER_EARNING_LOCKED',
            `订单当前结算状态为 ${order.earningStatus}，请联系管理员处理`,
          )
        }

        const updOrdRes = await client.query(
          `UPDATE site_payment_orders
              SET status = 'refund_pending',
                  earning_status = 'refund_pending',
                  l1_event_seq = l1_event_seq + 1,
                  updated_at = $2
            WHERE id = $1
            RETURNING id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                      buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                      sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                      qrcode_url, h5_url, return_url, metadata,
                      approved_content_sha256, approved_server_api_sha256,
                      status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                      l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at`,
          [order.id.toString(), input.now.toISOString()],
        )
        const updatedOrder = mapOrderRow(updOrdRes.rows[0] as Record<string, unknown>)

        const updAccRes = await client.query(
          `UPDATE site_creator_accounts
              SET frozen_cents = $2,
                  available_cents = $3,
                  updated_at = $4
            WHERE user_id = $1
            RETURNING user_id::text AS user_id,
                      frozen_cents::text AS frozen_cents,
                      available_cents::text AS available_cents,
                      withdrawing_cents::text AS withdrawing_cents,
                      risk_frozen_cents::text AS risk_frozen_cents,
                      withdrawn_cents::text AS withdrawn_cents,
                      transferred_to_credits_cents::text AS transferred_to_credits_cents,
                      last_verified_payee_name,
                      last_verified_payee_account,
                      created_at,
                      updated_at`,
          [String(ownerUserId), newFrozen.toString(), newAvailable.toString(), input.now.toISOString()],
        )
        const updatedAccount = mapAccountRow(updAccRes.rows[0] as Record<string, unknown>)

        let refundRow: SitePayRefundRow
        try {
          const refRes = await client.query(
            `INSERT INTO site_pay_refunds (
               refund_no, order_no, site_id, owner_user_id, provider,
               amount_cents, source_bucket, status, dispatch_state, reason, requested_by, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'refund_pending', 'unsent', $8, $9, $10, $10)
             RETURNING *`,
            [
              input.refundNo,
              order.orderNo,
              order.siteId,
              String(order.ownerUserId),
              order.provider,
              order.amountCents.toString(),
              sourceBucket,
              input.reason,
              String(input.actorUserId),
              input.now.toISOString(),
            ],
          )
          refundRow = mapRefundRow(refRes.rows[0] as Record<string, unknown>)
        } catch (err) {
          if ((err as { code?: string })?.code === '23505') {
            throw new SitePayError(409, 'SITE_PAY_REFUND_IN_PROGRESS', '该订单已有退款记录')
          }
          throw err
        }

        await insertEarningLedgerTx(client, {
          userId: ownerUserId,
          siteId: order.siteId,
          kind: 'refund_reserve',
          deltaFrozenCents: deltaFrozen,
          deltaAvailableCents: deltaAvailable,
          balanceFrozenAfter: newFrozen,
          balanceAvailableAfter: newAvailable,
          refType: 'site_pay_refund',
          refId: refundRow.refundNo,
          memo: `订单 ${order.orderNo} 退款预扣（待外部渠道/人工凭证确认）：${input.reason}`,
        })

        if (input.isAdmin) {
          await auditFn(client, {
            adminId: input.actorUserId,
            action: 'site_pay_order_refund',
            target: `site_order:${order.orderNo}`,
            before: { status: order.status, earningStatus: order.earningStatus },
            after: {
              status: 'refund_pending',
              refundNo: refundRow.refundNo,
              amountCents: order.amountCents.toString(),
              reason: input.reason,
            },
            ip: input.ip ?? null,
            userAgent: input.userAgent ?? null,
          })
        }

        return { order: updatedOrder, refund: refundRow, account: updatedAccount }
      }, resolvePool())
    },

    async finalizeOrderRefundTx(input) {
      const meta = await resolvePool().query<{ owner_user_id: string; site_id: string; order_no: string }>(
        `SELECT owner_user_id::text AS owner_user_id, site_id, order_no
           FROM site_pay_refunds WHERE refund_no = $1 LIMIT 1`,
        [input.refundNo],
      )
      if (meta.rows.length === 0) {
        throw new SitePayError(404, 'SITE_PAY_REFUND_NOT_FOUND', '退款单不存在')
      }
      const ownerUserId = Number(meta.rows[0]!.owner_user_id)
      const siteId = meta.rows[0]!.site_id
      const orderNo = meta.rows[0]!.order_no

      return tx(async (client) => {
        const account = await lockOrCreateCreatorAccountTx(client, ownerUserId)
        await client.query(
          `SELECT site_id FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [siteId],
        )
        const ordRes = await client.query(
          `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                  buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                  sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                  qrcode_url, h5_url, return_url, metadata,
                  approved_content_sha256, approved_server_api_sha256,
                  status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                  l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
             FROM site_payment_orders WHERE order_no = $1 FOR UPDATE`,
          [orderNo],
        )
        const refRes = await client.query(
          `SELECT * FROM site_pay_refunds WHERE refund_no = $1 FOR UPDATE`,
          [input.refundNo],
        )
        if (ordRes.rows.length === 0 || refRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_REFUND_NOT_FOUND', '退款单或关联订单不存在')
        }
        const order = mapOrderRow(ordRes.rows[0] as Record<string, unknown>)
        const refund = mapRefundRow(refRes.rows[0] as Record<string, unknown>)

        if (refund.status === 'refunded' && input.outcome === 'refunded') {
          return { order, refund, account }
        }
        if (refund.status !== 'refund_pending') {
          throw new SitePayError(409, 'SITE_PAY_REFUND_ALREADY_DECIDED', `退款单已处于终态 ${refund.status}`)
        }

        let updatedAccount = account
        let updatedOrder: SitePayOrderRow
        let updatedRefund: SitePayRefundRow

        if (input.outcome === 'refunded') {
          try {
            const uRef = await client.query(
              `UPDATE site_pay_refunds
                  SET status = 'refunded',
                      dispatch_state = 'confirmed',
                      provider_refund_id = COALESCE($2, provider_refund_id),
                      manual_receipt_no = COALESCE($3, manual_receipt_no),
                      confirmed_by = COALESCE($4, confirmed_by),
                      provider_payload = COALESCE($5::jsonb, provider_payload),
                      completed_at = $6,
                      updated_at = $6
                WHERE id = $1
                RETURNING *`,
              [
                refund.id,
                input.providerRefundId ?? null,
                input.manualReceiptNo?.trim() || null,
                input.adminId !== null && input.adminId !== undefined ? String(input.adminId) : null,
                input.providerPayload ? JSON.stringify(input.providerPayload) : null,
                input.now.toISOString(),
              ],
            )
            updatedRefund = mapRefundRow(uRef.rows[0] as Record<string, unknown>)
          } catch (err) {
            if ((err as { code?: string })?.code === '23505') {
              throw new SitePayError(
                409,
                'SITE_PAY_RECEIPT_DUPLICATE',
                '该外部退款凭证号已被其他退款单使用，禁止重复核销',
              )
            }
            throw err
          }

          const uOrd = await client.query(
            `UPDATE site_payment_orders
                SET status = 'refunded',
                    earning_status = 'refunded',
                    refunded_at = $2,
                    l1_event_seq = l1_event_seq + 1,
                    updated_at = $2
              WHERE id = $1
              RETURNING id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                        buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                        sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                        qrcode_url, h5_url, return_url, metadata,
                        approved_content_sha256, approved_server_api_sha256,
                        status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                        l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at`,
            [order.id.toString(), input.now.toISOString()],
          )
          updatedOrder = mapOrderRow(uOrd.rows[0] as Record<string, unknown>)

          await insertEarningLedgerTx(client, {
            userId: ownerUserId,
            siteId: order.siteId,
            kind: 'order_refund',
            balanceFrozenAfter: account.frozenCents,
            balanceAvailableAfter: account.availableCents,
            refType: 'site_pay_refund',
            refId: refund.refundNo,
            memo: `订单 ${order.orderNo} 外部退款已核销（凭证：${updatedRefund.providerRefundId ?? updatedRefund.manualReceiptNo ?? '-'}）`,
          })
        } else {
          const newFrozen =
            refund.sourceBucket === 'frozen' ? account.frozenCents + refund.amountCents : account.frozenCents
          const newAvailable =
            refund.sourceBucket === 'available' ? account.availableCents + refund.amountCents : account.availableCents
          const deltaFrozen = refund.sourceBucket === 'frozen' ? refund.amountCents : 0n
          const deltaAvailable = refund.sourceBucket === 'available' ? refund.amountCents : 0n

          const uAcc = await client.query(
            `UPDATE site_creator_accounts
                SET frozen_cents = $2,
                    available_cents = $3,
                    updated_at = $4
              WHERE user_id = $1
              RETURNING user_id::text AS user_id,
                        frozen_cents::text AS frozen_cents,
                        available_cents::text AS available_cents,
                        withdrawing_cents::text AS withdrawing_cents,
                        risk_frozen_cents::text AS risk_frozen_cents,
                        withdrawn_cents::text AS withdrawn_cents,
                        transferred_to_credits_cents::text AS transferred_to_credits_cents,
                        last_verified_payee_name,
                        last_verified_payee_account,
                        created_at,
                        updated_at`,
            [String(ownerUserId), newFrozen.toString(), newAvailable.toString(), input.now.toISOString()],
          )
          updatedAccount = mapAccountRow(uAcc.rows[0] as Record<string, unknown>)

          const uRef = await client.query(
            `UPDATE site_pay_refunds
                SET status = 'failed',
                    dispatch_state = 'confirmed',
                    failure_reason = $2,
                    confirmed_by = COALESCE($3, confirmed_by),
                    provider_payload = COALESCE($4::jsonb, provider_payload),
                    completed_at = $5,
                    updated_at = $5
              WHERE id = $1
              RETURNING *`,
            [
              refund.id,
              input.failureReason || input.adminNote || 'refund_failed',
              input.adminId !== null && input.adminId !== undefined ? String(input.adminId) : null,
              input.providerPayload ? JSON.stringify(input.providerPayload) : null,
              input.now.toISOString(),
            ],
          )
          updatedRefund = mapRefundRow(uRef.rows[0] as Record<string, unknown>)

          const restoredEarningStatus: SitePayEarningStatus =
            refund.sourceBucket === 'frozen' ? 'frozen' : 'matured'
          const uOrd = await client.query(
            `UPDATE site_payment_orders
                SET status = 'paid',
                    earning_status = $2,
                    updated_at = $3
              WHERE id = $1
              RETURNING id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                        buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                        sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                        qrcode_url, h5_url, return_url, metadata,
                        approved_content_sha256, approved_server_api_sha256,
                        status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                        l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at`,
            [order.id.toString(), restoredEarningStatus, input.now.toISOString()],
          )
          updatedOrder = mapOrderRow(uOrd.rows[0] as Record<string, unknown>)

          await insertEarningLedgerTx(client, {
            userId: ownerUserId,
            siteId: order.siteId,
            kind: 'refund_failed_release',
            deltaFrozenCents: deltaFrozen,
            deltaAvailableCents: deltaAvailable,
            balanceFrozenAfter: newFrozen,
            balanceAvailableAfter: newAvailable,
            refType: 'site_pay_refund',
            refId: refund.refundNo,
            memo: `订单 ${order.orderNo} 确定退款失败，已释放预扣回原分户：${updatedRefund.failureReason ?? ''}`,
          })
        }

        if (input.adminId !== null && input.adminId !== undefined) {
          await auditFn(client, {
            adminId: input.adminId,
            action: 'site_pay_refund_confirm',
            target: `site_pay_refund:${refund.refundNo}`,
            before: { status: refund.status, provider: refund.provider, orderNo: order.orderNo },
            after: {
              status: updatedRefund.status,
              manualReceiptNo: updatedRefund.manualReceiptNo,
              providerRefundId: updatedRefund.providerRefundId,
              forceReconcile: Boolean(input.forceReconcile),
              reconciliationEvidence: input.reconciliationEvidence ?? null,
              note: input.adminNote ?? null,
            },
            ip: input.ip ?? null,
            userAgent: input.userAgent ?? null,
          })
        }

        return { order: updatedOrder, refund: updatedRefund, account: updatedAccount }
      }, resolvePool())
    },

    async getOrCreateCreatorAccount(userId: number): Promise<CreatorAccountRow> {
      await resolvePool().query(
        `INSERT INTO site_creator_accounts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
        [String(userId)],
      )
      const r = await resolvePool().query(
        `SELECT user_id::text AS user_id,
                frozen_cents::text AS frozen_cents,
                available_cents::text AS available_cents,
                withdrawing_cents::text AS withdrawing_cents,
                risk_frozen_cents::text AS risk_frozen_cents,
                withdrawn_cents::text AS withdrawn_cents,
                transferred_to_credits_cents::text AS transferred_to_credits_cents,
                last_verified_payee_name,
                last_verified_payee_account,
                created_at,
                updated_at
           FROM site_creator_accounts
          WHERE user_id = $1`,
        [String(userId)],
      )
      return mapAccountRow(r.rows[0] as Record<string, unknown>)
    },

    async listCreatorLedger(userId: number, limit: number): Promise<CreatorEarningLedgerRow[]> {
      const r = await resolvePool().query(
        `SELECT id::text AS id, user_id::text AS user_id, site_id, kind,
                delta_frozen_cents::text AS delta_frozen_cents,
                delta_available_cents::text AS delta_available_cents,
                delta_withdrawing_cents::text AS delta_withdrawing_cents,
                delta_risk_frozen_cents::text AS delta_risk_frozen_cents,
                balance_frozen_after::text AS balance_frozen_after,
                balance_available_after::text AS balance_available_after,
                ref_type, ref_id, memo, created_at
           FROM creator_earning_ledger
          WHERE user_id = $1
          ORDER BY creator_earning_ledger.id DESC
          LIMIT $2`,
        [String(userId), limit],
      )
      return r.rows.map((row) => mapLedgerRow(row as Record<string, unknown>))
    },

    async getPayoutById(id: string): Promise<CreatorPayoutRequestRow | null> {
      const r = await resolvePool().query(
        `SELECT * FROM creator_payout_requests WHERE id = $1 LIMIT 1`,
        [id],
      )
      return r.rows.length > 0 ? mapPayoutRow(r.rows[0] as Record<string, unknown>) : null
    },

    async listPayoutsByUser(userId: number, limit: number): Promise<CreatorPayoutRequestRow[]> {
      const r = await resolvePool().query(
        `SELECT * FROM creator_payout_requests
          WHERE user_id = $1
          ORDER BY created_at DESC
          LIMIT $2`,
        [String(userId), limit],
      )
      return r.rows.map((row) => mapPayoutRow(row as Record<string, unknown>))
    },

    async listPayouts(opts) {
      const statusParam = opts.status ?? null
      const countRes = await resolvePool().query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
           FROM creator_payout_requests
          WHERE ($1::text IS NULL OR status = $1)`,
        [statusParam],
      )
      const listRes = await resolvePool().query(
        `SELECT *
           FROM creator_payout_requests
          WHERE ($1::text IS NULL OR status = $1)
          ORDER BY created_at DESC
          LIMIT $2 OFFSET $3`,
        [statusParam, opts.limit, opts.offset],
      )
      return {
        items: listRes.rows.map((row) => mapPayoutRow(row as Record<string, unknown>)),
        total: Number(countRes.rows[0]?.total ?? 0),
      }
    },

    async bumpPayoutForReReviewTx(input): Promise<CreatorPayoutRequestRow> {
      return tx(async (client) => {
        const cur = await client.query(
          `SELECT * FROM creator_payout_requests WHERE id = $1 FOR UPDATE`,
          [input.payoutId],
        )
        if (cur.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现申请不存在')
        }
        const payout = mapPayoutRow(cur.rows[0] as Record<string, unknown>)
        if (payout.status !== 'ai_reviewing' && payout.status !== 'pending_admin') {
          throw new SitePayError(
            409,
            'SITE_PAY_PAYOUT_TERMINAL',
            '已认领打款、待对账或已终审的提现单不可重新触发 AI 体检',
          )
        }
        // #03: Clear previous round AI risk fields when bumping review_version!
        const upd = await client.query(
          `UPDATE creator_payout_requests
              SET status = 'ai_reviewing',
                  review_version = review_version + 1,
                  ai_risk_level = NULL,
                  ai_recommendation = NULL,
                  ai_summary = NULL,
                  ai_findings = '[]'::jsonb,
                  ai_reviewed_at = NULL,
                  updated_at = $2
            WHERE id = $1
            RETURNING *`,
          [payout.id, input.now.toISOString()],
        )
        const updated = mapPayoutRow(upd.rows[0] as Record<string, unknown>)
        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_ai_review_trigger',
          target: `creator_payout:${payout.id}`,
          before: { status: payout.status, reviewVersion: payout.reviewVersion },
          after: { status: updated.status, reviewVersion: updated.reviewVersion },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })
        return updated
      }, resolvePool())
    },

    async updatePayoutAiResultCas(input): Promise<CreatorPayoutRequestRow | null> {
      const r = await resolvePool().query(
        `UPDATE creator_payout_requests
            SET status = $3,
                ai_model = $4,
                ai_risk_level = $5,
                ai_recommendation = $6,
                ai_summary = $7,
                ai_findings = $8::jsonb,
                ai_snapshot = $9::jsonb,
                ai_reviewed_at = $10,
                updated_at = $10
          WHERE id = $1
            AND status = 'ai_reviewing'
            AND review_version = $2
          RETURNING *`,
        [
          input.payoutId,
          input.expectedReviewVersion,
          input.status,
          input.aiModel,
          input.aiRiskLevel,
          input.aiRecommendation,
          input.aiSummary,
          JSON.stringify(input.aiFindings),
          JSON.stringify(input.aiSnapshot),
          input.now.toISOString(),
        ],
      )
      return r.rows.length > 0 ? mapPayoutRow(r.rows[0] as Record<string, unknown>) : null
    },

    async claimPayoutTx(input): Promise<CreatorPayoutRequestRow> {
      return tx(async (client) => {
        const curRes = await client.query(
          `SELECT * FROM creator_payout_requests WHERE id = $1 FOR UPDATE`,
          [input.payoutId],
        )
        if (curRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现单不存在')
        }
        const cur = mapPayoutRow(curRes.rows[0] as Record<string, unknown>)

        // #03: Never allow claiming while in-flight ai_reviewing
        if (cur.status === 'ai_reviewing') {
          throw new SitePayError(
            409,
            'SITE_PAY_AI_REVIEW_IN_PROGRESS',
            '本轮 AI 提现体检尚未完成，请等待进入 pending_admin 后再认领',
          )
        }
        // #04: Expired paying claim enters reconciling — NEVER allow a second admin to reclaim directly!
        if (cur.status === 'reconciling') {
          throw new SitePayError(
            409,
            'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED',
            '该提现单认领已超时并处于对账态，禁止直接重新认领打款；请先核查银行流水后走对账接口结案或重开',
          )
        }
        if (cur.status === 'paying') {
          const expired = Boolean(cur.claimExpiresAt && cur.claimExpiresAt.getTime() < input.now.getTime())
          if (expired) {
            await client.query(
              `UPDATE creator_payout_requests
                  SET status = 'reconciling',
                      updated_at = $2
                WHERE id = $1`,
              [cur.id, input.now.toISOString()],
            )
            throw new SitePayError(
              409,
              'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED',
              '原认领已超时，系统已将该提现单转入待对账（reconciling）状态；请核实线下是否已出款后再通过人工对账处理',
            )
          }
          if (cur.claimedByAdminId !== input.adminId) {
            throw new SitePayError(
              409,
              'SITE_PAY_PAYOUT_CLAIMED_BY_OTHER',
              '该提现单正由其他管理员认领打款中，请勿重复打款',
            )
          }
          // Same admin renewing active unexpired lease
        } else if (cur.status !== 'pending_admin') {
          throw new SitePayError(
            409,
            'SITE_PAY_PAYOUT_NOT_CLAIMABLE',
            `提现单当前状态为 ${cur.status}，不可认领`,
          )
        }

        const expiresAt = new Date(input.now.getTime() + SITE_PAY_PAYOUT_CLAIM_TTL_MS)
        const r = await client.query(
          `UPDATE creator_payout_requests
              SET status = 'paying',
                  claimed_by_admin_id = $2,
                  claimed_at = COALESCE(claimed_at, $3),
                  claim_expires_at = $4,
                  payout_idempotency_key = COALESCE(payout_idempotency_key, gen_random_uuid()::text),
                  updated_at = $3
            WHERE id = $1
            RETURNING *`,
          [cur.id, String(input.adminId), input.now.toISOString(), expiresAt.toISOString()],
        )
        const claimed = mapPayoutRow(r.rows[0] as Record<string, unknown>)
        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_payout_claim',
          target: `creator_payout:${claimed.id}`,
          before: { status: cur.status },
          after: {
            status: 'paying',
            claimedByAdminId: claimed.claimedByAdminId,
            claimExpiresAt: claimed.claimExpiresAt?.toISOString() ?? null,
            payoutIdempotencyKey: claimed.payoutIdempotencyKey,
          },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })
        return claimed
      }, resolvePool())
    },

    async markExpiredPayingClaimsReconciling(now: Date): Promise<number> {
      const r = await resolvePool().query(
        `UPDATE creator_payout_requests
            SET status = 'reconciling',
                updated_at = $1
          WHERE status = 'paying'
            AND claim_expires_at IS NOT NULL
            AND claim_expires_at < $1`,
        [now.toISOString()],
      )
      return r.rowCount ?? 0
    },

    async reconcileStalePayoutTx(input) {
      const meta = await resolvePool().query<{ user_id: string }>(
        `SELECT user_id::text AS user_id FROM creator_payout_requests WHERE id = $1 LIMIT 1`,
        [input.payoutId],
      )
      if (meta.rows.length === 0) {
        throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现单不存在')
      }
      const payoutUserId = Number(meta.rows[0]!.user_id)

      return tx(async (client) => {
        // Lock order: 1) site_creator_accounts -> creator_payout_requests
        const account = await lockOrCreateCreatorAccountTx(client, payoutUserId)
        const pRes = await client.query(
          `SELECT * FROM creator_payout_requests WHERE id = $1 FOR UPDATE`,
          [input.payoutId],
        )
        if (pRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现单不存在')
        }
        const payout = mapPayoutRow(pRes.rows[0] as Record<string, unknown>)
        const isStalePaying =
          payout.status === 'paying' &&
          Boolean(payout.claimExpiresAt && payout.claimExpiresAt.getTime() < input.now.getTime())
        if (payout.status !== 'reconciling' && !isStalePaying) {
          throw new SitePayError(
            409,
            'SITE_PAY_PAYOUT_NOT_RECONCILING',
            '仅超时未回填的提现单（reconciling）需要走对账接口',
          )
        }

        if (input.action === 'confirm_paid') {
          if (!input.payoutReference || !input.payoutReference.trim()) {
            throw new SitePayError(400, 'SITE_PAY_PAYOUT_REF_REQUIRED', '确认已出款必须填写唯一打款流水号')
          }
          if (account.withdrawingCents < payout.grossCents) {
            throw new SitePayError(500, 'SITE_PAY_LEDGER_INCONSISTENT', '提现冻结余额异常')
          }
          const newWithdrawing = account.withdrawingCents - payout.grossCents
          const newWithdrawn = account.withdrawnCents + payout.grossCents

          let updatedPayout: CreatorPayoutRequestRow
          try {
            const uP = await client.query(
              `UPDATE creator_payout_requests
                  SET status = 'settled',
                      review_version = review_version + 1,
                      admin_user_id = $2,
                      admin_decision = 'reconcile_confirm_paid',
                      admin_note = $3,
                      payout_reference = $4,
                      decided_at = $5,
                      settled_at = $5,
                      updated_at = $5
                WHERE id = $1
                RETURNING *`,
              [
                payout.id,
                String(input.adminId),
                input.reconciliationNote,
                input.payoutReference.trim(),
                input.now.toISOString(),
              ],
            )
            updatedPayout = mapPayoutRow(uP.rows[0] as Record<string, unknown>)
          } catch (err) {
            if ((err as { code?: string })?.code === '23505') {
              throw new SitePayError(409, 'SITE_PAY_PAYOUT_REF_DUPLICATE', '打款流水号已被其他提现单使用')
            }
            throw err
          }

          const uA = await client.query(
            `UPDATE site_creator_accounts
                SET withdrawing_cents = $2,
                    withdrawn_cents = $3,
                    last_verified_payee_name = $4,
                    last_verified_payee_account = $5,
                    updated_at = $6
              WHERE user_id = $1
              RETURNING user_id::text AS user_id,
                        frozen_cents::text AS frozen_cents,
                        available_cents::text AS available_cents,
                        withdrawing_cents::text AS withdrawing_cents,
                        risk_frozen_cents::text AS risk_frozen_cents,
                        withdrawn_cents::text AS withdrawn_cents,
                        transferred_to_credits_cents::text AS transferred_to_credits_cents,
                        last_verified_payee_name,
                        last_verified_payee_account,
                        created_at,
                        updated_at`,
            [
              String(payout.userId),
              newWithdrawing.toString(),
              newWithdrawn.toString(),
              payout.payeeName,
              payout.payeeAccount,
              input.now.toISOString(),
            ],
          )
          const updatedAccount = mapAccountRow(uA.rows[0] as Record<string, unknown>)

          await insertEarningLedgerTx(client, {
            userId: payout.userId,
            siteId: null,
            kind: 'withdrawal_settled',
            deltaWithdrawingCents: -payout.grossCents,
            balanceFrozenAfter: updatedAccount.frozenCents,
            balanceAvailableAfter: updatedAccount.availableCents,
            refType: 'creator_payout_request',
            refId: payout.requestNo,
            memo: `提现 ${payout.requestNo} 超时对账确认已出款（流水号：${updatedPayout.payoutReference}）`,
          })

          await auditFn(client, {
            adminId: input.adminId,
            action: 'site_pay_payout_reconcile',
            target: `creator_payout:${payout.id}`,
            before: { status: payout.status, claimedByAdminId: payout.claimedByAdminId },
            after: {
              action: 'confirm_paid',
              status: 'settled',
              payoutReference: updatedPayout.payoutReference,
              reconciliationNote: input.reconciliationNote,
            },
            ip: input.ip ?? null,
            userAgent: input.userAgent ?? null,
          })

          return { payout: updatedPayout, account: updatedAccount }
        }

        // confirm_unpaid_reopen: verified offline bank did NOT disburse -> reopen to pending_admin
        const uP = await client.query(
          `UPDATE creator_payout_requests
              SET status = 'pending_admin',
                  claimed_by_admin_id = NULL,
                  claimed_at = NULL,
                  claim_expires_at = NULL,
                  admin_note = $2,
                  updated_at = $3
            WHERE id = $1
            RETURNING *`,
          [payout.id, input.reconciliationNote, input.now.toISOString()],
        )
        const reopened = mapPayoutRow(uP.rows[0] as Record<string, unknown>)
        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_payout_reconcile',
          target: `creator_payout:${payout.id}`,
          before: { status: payout.status, claimedByAdminId: payout.claimedByAdminId },
          after: {
            action: 'confirm_unpaid_reopen',
            status: 'pending_admin',
            reconciliationNote: input.reconciliationNote,
          },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })
        return { payout: reopened, account }
      }, resolvePool())
    },

    async createPatrolAlert(input): Promise<SitePayPatrolAlertRow> {
      const r = await resolvePool().query(
        `INSERT INTO site_pay_patrol_alerts (
           site_id, slug, owner_user_id, source, severity, status,
           title, plain_summary, evidence, auto_action, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8::jsonb, $9, $10, $10)
         RETURNING *`,
        [
          input.siteId,
          input.slug,
          String(input.ownerUserId),
          input.source,
          input.severity,
          input.title,
          input.plainSummary,
          JSON.stringify(input.evidence),
          input.autoAction,
          input.now.toISOString(),
        ],
      )
      return mapAlertRow(r.rows[0] as Record<string, unknown>)
    },

    async getPatrolAlertById(id: string): Promise<SitePayPatrolAlertRow | null> {
      const r = await resolvePool().query(
        `SELECT * FROM site_pay_patrol_alerts WHERE id = $1 LIMIT 1`,
        [id],
      )
      return r.rows.length > 0 ? mapAlertRow(r.rows[0] as Record<string, unknown>) : null
    },

    async listOpenAlertsBySite(siteId: string, limit: number): Promise<SitePayPatrolAlertRow[]> {
      const r = await resolvePool().query(
        `SELECT * FROM site_pay_patrol_alerts
          WHERE site_id = $1 AND status = 'open'
          ORDER BY created_at DESC
          LIMIT $2`,
        [siteId, limit],
      )
      return r.rows.map((row) => mapAlertRow(row as Record<string, unknown>))
    },

    async listPatrolAlerts(opts) {
      const statusParam = opts.status ?? null
      const severityParam = opts.severity ?? null
      const countRes = await resolvePool().query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
           FROM site_pay_patrol_alerts
          WHERE ($1::text IS NULL OR status = $1)
            AND ($2::text IS NULL OR severity = $2)`,
        [statusParam, severityParam],
      )
      const listRes = await resolvePool().query(
        `SELECT *
           FROM site_pay_patrol_alerts
          WHERE ($1::text IS NULL OR status = $1)
            AND ($2::text IS NULL OR severity = $2)
          ORDER BY created_at DESC
          LIMIT $3 OFFSET $4`,
        [statusParam, severityParam, opts.limit, opts.offset],
      )
      return {
        items: listRes.rows.map((row) => mapAlertRow(row as Record<string, unknown>)),
        total: Number(countRes.rows[0]?.total ?? 0),
      }
    },

    async recordPatrolOutcomeTx(input): Promise<SitePayPatrolAlertRow | null> {
      return tx(async (client) => {
        const cfgRes = await client.query(
          `SELECT site_id, settlement_frozen, last_patrol_status
             FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [input.siteId],
        )
        if (cfgRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_CONFIG_NOT_FOUND', '该站点尚未配置支付接入')
        }
        const beforeFrozen = Boolean(cfgRes.rows[0]!.settlement_frozen)
        const freezeNow = Boolean(input.shouldFreezeSettlement || input.riskLevel === 'red')

        await client.query(
          `UPDATE site_payment_configs
              SET last_patrol_at = $2,
                  last_patrol_status = $3,
                  settlement_frozen = CASE WHEN $4 THEN TRUE ELSE settlement_frozen END,
                  frozen_reason = CASE WHEN $4 THEN $5 ELSE frozen_reason END,
                  updated_at = $2
            WHERE site_id = $1`,
          [
            input.siteId,
            input.now.toISOString(),
            input.riskLevel,
            freezeNow,
            `L3 巡检高危自动熔断：${input.title}`,
          ],
        )

        let alert: SitePayPatrolAlertRow | null = null
        if (input.shouldAlert || input.riskLevel !== 'green') {
          const alertRes = await client.query(
            `INSERT INTO site_pay_patrol_alerts (
               site_id, slug, owner_user_id, source, severity, status,
               title, plain_summary, evidence, auto_action, created_at, updated_at
             ) VALUES ($1, $2, $3, 'l3_periodic', $4, 'open', $5, $6, $7::jsonb, $8, $9, $9)
             RETURNING *`,
            [
              input.siteId,
              input.slug,
              String(input.ownerUserId),
              input.severity,
              input.title,
              input.plainSummary,
              JSON.stringify(input.evidence),
              freezeNow ? 'settlement_frozen' : null,
              input.now.toISOString(),
            ],
          )
          alert = mapAlertRow(alertRes.rows[0] as Record<string, unknown>)
        }

        if (input.adminId !== null && input.adminId !== undefined) {
          await auditFn(client, {
            adminId: input.adminId,
            action: 'site_pay_manual_patrol',
            target: `site:${input.siteId}`,
            before: { settlementFrozen: beforeFrozen },
            after: {
              riskLevel: input.riskLevel,
              settlementFrozen: beforeFrozen || freezeNow,
              alertId: alert?.id ?? null,
            },
            ip: input.ip ?? null,
            userAgent: input.userAgent ?? null,
          })
        }

        return alert
      }, resolvePool())
    },

    async markOrderPaidAndFreezeTx(input) {
      const meta = await resolvePool().query<{ owner_user_id: string; site_id: string; created_at: Date }>(
        `SELECT owner_user_id::text AS owner_user_id, site_id, created_at
           FROM site_payment_orders WHERE order_no = $1 LIMIT 1`,
        [input.orderNo],
      )
      if (meta.rows.length === 0) {
        throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
      }
      const ownerUserId = Number(meta.rows[0]!.owner_user_id)
      const siteId = meta.rows[0]!.site_id
      const bizDay = toUtcBizDay(asDate(meta.rows[0]!.created_at))

      return tx(async (client) => {
        // Global lock order: 1) site_creator_accounts -> 2) site_payment_configs -> 3) site_pay_daily_usage -> 4) site_payment_orders
        const account = await lockOrCreateCreatorAccountTx(client, ownerUserId)
        await client.query(
          `SELECT site_id FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [siteId],
        )
        await client.query(
          `INSERT INTO site_pay_daily_usage (site_id, biz_day, reserved_cents, updated_at)
           VALUES ($1, $2::date, 0, $3)
           ON CONFLICT (site_id, biz_day) DO NOTHING`,
          [siteId, bizDay, input.now.toISOString()],
        )
        await client.query(
          `SELECT reserved_cents FROM site_pay_daily_usage WHERE site_id = $1 AND biz_day = $2::date FOR UPDATE`,
          [siteId, bizDay],
        )
        const ordRes = await client.query(
          `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                  buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                  sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                  qrcode_url, h5_url, return_url, metadata,
                  approved_content_sha256, approved_server_api_sha256,
                  status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                  l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
             FROM site_payment_orders
            WHERE order_no = $1
              FOR UPDATE`,
          [input.orderNo],
        )
        if (ordRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
        }
        const existing = mapOrderRow(ordRes.rows[0] as Record<string, unknown>)

        if (existing.provider !== input.provider) {
          throw new SitePayError(400, 'SITE_PAY_PROVIDER_MISMATCH', '回调支付渠道与订单所属渠道不匹配')
        }
        if (existing.amountCents !== input.expectedAmountCents) {
          throw new SitePayError(400, 'SITE_PAY_AMOUNT_MISMATCH', '回调实付金额与订单金额不一致')
        }
        // #14: Immutable provider_order first-binding; conflict never overwrites
        if (
          existing.providerOrder &&
          input.providerOrder &&
          existing.providerOrder !== input.providerOrder
        ) {
          throw new SitePayError(409, 'SITE_PAY_PROVIDER_ORDER_CONFLICT', '渠道流水号冲突，拒绝覆盖')
        }

        if (existing.status === 'paid') {
          return { order: existing, newlyPaid: false, compensatedFromClosedState: false, account }
        }

        // #02: Compensate late-arriving verified payment even if local order was expired OR canceled
        const compensatedFromClosedState =
          (existing.status === 'expired' || existing.status === 'canceled') &&
          Boolean(input.allowLateExpiredOrCanceledCompensation)
        if (existing.status !== 'pending' && !compensatedFromClosedState) {
          throw new SitePayError(
            409,
            'SITE_PAY_ORDER_NOT_PENDING',
            `订单当前状态为 ${existing.status}，无法入账`,
          )
        }

        if (compensatedFromClosedState) {
          await client.query(
            `UPDATE site_pay_daily_usage
                SET reserved_cents = reserved_cents + $3,
                    updated_at = $4
              WHERE site_id = $1 AND biz_day = $2::date`,
            [siteId, bizDay, existing.amountCents.toString(), input.now.toISOString()],
          )
        }

        const effectivePaidAt = input.providerPaidAt ?? input.now
        const matureAt = new Date(effectivePaidAt.getTime() + SITE_PAY_T3_FREEZE_HOURS * 3600_000)

        let updatedOrder: SitePayOrderRow
        try {
          const updatedOrderRes = await client.query(
            `UPDATE site_payment_orders
                SET status = 'paid',
                    earning_status = 'frozen',
                    provider_order = COALESCE(provider_order, $2),
                    paid_at = $3,
                    provider_paid_at = $4,
                    mature_at = $5,
                    l1_event_seq = l1_event_seq + 1,
                    callback_payload = $6::jsonb,
                    updated_at = $3
              WHERE id = $1
              RETURNING id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                        buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                        sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                        qrcode_url, h5_url, return_url, metadata,
                        approved_content_sha256, approved_server_api_sha256,
                        status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                        l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at`,
            [
              existing.id.toString(),
              input.providerOrder,
              input.now.toISOString(),
              effectivePaidAt.toISOString(),
              matureAt.toISOString(),
              JSON.stringify(input.callbackPayload),
            ],
          )
          updatedOrder = mapOrderRow(updatedOrderRes.rows[0] as Record<string, unknown>)
        } catch (err) {
          if ((err as { code?: string })?.code === '23505') {
            throw new SitePayError(409, 'SITE_PAY_PROVIDER_ORDER_DUPLICATE', '渠道交易号已绑定其他订单')
          }
          throw err
        }

        const newFrozen = account.frozenCents + existing.amountCents
        const updatedAccRes = await client.query(
          `UPDATE site_creator_accounts
              SET frozen_cents = $2,
                  updated_at = $3
            WHERE user_id = $1
            RETURNING user_id::text AS user_id,
                      frozen_cents::text AS frozen_cents,
                      available_cents::text AS available_cents,
                      withdrawing_cents::text AS withdrawing_cents,
                      risk_frozen_cents::text AS risk_frozen_cents,
                      withdrawn_cents::text AS withdrawn_cents,
                      transferred_to_credits_cents::text AS transferred_to_credits_cents,
                      last_verified_payee_name,
                      last_verified_payee_account,
                      created_at,
                      updated_at`,
          [String(existing.ownerUserId), newFrozen.toString(), input.now.toISOString()],
        )
        const updatedAccount = mapAccountRow(updatedAccRes.rows[0] as Record<string, unknown>)

        await insertEarningLedgerTx(client, {
          userId: existing.ownerUserId,
          siteId: existing.siteId,
          kind: 'order_paid_freeze',
          deltaFrozenCents: existing.amountCents,
          balanceFrozenAfter: updatedAccount.frozenCents,
          balanceAvailableAfter: updatedAccount.availableCents,
          refType: 'site_payment_order',
          refId: existing.orderNo,
          memo: compensatedFromClosedState
            ? `站点 ${existing.slug} 晚到支付成功补偿入账（原本地状态 ${existing.status}，进入 T+3 冷静期）`
            : `站点 ${existing.slug} 订单 ${existing.orderNo} 支付成功（进入 T+3 冷静期）`,
        })

        // #15: Persist late-payment compensation alert in the SAME transaction as settlement!
        if (compensatedFromClosedState) {
          await client.query(
            `INSERT INTO site_pay_patrol_alerts (
               site_id, slug, owner_user_id, source, severity, status,
               title, plain_summary, evidence, auto_action, created_at, updated_at
             ) VALUES ($1, $2, $3, 'l1_realtime', 'warn', 'open', $4, $5, $6::jsonb, 'late_payment_compensated', $7, $7)`,
            [
              existing.siteId,
              existing.slug,
              String(existing.ownerUserId),
              `晚到支付回调补偿入账（订单 ${existing.orderNo}）`,
              `订单 ${existing.orderNo} 本地原状态为 ${existing.status}，现收到渠道 ${input.provider} 真实有效支付通知，已按实付金额自动补偿入账并进入 T+3 冻结期。`,
              JSON.stringify({
                orderNo: existing.orderNo,
                previousStatus: existing.status,
                provider: input.provider,
                providerOrder: input.providerOrder,
                amountCents: input.expectedAmountCents.toString(),
              }),
              input.now.toISOString(),
            ],
          )
        }

        return {
          order: updatedOrder,
          newlyPaid: true,
          compensatedFromClosedState,
          account: updatedAccount,
        }
      }, resolvePool())
    },

    async matureSingleFrozenOrderTx(orderId: bigint, now: Date): Promise<boolean> {
      const meta = await resolvePool().query<{ owner_user_id: string; site_id: string }>(
        `SELECT owner_user_id::text AS owner_user_id, site_id FROM site_payment_orders WHERE id = $1 LIMIT 1`,
        [orderId.toString()],
      )
      if (meta.rows.length === 0) return false
      const ownerUserId = Number(meta.rows[0]!.owner_user_id)
      const siteId = meta.rows[0]!.site_id

      return tx(async (client) => {
        const account = await lockOrCreateCreatorAccountTx(client, ownerUserId)
        const cfgRes = await client.query<{ settlement_frozen: boolean; payment_status: string }>(
          `SELECT settlement_frozen, payment_status
             FROM site_payment_configs
            WHERE site_id = $1
              FOR UPDATE`,
          [siteId],
        )
        const cfg = cfgRes.rows[0]
        if (!cfg || cfg.settlement_frozen || cfg.payment_status !== 'approved') {
          return false
        }

        const ordRes = await client.query(
          `SELECT id::text AS id, order_no, site_id, slug, owner_user_id::text AS owner_user_id,
                  buyer_user_id::text AS buyer_user_id, buyer_sub, buyer_ip,
                  sku, title, amount_cents::text AS amount_cents, provider, prepay_ref, provider_order,
                  qrcode_url, h5_url, return_url, metadata,
                  approved_content_sha256, approved_server_api_sha256,
                  status, earning_status, paid_at, provider_paid_at, mature_at, matured_at, refunded_at,
                  l1_event_seq, l1_checked_seq, l1_checked_at, expires_at, callback_payload, created_at, updated_at
             FROM site_payment_orders
            WHERE id = $1
              FOR UPDATE`,
          [orderId.toString()],
        )
        if (ordRes.rows.length === 0) return false
        const order = mapOrderRow(ordRes.rows[0] as Record<string, unknown>)
        if (
          order.status !== 'paid' ||
          order.earningStatus !== 'frozen' ||
          !order.matureAt ||
          order.matureAt.getTime() > now.getTime()
        ) {
          return false
        }
        if (account.frozenCents < order.amountCents) {
          return false
        }

        const newFrozen = account.frozenCents - order.amountCents
        const newAvailable = account.availableCents + order.amountCents
        await client.query(
          `UPDATE site_payment_orders
              SET earning_status = 'matured',
                  matured_at = $2,
                  updated_at = $2
            WHERE id = $1`,
          [order.id.toString(), now.toISOString()],
        )
        await client.query(
          `UPDATE site_creator_accounts
              SET frozen_cents = $2,
                  available_cents = $3,
                  updated_at = $4
            WHERE user_id = $1`,
          [String(order.ownerUserId), newFrozen.toString(), newAvailable.toString(), now.toISOString()],
        )
        await insertEarningLedgerTx(client, {
          userId: order.ownerUserId,
          siteId: order.siteId,
          kind: 't3_mature',
          deltaFrozenCents: -order.amountCents,
          deltaAvailableCents: order.amountCents,
          balanceFrozenAfter: newFrozen,
          balanceAvailableAfter: newAvailable,
          refType: 'site_payment_order',
          refId: order.orderNo,
          memo: `订单 ${order.orderNo} 满 T+3 冷静期自动解冻至可结算收益`,
        })
        return true
      }, resolvePool())
    },

    async transferAvailableToCreditsTx(input) {
      return tx(async (client) => {
        const account = await lockOrCreateCreatorAccountTx(client, input.userId)
        const existingRes = await client.query<{
          id: string
          amount_cents: string
          wallet_balance_after: string
        }>(
          `SELECT id, amount_cents::text AS amount_cents, wallet_balance_after::text AS wallet_balance_after
             FROM site_earnings_transfers
            WHERE user_id = $1 AND idempotency_key = $2
            LIMIT 1`,
          [String(input.userId), input.idempotencyKey],
        )
        if (existingRes.rows.length > 0) {
          const prev = existingRes.rows[0]!
          if (BigInt(prev.amount_cents) !== input.amountCents) {
            throw new SitePayError(
              409,
              'SITE_PAY_IDEMPOTENCY_CONFLICT',
              '幂等键已被用于不同金额的转算力请求，请更换幂等键后重试',
            )
          }
          return {
            transferId: prev.id,
            walletBalanceAfter: BigInt(prev.wallet_balance_after),
            account,
            idempotentReplay: true,
          }
        }

        if (account.availableCents < input.amountCents) {
          throw new SitePayError(400, 'SITE_PAY_INSUFFICIENT_AVAILABLE', '可结算站点收益余额不足')
        }

        const transferId = randomUUID()
        const newAvailable = account.availableCents - input.amountCents
        const newTransferred = account.transferredToCreditsCents + input.amountCents

        const updAccRes = await client.query(
          `UPDATE site_creator_accounts
              SET available_cents = $2,
                  transferred_to_credits_cents = $3,
                  updated_at = $4
            WHERE user_id = $1
            RETURNING user_id::text AS user_id,
                      frozen_cents::text AS frozen_cents,
                      available_cents::text AS available_cents,
                      withdrawing_cents::text AS withdrawing_cents,
                      risk_frozen_cents::text AS risk_frozen_cents,
                      withdrawn_cents::text AS withdrawn_cents,
                      transferred_to_credits_cents::text AS transferred_to_credits_cents,
                      last_verified_payee_name,
                      last_verified_payee_account,
                      created_at,
                      updated_at`,
          [
            String(input.userId),
            newAvailable.toString(),
            newTransferred.toString(),
            input.now.toISOString(),
          ],
        )
        const updatedAccount = mapAccountRow(updAccRes.rows[0] as Record<string, unknown>)

        await insertEarningLedgerTx(client, {
          userId: input.userId,
          siteId: null,
          kind: 'transfer_to_credits',
          deltaAvailableCents: -input.amountCents,
          balanceFrozenAfter: updatedAccount.frozenCents,
          balanceAvailableAfter: updatedAccount.availableCents,
          refType: 'site_earnings_transfer',
          refId: transferId,
          memo: input.memo?.trim() || '站点收益 0% 手续费单向转入算力钱包',
        })

        const creditRes = await creditWalletFn(
          client,
          input.userId,
          input.amountCents,
          transferId,
          input.memo,
        )

        await client.query(
          `INSERT INTO site_earnings_transfers (
             id, user_id, idempotency_key, amount_cents, credits_added,
             credit_ledger_id, wallet_balance_after, memo, created_at
           ) VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8)`,
          [
            transferId,
            String(input.userId),
            input.idempotencyKey,
            input.amountCents.toString(),
            creditRes.ledger_id.toString(),
            creditRes.balance_after.toString(),
            input.memo ?? null,
            input.now.toISOString(),
          ],
        )

        return {
          transferId,
          walletBalanceAfter: creditRes.balance_after,
          account: updatedAccount,
          idempotentReplay: false,
        }
      }, resolvePool())
    },

    async reserveWithdrawalTx(input) {
      return tx(async (client) => {
        const account = await lockOrCreateCreatorAccountTx(client, input.userId)

        const inflight = await client.query(
          `SELECT id FROM creator_payout_requests
            WHERE user_id = $1 AND status IN ('ai_reviewing', 'pending_admin', 'paying', 'reconciling')
            LIMIT 1`,
          [String(input.userId)],
        )
        if (inflight.rows.length > 0) {
          throw new SitePayError(
            409,
            'SITE_PAY_WITHDRAWAL_INFLIGHT',
            '您已有 1 笔在途或对账中的提现申请，请等待处理完成后再发起新申请',
          )
        }

        if (account.availableCents < input.grossCents) {
          throw new SitePayError(400, 'SITE_PAY_INSUFFICIENT_AVAILABLE', '可结算站点收益余额不足')
        }

        const payeeNameChanged = Boolean(
          account.lastVerifiedPayeeName &&
            account.lastVerifiedPayeeName.trim() !== input.payeeName.trim(),
        )

        const newAvailable = account.availableCents - input.grossCents
        const newWithdrawing = account.withdrawingCents + input.grossCents

        const updAccRes = await client.query(
          `UPDATE site_creator_accounts
              SET available_cents = $2,
                  withdrawing_cents = $3,
                  updated_at = $4
            WHERE user_id = $1
            RETURNING user_id::text AS user_id,
                      frozen_cents::text AS frozen_cents,
                      available_cents::text AS available_cents,
                      withdrawing_cents::text AS withdrawing_cents,
                      risk_frozen_cents::text AS risk_frozen_cents,
                      withdrawn_cents::text AS withdrawn_cents,
                      transferred_to_credits_cents::text AS transferred_to_credits_cents,
                      last_verified_payee_name,
                      last_verified_payee_account,
                      created_at,
                      updated_at`,
          [
            String(input.userId),
            newAvailable.toString(),
            newWithdrawing.toString(),
            input.now.toISOString(),
          ],
        )
        const updatedAccount = mapAccountRow(updAccRes.rows[0] as Record<string, unknown>)

        let payoutRow: CreatorPayoutRequestRow
        try {
          const insRes = await client.query(
            `INSERT INTO creator_payout_requests (
               request_no, user_id, gross_cents, fee_bps, fee_cents, net_cents,
               payee_type, payee_name, payee_account, payee_bank_name,
               payee_name_changed, creator_note, review_version, status, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, 1, 'ai_reviewing', $13, $13
             )
             RETURNING *`,
            [
              input.requestNo,
              String(input.userId),
              input.grossCents.toString(),
              input.feeBps,
              input.feeCents.toString(),
              input.netCents.toString(),
              input.payeeType,
              input.payeeName,
              input.payeeAccount,
              input.payeeBankName,
              payeeNameChanged,
              input.creatorNote,
              input.now.toISOString(),
            ],
          )
          payoutRow = mapPayoutRow(insRes.rows[0] as Record<string, unknown>)
        } catch (err) {
          if ((err as { code?: string })?.code === '23505') {
            throw new SitePayError(
              409,
              'SITE_PAY_WITHDRAWAL_INFLIGHT',
              '您已有 1 笔在途提现申请，请等待处理完成后再发起新申请',
            )
          }
          throw err
        }

        await insertEarningLedgerTx(client, {
          userId: input.userId,
          siteId: null,
          kind: 'withdrawal_reserve',
          deltaAvailableCents: -input.grossCents,
          deltaWithdrawingCents: input.grossCents,
          balanceFrozenAfter: updatedAccount.frozenCents,
          balanceAvailableAfter: updatedAccount.availableCents,
          refType: 'creator_payout_request',
          refId: payoutRow.requestNo,
          memo: `申请提现 ${payoutRow.requestNo}（冻结至提现审核中）`,
        })

        return { payout: payoutRow, account: updatedAccount }
      }, resolvePool())
    },

    async decideApplicationTx(input) {
      return tx(async (client) => {
        const appRes = await client.query(
          `SELECT * FROM site_payment_applications WHERE id = $1 FOR UPDATE`,
          [input.applicationId],
        )
        if (appRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_APPLICATION_NOT_FOUND', '申请单不存在')
        }
        const app = mapApplicationRow(appRes.rows[0] as Record<string, unknown>)

        // #03: Strictly require completed round (`status === 'pending_admin'`); NEVER decide while `ai_reviewing`
        if (app.status !== 'pending_admin') {
          if (app.status === 'ai_reviewing') {
            throw new SitePayError(
              409,
              'SITE_PAY_AI_REVIEW_IN_PROGRESS',
              '本轮 AI 初审尚未完成，请等待进入 pending_admin 后再执行终审',
            )
          }
          throw new SitePayError(409, 'SITE_PAY_APPLICATION_ALREADY_DECIDED', '该申请单已完成终审')
        }

        const cfgLock = await client.query<{ retiring: boolean }>(
          `SELECT retiring FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [app.siteId],
        )
        if (cfgLock.rows[0]?.retiring) {
          throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '该站点已进入退役删站流程，禁止批准开通')
        }

        if (input.decision === 'approve') {
          const siteRes = await client.query<{ content_sha256: string; server_api_sha256: string }>(
            `SELECT content_sha256, server_api_sha256 FROM user_sites WHERE id = $1 LIMIT 1`,
            [app.siteId],
          )
          if (siteRes.rows.length === 0) {
            throw new SitePayError(404, 'SITE_NOT_FOUND', '对应站点不存在')
          }
          const curSite = siteRes.rows[0]!
          if (
            curSite.content_sha256 !== app.contentSha256 ||
            curSite.server_api_sha256 !== app.serverApiSha256
          ) {
            throw new SitePayError(
              409,
              'SITE_PAY_VERSION_DRIFT_REAPPLY',
              '站点在待审期间已发布新版本，申请指纹已过时，请驳回并让站长基于最新版本重新提交',
            )
          }
        }

        const nextStatus: SitePayApplicationStatus = input.decision === 'approve' ? 'approved' : 'rejected'
        const updAppRes = await client.query(
          `UPDATE site_payment_applications
              SET status = $2,
                  review_version = review_version + 1,
                  admin_user_id = $3,
                  admin_decision = $4,
                  admin_note = $5,
                  decided_at = $6,
                  updated_at = $6
            WHERE id = $1
            RETURNING *`,
          [
            app.id,
            nextStatus,
            String(input.adminId),
            input.decision,
            input.note,
            input.now.toISOString(),
          ],
        )
        const updatedApp = mapApplicationRow(updAppRes.rows[0] as Record<string, unknown>)

        const singleLimit = input.singleLimitCents ?? SITE_PAY_DEFAULT_SINGLE_LIMIT_CENTS
        const dailyLimit = input.dailyLimitCents ?? SITE_PAY_DEFAULT_DAILY_LIMIT_CENTS

        let updCfgRes
        if (input.decision === 'approve') {
          updCfgRes = await client.query(
            `INSERT INTO site_payment_configs (
               site_id, slug, owner_user_id, payment_status,
               single_limit_cents, daily_limit_cents,
               approved_application_id, approved_content_sha256, approved_server_api_sha256,
               approved_content_summary, approved_script_sha256,
               approved_purpose, approved_at, pending_re_review_revision, pending_re_review_state,
               re_review_attempts, re_review_last_error, updated_at
             ) VALUES ($1, $2, $3, 'approved', $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, NULL, 0, NULL, $12)
             ON CONFLICT (site_id) DO UPDATE
                SET slug = EXCLUDED.slug,
                    payment_status = 'approved',
                    single_limit_cents = COALESCE($4, site_payment_configs.single_limit_cents),
                    daily_limit_cents = COALESCE($5, site_payment_configs.daily_limit_cents),
                    approved_application_id = $6,
                    approved_content_sha256 = $7,
                    approved_server_api_sha256 = $8,
                    approved_content_summary = COALESCE($9, site_payment_configs.approved_content_summary),
                    approved_script_sha256 = COALESCE($10, site_payment_configs.approved_script_sha256),
                    approved_purpose = $11,
                    approved_at = $12,
                    pending_re_review_revision = NULL,
                    pending_re_review_state = NULL,
                    re_review_attempts = 0,
                    re_review_last_error = NULL,
                    updated_at = $12
             RETURNING site_id, slug, owner_user_id::text AS owner_user_id,
                       payment_status, settlement_frozen, frozen_reason,
                       single_limit_cents::text AS single_limit_cents,
                       daily_limit_cents::text AS daily_limit_cents,
                       approved_application_id, approved_content_sha256, approved_server_api_sha256,
                       approved_content_summary, approved_script_sha256,
                       approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                       pending_re_review_revision, pending_re_review_state,
                       re_review_attempts, re_review_last_error, retiring,
                       created_at, updated_at`,
            [
              app.siteId,
              app.slug,
              String(app.ownerUserId),
              singleLimit.toString(),
              dailyLimit.toString(),
              app.id,
              app.contentSha256,
              app.serverApiSha256,
              input.approvedContentSummary ?? null,
              input.approvedScriptSha256 ?? null,
              app.businessSummary,
              input.now.toISOString(),
            ],
          )
        } else {
          updCfgRes = await client.query(
            `INSERT INTO site_payment_configs (site_id, slug, owner_user_id, payment_status, updated_at)
             VALUES ($1, $2, $3, 'rejected', $4)
             ON CONFLICT (site_id) DO UPDATE
                SET payment_status = 'rejected',
                    pending_re_review_revision = NULL,
                    pending_re_review_state = NULL,
                    updated_at = $4
             RETURNING site_id, slug, owner_user_id::text AS owner_user_id,
                       payment_status, settlement_frozen, frozen_reason,
                       single_limit_cents::text AS single_limit_cents,
                       daily_limit_cents::text AS daily_limit_cents,
                       approved_application_id, approved_content_sha256, approved_server_api_sha256,
                       approved_content_summary, approved_script_sha256,
                       approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                       pending_re_review_revision, pending_re_review_state,
                       re_review_attempts, re_review_last_error, retiring,
                       created_at, updated_at`,
            [app.siteId, app.slug, String(app.ownerUserId), input.now.toISOString()],
          )
        }
        const updatedConfig = mapConfigRow(updCfgRes.rows[0] as Record<string, unknown>)

        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_application_decide',
          target: `site_pay_application:${app.id}`,
          before: { status: app.status, siteId: app.siteId, slug: app.slug },
          after: {
            status: nextStatus,
            decision: input.decision,
            note: input.note,
            singleLimitCents: updatedConfig.singleLimitCents.toString(),
            dailyLimitCents: updatedConfig.dailyLimitCents.toString(),
            approvedContentSha256: updatedConfig.approvedContentSha256,
            approvedServerApiSha256: updatedConfig.approvedServerApiSha256,
          },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })

        return { application: updatedApp, config: updatedConfig }
      }, resolvePool())
    },

    async updateSitePayStatusTx(input) {
      return tx(async (client) => {
        const cfgRes = await client.query(
          `SELECT site_id, slug, owner_user_id::text AS owner_user_id,
                  payment_status, settlement_frozen, frozen_reason,
                  single_limit_cents::text AS single_limit_cents,
                  daily_limit_cents::text AS daily_limit_cents,
                  approved_application_id, approved_content_sha256, approved_server_api_sha256,
                  approved_content_summary, approved_script_sha256,
                  approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                  pending_re_review_revision, pending_re_review_state,
                  re_review_attempts, re_review_last_error, retiring,
                  created_at, updated_at
             FROM site_payment_configs
            WHERE site_id = $1
              FOR UPDATE`,
          [input.siteId],
        )
        if (cfgRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_CONFIG_NOT_FOUND', '该站点尚未配置支付接入')
        }
        const before = mapConfigRow(cfgRes.rows[0] as Record<string, unknown>)

        if (input.action === 'restore') {
          if (before.retiring) {
            throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '该站点已进入退役删站流程，禁止恢复')
          }
          if (!before.approvedApplicationId || !before.approvedContentSha256) {
            throw new SitePayError(
              409,
              'SITE_PAY_RESTORE_NO_APPROVED_VERSION',
              '该站点尚无已核准版本，无法直接恢复，请走重新申请审批流程',
            )
          }
          const siteRes = await client.query<{ content_sha256: string; server_api_sha256: string }>(
            `SELECT content_sha256, server_api_sha256 FROM user_sites WHERE id = $1 LIMIT 1`,
            [input.siteId],
          )
          const curSite = siteRes.rows[0]
          if (
            !curSite ||
            curSite.content_sha256 !== before.approvedContentSha256 ||
            curSite.server_api_sha256 !== (before.approvedServerApiSha256 ?? '')
          ) {
            throw new SitePayError(
              409,
              'SITE_PAY_RESTORE_HASH_MISMATCH',
              '当前站点版本指纹与历史核准版本不一致，禁止直接恢复，请重新审批当前版本',
            )
          }
        }

        let nextStatus = before.paymentStatus
        let nextFrozen = before.settlementFrozen
        let nextFrozenReason = before.frozenReason
        let nextSingle = before.singleLimitCents
        let nextDaily = before.dailyLimitCents

        switch (input.action) {
          case 'suspend':
            nextStatus = 'suspended'
            break
          case 'revoke':
            nextStatus = 'revoked'
            nextFrozen = true
            nextFrozenReason = input.note || '管理员吊销支付权限'
            break
          case 'restore':
            nextStatus = 'approved'
            break
          case 'freeze_settlement':
            nextFrozen = true
            nextFrozenReason = input.note || '管理员冻结结算'
            break
          case 'unfreeze_settlement':
            nextFrozen = false
            nextFrozenReason = null
            break
          case 'update_limits':
            if (input.singleLimitCents !== undefined) nextSingle = input.singleLimitCents
            if (input.dailyLimitCents !== undefined) nextDaily = input.dailyLimitCents
            break
        }

        if (input.singleLimitCents !== undefined && input.action !== 'update_limits') {
          nextSingle = input.singleLimitCents
        }
        if (input.dailyLimitCents !== undefined && input.action !== 'update_limits') {
          nextDaily = input.dailyLimitCents
        }

        const updRes = await client.query(
          `UPDATE site_payment_configs
              SET payment_status = $2,
                  settlement_frozen = $3,
                  frozen_reason = $4,
                  single_limit_cents = $5,
                  daily_limit_cents = $6,
                  updated_at = $7
            WHERE site_id = $1
            RETURNING site_id, slug, owner_user_id::text AS owner_user_id,
                      payment_status, settlement_frozen, frozen_reason,
                      single_limit_cents::text AS single_limit_cents,
                      daily_limit_cents::text AS daily_limit_cents,
                      approved_application_id, approved_content_sha256, approved_server_api_sha256,
                      approved_content_summary, approved_script_sha256,
                      approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                      pending_re_review_revision, pending_re_review_state,
                      re_review_attempts, re_review_last_error, retiring,
                      created_at, updated_at`,
          [
            input.siteId,
            nextStatus,
            nextFrozen,
            nextFrozenReason,
            nextSingle.toString(),
            nextDaily.toString(),
            input.now.toISOString(),
          ],
        )
        const after = mapConfigRow(updRes.rows[0] as Record<string, unknown>)

        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_site_status_update',
          target: `site:${input.siteId}`,
          before: {
            paymentStatus: before.paymentStatus,
            settlementFrozen: before.settlementFrozen,
            singleLimitCents: before.singleLimitCents.toString(),
            dailyLimitCents: before.dailyLimitCents.toString(),
          },
          after: {
            action: input.action,
            note: input.note,
            paymentStatus: after.paymentStatus,
            settlementFrozen: after.settlementFrozen,
            singleLimitCents: after.singleLimitCents.toString(),
            dailyLimitCents: after.dailyLimitCents.toString(),
          },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })

        return after
      }, resolvePool())
    },

    async decidePayoutTx(input) {
      const meta = await resolvePool().query<{ user_id: string }>(
        `SELECT user_id::text AS user_id FROM creator_payout_requests WHERE id = $1 LIMIT 1`,
        [input.payoutId],
      )
      if (meta.rows.length === 0) {
        throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现单不存在')
      }
      const payoutUserId = Number(meta.rows[0]!.user_id)

      return tx(async (client) => {
        const account = await lockOrCreateCreatorAccountTx(client, payoutUserId)
        if (input.decision === 'freeze') {
          await client.query(
            `SELECT site_id FROM site_payment_configs
              WHERE owner_user_id = $1
              ORDER BY site_id ASC
                FOR UPDATE`,
            [String(payoutUserId)],
          )
        }
        const pRes = await client.query(
          `SELECT * FROM creator_payout_requests WHERE id = $1 FOR UPDATE`,
          [input.payoutId],
        )
        if (pRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现单不存在')
        }
        const payout = mapPayoutRow(pRes.rows[0] as Record<string, unknown>)

        if (payout.status === 'settled' || payout.status === 'rejected' || payout.status === 'frozen') {
          throw new SitePayError(409, 'SITE_PAY_PAYOUT_ALREADY_DECIDED', '该提现单已完成终审')
        }
        // #03: Strictly reject deciding while in-flight ai_reviewing
        if (payout.status === 'ai_reviewing') {
          throw new SitePayError(
            409,
            'SITE_PAY_AI_REVIEW_IN_PROGRESS',
            '本轮 AI 提现体检尚未完成，请等待进入 pending_admin 后再处理',
          )
        }

        const isExpiredPaying =
          payout.status === 'paying' &&
          Boolean(payout.claimExpiresAt && payout.claimExpiresAt.getTime() < input.now.getTime())

        // #04: Stale paying / reconciling cannot be directly approved or rejected (prevents double-pay or releasing paid funds)
        if (payout.status === 'reconciling' || isExpiredPaying) {
          if (input.decision === 'approve' || input.decision === 'reject') {
            if (isExpiredPaying) {
              await client.query(
                `UPDATE creator_payout_requests SET status = 'reconciling', updated_at = $2 WHERE id = $1`,
                [payout.id, input.now.toISOString()],
              )
            }
            throw new SitePayError(
              409,
              'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED',
              '该提现单认领已超时并处于待对账状态，禁止直接批准或退回余额；请核查银行流水后走对账接口处理',
            )
          }
        }

        if (input.decision === 'approve') {
          if (payout.status !== 'paying' || payout.claimedByAdminId !== input.adminId) {
            throw new SitePayError(
              409,
              'SITE_PAY_PAYOUT_CLAIM_REQUIRED',
              '批准打款前必须先由本人认领提现单进入打款中（paying）状态，防止并发重复打款',
            )
          }
          if (!input.payoutReference || !input.payoutReference.trim()) {
            throw new SitePayError(400, 'SITE_PAY_PAYOUT_REF_REQUIRED', '批准放款必须填写打款流水号')
          }
        } else if (
          payout.status === 'paying' &&
          payout.claimedByAdminId !== input.adminId &&
          !isExpiredPaying
        ) {
          throw new SitePayError(
            409,
            'SITE_PAY_PAYOUT_CLAIMED_BY_OTHER',
            '该提现单正由其他管理员认领打款中',
          )
        }

        if (account.withdrawingCents < payout.grossCents) {
          throw new SitePayError(500, 'SITE_PAY_LEDGER_INCONSISTENT', '提现冻结余额异常，请人工对账')
        }

        const newWithdrawing = account.withdrawingCents - payout.grossCents
        let newAvailable = account.availableCents
        let newRiskFrozen = account.riskFrozenCents
        let newWithdrawn = account.withdrawnCents
        let lastPayeeName = account.lastVerifiedPayeeName
        let lastPayeeAccount = account.lastVerifiedPayeeAccount
        let nextPayoutStatus: PayoutRequestStatus
        let settledAt: string | null = null
        let ledgerKind: CreatorEarningLedgerKind
        let deltaAvailable = 0n
        let deltaRiskFrozen = 0n

        if (input.decision === 'approve') {
          nextPayoutStatus = 'settled'
          settledAt = input.now.toISOString()
          newWithdrawn = account.withdrawnCents + payout.grossCents
          lastPayeeName = payout.payeeName
          lastPayeeAccount = payout.payeeAccount
          ledgerKind = 'withdrawal_settled'
        } else if (input.decision === 'reject') {
          nextPayoutStatus = 'rejected'
          newAvailable = account.availableCents + payout.grossCents
          deltaAvailable = payout.grossCents
          ledgerKind = 'withdrawal_rejected_return'
        } else {
          nextPayoutStatus = 'frozen'
          newRiskFrozen = account.riskFrozenCents + payout.grossCents
          deltaRiskFrozen = payout.grossCents
          ledgerKind = 'withdrawal_risk_frozen'
        }

        let updatedPayout: CreatorPayoutRequestRow
        try {
          const updPayoutRes = await client.query(
            `UPDATE creator_payout_requests
                SET status = $2,
                    review_version = review_version + 1,
                    admin_user_id = $3,
                    admin_decision = $4,
                    admin_note = $5,
                    payout_reference = $6,
                    decided_at = $7,
                    settled_at = $8,
                    updated_at = $7
              WHERE id = $1
              RETURNING *`,
            [
              payout.id,
              nextPayoutStatus,
              String(input.adminId),
              input.decision,
              input.note,
              input.payoutReference?.trim() || null,
              input.now.toISOString(),
              settledAt,
            ],
          )
          updatedPayout = mapPayoutRow(updPayoutRes.rows[0] as Record<string, unknown>)
        } catch (err) {
          if ((err as { code?: string })?.code === '23505') {
            throw new SitePayError(
              409,
              'SITE_PAY_PAYOUT_REF_DUPLICATE',
              '该打款流水号已被其他提现单核销，禁止同一收据核销多笔提现',
            )
          }
          throw err
        }

        const updAccRes = await client.query(
          `UPDATE site_creator_accounts
              SET available_cents = $2,
                  withdrawing_cents = $3,
                  risk_frozen_cents = $4,
                  withdrawn_cents = $5,
                  last_verified_payee_name = $6,
                  last_verified_payee_account = $7,
                  updated_at = $8
            WHERE user_id = $1
            RETURNING user_id::text AS user_id,
                      frozen_cents::text AS frozen_cents,
                      available_cents::text AS available_cents,
                      withdrawing_cents::text AS withdrawing_cents,
                      risk_frozen_cents::text AS risk_frozen_cents,
                      withdrawn_cents::text AS withdrawn_cents,
                      transferred_to_credits_cents::text AS transferred_to_credits_cents,
                      last_verified_payee_name,
                      last_verified_payee_account,
                      created_at,
                      updated_at`,
          [
            String(payout.userId),
            newAvailable.toString(),
            newWithdrawing.toString(),
            newRiskFrozen.toString(),
            newWithdrawn.toString(),
            lastPayeeName,
            lastPayeeAccount,
            input.now.toISOString(),
          ],
        )
        const updatedAccount = mapAccountRow(updAccRes.rows[0] as Record<string, unknown>)

        await insertEarningLedgerTx(client, {
          userId: payout.userId,
          siteId: null,
          kind: ledgerKind,
          deltaAvailableCents: deltaAvailable,
          deltaWithdrawingCents: -payout.grossCents,
          deltaRiskFrozenCents: deltaRiskFrozen,
          balanceFrozenAfter: updatedAccount.frozenCents,
          balanceAvailableAfter: updatedAccount.availableCents,
          refType: 'creator_payout_request',
          refId: payout.requestNo,
          memo:
            input.decision === 'approve'
              ? `提现 ${payout.requestNo} 已打款（流水号：${input.payoutReference}）`
              : input.decision === 'reject'
                ? `提现 ${payout.requestNo} 已驳回并退回可用收益：${input.note ?? ''}`
                : `提现 ${payout.requestNo} 风控冻结并熔断站点：${input.note ?? ''}`,
        })

        if (input.decision === 'freeze') {
          await client.query(
            `UPDATE site_payment_configs
                SET settlement_frozen = TRUE,
                    frozen_reason = $2,
                    updated_at = $3
              WHERE owner_user_id = $1`,
            [
              String(payout.userId),
              input.note?.trim() || `提现单 ${payout.requestNo} 触发风控冻结`,
              input.now.toISOString(),
            ],
          )
        }

        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_payout_decide',
          target: `creator_payout:${payout.id}`,
          before: {
            status: payout.status,
            grossCents: payout.grossCents.toString(),
            feeCents: payout.feeCents.toString(),
            netCents: payout.netCents.toString(),
          },
          after: {
            status: nextPayoutStatus,
            decision: input.decision,
            note: input.note,
            payoutReference: updatedPayout.payoutReference,
          },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })

        return { payout: updatedPayout, account: updatedAccount }
      }, resolvePool())
    },

    async resolvePatrolAlertTx(input) {
      return tx(async (client) => {
        const aRes = await client.query(
          `SELECT * FROM site_pay_patrol_alerts WHERE id = $1 FOR UPDATE`,
          [input.alertId],
        )
        if (aRes.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_ALERT_NOT_FOUND', '巡检告警单不存在')
        }
        const before = mapAlertRow(aRes.rows[0] as Record<string, unknown>)

        const nextStatus: PatrolAlertStatus = input.action === 'dismiss' ? 'dismissed' : 'resolved'
        const updRes = await client.query(
          `UPDATE site_pay_patrol_alerts
              SET status = $2,
                  resolved_by = $3,
                  resolution_note = $4,
                  resolved_at = $5,
                  updated_at = $5
            WHERE id = $1
            RETURNING *`,
          [
            before.id,
            nextStatus,
            String(input.adminId),
            input.note,
            input.now.toISOString(),
          ],
        )
        const after = mapAlertRow(updRes.rows[0] as Record<string, unknown>)

        if (input.action === 'trip_breaker') {
          await client.query(
            `UPDATE site_payment_configs
                SET payment_status = 'suspended',
                    settlement_frozen = TRUE,
                    frozen_reason = $2,
                    updated_at = $3
              WHERE site_id = $1`,
            [before.siteId, input.note || `告警 ${before.id} 触发熔断`, input.now.toISOString()],
          )
        } else if (input.action === 'unfreeze') {
          await client.query(
            `UPDATE site_payment_configs
                SET settlement_frozen = FALSE,
                    frozen_reason = NULL,
                    updated_at = $2
              WHERE site_id = $1`,
            [before.siteId, input.now.toISOString()],
          )
        }

        await auditFn(client, {
          adminId: input.adminId,
          action: 'site_pay_patrol_alert_resolve',
          target: `site_pay_alert:${before.id}`,
          before: { status: before.status, severity: before.severity, siteId: before.siteId },
          after: { status: nextStatus, action: input.action, note: input.note },
          ip: input.ip ?? null,
          userAgent: input.userAgent ?? null,
        })

        return after
      }, resolvePool())
    },

    async applyPublishDiffDecisionTx(input) {
      return tx(async (client) => {
        // #05: Strict revision-generation CAS so stale diff results NEVER clear newer pending revisions
        const cfgLock = await client.query(
          `SELECT site_id, slug, owner_user_id::text AS owner_user_id,
                  payment_status, settlement_frozen, frozen_reason,
                  single_limit_cents::text AS single_limit_cents,
                  daily_limit_cents::text AS daily_limit_cents,
                  approved_application_id, approved_content_sha256, approved_server_api_sha256,
                  approved_content_summary, approved_script_sha256,
                  approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                  pending_re_review_revision, pending_re_review_state,
                  re_review_attempts, re_review_last_error, retiring,
                  created_at, updated_at
             FROM site_payment_configs WHERE site_id = $1 FOR UPDATE`,
          [input.siteId],
        )
        if (cfgLock.rows.length === 0) {
          throw new SitePayError(404, 'SITE_PAY_CONFIG_NOT_FOUND', '站点支付配置不存在')
        }
        const curCfg = mapConfigRow(cfgLock.rows[0] as Record<string, unknown>)

        const siteRes = await client.query<{
          content_sha256: string
          server_api_sha256: string
          edge_revision: string
        }>(
          `SELECT content_sha256, server_api_sha256, edge_revision::text AS edge_revision
             FROM user_sites WHERE id = $1 LIMIT 1`,
          [input.siteId],
        )
        const curSite = siteRes.rows[0]
        const revisionMatchesPending =
          curCfg.pendingReReviewRevision === null ||
          (curCfg.pendingReReviewRevision === input.edgeRevision &&
            curCfg.pendingReReviewState === 'ready')
        const versionStillCurrent =
          Boolean(curSite) &&
          Number(curSite!.edge_revision) === input.edgeRevision &&
          curSite!.content_sha256 === input.contentSha256 &&
          curSite!.server_api_sha256 === input.serverApiSha256

        const canAutoRenew =
          input.autoRenew &&
          !curCfg.retiring &&
          revisionMatchesPending &&
          versionStillCurrent &&
          (curCfg.paymentStatus === 'approved' || curCfg.paymentStatus === 're_review_required')

        const appStatus: SitePayApplicationStatus = canAutoRenew ? 'auto_renewed' : 'pending_admin'
        const appRes = await client.query(
          `INSERT INTO site_payment_applications (
             site_id, slug, owner_user_id, trigger_kind,
             business_summary, pricing_desc, refund_policy, contact_info,
             content_sha256, server_api_sha256, edge_revision, review_version,
             status, ai_model, ai_risk_level, ai_recommendation, ai_summary, ai_findings,
             ai_reviewed_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, 'publish_diff',
             $4, '沿用原核准定价', '沿用原核准退款承诺', '沿用原核准联系方式',
             $5, $6, $7, 1,
             $8, $9, $10, $11, $12, $13::jsonb,
             $14, $14, $14
           )
           RETURNING *`,
          [
            input.siteId,
            input.slug,
            String(input.ownerUserId),
            input.approvedPurpose || '发版指纹变更复检',
            input.contentSha256,
            input.serverApiSha256,
            input.edgeRevision,
            appStatus,
            input.aiModel,
            input.aiRiskLevel,
            input.aiRecommendation,
            input.aiSummary,
            JSON.stringify(input.aiFindings),
            input.now.toISOString(),
          ],
        )
        const application = mapApplicationRow(appRes.rows[0] as Record<string, unknown>)

        let cfgRes
        if (!revisionMatchesPending) {
          // A newer publish revision superseded this diff job: NEVER clear pending_re_review_revision!
          cfgRes = { rows: cfgLock.rows }
        } else if (canAutoRenew) {
          cfgRes = await client.query(
            `UPDATE site_payment_configs
                SET payment_status = 'approved',
                    approved_content_sha256 = $2,
                    approved_server_api_sha256 = $3,
                    approved_content_summary = COALESCE($4, approved_content_summary),
                    approved_script_sha256 = COALESCE($5, approved_script_sha256),
                    pending_re_review_revision = NULL,
                    pending_re_review_state = NULL,
                    re_review_attempts = 0,
                    re_review_last_error = NULL,
                    updated_at = $6
              WHERE site_id = $1
              RETURNING site_id, slug, owner_user_id::text AS owner_user_id,
                        payment_status, settlement_frozen, frozen_reason,
                        single_limit_cents::text AS single_limit_cents,
                        daily_limit_cents::text AS daily_limit_cents,
                        approved_application_id, approved_content_sha256, approved_server_api_sha256,
                        approved_content_summary, approved_script_sha256,
                        approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                        pending_re_review_revision, pending_re_review_state,
                        re_review_attempts, re_review_last_error, retiring,
                        created_at, updated_at`,
            [
              input.siteId,
              input.contentSha256,
              input.serverApiSha256,
              input.contentSummary ?? null,
              input.scriptSha256 ?? null,
              input.now.toISOString(),
            ],
          )
        } else if (curCfg.paymentStatus === 'suspended' || curCfg.paymentStatus === 'revoked' || curCfg.retiring) {
          cfgRes = await client.query(
            `UPDATE site_payment_configs
                SET pending_re_review_revision = NULL,
                    pending_re_review_state = NULL,
                    updated_at = $2
              WHERE site_id = $1
              RETURNING site_id, slug, owner_user_id::text AS owner_user_id,
                        payment_status, settlement_frozen, frozen_reason,
                        single_limit_cents::text AS single_limit_cents,
                        daily_limit_cents::text AS daily_limit_cents,
                        approved_application_id, approved_content_sha256, approved_server_api_sha256,
                        approved_content_summary, approved_script_sha256,
                        approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                        pending_re_review_revision, pending_re_review_state,
                        re_review_attempts, re_review_last_error, retiring,
                        created_at, updated_at`,
            [input.siteId, input.now.toISOString()],
          )
        } else {
          cfgRes = await client.query(
            `UPDATE site_payment_configs
                SET payment_status = 're_review_required',
                    pending_re_review_revision = NULL,
                    pending_re_review_state = NULL,
                    re_review_attempts = 0,
                    re_review_last_error = NULL,
                    updated_at = $2
              WHERE site_id = $1
              RETURNING site_id, slug, owner_user_id::text AS owner_user_id,
                        payment_status, settlement_frozen, frozen_reason,
                        single_limit_cents::text AS single_limit_cents,
                        daily_limit_cents::text AS daily_limit_cents,
                        approved_application_id, approved_content_sha256, approved_server_api_sha256,
                        approved_content_summary, approved_script_sha256,
                        approved_purpose, approved_at, last_patrol_at, last_patrol_status,
                        pending_re_review_revision, pending_re_review_state,
                        re_review_attempts, re_review_last_error, retiring,
                        created_at, updated_at`,
            [input.siteId, input.now.toISOString()],
          )
        }
        const config = mapConfigRow(cfgRes.rows[0] as Record<string, unknown>)

        let alert: SitePayPatrolAlertRow | null = null
        if (!canAutoRenew) {
          const alertRes = await client.query(
            `INSERT INTO site_pay_patrol_alerts (
               site_id, slug, owner_user_id, source, severity, status,
               title, plain_summary, evidence, auto_action, created_at, updated_at
             ) VALUES ($1, $2, $3, 'publish_diff', $4, 'open', $5, $6, $7::jsonb, 'downgraded_to_re_review_required', $8, $8)
             RETURNING *`,
            [
              input.siteId,
              input.slug,
              String(input.ownerUserId),
              input.aiRiskLevel === 'red' ? 'high' : 'warn',
              input.alertTitle || '站点发版变更触发支付复审门禁',
              input.alertSummary || input.aiSummary,
              JSON.stringify(input.alertEvidence ?? {}),
              input.now.toISOString(),
            ],
          )
          alert = mapAlertRow(alertRes.rows[0] as Record<string, unknown>)
        }

        return { config, application, alert }
      }, resolvePool())
    },
  }
}
