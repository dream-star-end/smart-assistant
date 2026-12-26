/**
 * OCV5-1172 — Site Payment Plan B Core Service (`SitePayService`).
 *
 * Enforces all Plan B financial, security & T2 final-review invariants (#01–#23):
 * 1. Real refund state machine (`refund_pending` + `dispatch_state` crash-safe retry;
 *    5xx/timeout/ABNORMAL/unverified receipt NEVER releases reserve; manual confirm limited to hupijiao
 *    unless `forceReconcile` with independent evidence) (#01 P0).
 * 2. Expiry query/close: only releases daily usage on deterministic close; unknown outcomes keep exposure;
 *    late verified callback compensates `pending`, `expired`, and `canceled` orders with tx-atomic alert (#02/#11/#14).
 * 3. `review_version` CAS with old AI field wipe; strictly forbids deciding `ai_reviewing` (#03).
 * 4. Exclusive payout claim (`paying`) + stale claim -> `reconciling` + `adminReconcileStalePayout` (#04).
 * 5. Mandatory Edge `edgeSiteId`/`edgeRevision`/`edgeContentSha256` verification on checkout,
 *    two-stage `publishing`/`ready` re-review CAS, complete before/after + unchanged script hash gate (#05/#06/#09).
 * 6. Owner refund checks `expectedSiteId` (#08); `l1_event_seq`/`l1_checked_seq` idempotent L1 (#15);
 *    `retiring` flag blocks post-delete reopening (#18).
 */

import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Pool } from 'pg'
import type { Logger } from '../logging/logger.js'
import type { creditWalletFromSiteEarningsTx } from '../billing/ledger.js'
import type { writeAdminAudit } from '../admin/audit.js'
import {
  createSitePayAiReviewer,
  type SitePayAiReviewer,
} from './aiReviewer.js'
import { paymentChannelPolicy } from '../payment/providerPolicy.js'
import type { SitePaymentProvider } from './providers.js'
import {
  createPgSitePayRepo,
  type CreatorAccountRow,
  type CreatorEarningLedgerRow,
  type CreatorPayoutRequestRow,
  type SiteLookupRow,
  type SitePayApplicationRow,
  type SitePayConfigRow,
  type SitePayOrderRow,
  type SitePayPatrolAlertRow,
  type SitePayRefundRow,
  type SitePayRepo,
} from './repo.js'
import {
  SITE_PAY_DEFAULT_DAILY_LIMIT_CENTS,
  SITE_PAY_DEFAULT_FEE_BPS,
  SITE_PAY_DEFAULT_SINGLE_LIMIT_CENTS,
  SITE_PAY_MAX_DAILY_LIMIT_CENTS,
  SITE_PAY_MAX_SINGLE_ORDER_CENTS,
  SITE_PAY_MIN_WITHDRAWAL_CENTS,
  SITE_PAY_ORDER_TTL_MS,
  SitePayError,
  calculateWithdrawalFeeCents,
  type AdminAuditCtx,
  type CreatorAccountDto,
  type CreatorEarningLedgerDto,
  type CreatorPayoutRequestDto,
  type PayoutPayeeType,
  type PublicCheckoutDto,
  type SitePayApplicationDto,
  type SitePayBeforePublishInput,
  type SitePayConfigDto,
  type SitePayOrderDto,
  type SitePayPatrolAlertDto,
  type SitePayProviderName,
  type SitePayPublishHookInput,
  type SitePayRefundDto,
  type SitePaySweeperTickResult,
  type VisitorOrderStatusDto,
} from './types.js'

const L1_SAME_BUYER_COUNT_THRESHOLD = 5
const L1_SAME_BUYER_AMOUNT_CENTS_THRESHOLD = 50_000n // ¥500
const L1_DAILY_SURGE_MIN_CENTS = 100_000n // ¥1,000
const L1_REFUND_COUNT_30D_THRESHOLD = 2
const L3_ACTIVE_PATROL_DAYS = 7
const L3_SILENT_PATROL_DAYS = 30
const MAX_EXPIRE_PER_TICK = 10
const MAX_REFUND_RECONCILE_PER_TICK = 10
const MAX_L1_RETRY_PER_TICK = 10
const MAX_RE_REVIEW_RETRY_PER_TICK = 5
const MAX_MATURE_PER_TICK = 10
const MAX_PATROL_PER_TICK = 5

const PAYEE_TYPES: ReadonlySet<string> = new Set([
  'wechat',
  'alipay',
  'bank_personal',
  'bank_corporate',
])

export interface SitePayServiceDeps {
  pool?: Pool
  repo?: SitePayRepo
  enabled?: boolean
  publicBaseUrl: string
  sitesBaseDomain: string
  provider?: SitePaymentProvider | null
  providers?: Partial<Record<SitePayProviderName, SitePaymentProvider>>
  devMockEnabled?: boolean
  aiReviewer?: SitePayAiReviewer
  fetchSitePreview?: (slug: string, customDomain?: string | null) => Promise<string | null>
  logger?: Logger
  now?: () => Date
  creditWalletTx?: typeof creditWalletFromSiteEarningsTx
  writeAudit?: typeof writeAdminAudit
}

// ─── Pure Validation & Formatting Helpers ────────────────────────────────────

export function maskPayeeAccount(account: string): string {
  const s = account.trim()
  if (s.length <= 4) return '****'
  if (s.length <= 8) return `${s.slice(0, 2)}****${s.slice(-2)}`
  return `${s.slice(0, 3)}****${s.slice(-4)}`
}

export function normalizeSiteReturnUrl(
  rawUrl: string | null | undefined,
  site: Pick<SiteLookupRow, 'slug' | 'customDomain' | 'customDomainVerified'>,
  sitesBaseDomain: string,
): string | null {
  if (rawUrl === null || rawUrl === undefined) return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  if (trimmed.length > 1024 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_RETURN_URL', '回跳地址包含非法字符或过长')
  }

  const base = sitesBaseDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  const baseHostOnly = base.replace(/:\d+$/, '')
  const isLocalDev = baseHostOnly === 'localhost' || baseHostOnly === '127.0.0.1'
  const scheme = isLocalDev ? 'http' : 'https'

  const subOrigin = new URL(`${scheme}://${site.slug.toLowerCase()}.${base}`).origin
  const customOrigin =
    site.customDomainVerified && site.customDomain
      ? new URL(`https://${site.customDomain.toLowerCase()}`).origin
      : null
  const primaryOrigin = customOrigin ?? subOrigin
  const allowedOrigins = new Set<string>([subOrigin])
  if (customOrigin) allowedOrigins.add(customOrigin)

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\')) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_RETURN_URL', '回跳相对路径不安全')
    }
    const resolved = new URL(trimmed, primaryOrigin)
    if (resolved.origin !== primaryOrigin) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_RETURN_URL', '回跳相对路径越出站点源')
    }
    return resolved.toString()
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new SitePayError(400, 'SITE_PAY_INVALID_RETURN_URL', '回跳地址必须是合法 URL 或相对路径')
  }

  const allowedProtocol = parsed.protocol === 'https:' || (isLocalDev && parsed.protocol === 'http:')
  if (!allowedProtocol) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_RETURN_URL', '回跳地址仅支持 HTTPS 协议')
  }
  if (parsed.username || parsed.password) {
    throw new SitePayError(400, 'SITE_PAY_INVALID_RETURN_URL', '回跳地址不允许携带凭据')
  }
  if (!allowedOrigins.has(parsed.origin)) {
    throw new SitePayError(
      400,
      'SITE_PAY_INVALID_RETURN_URL',
      '回跳地址必须与当前站点完整 origin（协议+域名+端口）严格同源',
    )
  }
  return parsed.toString()
}

export const validateSitePayReturnUrl = normalizeSiteReturnUrl

function generateSitePayOrderNo(now: Date): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  const d = String(now.getUTCDate()).padStart(2, '0')
  return `SP${y}${m}${d}-${randomBytes(6).toString('hex')}`
}

function generateRefundNo(now: Date): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  const d = String(now.getUTCDate()).padStart(2, '0')
  return `RF${y}${m}${d}-${randomBytes(6).toString('hex')}`
}

function generatePayoutRequestNo(now: Date): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  const d = String(now.getUTCDate()).padStart(2, '0')
  return `PO${y}${m}${d}-${randomBytes(5).toString('hex')}`
}

function clampPagination(opts?: { limit?: number; offset?: number }): { limit: number; offset: number } {
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 20), 1), 100)
  const offset = Math.max(Math.trunc(opts?.offset ?? 0), 0)
  return { limit, offset }
}

// ─── DTO Mappers ─────────────────────────────────────────────────────────────

function toConfigDto(row: SitePayConfigRow): SitePayConfigDto {
  return {
    siteId: row.siteId,
    slug: row.slug,
    ownerUserId: row.ownerUserId,
    paymentStatus: row.paymentStatus,
    settlementFrozen: row.settlementFrozen,
    frozenReason: row.frozenReason,
    singleLimitCents: row.singleLimitCents.toString(),
    dailyLimitCents: row.dailyLimitCents.toString(),
    approvedApplicationId: row.approvedApplicationId,
    approvedContentSha256: row.approvedContentSha256,
    approvedServerApiSha256: row.approvedServerApiSha256,
    approvedContentSummary: row.approvedContentSummary,
    approvedScriptSha256: row.approvedScriptSha256,
    approvedPurpose: row.approvedPurpose,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    lastPatrolAt: row.lastPatrolAt ? row.lastPatrolAt.toISOString() : null,
    lastPatrolStatus: row.lastPatrolStatus,
    pendingReReviewRevision: row.pendingReReviewRevision,
    pendingReReviewState: row.pendingReReviewState,
    reReviewAttempts: row.reReviewAttempts,
    reReviewLastError: row.reReviewLastError,
    retiring: row.retiring,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function toApplicationDto(row: SitePayApplicationRow): SitePayApplicationDto {
  return {
    id: row.id,
    siteId: row.siteId,
    slug: row.slug,
    ownerUserId: row.ownerUserId,
    triggerKind: row.triggerKind,
    businessSummary: row.businessSummary,
    pricingDesc: row.pricingDesc,
    refundPolicy: row.refundPolicy,
    contactInfo: row.contactInfo,
    contentSha256: row.contentSha256,
    serverApiSha256: row.serverApiSha256,
    edgeRevision: row.edgeRevision,
    reviewVersion: row.reviewVersion,
    status: row.status,
    aiModel: row.aiModel,
    aiRiskLevel: row.aiRiskLevel,
    aiRecommendation: row.aiRecommendation,
    aiSummary: row.aiSummary,
    aiFindings: row.aiFindings,
    aiSuggestedSingleLimitCents:
      row.aiSuggestedSingleLimitCents !== null ? row.aiSuggestedSingleLimitCents.toString() : null,
    aiSuggestedDailyLimitCents:
      row.aiSuggestedDailyLimitCents !== null ? row.aiSuggestedDailyLimitCents.toString() : null,
    aiReviewedAt: row.aiReviewedAt ? row.aiReviewedAt.toISOString() : null,
    adminUserId: row.adminUserId,
    adminDecision: row.adminDecision,
    adminNote: row.adminNote,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function toOrderDto(row: SitePayOrderRow): SitePayOrderDto {
  return {
    id: row.id.toString(),
    orderNo: row.orderNo,
    siteId: row.siteId,
    slug: row.slug,
    ownerUserId: row.ownerUserId,
    buyerSub: row.buyerSub,
    sku: row.sku,
    title: row.title,
    amountCents: row.amountCents.toString(),
    provider: row.provider,
    prepayRef: row.prepayRef,
    providerOrder: row.providerOrder,
    qrcodeUrl: row.qrcodeUrl,
    h5Url: row.h5Url,
    returnUrl: row.returnUrl,
    metadata: row.metadata,
    status: row.status,
    earningStatus: row.earningStatus,
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    providerPaidAt: row.providerPaidAt ? row.providerPaidAt.toISOString() : null,
    matureAt: row.matureAt ? row.matureAt.toISOString() : null,
    maturedAt: row.maturedAt ? row.maturedAt.toISOString() : null,
    refundedAt: row.refundedAt ? row.refundedAt.toISOString() : null,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function toVisitorOrderStatusDto(row: SitePayOrderRow): VisitorOrderStatusDto {
  return {
    orderNo: row.orderNo,
    status: row.status,
    title: row.title,
    amountCents: row.amountCents.toString(),
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    expiresAt: row.expiresAt.toISOString(),
  }
}

function toRefundDto(row: SitePayRefundRow): SitePayRefundDto {
  return {
    id: row.id,
    refundNo: row.refundNo,
    orderNo: row.orderNo,
    siteId: row.siteId,
    ownerUserId: row.ownerUserId,
    provider: row.provider,
    amountCents: row.amountCents.toString(),
    sourceBucket: row.sourceBucket,
    status: row.status,
    dispatchState: row.dispatchState,
    lastPolledAt: row.lastPolledAt ? row.lastPolledAt.toISOString() : null,
    providerRefundId: row.providerRefundId,
    manualReceiptNo: row.manualReceiptNo,
    reason: row.reason,
    requestedBy: row.requestedBy,
    confirmedBy: row.confirmedBy,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  }
}

function toAccountDto(row: CreatorAccountRow): CreatorAccountDto {
  return {
    userId: row.userId,
    frozenCents: row.frozenCents.toString(),
    availableCents: row.availableCents.toString(),
    withdrawingCents: row.withdrawingCents.toString(),
    riskFrozenCents: row.riskFrozenCents.toString(),
    withdrawnCents: row.withdrawnCents.toString(),
    transferredToCreditsCents: row.transferredToCreditsCents.toString(),
    lastVerifiedPayeeName: row.lastVerifiedPayeeName,
    lastVerifiedPayeeAccount: row.lastVerifiedPayeeAccount,
    updatedAt: row.updatedAt.toISOString(),
  }
}

function toLedgerDto(row: CreatorEarningLedgerRow): CreatorEarningLedgerDto {
  return {
    id: row.id.toString(),
    userId: row.userId,
    siteId: row.siteId,
    kind: row.kind,
    deltaFrozenCents: row.deltaFrozenCents.toString(),
    deltaAvailableCents: row.deltaAvailableCents.toString(),
    deltaWithdrawingCents: row.deltaWithdrawingCents.toString(),
    deltaRiskFrozenCents: row.deltaRiskFrozenCents.toString(),
    balanceFrozenAfter: row.balanceFrozenAfter.toString(),
    balanceAvailableAfter: row.balanceAvailableAfter.toString(),
    refType: row.refType,
    refId: row.refId,
    memo: row.memo,
    createdAt: row.createdAt.toISOString(),
  }
}

function toPayoutDto(row: CreatorPayoutRequestRow): CreatorPayoutRequestDto {
  return {
    id: row.id,
    requestNo: row.requestNo,
    userId: row.userId,
    grossCents: row.grossCents.toString(),
    feeBps: row.feeBps,
    feeCents: row.feeCents.toString(),
    netCents: row.netCents.toString(),
    payeeType: row.payeeType,
    payeeName: row.payeeName,
    payeeAccount: row.payeeAccount,
    payeeBankName: row.payeeBankName,
    payeeNameChanged: row.payeeNameChanged,
    creatorNote: row.creatorNote,
    reviewVersion: row.reviewVersion,
    status: row.status,
    claimedByAdminId: row.claimedByAdminId,
    claimedAt: row.claimedAt ? row.claimedAt.toISOString() : null,
    claimExpiresAt: row.claimExpiresAt ? row.claimExpiresAt.toISOString() : null,
    aiModel: row.aiModel,
    aiRiskLevel: row.aiRiskLevel,
    aiRecommendation: row.aiRecommendation,
    aiSummary: row.aiSummary,
    aiFindings: row.aiFindings,
    aiSnapshot: row.aiSnapshot,
    aiReviewedAt: row.aiReviewedAt ? row.aiReviewedAt.toISOString() : null,
    adminUserId: row.adminUserId,
    adminDecision: row.adminDecision,
    adminNote: row.adminNote,
    payoutReference: row.payoutReference,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    settledAt: row.settledAt ? row.settledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function toAlertDto(row: SitePayPatrolAlertRow): SitePayPatrolAlertDto {
  return {
    id: row.id,
    siteId: row.siteId,
    slug: row.slug,
    ownerUserId: row.ownerUserId,
    source: row.source,
    severity: row.severity,
    status: row.status,
    title: row.title,
    plainSummary: row.plainSummary,
    evidence: row.evidence,
    autoAction: row.autoAction,
    resolvedBy: row.resolvedBy,
    resolutionNote: row.resolutionNote,
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

// ─── SitePayService Class ────────────────────────────────────────────────────

export class SitePayService {
  private readonly repo: SitePayRepo
  private readonly enabled: boolean
  private readonly publicBaseUrl: string
  private readonly sitesBaseDomain: string
  private readonly activeProvider: SitePaymentProvider | null
  private readonly providersMap: Partial<Record<SitePayProviderName, SitePaymentProvider>>
  private readonly devMockEnabled: boolean
  private readonly aiReviewer: SitePayAiReviewer
  private readonly fetchSitePreview?: (slug: string, customDomain?: string | null) => Promise<string | null>
  private readonly logger?: Logger
  private readonly nowFn: () => Date

  constructor(deps: SitePayServiceDeps) {
    this.repo =
      deps.repo ??
      createPgSitePayRepo({
        pool: deps.pool,
        creditWalletTx: deps.creditWalletTx,
        writeAudit: deps.writeAudit,
      })
    this.enabled = deps.enabled ?? true
    this.publicBaseUrl = deps.publicBaseUrl.replace(/\/+$/, '')
    this.sitesBaseDomain = deps.sitesBaseDomain.trim().toLowerCase()
    this.providersMap = { ...(deps.providers ?? {}) }
    if (deps.provider) {
      this.providersMap[deps.provider.name] = deps.provider
    }
    this.activeProvider =
      deps.provider ??
      this.providersMap.wechat_v3 ??
      this.providersMap.hupijiao ??
      this.providersMap.dev_mock ??
      null
    this.devMockEnabled = Boolean(deps.devMockEnabled)
    this.aiReviewer = deps.aiReviewer ?? createSitePayAiReviewer({ logger: deps.logger })
    this.fetchSitePreview = deps.fetchSitePreview
    this.logger = deps.logger
    this.nowFn = deps.now ?? (() => new Date())
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new SitePayError(503, 'SITE_PAY_DISABLED', '站点支付服务暂未开启')
    }
  }

  /** Helper for HTTP routes to resolve a slug into its immutable `site_id`. */
  async resolveSiteIdBySlug(slug: string): Promise<string | null> {
    const site = await this.repo.getSiteBySlug(slug.trim().toLowerCase())
    return site ? site.siteId : null
  }

  private async resolveSiteForAccess(
    userId: number,
    slug: string,
    requireOwner: boolean,
  ): Promise<{ site: SiteLookupRow; isOwner: boolean }> {
    const site = await this.repo.getSiteBySlug(slug.trim().toLowerCase())
    if (!site) {
      throw new SitePayError(404, 'SITE_NOT_FOUND', '站点不存在')
    }
    const isOwner = site.ownerUserId === userId
    if (isOwner) return { site, isOwner: true }
    if (requireOwner) {
      throw new SitePayError(403, 'SITE_PAY_OWNER_REQUIRED', '仅站点所有者可执行该操作')
    }
    const isCollab = await this.repo.isSiteCollaborator(site.siteId, userId)
    if (!isCollab) {
      throw new SitePayError(403, 'SITE_PAY_FORBIDDEN', '您无权访问该站点的支付信息')
    }
    return { site, isOwner: false }
  }

  private async safeFetchPreview(slug: string): Promise<string | null> {
    if (!this.fetchSitePreview) return null
    try {
      // #06: Always pass customDomain = null so control-plane preview NEVER hits arbitrary user DNS
      return await this.fetchSitePreview(slug, null)
    } catch {
      /* preview fetch is best-effort; AI reviewer enforces evidence gate */
      return null
    }
  }

  // ─── 1. Creator / Site Owner Endpoints ─────────────────────────────────────

  async getSitePayOverview(
    ownerUserId: number,
    slug: string,
  ): Promise<{
    config: SitePayConfigDto
    latestApplication: SitePayApplicationDto | null
    account: CreatorAccountDto
    recentOrders: SitePayOrderDto[]
    recentPayouts: CreatorPayoutRequestDto[]
    openAlerts: SitePayPatrolAlertDto[]
  }> {
    const { site, isOwner } = await this.resolveSiteForAccess(ownerUserId, slug, false)
    const config = await this.repo.ensureConfig({
      siteId: site.siteId,
      slug: site.slug,
      ownerUserId: site.ownerUserId,
    })
    const [latestApp, account, ordersRes, recentPayouts, openAlerts] = await Promise.all([
      this.repo.getLatestApplicationBySiteId(site.siteId),
      this.repo.getOrCreateCreatorAccount(isOwner ? site.ownerUserId : ownerUserId),
      this.repo.listSiteOrders(site.siteId, { limit: 20, offset: 0 }),
      isOwner ? this.repo.listPayoutsByUser(site.ownerUserId, 10) : Promise.resolve([]),
      this.repo.listOpenAlertsBySite(site.siteId, 10),
    ])

    return {
      config: toConfigDto(config),
      latestApplication: latestApp ? toApplicationDto(latestApp) : null,
      account: toAccountDto(account),
      recentOrders: ordersRes.items.map(toOrderDto),
      recentPayouts: recentPayouts.map(toPayoutDto),
      openAlerts: openAlerts.map(toAlertDto),
    }
  }

  async submitApplication(
    ownerUserId: number,
    slug: string,
    input: {
      businessSummary?: string
      pricingDesc?: string
      refundPolicy?: string
      contactInfo?: string
    } = {},
  ): Promise<SitePayApplicationDto> {
    this.assertEnabled()
    const { site } = await this.resolveSiteForAccess(ownerUserId, slug, true)

    const existingConfig = await this.repo.getConfigBySiteId(site.siteId)
    if (existingConfig?.retiring) {
      throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '该站点已进入退役删站流程，无法申请支付')
    }
    if (existingConfig?.paymentStatus === 'revoked') {
      throw new SitePayError(403, 'SITE_PAY_SITE_REVOKED', '该站点支付权限已被吊销，请联系平台管理员')
    }
    if (
      existingConfig?.paymentStatus === 'pending_review' ||
      existingConfig?.paymentStatus === 'approved'
    ) {
      throw new SitePayError(
        409,
        'SITE_PAY_APPLICATION_CONFLICT',
        existingConfig.paymentStatus === 'approved'
          ? '该站点已开通支付，无需重复申请'
          : '该站点已有待审批申请，请等待审核结果',
      )
    }

    const previousApp = await this.repo.getLatestApplicationBySiteId(site.siteId)
    const businessSummary =
      input.businessSummary?.trim() ||
      previousApp?.businessSummary ||
      `为站点「${site.title || site.slug}」提供在线数字服务或功能收款（由系统结合站点实际页面内容自动核验）`
    const pricingDesc =
      input.pricingDesc?.trim() ||
      previousApp?.pricingDesc ||
      '按站点页面实际展示价格收取（受平台单笔/单日限额约束）'
    const refundPolicy =
      input.refundPolicy?.trim() ||
      previousApp?.refundPolicy ||
      '数字服务交付异常或重复扣款，7 天内支持全额原路退款'
    const contactInfo =
      input.contactInfo?.trim() ||
      previousApp?.contactInfo ||
      `站点所有者账号（ID: ${site.ownerUserId}）`

    const now = this.nowFn()
    const created = await this.repo.createApplicationAndSetPending({
      siteId: site.siteId,
      slug: site.slug,
      ownerUserId: site.ownerUserId,
      triggerKind: previousApp ? 'resubmit' : 'initial',
      businessSummary: businessSummary.slice(0, 2000),
      pricingDesc: pricingDesc.slice(0, 1000),
      refundPolicy: refundPolicy.slice(0, 1000),
      contactInfo: contactInfo.slice(0, 300),
      contentSha256: site.contentSha256,
      serverApiSha256: site.serverApiSha256,
      edgeRevision: site.edgeRevision,
      now,
    })

    const reviewed = await this.runApplicationAiReview(created, site)
    return toApplicationDto(reviewed)
  }

  private async runApplicationAiReview(
    app: SitePayApplicationRow,
    site: SiteLookupRow,
  ): Promise<SitePayApplicationRow> {
    const livePreview = await this.safeFetchPreview(site.slug)
    const aiRes = await this.aiReviewer.reviewApplication({
      siteId: site.siteId,
      slug: site.slug,
      title: site.title,
      ownerUserId: site.ownerUserId,
      businessSummary: app.businessSummary,
      pricingDesc: app.pricingDesc,
      refundPolicy: app.refundPolicy,
      contactInfo: app.contactInfo,
      contentSha256: app.contentSha256,
      serverApiSha256: app.serverApiSha256,
      hasServerApi: site.hasServerApi,
      edgeRevision: app.edgeRevision,
      liveSitePreview: livePreview,
    })

    const updated = await this.repo.updateApplicationAiResultCas({
      applicationId: app.id,
      expectedReviewVersion: app.reviewVersion,
      status: 'pending_admin',
      aiModel: aiRes.model,
      aiRiskLevel: aiRes.riskLevel,
      aiRecommendation: aiRes.recommendation,
      aiSummary: aiRes.plainSummary,
      aiFindings: aiRes.findings,
      aiSuggestedSingleLimitCents: aiRes.suggestedSingleLimitCents,
      aiSuggestedDailyLimitCents: aiRes.suggestedDailyLimitCents,
      now: this.nowFn(),
    })
    if (updated) return updated
    const latest = await this.repo.getApplicationById(app.id)
    if (!latest) {
      throw new SitePayError(404, 'SITE_PAY_APPLICATION_NOT_FOUND', '申请单不存在')
    }
    return latest
  }

  async listSiteOrders(
    ownerUserId: number,
    slug: string,
    opts?: { status?: string; limit?: number; offset?: number },
  ): Promise<{ items: SitePayOrderDto[]; total: number }> {
    const { site } = await this.resolveSiteForAccess(ownerUserId, slug, false)
    const { limit, offset } = clampPagination(opts)
    const res = await this.repo.listSiteOrders(site.siteId, {
      status: opts?.status?.trim() || null,
      limit,
      offset,
    })
    return {
      items: res.items.map(toOrderDto),
      total: res.total,
    }
  }

  /**
   * #01 P0 & #08: Real refund state machine.
   * - Owner calls MUST pass `expectedSiteId` (bound to route `:slug`'s immutable `site_id`).
   * - Reserves funds & writes `site_pay_refunds(dispatch_state='unsent')`.
   * - Only deterministic pre-acceptance rejects (`deterministicFailure === true`) release reserve;
   *   5xx/429/timeout/ABNORMAL/unverified receipt stay `refund_pending` + alert!
   */
  async requestSiteOrderRefund(
    actorUserId: number,
    isAdmin: boolean,
    orderNo: string,
    reason: string,
    auditCtx?: AdminAuditCtx,
    expectedSiteId?: string | null,
  ): Promise<{ order: SitePayOrderDto; refund: SitePayRefundDto }> {
    const trimmedReason = (reason ?? '').trim()
    if (!trimmedReason) {
      throw new SitePayError(400, 'SITE_PAY_REFUND_REASON_REQUIRED', '请填写退款原因')
    }
    const now = this.nowFn()
    const refundNo = generateRefundNo(now)
    const reserved = await this.repo.reserveOrderRefundTx({
      orderNo: orderNo.trim(),
      refundNo,
      actorUserId,
      isAdmin,
      expectedSiteId: expectedSiteId ?? null,
      reason: trimmedReason.slice(0, 500),
      ip: auditCtx?.ip ?? null,
      userAgent: auditCtx?.userAgent ?? null,
      now,
    })

    let finalOrder = reserved.order
    let finalRefund = reserved.refund
    const provider = this.providersMap[reserved.order.provider]

    if (provider?.createRefund) {
      try {
        const providerRes = await provider.createRefund({
          orderNo: reserved.order.orderNo,
          providerOrder: reserved.order.providerOrder,
          refundNo: reserved.refund.refundNo,
          amountCents: reserved.refund.amountCents,
          totalOrderCents: reserved.order.amountCents,
          reason: trimmedReason.slice(0, 80),
        })
        if (providerRes.status === 'refunded') {
          const fin = await this.repo.finalizeOrderRefundTx({
            refundNo: reserved.refund.refundNo,
            outcome: 'refunded',
            providerRefundId: providerRes.providerRefundId ?? null,
            providerPayload: providerRes.raw,
            now: this.nowFn(),
          })
          finalOrder = fin.order
          finalRefund = fin.refund
        } else if (providerRes.status === 'failed' && providerRes.deterministicFailure === true) {
          const fin = await this.repo.finalizeOrderRefundTx({
            refundNo: reserved.refund.refundNo,
            outcome: 'failed',
            failureReason: providerRes.failureReason ?? 'provider_refund_deterministic_reject',
            providerPayload: providerRes.raw,
            now: this.nowFn(),
          })
          finalOrder = fin.order
          finalRefund = fin.refund
        } else {
          // Unknown / processing / 5xx / ABNORMAL / Hupijiao manual -> keep refund_pending & reserve!
          await this.repo.markRefundDispatched({
            refundNo: reserved.refund.refundNo,
            providerRefundId: providerRes.providerRefundId ?? null,
            failureReason: providerRes.failureReason ?? null,
            providerPayload: providerRes.raw,
            now: this.nowFn(),
          })
          finalRefund = (await this.repo.getRefundByNo(reserved.refund.refundNo)) ?? finalRefund
          if (providerRes.failureReason) {
            await this.repo.createPatrolAlert({
              siteId: reserved.order.siteId,
              slug: reserved.order.slug,
              ownerUserId: reserved.order.ownerUserId,
              source: 'l1_realtime',
              severity: 'high',
              title: `退款待对账告警（退款单 ${reserved.refund.refundNo}）`,
              plainSummary: `订单 ${reserved.order.orderNo} 退款渠道返回异常/待定状态（${providerRes.failureReason}），系统已保留预扣资金，等待自动轮询或独立对账核验。`,
              evidence: {
                orderNo: reserved.order.orderNo,
                refundNo: reserved.refund.refundNo,
                provider: reserved.order.provider,
                failureReason: providerRes.failureReason,
              },
              autoAction: 'refund_reconciliation_required',
              now: this.nowFn(),
            })
          }
        }
      } catch (err) {
        // Transport/unknown error before response: leave dispatch_state='unsent' so sweeper queries & idempotently resends
        const errMsg = err instanceof Error ? err.message : String(err)
        this.logger?.warn('site_pay_provider_refund_pending_reconcile', {
          orderNo: reserved.order.orderNo,
          refundNo: reserved.refund.refundNo,
          err: errMsg,
        })
        await this.repo.createPatrolAlert({
          siteId: reserved.order.siteId,
          slug: reserved.order.slug,
          ownerUserId: reserved.order.ownerUserId,
          source: 'l1_realtime',
          severity: 'high',
          title: `退款待对账告警（退款单 ${reserved.refund.refundNo}）`,
          plainSummary: `订单 ${reserved.order.orderNo} 退款调用发生网络或上游异常（${errMsg}），系统已保留预扣资金，等待自动轮询或独立对账核验。`,
          evidence: {
            orderNo: reserved.order.orderNo,
            refundNo: reserved.refund.refundNo,
            provider: reserved.order.provider,
            error: errMsg,
          },
          autoAction: 'refund_reconciliation_required',
          now: this.nowFn(),
        })
      }
    }

    await this.evaluateAndRecordL1Risk(finalOrder, this.nowFn())
    return { order: toOrderDto(finalOrder), refund: toRefundDto(finalRefund) }
  }

  async refundSiteOrder(
    actorUserId: number,
    isAdmin: boolean,
    orderNo: string,
    reason: string,
    auditCtx?: AdminAuditCtx,
    expectedSiteId?: string | null,
  ): Promise<SitePayOrderDto> {
    const res = await this.requestSiteOrderRefund(
      actorUserId,
      isAdmin,
      orderNo,
      reason,
      auditCtx,
      expectedSiteId,
    )
    return res.order
  }

  // ─── 2. Creator Earnings & Dual Exit (0% Credits / 25% Cash Withdrawal) ───

  async getCreatorEarnings(userId: number): Promise<{
    account: CreatorAccountDto
    ledger: CreatorEarningLedgerDto[]
    payouts: CreatorPayoutRequestDto[]
  }> {
    const [account, ledger, payouts] = await Promise.all([
      this.repo.getOrCreateCreatorAccount(userId),
      this.repo.listCreatorLedger(userId, 50),
      this.repo.listPayoutsByUser(userId, 20),
    ])
    return {
      account: toAccountDto(account),
      ledger: ledger.map(toLedgerDto),
      payouts: payouts.map(toPayoutDto),
    }
  }

  async transferEarningsToCredits(
    userId: number,
    amountCents: bigint,
    idempotencyKey: string,
    memo?: string,
  ): Promise<{
    transferId: string
    amountCents: string
    creditsAdded: string
    walletBalanceAfter: string
    account: CreatorAccountDto
    idempotentReplay: boolean
  }> {
    this.assertEnabled()
    if (amountCents <= 0n) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_AMOUNT', '转入金额必须大于 0')
    }
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey || cleanKey.length > 128) {
      throw new SitePayError(
        400,
        'SITE_PAY_IDEMPOTENCY_KEY_REQUIRED',
        '转入算力请求必须携带合法的幂等键（Idempotency-Key，1–128 字符）',
      )
    }
    const res = await this.repo.transferAvailableToCreditsTx({
      userId,
      amountCents,
      idempotencyKey: cleanKey,
      memo: memo?.trim() || null,
      now: this.nowFn(),
    })
    return {
      transferId: res.transferId,
      amountCents: amountCents.toString(),
      creditsAdded: amountCents.toString(),
      walletBalanceAfter: res.walletBalanceAfter.toString(),
      account: toAccountDto(res.account),
      idempotentReplay: res.idempotentReplay,
    }
  }

  async requestCashWithdrawal(
    userId: number,
    input: {
      grossCents: bigint
      payeeType: PayoutPayeeType
      payeeName: string
      payeeAccount: string
      payeeBankName?: string | null
      creatorNote?: string | null
    },
  ): Promise<CreatorPayoutRequestDto> {
    this.assertEnabled()
    if (input.grossCents < SITE_PAY_MIN_WITHDRAWAL_CENTS) {
      throw new SitePayError(
        400,
        'SITE_PAY_WITHDRAWAL_MIN_AMOUNT',
        '现金提现最低起提金额为 ¥100.00（10000 分）',
      )
    }
    if (!PAYEE_TYPES.has(input.payeeType)) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_PAYEE_TYPE', '收款渠道类型不合法')
    }
    const payeeName = (input.payeeName ?? '').trim()
    const payeeAccount = (input.payeeAccount ?? '').trim()
    const payeeBankName = input.payeeBankName?.trim() || null
    if (!payeeName || !payeeAccount) {
      throw new SitePayError(400, 'SITE_PAY_PAYEE_REQUIRED', '请填写收款人实名姓名与收款账号')
    }
    if (
      (input.payeeType === 'bank_personal' || input.payeeType === 'bank_corporate') &&
      !payeeBankName
    ) {
      throw new SitePayError(400, 'SITE_PAY_BANK_NAME_REQUIRED', '银行卡提现请填写开户行名称')
    }

    const { feeBps, feeCents, netCents } = calculateWithdrawalFeeCents(
      input.grossCents,
      SITE_PAY_DEFAULT_FEE_BPS,
    )
    const now = this.nowFn()
    const { payout, account } = await this.repo.reserveWithdrawalTx({
      userId,
      requestNo: generatePayoutRequestNo(now),
      grossCents: input.grossCents,
      feeBps,
      feeCents,
      netCents,
      payeeType: input.payeeType,
      payeeName: payeeName.slice(0, 100),
      payeeAccount: payeeAccount.slice(0, 128),
      payeeBankName: payeeBankName ? payeeBankName.slice(0, 128) : null,
      creatorNote: input.creatorNote?.trim().slice(0, 500) || null,
      now,
    })

    const reviewed = await this.runPayoutAiReviewInternal(payout, account.lastVerifiedPayeeName)
    return toPayoutDto(reviewed)
  }

  private async runPayoutAiReviewInternal(
    payout: CreatorPayoutRequestRow,
    lastVerifiedPayeeName: string | null,
  ): Promise<CreatorPayoutRequestRow> {
    const now = this.nowFn()
    const [metrics, ownedSites] = await Promise.all([
      this.repo.getCreator30dMetrics(payout.userId, now),
      this.repo.listSitesByOwner(payout.userId),
    ])

    const activeSites = ownedSites.filter((item) => item.config !== null).slice(0, 5)
    const sitePreviews = await Promise.all(
      activeSites.map(async ({ site, config }) => ({
        slug: site.slug,
        paymentStatus: config?.paymentStatus ?? 'none',
        approvedPurpose: config?.approvedPurpose ?? null,
        settlementFrozen: config?.settlementFrozen ?? false,
        livePreview: await this.safeFetchPreview(site.slug),
      })),
    )

    const metricsSummary = {
      paidOrderCount: metrics.paidOrderCount,
      paidGrossCents: metrics.paidGrossCents.toString(),
      uniqueBuyerCount: metrics.uniqueBuyerCount,
      topBuyerShareRatio: metrics.topBuyerShareRatio,
      refundOrderCount: metrics.refundOrderCount,
      refundRatio: metrics.refundRatio,
      openAlertCount: metrics.openAlertCount,
    }

    const aiRes = await this.aiReviewer.reviewPayout({
      payoutId: payout.id,
      requestNo: payout.requestNo,
      userId: payout.userId,
      grossCents: payout.grossCents,
      feeBps: payout.feeBps,
      feeCents: payout.feeCents,
      netCents: payout.netCents,
      payeeType: payout.payeeType,
      payeeName: payout.payeeName,
      payeeAccountMasked: maskPayeeAccount(payout.payeeAccount),
      payeeNameChanged: payout.payeeNameChanged,
      lastVerifiedPayeeName,
      creatorNote: payout.creatorNote,
      metrics30d: metricsSummary,
      sites: sitePreviews,
    })

    if (payout.payeeNameChanged && !aiRes.findings.some((f) => f.category === 'payee')) {
      aiRes.findings.unshift({
        severity: 'warn',
        category: 'payee',
        title: '收款人实名姓名发生变更',
        detail: `上次核验实名为「${lastVerifiedPayeeName ?? '无'}」，本次申请为「${payout.payeeName}」，请放款前人工核对。`,
      })
    }

    const updated = await this.repo.updatePayoutAiResultCas({
      payoutId: payout.id,
      expectedReviewVersion: payout.reviewVersion,
      status: 'pending_admin',
      aiModel: aiRes.model,
      aiRiskLevel: aiRes.riskLevel,
      aiRecommendation: aiRes.recommendation,
      aiSummary: aiRes.plainSummary,
      aiFindings: aiRes.findings,
      aiSnapshot: {
        metrics30d: metricsSummary,
        payeeNameChanged: payout.payeeNameChanged,
        lastVerifiedPayeeName,
        siteCount: activeSites.length,
      },
      now: this.nowFn(),
    })
    if (updated) return updated
    const latest = await this.repo.getPayoutById(payout.id)
    if (!latest) {
      throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现申请不存在')
    }
    return latest
  }

  // ─── 3. Runtime Checkout, Public Checkout & Provider Callbacks ─────────────

  /**
   * #05, #09, #10, #11: Checkout strictly requires trusted Edge context
   * (`edgeSiteId`, `edgeRevision`, `edgeContentSha256`) and binds immutable `site_id`.
   */
  async createSiteCheckoutOrder(input: {
    slug: string
    edgeSiteId: string
    edgeRevision: number
    edgeContentSha256: string
    sku?: string
    title: string
    amountCents: bigint
    returnUrl?: string | null
    metadata?: Record<string, unknown>
    buyerUserId?: number | null
    buyerSub?: string | null
    buyerTokenSiteId?: string | null
    buyerIp?: string | null
    scene?: 'native' | 'h5'
  }): Promise<{ order: SitePayOrderDto; checkoutUrl: string }> {
    this.assertEnabled()
    if (!this.activeProvider) {
      throw new SitePayError(503, 'SITE_PAY_PROVIDER_UNAVAILABLE', '平台暂未配置可用的站点支付通道')
    }

    const edgeSiteId = (input.edgeSiteId ?? '').trim()
    const edgeContentSha256 = (input.edgeContentSha256 ?? '').trim()
    if (!edgeSiteId || !Number.isInteger(input.edgeRevision) || input.edgeRevision < 0 || !edgeContentSha256) {
      throw new SitePayError(403, 'SITE_PAY_EDGE_CONTEXT_REQUIRED', '缺少可信 Edge 站点身份或版本指纹')
    }

    // #09: Look up by immutable edgeSiteId FIRST, then verify slug consistency
    const site = await this.repo.getSiteById(edgeSiteId)
    if (!site || site.visibility === 'disabled') {
      throw new SitePayError(404, 'SITE_NOT_FOUND', '站点不存在或已停用')
    }
    if (site.slug !== input.slug.trim().toLowerCase()) {
      throw new SitePayError(403, 'SITE_ID_MISMATCH', 'Edge 站点标识与当前路由 slug 不一致')
    }

    if (input.buyerTokenSiteId && input.buyerTokenSiteId !== site.siteId) {
      throw new SitePayError(401, 'INVALID_VISITOR_TOKEN', '访客身份令牌与当前站点不匹配')
    }

    const buyerUserId = input.buyerUserId ?? null
    if (buyerUserId !== null) {
      if (
        buyerUserId === site.ownerUserId ||
        (await this.repo.isSiteCollaborator(site.siteId, buyerUserId))
      ) {
        throw new SitePayError(
          403,
          'SITE_PAY_SELF_PAYMENT_FORBIDDEN',
          '禁止站点所有者或协作者向自己的站点发起支付',
        )
      }
    }

    if (input.amountCents <= 0n || input.amountCents > SITE_PAY_MAX_SINGLE_ORDER_CENTS) {
      throw new SitePayError(
        400,
        'SITE_PAY_INVALID_AMOUNT',
        `订单金额必须在 1 分至 ${SITE_PAY_MAX_SINGLE_ORDER_CENTS.toString()} 分之间`,
      )
    }
    const title = (input.title ?? '').trim()
    if (!title) {
      throw new SitePayError(400, 'SITE_PAY_TITLE_REQUIRED', '商品名称不能为空')
    }

    const safeReturnUrl = normalizeSiteReturnUrl(input.returnUrl, site, this.sitesBaseDomain)
    const now = this.nowFn()
    const orderNo = generateSitePayOrderNo(now)
    const sku = (input.sku?.trim() || 'default').slice(0, 64)
    const scene = input.scene === 'h5' ? 'h5' : 'native'
    const expiresAt = new Date(now.getTime() + SITE_PAY_ORDER_TTL_MS)

    const pendingOrder = await this.repo.reserveDailyUsageAndCreateOrderTx({
      orderNo,
      siteId: site.siteId,
      slug: site.slug,
      ownerUserId: site.ownerUserId,
      edgeRevision: input.edgeRevision,
      edgeContentSha256,
      buyerUserId,
      buyerSub: input.buyerSub?.trim() || null,
      buyerIp: input.buyerIp?.trim() || null,
      sku,
      title: title.slice(0, 120),
      amountCents: input.amountCents,
      provider: this.activeProvider.name,
      returnUrl: safeReturnUrl,
      metadata: input.metadata ?? {},
      expiresAt,
      now,
    })

    let providerRes
    try {
      providerRes = await this.activeProvider.createCheckout({
        orderNo: pendingOrder.orderNo,
        amountCents: pendingOrder.amountCents,
        title: pendingOrder.title,
        attach: `site:${site.siteId}`,
        clientIp: input.buyerIp ?? null,
        scene,
        expiresAt,
      })
    } catch (err) {
      // #02 & #11: Only cancel & release daily quota on DETERMINISTIC pre-creation reject!
      // For 5xx/timeout/network/signature failure, keep pending & quota exposure for sweeper query/close!
      if (err instanceof SitePayError && err.deterministicReject) {
        try {
          await this.repo.cancelOrderAndReleaseDailyUsageTx(pendingOrder.orderNo, this.nowFn())
        } catch (releaseErr) {
          this.logger?.warn('site_pay_cancel_release_failed', {
            orderNo: pendingOrder.orderNo,
            err: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
          })
        }
      }
      throw err
    }

    const updatedOrder = await this.repo.attachOrderCheckoutResult({
      orderNo: pendingOrder.orderNo,
      prepayRef: providerRes.prepayRef ?? null,
      providerOrder: providerRes.providerOrder ?? null,
      qrcodeUrl: providerRes.qrcodeUrl ?? null,
      h5Url: providerRes.h5Url ?? null,
      now: this.nowFn(),
    })

    const checkoutUrl = `${this.publicBaseUrl}/sites/pay/${encodeURIComponent(updatedOrder.orderNo)}`
    return { order: toOrderDto(updatedOrder), checkoutUrl }
  }

  async getPublicCheckout(orderNo: string): Promise<PublicCheckoutDto> {
    const order = await this.repo.getOrderByNo(orderNo.trim())
    if (!order) {
      throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '支付订单不存在')
    }
    const site = await this.repo.getSiteById(order.siteId)

    let verifiedReturnUrl: string | null = null
    if (order.returnUrl && site) {
      try {
        verifiedReturnUrl = normalizeSiteReturnUrl(order.returnUrl, site, this.sitesBaseDomain)
      } catch {
        /* site renamed or custom domain changed/unverified -> neutralize returnUrl */
        verifiedReturnUrl = null
      }
    }

    return {
      orderNo: order.orderNo,
      slug: site?.slug || order.slug,
      siteTitle: site?.title || order.slug,
      title: order.title,
      amountCents: order.amountCents.toString(),
      status: order.status,
      provider: order.provider,
      qrcodeUrl: order.qrcodeUrl,
      h5Url: order.h5Url,
      returnUrl: verifiedReturnUrl,
      expiresAt: order.expiresAt.toISOString(),
      paidAt: order.paidAt ? order.paidAt.toISOString() : null,
      devMockAvailable: Boolean(
        this.devMockEnabled && paymentChannelPolicy(order.provider)?.mock === true && order.status === 'pending',
      ),
    }
  }

  private async verifySiteIdForRuntime(slug: string, expectedSiteId: string): Promise<SiteLookupRow> {
    const cleanId = (expectedSiteId ?? '').trim()
    if (!cleanId) {
      throw new SitePayError(403, 'SITE_ID_MISMATCH', '缺少可信 Edge 站点 ID')
    }
    const site = await this.repo.getSiteById(cleanId)
    if (!site) {
      throw new SitePayError(404, 'SITE_NOT_FOUND', '站点不存在')
    }
    if (site.slug !== slug.trim().toLowerCase()) {
      throw new SitePayError(403, 'SITE_ID_MISMATCH', 'Edge 站点 ID 与路由 slug 不匹配')
    }
    return site
  }

  /**
   * #09: Minimal public visitor order status strictly bound by verified immutable `expectedSiteId`.
   */
  async getVisitorOrderStatus(
    slug: string,
    orderNo: string,
    expectedSiteId: string,
  ): Promise<VisitorOrderStatusDto> {
    const site = await this.verifySiteIdForRuntime(slug, expectedSiteId)
    const order = await this.repo.getOrderByNo(orderNo.trim())
    if (!order || order.siteId !== site.siteId) {
      throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
    }
    return toVisitorOrderStatusDto(order)
  }

  /**
   * #09: Runtime order lookup strictly bound by verified immutable `expectedSiteId`.
   */
  async getSiteOrderForRuntime(
    slug: string,
    orderNo: string,
    expectedSiteId: string,
  ): Promise<SitePayOrderDto> {
    const site = await this.verifySiteIdForRuntime(slug, expectedSiteId)
    const order = await this.repo.getOrderByNo(orderNo.trim())
    if (!order || order.siteId !== site.siteId) {
      throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
    }
    return toOrderDto(order)
  }

  /**
   * #09: Runtime order listing strictly bound by verified immutable `opts.expectedSiteId`.
   */
  async listSiteOrdersForRuntime(
    slug: string,
    opts: { expectedSiteId: string; buyerSub?: string; sku?: string; status?: string; limit?: number },
  ): Promise<SitePayOrderDto[]> {
    const site = await this.verifySiteIdForRuntime(slug, opts.expectedSiteId)
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20), 1), 100)
    const res = await this.repo.listSiteOrders(site.siteId, {
      buyerSub: opts.buyerSub?.trim() || null,
      sku: opts.sku?.trim() || null,
      status: opts.status?.trim() || null,
      limit,
      offset: 0,
    })
    return res.items.map(toOrderDto)
  }

  async handleProviderCallback(
    providerName: 'wechat_v3' | 'hupijiao',
    req: IncomingMessage,
    rawBody: Buffer,
  ): Promise<{ ok: boolean; statusCode: number; responseBody: string; contentType: string }> {
    const isWechat = paymentChannelPolicy(providerName)?.wechatReceipt === true
    const failResp = (statusCode: number, code: string, message: string) => ({
      ok: false,
      statusCode,
      responseBody: isWechat ? JSON.stringify({ code, message }) : `fail:${code}`,
      contentType: isWechat ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    })
    const okResp = () => ({
      ok: true,
      statusCode: 200,
      responseBody: isWechat ? JSON.stringify({ code: 'SUCCESS', message: '成功' }) : 'success',
      contentType: isWechat ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    })

    const provider = this.providersMap[providerName]
    if (!provider) {
      return failResp(503, 'PROVIDER_NOT_CONFIGURED', '支付通道未配置')
    }

    const verified = await provider.verifyCallback(req, rawBody)
    if (!verified.verified) {
      this.logger?.warn('site_pay_callback_verification_failed', {
        provider: providerName,
        errorCode: verified.errorCode,
      })
      return failResp(
        400,
        verified.errorCode ?? 'SIGNATURE_INVALID',
        verified.errorMessage ?? '回调验签失败',
      )
    }

    if (verified.status === 'paid') {
      try {
        const now = this.nowFn()
        const { order, newlyPaid } = await this.repo.markOrderPaidAndFreezeTx({
          orderNo: verified.orderNo,
          provider: providerName,
          providerOrder: verified.providerOrder,
          expectedAmountCents: verified.amountCents,
          providerPaidAt: verified.paidAt ?? null,
          allowLateExpiredOrCanceledCompensation: true,
          callbackPayload: verified.raw,
          now,
        })
        if (newlyPaid) {
          await this.evaluateAndRecordL1Risk(order, now)
        }
      } catch (err) {
        if (err instanceof SitePayError) {
          if (err.code === 'SITE_PAY_PROVIDER_ORDER_CONFLICT' || err.code === 'SITE_PAY_AMOUNT_MISMATCH') {
            const ord = await this.repo.getOrderByNo(verified.orderNo).catch(() => null)
            if (ord) {
              await this.repo
                .createPatrolAlert({
                  siteId: ord.siteId,
                  slug: ord.slug,
                  ownerUserId: ord.ownerUserId,
                  source: 'l1_realtime',
                  severity: 'critical',
                  title: `回调对账严重冲突（${err.code}）`,
                  plainSummary: `订单 ${ord.orderNo} 收到渠道 ${providerName} 回调时触发 ${err.code}：${err.message}，请立即人工核查！`,
                  evidence: {
                    orderNo: ord.orderNo,
                    provider: providerName,
                    callbackProviderOrder: verified.providerOrder,
                    callbackAmountCents: verified.amountCents.toString(),
                    expectedAmountCents: ord.amountCents.toString(),
                  },
                  autoAction: 'callback_rejected_conflict',
                  now: this.nowFn(),
                })
                .catch(() => {
                  /* best-effort conflict alert */
                })
            }
          }
          return failResp(err.status >= 500 ? 500 : 400, err.code, err.message)
        }
        this.logger?.error('site_pay_callback_settle_failed', {
          provider: providerName,
          orderNo: verified.orderNo,
          err: err instanceof Error ? err.message : String(err),
        })
        return failResp(500, 'INTERNAL_ERROR', '订单入账失败，请重试')
      }
    }

    return okResp()
  }

  async simulateMockPaid(orderNo: string): Promise<SitePayOrderDto> {
    if (!this.devMockEnabled) {
      throw new SitePayError(403, 'SITE_PAY_DEV_MOCK_DISABLED', '当前环境未启用本地模拟支付')
    }
    const existing = await this.repo.getOrderByNo(orderNo.trim())
    if (!existing) {
      throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
    }
    if (paymentChannelPolicy(existing.provider)?.mock !== true) {
      throw new SitePayError(403, 'SITE_PAY_NOT_MOCK_ORDER', '仅 dev_mock 订单允许模拟支付')
    }
    const now = this.nowFn()
    const { order, newlyPaid } = await this.repo.markOrderPaidAndFreezeTx({
      orderNo: existing.orderNo,
      provider: 'dev_mock',
      providerOrder: existing.providerOrder ?? `mock_paid_${existing.orderNo}`,
      expectedAmountCents: existing.amountCents,
      providerPaidAt: now,
      allowLateExpiredOrCanceledCompensation: false,
      callbackPayload: { mockPaidAt: now.toISOString() },
      now,
    })
    if (newlyPaid) {
      await this.evaluateAndRecordL1Risk(order, now)
    }
    return toOrderDto(order)
  }

  // ─── Sequence-Based Idempotent L1 Risk Engine (0 Token, #15) ──────────────

  private async evaluateAndRecordL1Risk(order: SitePayOrderRow, now: Date): Promise<void> {
    const targetSeq = order.l1EventSeq
    if (targetSeq <= order.l1CheckedSeq) return
    try {
      const metrics = await this.repo.getL1OrderRiskMetrics(
        order.siteId,
        {
          buyerUserId: order.buyerUserId,
          buyerSub: order.buyerSub,
          buyerIp: order.buyerIp,
        },
        now,
      )

      const triggers: string[] = []
      if (
        metrics.sameBuyerCount24h >= L1_SAME_BUYER_COUNT_THRESHOLD ||
        metrics.sameBuyerAmountCents24h >= L1_SAME_BUYER_AMOUNT_CENTS_THRESHOLD
      ) {
        triggers.push(
          `同一买家 24 小时内累计 ${metrics.sameBuyerCount24h} 笔（${(Number(metrics.sameBuyerAmountCents24h) / 100).toFixed(2)} 元）`,
        )
      }
      if (
        metrics.todayPaidCents >= L1_DAILY_SURGE_MIN_CENTS &&
        metrics.prev7dDailyAvgCents > 0n &&
        metrics.todayPaidCents > metrics.prev7dDailyAvgCents * 3n
      ) {
        triggers.push(
          `今日成交额暴涨超过前 7 日日均 3 倍（今日 ${(Number(metrics.todayPaidCents) / 100).toFixed(2)} 元）`,
        )
      }
      if (metrics.refundCount30d >= L1_REFUND_COUNT_30D_THRESHOLD) {
        triggers.push(`近 30 天退款/争议达 ${metrics.refundCount30d} 笔`)
      }

      const triggerSummary = triggers.length > 0 ? triggers.join('；') : undefined
      await this.repo.recordL1EvaluationTx({
        orderId: order.id,
        targetSeq,
        siteId: order.siteId,
        slug: order.slug,
        ownerUserId: order.ownerUserId,
        shouldAlert: triggers.length > 0,
        alertTitle: `站点 ${order.slug} 近期交易出现异常波动，建议人工核查`,
        alertSummary: triggerSummary
          ? `${triggerSummary}。系统仅作提醒，未自动冻结结算或暂停收款，建议查看近期订单后再由人工决定是否处置。`
          : undefined,
        alertEvidence: {
          orderNo: order.orderNo,
          eventSeq: targetSeq,
          sameBuyerCount24h: metrics.sameBuyerCount24h,
          sameBuyerAmountCents24h: metrics.sameBuyerAmountCents24h.toString(),
          todayPaidCents: metrics.todayPaidCents.toString(),
          prev7dDailyAvgCents: metrics.prev7dDailyAvgCents.toString(),
          refundCount30d: metrics.refundCount30d,
        },
        now,
      })
    } catch (err) {
      // Leave l1_checked_seq < l1_event_seq so sweeper retries idempotently (#15)
      this.logger?.warn('site_pay_l1_risk_eval_will_retry', {
        orderNo: order.orderNo,
        targetSeq,
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // ─── 4. Two-Stage Publish Fingerprint Hooks, Delete Guard & Sweeper ───────

  async onSiteBeforePublish(input: SitePayBeforePublishInput): Promise<void> {
    await this.repo.markBeforePublishTx({
      siteId: input.siteId,
      contentSha256: input.contentSha256,
      serverApiSha256: input.serverApiSha256,
      edgeRevision: input.edgeRevision,
      now: this.nowFn(),
    })
  }

  async onSitePublished(input: SitePayPublishHookInput): Promise<void> {
    const config = await this.repo.getConfigBySiteId(input.siteId)
    if (!config || config.retiring) return
    if (config.paymentStatus !== 'approved' && config.paymentStatus !== 're_review_required') {
      return
    }
    if (!config.approvedApplicationId) return

    const contentChanged = (config.approvedContentSha256 ?? '') !== (input.contentSha256 ?? '')
    const serverApiChanged = (config.approvedServerApiSha256 ?? '') !== (input.serverApiSha256 ?? '')
    if (!contentChanged && !serverApiChanged && config.paymentStatus === 'approved') {
      return
    }

    // #05: Transition committed revision from 'publishing' -> 'ready' before running diff review
    await this.repo.markPublishReadyForReReviewTx({
      siteId: input.siteId,
      edgeRevision: input.edgeRevision,
      now: this.nowFn(),
    })

    try {
      const livePreview = await this.safeFetchPreview(input.slug)
      const prevSummary = input.previousContentSummary ?? config.approvedContentSummary
      const prevScriptSha = input.previousScriptSha256 ?? config.approvedScriptSha256
      const aiRes = await this.aiReviewer.reviewPublishDiff({
        siteId: input.siteId,
        slug: input.slug,
        title: input.title,
        approvedPurpose: config.approvedPurpose,
        previousContentSha256: config.approvedContentSha256 ?? input.previousContentSha256,
        previousServerApiSha256: config.approvedServerApiSha256 ?? input.previousServerApiSha256,
        contentSha256: input.contentSha256,
        serverApiSha256: input.serverApiSha256,
        hasServerApi: input.hasServerApi,
        fileSummary: input.fileSummary,
        serverApiSnippet: input.serverApiSnippet,
        contentSummary: input.contentSummary,
        previousContentSummary: prevSummary,
        scriptSha256: input.scriptSha256,
        previousScriptSha256: prevScriptSha,
        liveSitePreview: livePreview,
      })

      const scriptChanged =
        Boolean((prevScriptSha ?? '').trim() || (input.scriptSha256 ?? '').trim()) &&
        (prevScriptSha ?? '').trim() !== (input.scriptSha256 ?? '').trim()

      // Advisory-only publish check: never auto-suspend or auto-downgrade checkout.
      // When AI finds no risk, silently sync baseline hashes; otherwise raise a concise advisory alert for human review.
      const autoRenew =
        aiRes.riskLevel === 'green' && aiRes.recommendation === 'approve'

      const alertTitle =
        aiRes.riskLevel === 'red'
          ? `站点 ${input.slug} 发版变更存在高风险信号，建议人工核查`
          : aiRes.riskLevel === 'unavailable'
            ? `站点 ${input.slug} 发版巡检暂未完成，建议人工抽查`
            : serverApiChanged
              ? `站点 ${input.slug} 更新了服务端接口，建议人工看一眼`
              : `站点 ${input.slug} 发版内容有较大变动，建议人工看一眼`

      const alertSummary =
        aiRes.plainSummary.includes('未') || aiRes.plainSummary.includes('不受影响')
          ? aiRes.plainSummary
          : `${aiRes.plainSummary}（仅作提醒，站点照常收款，是否需要处理请由管理员人工判断。）`

      await this.repo.applyPublishDiffDecisionTx({
        siteId: input.siteId,
        slug: input.slug,
        ownerUserId: input.ownerUserId,
        approvedPurpose: config.approvedPurpose,
        contentSha256: input.contentSha256,
        serverApiSha256: input.serverApiSha256,
        contentSummary: input.contentSummary ?? null,
        scriptSha256: input.scriptSha256 ?? null,
        edgeRevision: input.edgeRevision,
        autoRenew,
        aiModel: aiRes.model,
        aiRiskLevel: aiRes.riskLevel,
        aiRecommendation: aiRes.recommendation,
        aiSummary: aiRes.plainSummary,
        aiFindings: aiRes.findings,
        alertTitle,
        alertSummary,
        alertEvidence: {
          aiRiskLevel: aiRes.riskLevel,
          contentChanged,
          serverApiChanged,
          scriptChanged,
          findings: aiRes.findings,
          previousContentSha256: config.approvedContentSha256,
          contentSha256: input.contentSha256,
          previousServerApiSha256: config.approvedServerApiSha256,
          serverApiSha256: input.serverApiSha256,
          previousScriptSha256: prevScriptSha,
          scriptSha256: input.scriptSha256 ?? null,
        },
        now: this.nowFn(),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await this.repo.recordReReviewFailure(input.siteId, msg, this.nowFn())
      throw err
    }
  }

  async assertSiteCanDelete(siteId: string): Promise<void> {
    await this.repo.assertSiteCanDeleteTx(siteId.trim(), this.nowFn())
  }

  private async runSingleSitePatrol(
    site: SiteLookupRow,
    config: SitePayConfigRow,
    adminAudit?: { adminId: number; ip?: string | null; userAgent?: string | null },
  ): Promise<SitePayPatrolAlertRow | { clean: true; summary: string }> {
    const now = this.nowFn()
    const [metrics, livePreview] = await Promise.all([
      this.repo.getSite30dMetrics(site.siteId, now),
      this.safeFetchPreview(site.slug),
    ])

    const aiRes = await this.aiReviewer.reviewPatrol({
      siteId: site.siteId,
      slug: site.slug,
      title: site.title,
      approvedPurpose: config.approvedPurpose,
      approvedContentSha256: config.approvedContentSha256,
      approvedServerApiSha256: config.approvedServerApiSha256,
      currentContentSha256: site.contentSha256,
      currentServerApiSha256: site.serverApiSha256,
      liveSitePreview: livePreview,
      metrics30d: {
        paidOrderCount: metrics.paidOrderCount,
        paidGrossCents: metrics.paidGrossCents.toString(),
        uniqueBuyerCount: metrics.uniqueBuyerCount,
        refundOrderCount: metrics.refundOrderCount,
        openAlertCount: metrics.openAlertCount,
      },
    })

    const alert = await this.repo.recordPatrolOutcomeTx({
      siteId: site.siteId,
      slug: site.slug,
      ownerUserId: site.ownerUserId,
      riskLevel: aiRes.riskLevel,
      shouldAlert: aiRes.shouldAlert,
      severity: aiRes.severity,
      // Advisory-only patrol: never auto-freeze settlement; admin decides manually.
      shouldFreezeSettlement: false,
      title: aiRes.title,
      plainSummary: aiRes.plainSummary,
      evidence: {
        riskLevel: aiRes.riskLevel,
        findings: aiRes.findings,
        metrics30d: {
          paidOrderCount: metrics.paidOrderCount,
          paidGrossCents: metrics.paidGrossCents.toString(),
          uniqueBuyerCount: metrics.uniqueBuyerCount,
          refundOrderCount: metrics.refundOrderCount,
        },
      },
      adminId: adminAudit?.adminId ?? null,
      ip: adminAudit?.ip ?? null,
      userAgent: adminAudit?.userAgent ?? null,
      now,
    })

    if (!alert) {
      return { clean: true, summary: aiRes.plainSummary }
    }
    return alert
  }

  async runSweeperTick(): Promise<SitePaySweeperTickResult> {
    const now = this.nowFn()

    // 0. Transition stale paying payout claims into reconciling (#04)
    try {
      await this.repo.markExpiredPayingClaimsReconciling(now)
    } catch (err) {
      this.logger?.warn('site_pay_reconcile_stale_claims_failed', {
        err: err instanceof Error ? err.message : String(err),
      })
    }

    // 1. Query/close & expire pending orders (#02 & #11)
    let expiredOrders = 0
    const expiredCandidates = await this.repo.findExpiredPendingOrders(now, MAX_EXPIRE_PER_TICK)
    for (let i = 0; i < MAX_EXPIRE_PER_TICK; i++) {
      const ord = expiredCandidates[i]
      if (!ord) break
      try {
        const prov = this.providersMap[ord.provider]
        let confirmedClosed = false

        if (prov?.queryOrder) {
          const q = await prov.queryOrder(ord.orderNo)
          if (q.status === 'paid') {
            const providerOrderTrimmed =
              typeof q.providerOrder === 'string' && q.providerOrder.trim().length > 0
                ? q.providerOrder.trim()
                : null
            const rawObj = q.raw && typeof q.raw === 'object' ? q.raw : {}
            const rawOutTradeNo =
              typeof rawObj.out_trade_no === 'string' ? rawObj.out_trade_no.trim() : null
            const rawMchId = typeof rawObj.mchid === 'string' ? rawObj.mchid.trim() : null
            const rawAppId = typeof rawObj.appid === 'string' ? rawObj.appid.trim() : null
            const rawAmount =
              rawObj.amount && typeof rawObj.amount === 'object'
                ? (rawObj.amount as Record<string, unknown>)
                : null
            const rawCurrency = rawAmount?.currency
            const wechatPubCfg =
              'publicConfig' in prov &&
              prov.publicConfig &&
              typeof prov.publicConfig === 'object'
                ? (prov.publicConfig as { mchId?: string; appId?: string })
                : null

            let receiptBindingOk =
              q.amountCents === ord.amountCents && providerOrderTrimmed !== null
            let bindingFailureReason: string | null = null
            if (!receiptBindingOk) {
              bindingFailureReason = 'amount_or_provider_order_invalid'
            } else if (paymentChannelPolicy(ord.provider)?.wechatReceipt === true) {
              if (q.signatureVerified !== true) {
                receiptBindingOk = false
                bindingFailureReason = 'signature_not_verified'
              } else if (rawOutTradeNo !== ord.orderNo) {
                receiptBindingOk = false
                bindingFailureReason = `out_trade_no_mismatch:${rawOutTradeNo ?? '<missing>'}`
              } else if (rawCurrency !== 'CNY') {
                receiptBindingOk = false
                bindingFailureReason = `currency_mismatch:${String(rawCurrency ?? '<missing>')}`
              } else if (wechatPubCfg) {
                if (rawMchId !== wechatPubCfg.mchId) {
                  receiptBindingOk = false
                  bindingFailureReason = `mchid_mismatch:${rawMchId ?? '<missing>'}`
                } else if (rawAppId !== wechatPubCfg.appId) {
                  receiptBindingOk = false
                  bindingFailureReason = `appid_mismatch:${rawAppId ?? '<missing>'}`
                }
              } else if (!rawMchId || !rawAppId) {
                receiptBindingOk = false
                bindingFailureReason = 'missing_mchid_or_appid'
              }
            }

            if (receiptBindingOk && providerOrderTrimmed && q.amountCents !== null && q.amountCents !== undefined) {
              const settled = await this.repo.markOrderPaidAndFreezeTx({
                orderNo: ord.orderNo,
                provider: ord.provider,
                providerOrder: providerOrderTrimmed,
                expectedAmountCents: q.amountCents,
                providerPaidAt: q.paidAt ?? now,
                allowLateExpiredOrCanceledCompensation: true,
                callbackPayload: q.raw,
                now,
              })
              if (settled.newlyPaid) {
                await this.evaluateAndRecordL1Risk(settled.order, now)
              }
            } else {
              // #02 / P0-2: Paid on provider with receipt/amount/trade-id mismatch -> critical alert, DO NOT settle or release quota!
              await this.repo.createPatrolAlert({
                siteId: ord.siteId,
                slug: ord.slug,
                ownerUserId: ord.ownerUserId,
                source: 'l1_realtime',
                severity: 'critical',
                title: `超期查单交易要素/金额异常（订单 ${ord.orderNo}）`,
                plainSummary: `订单 ${ord.orderNo} 在渠道已支付但交易要素或金额校验失败（${bindingFailureReason ?? 'unknown'}；预期 ${ord.amountCents.toString()} 分，渠道返回 ${q.amountCents?.toString() ?? '未知'} 分），已挂账待人工对账。`,
                evidence: {
                  orderNo: ord.orderNo,
                  reason: bindingFailureReason,
                  expectedAmountCents: ord.amountCents.toString(),
                  providerAmountCents: q.amountCents?.toString() ?? null,
                  providerOrder: providerOrderTrimmed,
                  rawOutTradeNo,
                  rawMchId,
                  rawAppId,
                },
                autoAction: 'amount_mismatch_held',
                now,
              })
            }
            continue
          }
          if ((q.status === 'closed' || q.status === 'not_found') && q.signatureVerified !== false) {
            confirmedClosed = true
          } else if (q.status === 'unknown' || q.signatureVerified === false) {
            // Provider state unknown or unverified: keep pending & daily quota exposure
            continue
          }
        }

        if (!confirmedClosed && prov?.closeOrder) {
          const closeRes = await prov.closeOrder(ord.orderNo)
          confirmedClosed = closeRes.closed === true
          if (!confirmedClosed) {
            // #02/#11: Close failed on a close-capable provider -> keep pending & quota exposure
            continue
          }
        }

        // For close-capable providers: releaseUsage = confirmedClosed (true).
        // For Hupijiao (no closeOrder API): mark expired locally, releaseUsage = false (keep daily quota exposure!).
        const expired = await this.repo.expirePendingOrderTx(ord.orderNo, confirmedClosed, now)
        if (expired) expiredOrders++
      } catch (err) {
        this.logger?.warn('site_pay_expire_order_failed', {
          orderNo: ord.orderNo,
          err: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // 2. Reconcile pending provider refunds with round-robin polling & unsent crash recovery (#01 P0)
    let reconciledRefunds = 0
    const pendingRefunds = await this.repo.findPendingProviderRefunds(MAX_REFUND_RECONCILE_PER_TICK)
    for (let i = 0; i < MAX_REFUND_RECONCILE_PER_TICK; i++) {
      const ref = pendingRefunds[i]
      if (!ref) break
      const prov = this.providersMap[ref.provider]
      if (!prov?.queryRefund) continue
      try {
        const q = await prov.queryRefund(ref.refundNo, {
          orderNo: ref.orderNo,
          amountCents: ref.amountCents,
        })
        if (q.status === 'not_found' && ref.dispatchState === 'unsent' && prov.createRefund) {
          // Crash happened after DB reserve & before provider request left the process -> idempotent resend!
          const ord = await this.repo.getOrderByNo(ref.orderNo)
          if (ord) {
            const resend = await prov.createRefund({
              orderNo: ord.orderNo,
              providerOrder: ord.providerOrder,
              refundNo: ref.refundNo,
              amountCents: ref.amountCents,
              totalOrderCents: ord.amountCents,
              reason: ref.reason,
            })
            if (resend.status === 'refunded') {
              await this.repo.finalizeOrderRefundTx({
                refundNo: ref.refundNo,
                outcome: 'refunded',
                providerRefundId: resend.providerRefundId ?? null,
                providerPayload: resend.raw,
                now,
              })
              reconciledRefunds++
            } else if (resend.status === 'failed' && resend.deterministicFailure === true) {
              await this.repo.finalizeOrderRefundTx({
                refundNo: ref.refundNo,
                outcome: 'failed',
                failureReason: resend.failureReason ?? 'provider_refund_deterministic_reject',
                providerPayload: resend.raw,
                now,
              })
              reconciledRefunds++
            } else {
              await this.repo.markRefundDispatched({
                refundNo: ref.refundNo,
                providerRefundId: resend.providerRefundId ?? null,
                failureReason: resend.failureReason ?? null,
                providerPayload: resend.raw,
                now,
              })
            }
          }
        } else if (q.status === 'refunded') {
          await this.repo.finalizeOrderRefundTx({
            refundNo: ref.refundNo,
            outcome: 'refunded',
            providerRefundId: q.providerRefundId ?? null,
            providerPayload: q.raw,
            now,
          })
          reconciledRefunds++
        } else if (q.status === 'failed' && q.deterministicFailure === true) {
          await this.repo.finalizeOrderRefundTx({
            refundNo: ref.refundNo,
            outcome: 'failed',
            failureReason: q.failureReason ?? 'provider_refund_closed',
            providerPayload: q.raw,
            now,
          })
          reconciledRefunds++
        } else {
          // Still pending / ABNORMAL / mismatch -> advance last_polled_at so queue rotates fairly
          await this.repo.touchRefundPolled(ref.refundNo, q.failureReason ?? null, now)
        }
      } catch (err) {
        await this.repo.touchRefundPolled(
          ref.refundNo,
          err instanceof Error ? err.message : 'poll_error',
          now,
        )
        this.logger?.warn('site_pay_reconcile_refund_failed', {
          refundNo: ref.refundNo,
          err: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // 3. Retry pending L1 evaluations by sequence (#15)
    let retriedL1Orders = 0
    const pendingL1 = await this.repo.findPendingL1Orders(MAX_L1_RETRY_PER_TICK)
    for (let i = 0; i < MAX_L1_RETRY_PER_TICK; i++) {
      const ord = pendingL1[i]
      if (!ord) break
      await this.evaluateAndRecordL1Risk(ord, now)
      retriedL1Orders++
    }

    // 4. Retry committed ('ready') publish re-review tasks (#05)
    let retriedReReviews = 0
    const pendingReReviews = await this.repo.listPendingReReviewSites(MAX_RE_REVIEW_RETRY_PER_TICK)
    for (let i = 0; i < MAX_RE_REVIEW_RETRY_PER_TICK; i++) {
      const item = pendingReReviews[i]
      if (!item) break
      try {
        await this.onSitePublished({
          siteId: item.site.siteId,
          slug: item.site.slug,
          ownerUserId: item.site.ownerUserId,
          title: item.site.title,
          previousContentSha256: item.config.approvedContentSha256,
          previousServerApiSha256: item.config.approvedServerApiSha256,
          contentSha256: item.site.contentSha256,
          serverApiSha256: item.site.serverApiSha256,
          edgeRevision: item.site.edgeRevision,
          hasServerApi: item.site.hasServerApi,
        })
        retriedReReviews++
      } catch (err) {
        this.logger?.warn('site_pay_retry_rereview_failed', {
          siteId: item.site.siteId,
          err: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // 5. Mature T+3 frozen orders with global lock ordering (#12)
    let maturedOrders = 0
    const dueOrders = await this.repo.findDueFrozenOrders(now, MAX_MATURE_PER_TICK)
    for (let i = 0; i < MAX_MATURE_PER_TICK; i++) {
      const ord = dueOrders[i]
      if (!ord) break
      try {
        const matured = await this.repo.matureSingleFrozenOrderTx(ord.id, now)
        if (matured) maturedOrders++
      } catch (err) {
        this.logger?.warn('site_pay_mature_order_failed', {
          orderNo: ord.orderNo,
          err: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // 6. L3 periodic patrol (7d active / 30d silent)
    let patrolledSites = 0
    const dueSites = await this.repo.listSitesDueForPatrol(
      now,
      L3_ACTIVE_PATROL_DAYS,
      L3_SILENT_PATROL_DAYS,
      MAX_PATROL_PER_TICK,
    )
    for (let i = 0; i < MAX_PATROL_PER_TICK; i++) {
      const item = dueSites[i]
      if (!item) break
      try {
        await this.runSingleSitePatrol(item.site, item.config)
        patrolledSites++
      } catch (err) {
        this.logger?.warn('site_pay_l3_patrol_failed', {
          siteId: item.site.siteId,
          err: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return {
      expiredOrders,
      maturedOrders,
      patrolledSites,
      reconciledRefunds,
      retriedL1Orders,
      retriedReReviews,
    }
  }

  // ─── 5. Admin Review, Refund Confirm, Payout Claim/Reconcile & Patrol ─────

  async adminListApplications(opts?: {
    status?: string
    limit?: number
    offset?: number
  }): Promise<{ items: SitePayApplicationDto[]; total: number }> {
    const { limit, offset } = clampPagination(opts)
    const res = await this.repo.listApplications({
      status: opts?.status?.trim() || null,
      limit,
      offset,
    })
    return {
      items: res.items.map(toApplicationDto),
      total: res.total,
    }
  }

  async adminTriggerApplicationAiReview(
    adminId: number,
    applicationId: string,
    auditCtx?: AdminAuditCtx,
  ): Promise<SitePayApplicationDto> {
    const bumped = await this.repo.bumpApplicationForReReviewTx({
      adminId,
      applicationId: applicationId.trim(),
      ip: auditCtx?.ip ?? null,
      userAgent: auditCtx?.userAgent ?? null,
      now: this.nowFn(),
    })
    const site = await this.repo.getSiteById(bumped.siteId)
    if (!site) {
      throw new SitePayError(404, 'SITE_NOT_FOUND', '对应站点不存在')
    }
    const updated = await this.runApplicationAiReview(bumped, site)
    return toApplicationDto(updated)
  }

  async adminDecideApplication(
    adminId: number,
    applicationId: string,
    input: {
      decision: 'approve' | 'reject'
      note?: string
      singleLimitCents?: bigint
      dailyLimitCents?: bigint
      ip?: string | null
      userAgent?: string | null
    },
  ): Promise<SitePayApplicationDto> {
    if (input.decision !== 'approve' && input.decision !== 'reject') {
      throw new SitePayError(400, 'SITE_PAY_INVALID_DECISION', '审批决策仅支持 approve 或 reject')
    }
    const singleLimit = input.singleLimitCents ?? SITE_PAY_DEFAULT_SINGLE_LIMIT_CENTS
    const dailyLimit = input.dailyLimitCents ?? SITE_PAY_DEFAULT_DAILY_LIMIT_CENTS
    if (
      singleLimit <= 0n ||
      dailyLimit <= 0n ||
      singleLimit > SITE_PAY_MAX_SINGLE_ORDER_CENTS ||
      dailyLimit > SITE_PAY_MAX_DAILY_LIMIT_CENTS ||
      singleLimit > dailyLimit
    ) {
      throw new SitePayError(
        400,
        'SITE_PAY_INVALID_LIMITS',
        `单笔限额须在 1–${SITE_PAY_MAX_SINGLE_ORDER_CENTS.toString()} 分且不超过单日限额`,
      )
    }
    const { application } = await this.repo.decideApplicationTx({
      adminId,
      applicationId: applicationId.trim(),
      decision: input.decision,
      note: input.note?.trim().slice(0, 500) || null,
      singleLimitCents: singleLimit,
      dailyLimitCents: dailyLimit,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      now: this.nowFn(),
    })
    return toApplicationDto(application)
  }

  async adminUpdateSitePayStatus(
    adminId: number,
    siteId: string,
    input: {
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
    },
  ): Promise<SitePayConfigDto> {
    const note = (input.note ?? '').trim()
    if (!note) {
      throw new SitePayError(400, 'SITE_PAY_NOTE_REQUIRED', '管理操作必须填写操作说明')
    }
    if (
      input.singleLimitCents !== undefined &&
      (input.singleLimitCents <= 0n || input.singleLimitCents > SITE_PAY_MAX_SINGLE_ORDER_CENTS)
    ) {
      throw new SitePayError(
        400,
        'SITE_PAY_INVALID_LIMITS',
        `单笔限额须在 1–${SITE_PAY_MAX_SINGLE_ORDER_CENTS.toString()} 分之间`,
      )
    }
    if (
      input.dailyLimitCents !== undefined &&
      (input.dailyLimitCents <= 0n || input.dailyLimitCents > SITE_PAY_MAX_DAILY_LIMIT_CENTS)
    ) {
      throw new SitePayError(
        400,
        'SITE_PAY_INVALID_LIMITS',
        `单日限额须在 1–${SITE_PAY_MAX_DAILY_LIMIT_CENTS.toString()} 分之间`,
      )
    }
    if (
      input.singleLimitCents !== undefined &&
      input.dailyLimitCents !== undefined &&
      input.singleLimitCents > input.dailyLimitCents
    ) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_LIMITS', '单笔限额不能大于单日限额')
    }

    const updated = await this.repo.updateSitePayStatusTx({
      adminId,
      siteId: siteId.trim(),
      action: input.action,
      note: note.slice(0, 500),
      singleLimitCents: input.singleLimitCents,
      dailyLimitCents: input.dailyLimitCents,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      now: this.nowFn(),
    })
    return toConfigDto(updated)
  }

  async adminListRefunds(opts?: {
    status?: string
    limit?: number
    offset?: number
  }): Promise<{ items: SitePayRefundDto[]; total: number }> {
    const { limit, offset } = clampPagination(opts)
    const res = await this.repo.listRefunds({
      status: opts?.status?.trim() || null,
      limit,
      offset,
    })
    return {
      items: res.items.map(toRefundDto),
      total: res.total,
    }
  }

  /**
   * #01 P0: Regular manual refund confirm/fail is strictly restricted to manual providers (`hupijiao`).
   * Auto providers (`wechat_v3` / `dev_mock`) require explicit `forceReconcile: true` + non-empty
   * independent `reconciliationEvidence` so in-flight provider refunds are never casually released!
   */
  async adminConfirmManualRefund(
    adminId: number,
    refundNo: string,
    input: {
      decision: 'confirm' | 'fail'
      manualReceiptNo?: string
      note: string
      forceReconcile?: boolean
      reconciliationEvidence?: string | null
      ip?: string | null
      userAgent?: string | null
    },
  ): Promise<{ order: SitePayOrderDto; refund: SitePayRefundDto }> {
    const note = (input.note ?? '').trim()
    if (!note) {
      throw new SitePayError(400, 'SITE_PAY_NOTE_REQUIRED', '退款核销操作必须填写处理说明')
    }
    if (input.decision !== 'confirm' && input.decision !== 'fail') {
      throw new SitePayError(400, 'SITE_PAY_INVALID_DECISION', '退款确认仅支持 confirm 或 fail')
    }
    const existing = await this.repo.getRefundByNo(refundNo.trim())
    if (!existing) {
      throw new SitePayError(404, 'SITE_PAY_REFUND_NOT_FOUND', '退款单不存在')
    }
    const evidence = (input.reconciliationEvidence ?? '').trim()
    if (paymentChannelPolicy(existing.provider)?.manualSiteRefund !== true) {
      if (!input.forceReconcile || evidence.length < 10) {
        throw new SitePayError(
          409,
          'SITE_PAY_MANUAL_REFUND_NOT_ALLOWED_FOR_AUTO_PROVIDER',
          `渠道 ${existing.provider} 为自动退款通道，禁止常规人工核销或释放预扣；如确需独立对账纠错请提供 forceReconcile=true 与不少于 10 字的独立对账证据`,
        )
      }
    }

    const receipt = input.manualReceiptNo?.trim() || ''
    if (input.decision === 'confirm' && !receipt) {
      throw new SitePayError(
        400,
        'SITE_PAY_RECEIPT_REQUIRED',
        '确认外部退款完成必须填写唯一外部退款凭证号',
      )
    }

    const res = await this.repo.finalizeOrderRefundTx({
      refundNo: existing.refundNo,
      outcome: input.decision === 'confirm' ? 'refunded' : 'failed',
      manualReceiptNo: input.decision === 'confirm' ? receipt.slice(0, 128) : null,
      failureReason: input.decision === 'fail' ? note.slice(0, 500) : null,
      adminId,
      adminNote: note.slice(0, 500),
      forceReconcile: Boolean(input.forceReconcile),
      reconciliationEvidence: evidence ? evidence.slice(0, 500) : null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      now: this.nowFn(),
    })
    return { order: toOrderDto(res.order), refund: toRefundDto(res.refund) }
  }

  async adminListPayouts(opts?: {
    status?: string
    limit?: number
    offset?: number
  }): Promise<{ items: CreatorPayoutRequestDto[]; total: number }> {
    const { limit, offset } = clampPagination(opts)
    const res = await this.repo.listPayouts({
      status: opts?.status?.trim() || null,
      limit,
      offset,
    })
    return {
      items: res.items.map(toPayoutDto),
      total: res.total,
    }
  }

  async adminTriggerPayoutAiReview(
    adminId: number,
    payoutId: string,
    auditCtx?: AdminAuditCtx,
  ): Promise<CreatorPayoutRequestDto> {
    const bumped = await this.repo.bumpPayoutForReReviewTx({
      adminId,
      payoutId: payoutId.trim(),
      ip: auditCtx?.ip ?? null,
      userAgent: auditCtx?.userAgent ?? null,
      now: this.nowFn(),
    })
    const account = await this.repo.getOrCreateCreatorAccount(bumped.userId)
    const updated = await this.runPayoutAiReviewInternal(bumped, account.lastVerifiedPayeeName)
    return toPayoutDto(updated)
  }

  async adminClaimPayout(
    adminId: number,
    payoutId: string,
    input?: AdminAuditCtx,
  ): Promise<CreatorPayoutRequestDto> {
    const claimed = await this.repo.claimPayoutTx({
      adminId,
      payoutId: payoutId.trim(),
      ip: input?.ip ?? null,
      userAgent: input?.userAgent ?? null,
      now: this.nowFn(),
    })
    return toPayoutDto(claimed)
  }

  /**
   * #04: Explicit reconciliation flow for expired offline payout claims (`reconciling` / stale `paying`).
   */
  async adminReconcileStalePayout(
    adminId: number,
    payoutId: string,
    input: {
      action: 'confirm_paid' | 'confirm_unpaid_reopen'
      payoutReference?: string
      reconciliationNote: string
      ip?: string | null
      userAgent?: string | null
    },
  ): Promise<CreatorPayoutRequestDto> {
    if (input.action !== 'confirm_paid' && input.action !== 'confirm_unpaid_reopen') {
      throw new SitePayError(
        400,
        'SITE_PAY_INVALID_DECISION',
        '对账操作仅支持 confirm_paid 或 confirm_unpaid_reopen',
      )
    }
    const note = (input.reconciliationNote ?? '').trim()
    if (note.length < 10) {
      throw new SitePayError(
        400,
        'SITE_PAY_RECONCILE_NOTE_TOO_SHORT',
        '对账说明必须详述银行/渠道流水核对结果（至少 10 个字符）',
      )
    }
    const { payout } = await this.repo.reconcileStalePayoutTx({
      adminId,
      payoutId: payoutId.trim(),
      action: input.action,
      payoutReference: input.payoutReference?.trim().slice(0, 128) || null,
      reconciliationNote: note.slice(0, 500),
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      now: this.nowFn(),
    })
    return toPayoutDto(payout)
  }

  async adminDecidePayout(
    adminId: number,
    payoutId: string,
    input: {
      decision: 'approve' | 'reject' | 'freeze'
      note?: string
      payoutReference?: string
      ip?: string | null
      userAgent?: string | null
    },
  ): Promise<CreatorPayoutRequestDto> {
    if (
      input.decision !== 'approve' &&
      input.decision !== 'reject' &&
      input.decision !== 'freeze'
    ) {
      throw new SitePayError(400, 'SITE_PAY_INVALID_DECISION', '提现决策仅支持 approve / reject / freeze')
    }
    const { payout } = await this.repo.decidePayoutTx({
      adminId,
      payoutId: payoutId.trim(),
      decision: input.decision,
      note: input.note?.trim().slice(0, 500) || null,
      payoutReference: input.payoutReference?.trim().slice(0, 128) || null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      now: this.nowFn(),
    })
    return toPayoutDto(payout)
  }

  async adminListPatrolAlerts(opts?: {
    status?: string
    severity?: string
    limit?: number
    offset?: number
  }): Promise<{ items: SitePayPatrolAlertDto[]; total: number }> {
    const { limit, offset } = clampPagination(opts)
    const res = await this.repo.listPatrolAlerts({
      status: opts?.status?.trim() || null,
      severity: opts?.severity?.trim() || null,
      limit,
      offset,
    })
    return {
      items: res.items.map(toAlertDto),
      total: res.total,
    }
  }

  async adminResolvePatrolAlert(
    adminId: number,
    alertId: string,
    input: {
      action: 'resolve' | 'dismiss' | 'trip_breaker' | 'unfreeze'
      note: string
      ip?: string | null
      userAgent?: string | null
    },
  ): Promise<SitePayPatrolAlertDto> {
    const note = (input.note ?? '').trim()
    if (!note) {
      throw new SitePayError(400, 'SITE_PAY_NOTE_REQUIRED', '处理告警必须填写说明')
    }
    const updated = await this.repo.resolvePatrolAlertTx({
      adminId,
      alertId: alertId.trim(),
      action: input.action,
      note: note.slice(0, 500),
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      now: this.nowFn(),
    })
    return toAlertDto(updated)
  }

  async adminRunSitePatrol(
    adminId: number,
    siteId: string,
    auditCtx?: AdminAuditCtx,
  ): Promise<SitePayPatrolAlertDto | { clean: true; summary: string }> {
    const site = await this.repo.getSiteById(siteId.trim())
    if (!site) {
      throw new SitePayError(404, 'SITE_NOT_FOUND', '站点不存在')
    }
    const config = await this.repo.getConfigBySiteId(site.siteId)
    if (!config) {
      throw new SitePayError(404, 'SITE_PAY_CONFIG_NOT_FOUND', '该站点尚未配置支付接入')
    }
    const res = await this.runSingleSitePatrol(site, config, {
      adminId,
      ip: auditCtx?.ip ?? null,
      userAgent: auditCtx?.userAgent ?? null,
    })
    if ('clean' in res) return res
    return toAlertDto(res)
  }
}

export function createSitePayService(deps: SitePayServiceDeps): SitePayService {
  return new SitePayService(deps)
}
