/**
 * OCV5-1172 — Site Payment Plan B Core Unit Tests (node:test).
 *
 * Regression coverage for all core, T2 audit & T2 final-review invariants (#01–#23):
 * - #01 Real refund state machine: WeChat 5xx/ABNORMAL/mismatch stays `refund_pending`,
 *       `unsent` crash-recovery resend on `not_found`, round-robin `last_polled_at`,
 *       manual confirm blocked on auto channels unless `forceReconcile + reconciliationEvidence`
 * - #02/#11/#14 Non-deterministic checkout error preserves `pending`+quota; deterministic 4xx rolls back;
 *       `closeOrder.closed=false` preserves quota; late verified callback compensates both `expired` & `canceled`;
 *       Hupijiao `prepayRef` vs immutable callback `providerOrder`
 * - #03 `review_version` CAS, wipe stale `ai_*` on re-review, block deciding `ai_reviewing`
 * - #04 Exclusive payout claim (`paying`), stale claim -> `reconciling`, `adminReconcileStalePayout`
 * - #05/#06 Pre-publish `'publishing'`/`'ready'` CAS, checkout Edge revision/hash enforcement,
 *       4-way substantive evidence gate (`previousContentSummary` + `contentSummary` + `liveSitePreview` + unchanged `scriptSha256`)
 * - #08/#09/#10 Immutable `site_id`, `expectedSiteId` on runtime/visitor/owner-refund, stripped `buyerUserId`
 * - #12 Global lock order & frozen-order hold under `settlement_frozen`
 * - #13 Idempotent `transferEarningsToCredits` (`site_earnings_transfers`)
 * - #15 Sequence-based durable L1 (`l1_event_seq` / `l1_checked_seq`), atomic L3 & tx-audited manual triggers
 * - #16/#17 4-step zero-lock migration chain (`141000`–`141003`) & lock-safe rollbacks
 * - #18 `assertSiteCanDelete` pre-delete `retiring=TRUE` guard
 * - #19 Strict same-origin normalized absolute `returnUrl`
 * - #20 `dev_mock` strict `development|test` allowlist
 * - #21 Pure BigInt `formatCentsToYuanDecimal`
 * - #22 Unified 15-item `LEDGER_REASONS` matching `141001` SQL CHECK exactly
 * - #23 WeChat Pay V3 response signature & mandatory `wechatpay-serial` verification
 */

import assert from 'node:assert/strict'
import {
  createCipheriv,
  createSign,
  generateKeyPairSync,
  randomUUID,
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { PoolClient } from 'pg'
import { ADMIN_AUDIT_ACTIONS } from '../../admin/auditActions.js'
import { creditWalletFromSiteEarningsTx, LEDGER_REASONS } from '../../billing/ledger.js'
import { signHupijiao } from '../../payment/hupijiao/sign.js'
import { createSitePayAiReviewer } from '../aiReviewer.js'
import {
  buildWeChatPayV3Authorization,
  DevMockSiteProvider,
  HupijiaoSiteProvider,
  parseYuanDecimalToCents,
  resolveSitePaymentProvidersFromConfig,
  verifyWeChatPayV3Signature,
  WeChatPayV3Provider,
  type SitePaymentProvider,
} from '../providers.js'
import type {
  CreatorAccountRow,
  CreatorEarningLedgerRow,
  CreatorPayoutRequestRow,
  SiteLookupRow,
  SitePayApplicationRow,
  SitePayConfigRow,
  SitePayOrderRow,
  SitePayPatrolAlertRow,
  SitePayRefundRow,
  SitePayRepo,
} from '../repo.js'
import {
  createSitePayService,
  normalizeSiteReturnUrl,
} from '../service.js'
import { startSitePaySweeper } from '../sweeper.js'
import {
  calculateWithdrawalFeeCents,
  formatCentsToYuanDecimal,
  SITE_PAY_PAYOUT_CLAIM_TTL_MS,
  SITE_PAY_T3_FREEZE_HOURS,
  SitePayError,
} from '../types.js'

// ─── Faithful In-Memory Repo for Deterministic Core Tests ────────────────────

interface MockAdminAuditRecord {
  adminId: number
  action: string
  target: string
  after: Record<string, unknown>
}

function toUtcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

class InMemorySitePayRepo implements SitePayRepo {
  sites = new Map<string, SiteLookupRow>()
  collaborators = new Set<string>()
  configs = new Map<string, SitePayConfigRow>()
  applications = new Map<string, SitePayApplicationRow>()
  dailyUsage = new Map<string, bigint>() // `${siteId}:${bizDay}`
  orders = new Map<string, SitePayOrderRow>()
  refunds = new Map<string, SitePayRefundRow>() // keyed by refundNo
  transfers = new Map<string, { id: string; amountCents: bigint; walletBalanceAfter: bigint }>() // `${userId}:${key}`
  accounts = new Map<number, CreatorAccountRow>()
  ledger: CreatorEarningLedgerRow[] = []
  payouts = new Map<string, CreatorPayoutRequestRow>()
  alerts = new Map<string, SitePayPatrolAlertRow>()
  walletCredits = new Map<number, bigint>()
  creditLedgerEntries: Array<{ userId: number; delta: bigint; reason: string; bucket: string; refId: string }> = []
  adminAudits: MockAdminAuditRecord[] = []
  private orderSeq = 1n
  private ledgerSeq = 1n

  seedSite(site: SiteLookupRow): void {
    this.sites.set(site.siteId, site)
  }

  addCollaborator(siteId: string, userId: number): void {
    this.collaborators.add(`${siteId}:${userId}`)
  }

  private getOrInitAccount(userId: number, now: Date): CreatorAccountRow {
    let acc = this.accounts.get(userId)
    if (!acc) {
      acc = {
        userId,
        frozenCents: 0n,
        availableCents: 0n,
        withdrawingCents: 0n,
        riskFrozenCents: 0n,
        withdrawnCents: 0n,
        transferredToCreditsCents: 0n,
        lastVerifiedPayeeName: null,
        lastVerifiedPayeeAccount: null,
        createdAt: now,
        updatedAt: now,
      }
      this.accounts.set(userId, acc)
    }
    return acc
  }

  private pushLedger(entry: Omit<CreatorEarningLedgerRow, 'id' | 'createdAt'>, now: Date): void {
    this.ledger.push({
      ...entry,
      id: this.ledgerSeq++,
      createdAt: now,
    })
  }

  async getSiteBySlug(slug: string): Promise<SiteLookupRow | null> {
    for (const s of this.sites.values()) {
      if (s.slug === slug) return s
    }
    return null
  }

  async getSiteById(siteId: string): Promise<SiteLookupRow | null> {
    return this.sites.get(siteId) ?? null
  }

  async isSiteCollaborator(siteId: string, userId: number): Promise<boolean> {
    return this.collaborators.has(`${siteId}:${userId}`)
  }

  async listSitesByOwner(ownerUserId: number) {
    return Array.from(this.sites.values())
      .filter((s) => s.ownerUserId === ownerUserId)
      .map((site) => ({ site, config: this.configs.get(site.siteId) ?? null }))
  }

  async getConfigBySiteId(siteId: string): Promise<SitePayConfigRow | null> {
    return this.configs.get(siteId) ?? null
  }

  async ensureConfig(input: { siteId: string; slug: string; ownerUserId: number }): Promise<SitePayConfigRow> {
    const existing = this.configs.get(input.siteId)
    if (existing) return existing
    const now = new Date()
    const created: SitePayConfigRow = {
      siteId: input.siteId,
      slug: input.slug,
      ownerUserId: input.ownerUserId,
      paymentStatus: 'none',
      settlementFrozen: false,
      frozenReason: null,
      singleLimitCents: 20_000n,
      dailyLimitCents: 200_000n,
      approvedApplicationId: null,
      approvedContentSha256: null,
      approvedServerApiSha256: null,
      approvedContentSummary: null,
      approvedScriptSha256: null,
      approvedPurpose: null,
      approvedAt: null,
      lastPatrolAt: null,
      lastPatrolStatus: null,
      pendingReReviewRevision: null,
      pendingReReviewState: null,
      reReviewAttempts: 0,
      reReviewLastError: null,
      retiring: false,
      createdAt: now,
      updatedAt: now,
    }
    this.configs.set(input.siteId, created)
    return created
  }

  async markBeforePublishTx(input: {
    siteId: string
    contentSha256: string
    serverApiSha256: string
    edgeRevision: number
    now: Date
  }): Promise<boolean> {
    const cfg = this.configs.get(input.siteId)
    if (!cfg || (cfg.paymentStatus !== 'approved' && cfg.paymentStatus !== 're_review_required')) {
      return false
    }
    if (
      (cfg.approvedContentSha256 ?? '') === input.contentSha256 &&
      (cfg.approvedServerApiSha256 ?? '') === input.serverApiSha256
    ) {
      return false
    }
    // Advisory-only publish tracking: never auto-downgrade paymentStatus
    cfg.pendingReReviewRevision = input.edgeRevision
    cfg.pendingReReviewState = 'publishing'
    cfg.reReviewAttempts = 0
    cfg.reReviewLastError = null
    cfg.updatedAt = input.now
    return true
  }

  async markPublishReadyForReReviewTx(input: {
    siteId: string
    edgeRevision: number
    now: Date
  }): Promise<void> {
    const cfg = this.configs.get(input.siteId)
    if (!cfg) return
    if (
      cfg.pendingReReviewRevision === null ||
      cfg.pendingReReviewRevision <= input.edgeRevision
    ) {
      cfg.pendingReReviewRevision = input.edgeRevision
      cfg.pendingReReviewState = 'ready'
      cfg.updatedAt = input.now
    }
  }

  async recordReReviewFailure(siteId: string, errorMessage: string, now: Date): Promise<void> {
    const cfg = this.configs.get(siteId)
    if (cfg) {
      cfg.reReviewAttempts++
      cfg.reReviewLastError = errorMessage
      cfg.updatedAt = now
    }
  }

  async listPendingReReviewSites(limit: number) {
    const out: Array<{ site: SiteLookupRow; config: SitePayConfigRow }> = []
    for (const cfg of this.configs.values()) {
      if (
        cfg.pendingReReviewRevision !== null &&
        cfg.pendingReReviewState === 'ready' &&
        !cfg.retiring &&
        cfg.reReviewAttempts < 5
      ) {
        const site = this.sites.get(cfg.siteId)
        if (site) out.push({ site, config: cfg })
        if (out.length >= limit) break
      }
    }
    return out
  }

  async listSitesDueForPatrol(now: Date, activeDays: number, silentDays: number, limit: number) {
    const activeCut = now.getTime() - activeDays * 86_400_000
    const silentCut = now.getTime() - silentDays * 86_400_000
    const recent30d = now.getTime() - 30 * 86_400_000
    const out: Array<{ site: SiteLookupRow; config: SitePayConfigRow }> = []
    for (const cfg of this.configs.values()) {
      if (cfg.paymentStatus !== 'approved' || cfg.retiring) continue
      const site = this.sites.get(cfg.siteId)
      if (!site) continue
      const isActive = Array.from(this.orders.values()).some(
        (o) => o.siteId === cfg.siteId && o.status === 'paid' && o.paidAt && o.paidAt.getTime() >= recent30d,
      )
      const due =
        cfg.lastPatrolAt === null ||
        (isActive ? cfg.lastPatrolAt.getTime() <= activeCut : cfg.lastPatrolAt.getTime() <= silentCut)
      if (due) out.push({ site, config: cfg })
      if (out.length >= limit) break
    }
    return out
  }

  async assertSiteCanDeleteTx(siteId: string, now: Date): Promise<void> {
    const hasOrders = Array.from(this.orders.values()).some((o) => o.siteId === siteId)
    const hasRefunds = Array.from(this.refunds.values()).some((r) => r.siteId === siteId)
    const hasUsage = Array.from(this.dailyUsage.keys()).some((k) => k.startsWith(`${siteId}:`))
    if (hasOrders || hasRefunds || hasUsage) {
      throw new SitePayError(409, 'SITE_PAY_DELETE_BLOCKED_HAS_ORDERS', '存在历史支付记录，禁止删除站点')
    }
    const site = this.sites.get(siteId)
    const cfg =
      this.configs.get(siteId) ??
      (site
        ? await this.ensureConfig({ siteId: site.siteId, slug: site.slug, ownerUserId: site.ownerUserId })
        : null)
    if (cfg) {
      cfg.paymentStatus = 'revoked'
      cfg.retiring = true
      cfg.updatedAt = now
    }
  }

  async getLatestApplicationBySiteId(siteId: string): Promise<SitePayApplicationRow | null> {
    const list = Array.from(this.applications.values())
      .filter((a) => a.siteId === siteId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    return list[0] ?? null
  }

  async getApplicationById(id: string): Promise<SitePayApplicationRow | null> {
    return this.applications.get(id) ?? null
  }

  async createApplicationAndSetPending(input: Parameters<SitePayRepo['createApplicationAndSetPending']>[0]): Promise<SitePayApplicationRow> {
    const cfg = await this.ensureConfig({
      siteId: input.siteId,
      slug: input.slug,
      ownerUserId: input.ownerUserId,
    })
    if (cfg.retiring) {
      throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '站点正在下线删除中，禁止提交支付申请')
    }
    cfg.paymentStatus = 'pending_review'
    cfg.updatedAt = input.now
    const row: SitePayApplicationRow = {
      id: randomUUID(),
      siteId: input.siteId,
      slug: input.slug,
      ownerUserId: input.ownerUserId,
      triggerKind: input.triggerKind,
      businessSummary: input.businessSummary,
      pricingDesc: input.pricingDesc,
      refundPolicy: input.refundPolicy,
      contactInfo: input.contactInfo,
      contentSha256: input.contentSha256,
      serverApiSha256: input.serverApiSha256,
      edgeRevision: input.edgeRevision,
      reviewVersion: 1,
      status: 'ai_reviewing',
      aiModel: null,
      aiRiskLevel: null,
      aiRecommendation: null,
      aiSummary: null,
      aiFindings: [],
      aiSuggestedSingleLimitCents: null,
      aiSuggestedDailyLimitCents: null,
      aiReviewedAt: null,
      adminUserId: null,
      adminDecision: null,
      adminNote: null,
      decidedAt: null,
      createdAt: input.now,
      updatedAt: input.now,
    }
    this.applications.set(row.id, row)
    return row
  }

  async bumpApplicationForReReviewTx(input: {
    adminId: number
    applicationId: string
    ip?: string | null
    userAgent?: string | null
    now: Date
  }): Promise<SitePayApplicationRow> {
    const app = this.applications.get(input.applicationId)
    if (!app) throw new SitePayError(404, 'SITE_PAY_APPLICATION_NOT_FOUND', '申请不存在')
    if (app.status !== 'ai_reviewing' && app.status !== 'pending_admin') {
      throw new SitePayError(409, 'SITE_PAY_APPLICATION_TERMINAL', '终态不可重审')
    }
    app.status = 'ai_reviewing'
    app.reviewVersion++
    app.aiModel = null
    app.aiRiskLevel = null
    app.aiRecommendation = null
    app.aiSummary = null
    app.aiFindings = []
    app.aiSuggestedSingleLimitCents = null
    app.aiSuggestedDailyLimitCents = null
    app.aiReviewedAt = null
    app.updatedAt = input.now
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.ai_review.trigger',
      target: `site_pay_application:${app.id}`,
      after: { reviewVersion: app.reviewVersion },
    })
    return app
  }

  async updateApplicationAiResultCas(input: Parameters<SitePayRepo['updateApplicationAiResultCas']>[0]): Promise<SitePayApplicationRow | null> {
    const app = this.applications.get(input.applicationId)
    if (!app || app.status !== 'ai_reviewing' || app.reviewVersion !== input.expectedReviewVersion) {
      return null
    }
    app.status = input.status
    app.aiModel = input.aiModel
    app.aiRiskLevel = input.aiRiskLevel
    app.aiRecommendation = input.aiRecommendation
    app.aiSummary = input.aiSummary
    app.aiFindings = input.aiFindings
    app.aiSuggestedSingleLimitCents = input.aiSuggestedSingleLimitCents
    app.aiSuggestedDailyLimitCents = input.aiSuggestedDailyLimitCents
    app.aiReviewedAt = input.now
    app.updatedAt = input.now
    return app
  }

  async listApplications(opts: { status?: string | null; limit: number; offset: number }) {
    const all = Array.from(this.applications.values())
      .filter((a) => !opts.status || a.status === opts.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    return { items: all.slice(opts.offset, opts.offset + opts.limit), total: all.length }
  }

  async reserveDailyUsageAndCreateOrderTx(input: Parameters<SitePayRepo['reserveDailyUsageAndCreateOrderTx']>[0]): Promise<SitePayOrderRow> {
    const cfg = this.configs.get(input.siteId)
    if (!cfg || cfg.retiring) {
      throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '站点正在下线删除中，禁止下单')
    }
    if (cfg.paymentStatus !== 'approved') {
      throw new SitePayError(403, 'SITE_PAY_RE_REVIEW_REQUIRED', '站点尚未通过支付审批或已被暂停')
    }
    const site = this.sites.get(input.siteId)
    if (
      !site ||
      site.edgeRevision !== input.edgeRevision ||
      site.contentSha256 !== input.edgeContentSha256
    ) {
      throw new SitePayError(403, 'SITE_PAY_RE_REVIEW_REQUIRED', '运行中的 Edge 版本与站点当前版本不一致')
    }
    if (input.amountCents > cfg.singleLimitCents) {
      throw new SitePayError(400, 'SITE_PAY_SINGLE_LIMIT_EXCEEDED', '超出单笔限额')
    }
    const uKey = `${input.siteId}:${toUtcDay(input.now)}`
    const cur = this.dailyUsage.get(uKey) ?? 0n
    if (cur + input.amountCents > cfg.dailyLimitCents) {
      throw new SitePayError(400, 'SITE_PAY_DAILY_LIMIT_EXCEEDED', '超出单日限额')
    }
    this.dailyUsage.set(uKey, cur + input.amountCents)

    const row: SitePayOrderRow = {
      id: this.orderSeq++,
      orderNo: input.orderNo,
      siteId: input.siteId,
      slug: input.slug,
      ownerUserId: input.ownerUserId,
      buyerUserId: input.buyerUserId,
      buyerSub: input.buyerSub,
      buyerIp: input.buyerIp,
      sku: input.sku,
      title: input.title,
      amountCents: input.amountCents,
      provider: input.provider,
      prepayRef: null,
      providerOrder: null,
      qrcodeUrl: null,
      h5Url: null,
      returnUrl: input.returnUrl,
      metadata: input.metadata,
      approvedContentSha256: cfg.approvedContentSha256,
      approvedServerApiSha256: cfg.approvedServerApiSha256,
      status: 'pending',
      earningStatus: 'none',
      paidAt: null,
      providerPaidAt: null,
      matureAt: null,
      maturedAt: null,
      refundedAt: null,
      l1EventSeq: 0,
      l1CheckedSeq: 0,
      l1CheckedAt: null,
      expiresAt: input.expiresAt,
      callbackPayload: null,
      createdAt: input.now,
      updatedAt: input.now,
    }
    this.orders.set(row.orderNo, row)
    return row
  }

  async attachOrderCheckoutResult(input: {
    orderNo: string
    prepayRef: string | null
    providerOrder: string | null
    qrcodeUrl: string | null
    h5Url: string | null
    now: Date
  }): Promise<SitePayOrderRow> {
    const o = this.orders.get(input.orderNo)
    if (!o) throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
    o.prepayRef = input.prepayRef ?? o.prepayRef
    o.providerOrder = o.providerOrder ?? input.providerOrder
    o.qrcodeUrl = input.qrcodeUrl
    o.h5Url = input.h5Url
    o.updatedAt = input.now
    return o
  }

  async cancelOrderAndReleaseDailyUsageTx(orderNo: string, now: Date): Promise<void> {
    const o = this.orders.get(orderNo)
    if (!o || o.status !== 'pending') return
    o.status = 'canceled'
    o.updatedAt = now
    const uKey = `${o.siteId}:${toUtcDay(o.createdAt)}`
    const cur = this.dailyUsage.get(uKey) ?? 0n
    this.dailyUsage.set(uKey, cur > o.amountCents ? cur - o.amountCents : 0n)
  }

  async getOrderByNo(orderNo: string): Promise<SitePayOrderRow | null> {
    return this.orders.get(orderNo) ?? null
  }

  async listSiteOrders(siteId: string, opts: { status?: string | null; buyerSub?: string | null; sku?: string | null; limit: number; offset: number }) {
    const all = Array.from(this.orders.values())
      .filter(
        (o) =>
          o.siteId === siteId &&
          (!opts.status || o.status === opts.status) &&
          (!opts.buyerSub || o.buyerSub === opts.buyerSub) &&
          (!opts.sku || o.sku === opts.sku),
      )
      .sort((a, b) => Number(b.id - a.id))
    return { items: all.slice(opts.offset, opts.offset + opts.limit), total: all.length }
  }

  async getL1OrderRiskMetrics(
    siteId: string,
    buyerKey: { buyerUserId: number | null; buyerSub: string | null; buyerIp: string | null },
    now: Date,
  ) {
    const since24h = now.getTime() - 24 * 3600_000
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    const since7d = now.getTime() - 8 * 86_400_000
    const since30d = now.getTime() - 30 * 86_400_000

    let sameBuyerCount24h = 0
    let sameBuyerAmountCents24h = 0n
    let todayPaidCents = 0n
    let prev7dCents = 0n
    let refundCount30d = 0

    for (const o of this.orders.values()) {
      if (o.siteId !== siteId) continue
      if ((o.status === 'paid' || o.status === 'refund_pending' || o.status === 'refunded') && o.paidAt) {
        const pt = o.paidAt.getTime()
        if (o.status === 'paid' && pt >= dayStart) todayPaidCents += o.amountCents
        else if (o.status === 'paid' && pt >= since7d && pt < dayStart) prev7dCents += o.amountCents
        if (pt >= since24h) {
          const sameBuyer =
            (buyerKey.buyerUserId !== null && o.buyerUserId === buyerKey.buyerUserId) ||
            (buyerKey.buyerSub !== null && o.buyerSub === buyerKey.buyerSub) ||
            (buyerKey.buyerUserId === null && buyerKey.buyerSub === null && buyerKey.buyerIp !== null && o.buyerIp === buyerKey.buyerIp)
          if (sameBuyer) {
            sameBuyerCount24h++
            sameBuyerAmountCents24h += o.amountCents
          }
        }
      }
      if ((o.status === 'refund_pending' || o.status === 'refunded') && (o.refundedAt ?? o.updatedAt).getTime() >= since30d) {
        refundCount30d++
      }
    }
    return {
      sameBuyerCount24h,
      sameBuyerAmountCents24h,
      todayPaidCents,
      prev7dDailyAvgCents: prev7dCents / 7n,
      refundCount30d,
    }
  }

  async getSite30dMetrics(siteId: string, now: Date) {
    const since30d = now.getTime() - 30 * 86_400_000
    let paidOrderCount = 0
    let paidGrossCents = 0n
    const buyers = new Set<string>()
    let refundOrderCount = 0
    for (const o of this.orders.values()) {
      if (o.siteId !== siteId) continue
      if (o.status === 'paid' && o.paidAt && o.paidAt.getTime() >= since30d) {
        paidOrderCount++
        paidGrossCents += o.amountCents
        buyers.add(String(o.buyerUserId ?? o.buyerSub ?? o.buyerIp ?? o.orderNo))
      }
      if ((o.status === 'refund_pending' || o.status === 'refunded') && (o.refundedAt ?? o.updatedAt).getTime() >= since30d) {
        refundOrderCount++
      }
    }
    const openAlertCount = Array.from(this.alerts.values()).filter(
      (a) => a.siteId === siteId && a.status === 'open',
    ).length
    return { paidOrderCount, paidGrossCents, uniqueBuyerCount: buyers.size, refundOrderCount, openAlertCount }
  }

  async getCreator30dMetrics(ownerUserId: number, now: Date) {
    const since30d = now.getTime() - 30 * 86_400_000
    let paidOrderCount = 0
    let paidGrossCents = 0n
    const byBuyer = new Map<string, bigint>()
    let refundOrderCount = 0
    for (const o of this.orders.values()) {
      if (o.ownerUserId !== ownerUserId) continue
      if (o.status === 'paid' && o.paidAt && o.paidAt.getTime() >= since30d) {
        paidOrderCount++
        paidGrossCents += o.amountCents
        const bk = String(o.buyerUserId ?? o.buyerSub ?? o.buyerIp ?? 'anon')
        byBuyer.set(bk, (byBuyer.get(bk) ?? 0n) + o.amountCents)
      }
      if ((o.status === 'refund_pending' || o.status === 'refunded') && (o.refundedAt ?? o.updatedAt).getTime() >= since30d) {
        refundOrderCount++
      }
    }
    let top = 0n
    for (const v of byBuyer.values()) if (v > top) top = v
    const topBuyerShareRatio = paidGrossCents > 0n ? Number((top * 10000n) / paidGrossCents) / 10000 : 0
    const totalDecided = paidOrderCount + refundOrderCount
    const refundRatio = totalDecided > 0 ? refundOrderCount / totalDecided : 0
    const openAlertCount = Array.from(this.alerts.values()).filter(
      (a) => a.ownerUserId === ownerUserId && a.status === 'open',
    ).length
    return {
      paidOrderCount,
      paidGrossCents,
      uniqueBuyerCount: byBuyer.size,
      topBuyerShareRatio,
      refundOrderCount,
      refundRatio,
      openAlertCount,
    }
  }

  async findExpiredPendingOrders(now: Date, limit: number): Promise<SitePayOrderRow[]> {
    return Array.from(this.orders.values())
      .filter((o) => o.status === 'pending' && o.expiresAt.getTime() <= now.getTime())
      .slice(0, limit)
  }

  async expirePendingOrderTx(orderNo: string, releaseUsage: boolean, now: Date): Promise<boolean> {
    const o = this.orders.get(orderNo)
    if (!o || o.status !== 'pending' || o.expiresAt.getTime() > now.getTime()) return false
    o.status = 'expired'
    o.updatedAt = now
    if (releaseUsage) {
      const uKey = `${o.siteId}:${toUtcDay(o.createdAt)}`
      const cur = this.dailyUsage.get(uKey) ?? 0n
      this.dailyUsage.set(uKey, cur > o.amountCents ? cur - o.amountCents : 0n)
    }
    return true
  }

  async findPendingL1Orders(limit: number): Promise<SitePayOrderRow[]> {
    return Array.from(this.orders.values())
      .filter((o) => o.l1EventSeq > o.l1CheckedSeq)
      .slice(0, limit)
  }

  async recordL1EvaluationTx(input: Parameters<SitePayRepo['recordL1EvaluationTx']>[0]): Promise<SitePayPatrolAlertRow | null> {
    const ord = Array.from(this.orders.values()).find((o) => o.id === input.orderId)
    if (!ord || ord.l1CheckedSeq >= input.targetSeq) {
      return null
    }
    ord.l1CheckedSeq = input.targetSeq
    ord.l1CheckedAt = input.now
    ord.updatedAt = input.now
    if (!input.shouldAlert) return null
    // Advisory-only L1 alert: never auto-freeze settlement; admin decides manually.
    return this.createPatrolAlert({
      siteId: input.siteId,
      slug: input.slug,
      ownerUserId: input.ownerUserId,
      source: 'l1_realtime',
      severity: 'high',
      title: input.alertTitle || '站点交易出现异常波动，建议人工核查',
      plainSummary: input.alertSummary || '系统检测到交易波动，仅作提醒，未做任何自动处理。',
      evidence: input.alertEvidence ?? {},
      autoAction: null,
      now: input.now,
    })
  }

  async findDueFrozenOrders(now: Date, limit: number): Promise<SitePayOrderRow[]> {
    const out: SitePayOrderRow[] = []
    for (const o of this.orders.values()) {
      const cfg = this.configs.get(o.siteId)
      if (
        o.status === 'paid' &&
        o.earningStatus === 'frozen' &&
        o.matureAt &&
        o.matureAt.getTime() <= now.getTime() &&
        cfg &&
        !cfg.settlementFrozen &&
        cfg.paymentStatus === 'approved'
      ) {
        out.push(o)
        if (out.length >= limit) break
      }
    }
    return out
  }

  async getRefundByNo(refundNo: string): Promise<SitePayRefundRow | null> {
    return this.refunds.get(refundNo) ?? null
  }

  async listRefunds(opts: { status?: string | null; limit: number; offset: number }) {
    const all = Array.from(this.refunds.values())
      .filter((r) => !opts.status || r.status === opts.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    return { items: all.slice(opts.offset, opts.offset + opts.limit), total: all.length }
  }

  async findPendingProviderRefunds(limit: number): Promise<SitePayRefundRow[]> {
    return Array.from(this.refunds.values())
      .filter((r) => r.status === 'refund_pending' && r.provider === 'wechat_v3')
      .sort(
        (a, b) =>
          (a.lastPolledAt?.getTime() ?? a.createdAt.getTime()) -
          (b.lastPolledAt?.getTime() ?? b.createdAt.getTime()),
      )
      .slice(0, limit)
  }

  async markRefundDispatched(input: {
    refundNo: string
    providerRefundId?: string | null
    failureReason?: string | null
    providerPayload?: Record<string, unknown> | null
    now: Date
  }): Promise<void> {
    const r = this.refunds.get(input.refundNo)
    if (!r || r.status !== 'refund_pending') return
    r.dispatchState = 'dispatched'
    r.providerRefundId = input.providerRefundId ?? r.providerRefundId
    r.failureReason = input.failureReason ?? r.failureReason
    r.providerPayload = input.providerPayload ?? r.providerPayload
    r.lastPolledAt = input.now
    r.updatedAt = input.now
  }

  async touchRefundPolled(refundNo: string, failureReason: string | null, now: Date): Promise<void> {
    const r = this.refunds.get(refundNo)
    if (!r || r.status !== 'refund_pending') return
    r.lastPolledAt = now
    if (failureReason !== null) r.failureReason = failureReason
    r.updatedAt = now
  }

  async reserveOrderRefundTx(input: Parameters<SitePayRepo['reserveOrderRefundTx']>[0]) {
    const order = this.orders.get(input.orderNo)
    if (!order) throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
    if (!input.isAdmin && input.expectedSiteId && order.siteId !== input.expectedSiteId) {
      throw new SitePayError(403, 'SITE_ID_MISMATCH', '订单不属于当前站点')
    }
    if (!input.isAdmin && order.ownerUserId !== input.actorUserId) {
      throw new SitePayError(403, 'SITE_PAY_FORBIDDEN', '无权退款')
    }
    if (order.status === 'refund_pending') {
      throw new SitePayError(409, 'SITE_PAY_REFUND_IN_PROGRESS', '退款处理中')
    }
    if (order.status === 'refunded') {
      throw new SitePayError(409, 'SITE_PAY_ORDER_ALREADY_REFUNDED', '已退款')
    }
    if (order.status !== 'paid') {
      throw new SitePayError(409, 'SITE_PAY_ORDER_NOT_REFUNDABLE', '不可退款')
    }
    const acc = this.getOrInitAccount(order.ownerUserId, input.now)
    let sourceBucket: 'frozen' | 'available'
    let deltaFrozen = 0n
    let deltaAvailable = 0n
    if (order.earningStatus === 'frozen') {
      if (acc.frozenCents < order.amountCents) throw new SitePayError(409, 'SITE_PAY_INSUFFICIENT_FROZEN_BALANCE', '余额不足')
      acc.frozenCents -= order.amountCents
      sourceBucket = 'frozen'
      deltaFrozen = -order.amountCents
    } else if (order.earningStatus === 'matured') {
      if (acc.availableCents < order.amountCents) throw new SitePayError(409, 'SITE_PAY_INSUFFICIENT_AVAILABLE_BALANCE', '余额不足')
      acc.availableCents -= order.amountCents
      sourceBucket = 'available'
      deltaAvailable = -order.amountCents
    } else {
      throw new SitePayError(409, 'SITE_PAY_ORDER_EARNING_LOCKED', '结算状态锁定')
    }
    order.status = 'refund_pending'
    order.earningStatus = 'refund_pending'
    order.l1EventSeq++
    order.updatedAt = input.now

    const refund: SitePayRefundRow = {
      id: randomUUID(),
      refundNo: input.refundNo,
      orderNo: order.orderNo,
      siteId: order.siteId,
      ownerUserId: order.ownerUserId,
      provider: order.provider,
      amountCents: order.amountCents,
      sourceBucket,
      status: 'refund_pending',
      dispatchState: 'unsent',
      lastPolledAt: null,
      providerRefundId: null,
      manualReceiptNo: null,
      reason: input.reason,
      requestedBy: input.actorUserId,
      confirmedBy: null,
      failureReason: null,
      providerPayload: null,
      createdAt: input.now,
      completedAt: null,
      updatedAt: input.now,
    }
    this.refunds.set(refund.refundNo, refund)
    this.pushLedger(
      {
        userId: order.ownerUserId,
        siteId: order.siteId,
        kind: 'refund_reserve',
        deltaFrozenCents: deltaFrozen,
        deltaAvailableCents: deltaAvailable,
        deltaWithdrawingCents: 0n,
        deltaRiskFrozenCents: 0n,
        balanceFrozenAfter: acc.frozenCents,
        balanceAvailableAfter: acc.availableCents,
        refType: 'site_pay_refund',
        refId: refund.refundNo,
        memo: input.reason,
      },
      input.now,
    )
    if (input.isAdmin) {
      this.adminAudits.push({
        adminId: input.actorUserId,
        action: 'site_pay.order.refund',
        target: `site_order:${order.orderNo}`,
        after: { status: 'refund_pending', refundNo: refund.refundNo },
      })
    }
    return { order, refund, account: acc }
  }

  async finalizeOrderRefundTx(input: Parameters<SitePayRepo['finalizeOrderRefundTx']>[0]) {
    const refund = this.refunds.get(input.refundNo)
    if (!refund) throw new SitePayError(404, 'SITE_PAY_REFUND_NOT_FOUND', '退款单不存在')
    const order = this.orders.get(refund.orderNo)!
    const acc = this.getOrInitAccount(refund.ownerUserId, input.now)
    if (refund.status === 'refunded' && input.outcome === 'refunded') {
      return { order, refund, account: acc }
    }
    if (refund.status !== 'refund_pending') {
      throw new SitePayError(409, 'SITE_PAY_REFUND_ALREADY_DECIDED', '退款单已终态')
    }
    if (input.outcome === 'refunded') {
      if (input.manualReceiptNo) {
        const dup = Array.from(this.refunds.values()).some(
          (r) => r.refundNo !== refund.refundNo && r.manualReceiptNo === input.manualReceiptNo,
        )
        if (dup) throw new SitePayError(409, 'SITE_PAY_RECEIPT_DUPLICATE', '外部退款凭证重复')
      }
      refund.status = 'refunded'
      refund.dispatchState = 'confirmed'
      refund.providerRefundId = input.providerRefundId ?? refund.providerRefundId
      refund.manualReceiptNo = input.manualReceiptNo ?? refund.manualReceiptNo
      refund.confirmedBy = input.adminId ?? null
      refund.completedAt = input.now
      refund.updatedAt = input.now
      order.status = 'refunded'
      order.earningStatus = 'refunded'
      order.refundedAt = input.now
      order.l1EventSeq++
      order.updatedAt = input.now
    } else {
      if (refund.sourceBucket === 'frozen') acc.frozenCents += refund.amountCents
      else acc.availableCents += refund.amountCents
      acc.updatedAt = input.now
      refund.status = 'failed'
      refund.failureReason = input.failureReason ?? input.adminNote ?? 'failed'
      refund.confirmedBy = input.adminId ?? null
      refund.completedAt = input.now
      refund.updatedAt = input.now
      order.status = 'paid'
      order.earningStatus = refund.sourceBucket === 'frozen' ? 'frozen' : 'matured'
      order.updatedAt = input.now
    }
    if (input.adminId !== null && input.adminId !== undefined) {
      this.adminAudits.push({
        adminId: input.adminId,
        action: 'site_pay.refund.confirm',
        target: `site_pay_refund:${refund.refundNo}`,
        after: {
          status: refund.status,
          manualReceiptNo: refund.manualReceiptNo,
          forceReconcile: Boolean(input.forceReconcile),
        },
      })
    }
    return { order, refund, account: acc }
  }

  async getOrCreateCreatorAccount(userId: number): Promise<CreatorAccountRow> {
    return this.getOrInitAccount(userId, new Date())
  }

  async listCreatorLedger(userId: number, limit: number): Promise<CreatorEarningLedgerRow[]> {
    return this.ledger
      .filter((l) => l.userId === userId)
      .sort((a, b) => Number(b.id - a.id))
      .slice(0, limit)
  }

  async getPayoutById(id: string): Promise<CreatorPayoutRequestRow | null> {
    return this.payouts.get(id) ?? null
  }

  async listPayoutsByUser(userId: number, limit: number): Promise<CreatorPayoutRequestRow[]> {
    return Array.from(this.payouts.values())
      .filter((p) => p.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit)
  }

  async listPayouts(opts: { status?: string | null; limit: number; offset: number }) {
    const all = Array.from(this.payouts.values())
      .filter((p) => !opts.status || p.status === opts.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    return { items: all.slice(opts.offset, opts.offset + opts.limit), total: all.length }
  }

  async bumpPayoutForReReviewTx(input: {
    adminId: number
    payoutId: string
    ip?: string | null
    userAgent?: string | null
    now: Date
  }): Promise<CreatorPayoutRequestRow> {
    const p = this.payouts.get(input.payoutId)
    if (!p) throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现不存在')
    if (p.status !== 'ai_reviewing' && p.status !== 'pending_admin') {
      throw new SitePayError(409, 'SITE_PAY_PAYOUT_TERMINAL', '已认领或终态不可重检')
    }
    p.status = 'ai_reviewing'
    p.reviewVersion++
    p.aiModel = null
    p.aiRiskLevel = null
    p.aiRecommendation = null
    p.aiSummary = null
    p.aiFindings = []
    p.aiSnapshot = {}
    p.aiReviewedAt = null
    p.updatedAt = input.now
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.ai_review.trigger',
      target: `creator_payout:${p.id}`,
      after: { reviewVersion: p.reviewVersion },
    })
    return p
  }

  async updatePayoutAiResultCas(input: Parameters<SitePayRepo['updatePayoutAiResultCas']>[0]): Promise<CreatorPayoutRequestRow | null> {
    const p = this.payouts.get(input.payoutId)
    if (!p || p.status !== 'ai_reviewing' || p.reviewVersion !== input.expectedReviewVersion) {
      return null
    }
    p.status = input.status
    p.aiModel = input.aiModel
    p.aiRiskLevel = input.aiRiskLevel
    p.aiRecommendation = input.aiRecommendation
    p.aiSummary = input.aiSummary
    p.aiFindings = input.aiFindings
    p.aiSnapshot = input.aiSnapshot
    p.aiReviewedAt = input.now
    p.updatedAt = input.now
    return p
  }

  async claimPayoutTx(input: Parameters<SitePayRepo['claimPayoutTx']>[0]): Promise<CreatorPayoutRequestRow> {
    const p = this.payouts.get(input.payoutId)
    if (!p) throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现不存在')
    if (p.status === 'ai_reviewing') {
      throw new SitePayError(409, 'SITE_PAY_AI_REVIEW_IN_PROGRESS', 'AI 放款体检进行中')
    }
    if (p.status === 'reconciling') {
      throw new SitePayError(409, 'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED', '认领已超时，必须先完成对账')
    }
    if (p.status === 'paying') {
      const expired = p.claimExpiresAt !== null && p.claimExpiresAt.getTime() < input.now.getTime()
      if (expired) {
        p.status = 'reconciling'
        p.updatedAt = input.now
        throw new SitePayError(409, 'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED', '认领已超时并转入对账中')
      }
      if (p.claimedByAdminId !== input.adminId) {
        throw new SitePayError(409, 'SITE_PAY_PAYOUT_CLAIMED_BY_OTHER', '其他管理员正在打款中')
      }
      p.claimExpiresAt = new Date(input.now.getTime() + SITE_PAY_PAYOUT_CLAIM_TTL_MS)
      p.updatedAt = input.now
      return p
    }
    if (p.status !== 'pending_admin') {
      throw new SitePayError(409, 'SITE_PAY_PAYOUT_NOT_CLAIMABLE', '当前状态不可认领')
    }
    p.status = 'paying'
    p.claimedByAdminId = input.adminId
    p.claimedAt = input.now
    p.claimExpiresAt = new Date(input.now.getTime() + SITE_PAY_PAYOUT_CLAIM_TTL_MS)
    p.payoutIdempotencyKey = p.payoutIdempotencyKey ?? randomUUID()
    p.updatedAt = input.now
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.payout.claim',
      target: `creator_payout:${p.id}`,
      after: { status: 'paying', claimedByAdminId: input.adminId },
    })
    return p
  }

  async markExpiredPayingClaimsReconciling(now: Date): Promise<number> {
    let count = 0
    for (const p of this.payouts.values()) {
      if (p.status === 'paying' && p.claimExpiresAt && p.claimExpiresAt.getTime() < now.getTime()) {
        p.status = 'reconciling'
        p.updatedAt = now
        count++
      }
    }
    return count
  }

  async reconcileStalePayoutTx(input: Parameters<SitePayRepo['reconcileStalePayoutTx']>[0]) {
    const p = this.payouts.get(input.payoutId)
    if (!p) throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现不存在')
    const isStalePaying =
      p.status === 'paying' && p.claimExpiresAt !== null && p.claimExpiresAt.getTime() < input.now.getTime()
    if (p.status !== 'reconciling' && !isStalePaying) {
      throw new SitePayError(409, 'SITE_PAY_PAYOUT_NOT_RECONCILING', '当前提现单不处于待对账状态')
    }
    const acc = this.getOrInitAccount(p.userId, input.now)
    if (input.action === 'confirm_paid') {
      if (!input.payoutReference) {
        throw new SitePayError(400, 'SITE_PAY_PAYOUT_REF_REQUIRED', '必须填写银行打款流水号')
      }
      const dup = Array.from(this.payouts.values()).some(
        (o) => o.id !== p.id && o.payoutReference === input.payoutReference,
      )
      if (dup) throw new SitePayError(409, 'SITE_PAY_PAYOUT_REF_DUPLICATE', '打款流水号重复')
      acc.withdrawingCents -= p.grossCents
      acc.withdrawnCents += p.grossCents
      acc.lastVerifiedPayeeName = p.payeeName
      acc.lastVerifiedPayeeAccount = p.payeeAccount
      acc.updatedAt = input.now
      p.status = 'settled'
      p.payoutReference = input.payoutReference
      p.adminUserId = input.adminId
      p.adminDecision = 'reconcile_confirm_paid'
      p.adminNote = input.reconciliationNote
      p.decidedAt = input.now
      p.settledAt = input.now
      p.reviewVersion++
      p.updatedAt = input.now
    } else {
      p.status = 'pending_admin'
      p.claimedByAdminId = null
      p.claimedAt = null
      p.claimExpiresAt = null
      p.adminNote = input.reconciliationNote
      p.updatedAt = input.now
    }
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.payout.reconcile',
      target: `creator_payout:${p.id}`,
      after: { action: input.action, status: p.status, payoutReference: p.payoutReference },
    })
    return { payout: p, account: acc }
  }

  async createPatrolAlert(input: Parameters<SitePayRepo['createPatrolAlert']>[0]): Promise<SitePayPatrolAlertRow> {
    const row: SitePayPatrolAlertRow = {
      id: randomUUID(),
      siteId: input.siteId,
      slug: input.slug,
      ownerUserId: input.ownerUserId,
      source: input.source,
      severity: input.severity,
      status: 'open',
      title: input.title,
      plainSummary: input.plainSummary,
      evidence: input.evidence,
      autoAction: input.autoAction,
      resolvedBy: null,
      resolutionNote: null,
      resolvedAt: null,
      createdAt: input.now,
      updatedAt: input.now,
    }
    this.alerts.set(row.id, row)
    return row
  }

  async getPatrolAlertById(id: string): Promise<SitePayPatrolAlertRow | null> {
    return this.alerts.get(id) ?? null
  }

  async listOpenAlertsBySite(siteId: string, limit: number): Promise<SitePayPatrolAlertRow[]> {
    return Array.from(this.alerts.values())
      .filter((a) => a.siteId === siteId && a.status === 'open')
      .slice(0, limit)
  }

  async listPatrolAlerts(opts: { status?: string | null; severity?: string | null; limit: number; offset: number }) {
    const all = Array.from(this.alerts.values()).filter(
      (a) => (!opts.status || a.status === opts.status) && (!opts.severity || a.severity === opts.severity),
    )
    return { items: all.slice(opts.offset, opts.offset + opts.limit), total: all.length }
  }

  async recordPatrolOutcomeTx(input: Parameters<SitePayRepo['recordPatrolOutcomeTx']>[0]): Promise<SitePayPatrolAlertRow | null> {
    const cfg = this.configs.get(input.siteId)
    if (!cfg) throw new SitePayError(404, 'SITE_PAY_CONFIG_NOT_FOUND', '配置不存在')
    // Advisory-only patrol: never auto-freeze settlement.
    cfg.lastPatrolAt = input.now
    cfg.lastPatrolStatus = input.riskLevel
    cfg.updatedAt = input.now
    let alert: SitePayPatrolAlertRow | null = null
    if (input.shouldAlert || input.riskLevel !== 'green') {
      alert = await this.createPatrolAlert({
        siteId: input.siteId,
        slug: input.slug,
        ownerUserId: input.ownerUserId,
        source: 'l3_periodic',
        severity: input.severity,
        title: input.title,
        plainSummary: input.plainSummary,
        evidence: input.evidence,
        autoAction: null,
        now: input.now,
      })
    }
    if (input.adminId !== null && input.adminId !== undefined) {
      this.adminAudits.push({
        adminId: input.adminId,
        action: 'site_pay.patrol.manual',
        target: `site:${input.siteId}`,
        after: { riskLevel: input.riskLevel, settlementFrozen: cfg.settlementFrozen, alertId: alert?.id ?? null },
      })
    }
    return alert
  }

  async markOrderPaidAndFreezeTx(input: Parameters<SitePayRepo['markOrderPaidAndFreezeTx']>[0]) {
    const order = this.orders.get(input.orderNo)
    if (!order) throw new SitePayError(404, 'SITE_PAY_ORDER_NOT_FOUND', '订单不存在')
    if (order.provider !== input.provider) {
      throw new SitePayError(400, 'SITE_PAY_PROVIDER_MISMATCH', '支付渠道不匹配')
    }
    if (order.amountCents !== input.expectedAmountCents) {
      throw new SitePayError(400, 'SITE_PAY_AMOUNT_MISMATCH', '金额不一致')
    }
    if (order.providerOrder && input.providerOrder && order.providerOrder !== input.providerOrder) {
      throw new SitePayError(409, 'SITE_PAY_PROVIDER_ORDER_CONFLICT', '渠道单号冲突')
    }
    const acc = this.getOrInitAccount(order.ownerUserId, input.now)
    if (order.status === 'paid') {
      return { order, newlyPaid: false, compensatedFromClosedState: false, account: acc }
    }
    const prevStatus = order.status
    const compensatedFromClosedState =
      (prevStatus === 'expired' || prevStatus === 'canceled') &&
      Boolean(input.allowLateExpiredOrCanceledCompensation)
    if (prevStatus !== 'pending' && !compensatedFromClosedState) {
      throw new SitePayError(409, 'SITE_PAY_ORDER_NOT_PENDING', '订单非待支付')
    }
    if (compensatedFromClosedState) {
      const uKey = `${order.siteId}:${toUtcDay(order.createdAt)}`
      this.dailyUsage.set(uKey, (this.dailyUsage.get(uKey) ?? 0n) + order.amountCents)
    }
    const effectivePaidAt = input.providerPaidAt ?? input.now
    order.status = 'paid'
    order.earningStatus = 'frozen'
    order.providerOrder = order.providerOrder ?? input.providerOrder
    order.paidAt = input.now
    order.providerPaidAt = effectivePaidAt
    order.matureAt = new Date(effectivePaidAt.getTime() + SITE_PAY_T3_FREEZE_HOURS * 3600_000)
    order.l1EventSeq++
    order.callbackPayload = input.callbackPayload
    order.updatedAt = input.now

    acc.frozenCents += order.amountCents
    acc.updatedAt = input.now
    this.pushLedger(
      {
        userId: order.ownerUserId,
        siteId: order.siteId,
        kind: 'order_paid_freeze',
        deltaFrozenCents: order.amountCents,
        deltaAvailableCents: 0n,
        deltaWithdrawingCents: 0n,
        deltaRiskFrozenCents: 0n,
        balanceFrozenAfter: acc.frozenCents,
        balanceAvailableAfter: acc.availableCents,
        refType: 'site_payment_order',
        refId: order.orderNo,
        memo: 'paid freeze',
      },
      input.now,
    )
    if (compensatedFromClosedState) {
      await this.createPatrolAlert({
        siteId: order.siteId,
        slug: order.slug,
        ownerUserId: order.ownerUserId,
        source: 'l1_realtime',
        severity: 'warn',
        title: `延迟回调补偿入账（原状态 ${prevStatus}）：${order.orderNo}`,
        plainSummary: '已自动补偿入账并进入 T+3 冻结',
        evidence: { orderNo: order.orderNo, previousStatus: prevStatus },
        autoAction: 'late_payment_compensated',
        now: input.now,
      })
    }
    return { order, newlyPaid: true, compensatedFromClosedState, account: acc }
  }

  async matureSingleFrozenOrderTx(orderId: bigint, now: Date): Promise<boolean> {
    const order = Array.from(this.orders.values()).find((o) => o.id === orderId)
    if (!order || order.status !== 'paid' || order.earningStatus !== 'frozen' || !order.matureAt) {
      return false
    }
    if (order.matureAt.getTime() > now.getTime()) return false
    const cfg = this.configs.get(order.siteId)
    if (!cfg || cfg.settlementFrozen || cfg.paymentStatus !== 'approved') return false
    const acc = this.getOrInitAccount(order.ownerUserId, now)
    if (acc.frozenCents < order.amountCents) return false
    acc.frozenCents -= order.amountCents
    acc.availableCents += order.amountCents
    acc.updatedAt = now
    order.earningStatus = 'matured'
    order.maturedAt = now
    order.updatedAt = now
    return true
  }

  async transferAvailableToCreditsTx(input: Parameters<SitePayRepo['transferAvailableToCreditsTx']>[0]) {
    const acc = this.getOrInitAccount(input.userId, input.now)
    const tKey = `${input.userId}:${input.idempotencyKey}`
    const prev = this.transfers.get(tKey)
    if (prev) {
      if (prev.amountCents !== input.amountCents) {
        throw new SitePayError(409, 'SITE_PAY_IDEMPOTENCY_CONFLICT', '幂等键冲突')
      }
      return {
        transferId: prev.id,
        walletBalanceAfter: prev.walletBalanceAfter,
        account: acc,
        idempotentReplay: true,
      }
    }
    if (acc.availableCents < input.amountCents) {
      throw new SitePayError(400, 'SITE_PAY_INSUFFICIENT_AVAILABLE', '余额不足')
    }
    const transferId = randomUUID()
    acc.availableCents -= input.amountCents
    acc.transferredToCreditsCents += input.amountCents
    acc.updatedAt = input.now
    const nextWallet = (this.walletCredits.get(input.userId) ?? 0n) + input.amountCents
    this.walletCredits.set(input.userId, nextWallet)
    this.creditLedgerEntries.push({
      userId: input.userId,
      delta: input.amountCents,
      reason: 'site_earnings_transfer',
      bucket: 'wallet',
      refId: transferId,
    })
    this.transfers.set(tKey, { id: transferId, amountCents: input.amountCents, walletBalanceAfter: nextWallet })
    return { transferId, walletBalanceAfter: nextWallet, account: acc, idempotentReplay: false }
  }

  async reserveWithdrawalTx(input: Parameters<SitePayRepo['reserveWithdrawalTx']>[0]) {
    const acc = this.getOrInitAccount(input.userId, input.now)
    const hasInflight = Array.from(this.payouts.values()).some(
      (p) =>
        p.userId === input.userId &&
        (p.status === 'ai_reviewing' ||
          p.status === 'pending_admin' ||
          p.status === 'paying' ||
          p.status === 'reconciling'),
    )
    if (hasInflight) {
      throw new SitePayError(409, 'SITE_PAY_WITHDRAWAL_INFLIGHT', '已有在途提现单')
    }
    if (acc.availableCents < input.grossCents) {
      throw new SitePayError(400, 'SITE_PAY_INSUFFICIENT_AVAILABLE', '余额不足')
    }
    const payeeNameChanged = Boolean(
      acc.lastVerifiedPayeeName && acc.lastVerifiedPayeeName.trim() !== input.payeeName.trim(),
    )
    acc.availableCents -= input.grossCents
    acc.withdrawingCents += input.grossCents
    acc.updatedAt = input.now
    const payout: CreatorPayoutRequestRow = {
      id: randomUUID(),
      requestNo: input.requestNo,
      userId: input.userId,
      grossCents: input.grossCents,
      feeBps: input.feeBps,
      feeCents: input.feeCents,
      netCents: input.netCents,
      payeeType: input.payeeType,
      payeeName: input.payeeName,
      payeeAccount: input.payeeAccount,
      payeeBankName: input.payeeBankName,
      payeeNameChanged,
      creatorNote: input.creatorNote,
      reviewVersion: 1,
      status: 'ai_reviewing',
      claimedByAdminId: null,
      claimedAt: null,
      claimExpiresAt: null,
      payoutIdempotencyKey: null,
      aiModel: null,
      aiRiskLevel: null,
      aiRecommendation: null,
      aiSummary: null,
      aiFindings: [],
      aiSnapshot: {},
      aiReviewedAt: null,
      adminUserId: null,
      adminDecision: null,
      adminNote: null,
      payoutReference: null,
      decidedAt: null,
      settledAt: null,
      createdAt: input.now,
      updatedAt: input.now,
    }
    this.payouts.set(payout.id, payout)
    return { payout, account: acc }
  }

  async decideApplicationTx(input: Parameters<SitePayRepo['decideApplicationTx']>[0]) {
    const app = this.applications.get(input.applicationId)
    if (!app) throw new SitePayError(404, 'SITE_PAY_APPLICATION_NOT_FOUND', '申请不存在')
    if (app.status === 'ai_reviewing') {
      throw new SitePayError(409, 'SITE_PAY_AI_REVIEW_IN_PROGRESS', 'AI 初审未完成')
    }
    if (app.status !== 'pending_admin') {
      throw new SitePayError(409, 'SITE_PAY_APPLICATION_ALREADY_DECIDED', '已终审')
    }
    const cfg = await this.ensureConfig({
      siteId: app.siteId,
      slug: app.slug,
      ownerUserId: app.ownerUserId,
    })
    if (input.decision === 'approve') {
      if (cfg.retiring) {
        throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '站点正在下线删除中，禁止核准')
      }
      const site = this.sites.get(app.siteId)
      if (!site || site.contentSha256 !== app.contentSha256 || site.serverApiSha256 !== app.serverApiSha256) {
        throw new SitePayError(409, 'SITE_PAY_VERSION_DRIFT_REAPPLY', '站点版本已变更')
      }
    }
    app.status = input.decision === 'approve' ? 'approved' : 'rejected'
    app.reviewVersion++
    app.adminUserId = input.adminId
    app.adminDecision = input.decision
    app.adminNote = input.note
    app.decidedAt = input.now
    app.updatedAt = input.now

    if (input.decision === 'approve') {
      cfg.paymentStatus = 'approved'
      cfg.approvedApplicationId = app.id
      cfg.approvedContentSha256 = app.contentSha256
      cfg.approvedServerApiSha256 = app.serverApiSha256
      if (input.approvedContentSummary !== undefined) cfg.approvedContentSummary = input.approvedContentSummary
      if (input.approvedScriptSha256 !== undefined) cfg.approvedScriptSha256 = input.approvedScriptSha256
      cfg.approvedPurpose = app.businessSummary
      cfg.approvedAt = input.now
      cfg.pendingReReviewRevision = null
      cfg.pendingReReviewState = null
      if (input.singleLimitCents) cfg.singleLimitCents = input.singleLimitCents
      if (input.dailyLimitCents) cfg.dailyLimitCents = input.dailyLimitCents
    } else {
      cfg.paymentStatus = 'rejected'
    }
    cfg.updatedAt = input.now
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.application.decide',
      target: `site_pay_application:${app.id}`,
      after: { decision: input.decision },
    })
    return { application: app, config: cfg }
  }

  async updateSitePayStatusTx(input: Parameters<SitePayRepo['updateSitePayStatusTx']>[0]) {
    const cfg = this.configs.get(input.siteId)
    if (!cfg) throw new SitePayError(404, 'SITE_PAY_CONFIG_NOT_FOUND', '配置不存在')
    if (input.action === 'restore') {
      if (cfg.retiring) {
        throw new SitePayError(409, 'SITE_PAY_SITE_RETIRING', '站点正在下线删除中，禁止恢复')
      }
      if (!cfg.approvedApplicationId) {
        throw new SitePayError(409, 'SITE_PAY_RESTORE_NO_APPROVED_VERSION', '无已核准版本')
      }
      const site = this.sites.get(input.siteId)
      if (!site) {
        throw new SitePayError(404, 'SITE_NOT_FOUND', '站点不存在')
      }
      cfg.approvedContentSha256 = site.contentSha256
      cfg.approvedServerApiSha256 = site.serverApiSha256
    }
    if (input.action === 'suspend') cfg.paymentStatus = 'suspended'
    if (input.action === 'revoke') {
      cfg.paymentStatus = 'revoked'
      cfg.settlementFrozen = true
      cfg.frozenReason = input.note
    }
    if (input.action === 'restore') {
      cfg.paymentStatus = 'approved'
      cfg.pendingReReviewRevision = null
      cfg.pendingReReviewState = null
    }
    if (input.action === 'freeze_settlement') {
      cfg.settlementFrozen = true
      cfg.frozenReason = input.note
    }
    if (input.action === 'unfreeze_settlement') {
      cfg.settlementFrozen = false
      cfg.frozenReason = null
    }
    if (input.singleLimitCents) cfg.singleLimitCents = input.singleLimitCents
    if (input.dailyLimitCents) cfg.dailyLimitCents = input.dailyLimitCents
    cfg.updatedAt = input.now
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.site.status_update',
      target: `site:${input.siteId}`,
      after: { action: input.action },
    })
    return cfg
  }

  async decidePayoutTx(input: Parameters<SitePayRepo['decidePayoutTx']>[0]) {
    const p = this.payouts.get(input.payoutId)
    if (!p) throw new SitePayError(404, 'SITE_PAY_PAYOUT_NOT_FOUND', '提现不存在')
    if (p.status === 'settled' || p.status === 'rejected' || p.status === 'frozen') {
      throw new SitePayError(409, 'SITE_PAY_PAYOUT_ALREADY_DECIDED', '已终审')
    }
    if (p.status === 'ai_reviewing') {
      throw new SitePayError(409, 'SITE_PAY_AI_REVIEW_IN_PROGRESS', 'AI 体检未完成')
    }
    const isExpiredPaying =
      p.status === 'paying' && p.claimExpiresAt !== null && p.claimExpiresAt.getTime() < input.now.getTime()
    if (p.status === 'reconciling' || isExpiredPaying) {
      if (isExpiredPaying) {
        p.status = 'reconciling'
        p.updatedAt = input.now
      }
      if (input.decision !== 'freeze') {
        throw new SitePayError(409, 'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED', '认领已超时，必须先完成对账')
      }
    }
    if (input.decision === 'approve') {
      if (p.status !== 'paying' || p.claimedByAdminId !== input.adminId) {
        throw new SitePayError(409, 'SITE_PAY_PAYOUT_CLAIM_REQUIRED', '必须先由本人认领进入 paying')
      }
      if (!input.payoutReference) throw new SitePayError(400, 'SITE_PAY_PAYOUT_REF_REQUIRED', '需打款流水号')
      const dupRef = Array.from(this.payouts.values()).some(
        (other) => other.id !== p.id && other.payoutReference === input.payoutReference,
      )
      if (dupRef) throw new SitePayError(409, 'SITE_PAY_PAYOUT_REF_DUPLICATE', '打款流水号重复')
    }

    const acc = this.getOrInitAccount(p.userId, input.now)
    acc.withdrawingCents -= p.grossCents
    if (input.decision === 'approve') {
      p.status = 'settled'
      p.settledAt = input.now
      p.payoutReference = input.payoutReference ?? null
      acc.withdrawnCents += p.grossCents
      acc.lastVerifiedPayeeName = p.payeeName
      acc.lastVerifiedPayeeAccount = p.payeeAccount
    } else if (input.decision === 'reject') {
      p.status = 'rejected'
      acc.availableCents += p.grossCents
    } else {
      p.status = 'frozen'
      acc.riskFrozenCents += p.grossCents
      for (const cfg of this.configs.values()) {
        if (cfg.ownerUserId === p.userId) {
          cfg.settlementFrozen = true
          cfg.frozenReason = input.note || '风控冻结'
        }
      }
    }
    p.reviewVersion++
    p.adminUserId = input.adminId
    p.adminDecision = input.decision
    p.adminNote = input.note
    p.decidedAt = input.now
    p.updatedAt = input.now
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.payout.decide',
      target: `creator_payout:${p.id}`,
      after: { decision: input.decision, status: p.status },
    })
    return { payout: p, account: acc }
  }

  async resolvePatrolAlertTx(input: Parameters<SitePayRepo['resolvePatrolAlertTx']>[0]) {
    const a = this.alerts.get(input.alertId)
    if (!a) throw new SitePayError(404, 'SITE_PAY_ALERT_NOT_FOUND', '告警不存在')
    a.status = input.action === 'dismiss' ? 'dismissed' : 'resolved'
    a.resolvedBy = input.adminId
    a.resolutionNote = input.note
    a.resolvedAt = input.now
    a.updatedAt = input.now
    const cfg = this.configs.get(a.siteId)
    if (cfg && input.action === 'trip_breaker') {
      cfg.paymentStatus = 'suspended'
      cfg.settlementFrozen = true
      cfg.frozenReason = input.note
    } else if (cfg && input.action === 'unfreeze') {
      cfg.settlementFrozen = false
      cfg.frozenReason = null
    }
    this.adminAudits.push({
      adminId: input.adminId,
      action: 'site_pay.patrol_alert.resolve',
      target: `site_pay_alert:${a.id}`,
      after: { action: input.action },
    })
    return a
  }

  async applyPublishDiffDecisionTx(input: Parameters<SitePayRepo['applyPublishDiffDecisionTx']>[0]) {
    const cfg = this.configs.get(input.siteId)!
    const site = this.sites.get(input.siteId)
    const isLatestGeneration =
      cfg.pendingReReviewRevision === null || cfg.pendingReReviewRevision <= input.edgeRevision
    const versionCurrent =
      Boolean(site) &&
      !cfg.retiring &&
      isLatestGeneration &&
      site!.edgeRevision === input.edgeRevision &&
      site!.contentSha256 === input.contentSha256 &&
      site!.serverApiSha256 === input.serverApiSha256
    const canSyncBaseline =
      input.autoRenew &&
      versionCurrent &&
      cfg.paymentStatus === 'approved'

    let alert: SitePayPatrolAlertRow | null = null
    if (!isLatestGeneration) {
      return { config: cfg, application: null, alert: null }
    }
    if (canSyncBaseline) {
      cfg.approvedContentSha256 = input.contentSha256
      cfg.approvedServerApiSha256 = input.serverApiSha256
      if (input.contentSummary !== undefined) cfg.approvedContentSummary = input.contentSummary
      if (input.scriptSha256 !== undefined) cfg.approvedScriptSha256 = input.scriptSha256
      cfg.pendingReReviewRevision = null
      cfg.pendingReReviewState = null
    } else {
      cfg.pendingReReviewRevision = null
      cfg.pendingReReviewState = null
      alert = await this.createPatrolAlert({
        siteId: input.siteId,
        slug: input.slug,
        ownerUserId: input.ownerUserId,
        source: 'publish_diff',
        severity: input.aiRiskLevel === 'red' ? 'high' : 'warn',
        title: input.alertTitle || '站点发版内容有变动，建议人工看一眼',
        plainSummary: input.alertSummary || input.aiSummary,
        evidence: input.alertEvidence ?? {},
        autoAction: null,
        now: input.now,
      })
    }
    return { config: cfg, application: null, alert }
  }
}

function makeFakeReq(headers: Record<string, string>): IncomingMessage {
  const lower: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  return { headers: lower } as unknown as IncomingMessage
}

async function expectSitePayError(
  fn: () => Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof SitePayError, `expected SitePayError, got ${String(err)}`)
    assert.equal(err.status, expectedStatus)
    assert.equal(err.code, expectedCode)
    return true
  })
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('SitePay Core — Fee precision, ledger (#22), audit actions (#15) & BigInt formatting (#21)', () => {
  test('computes exact integer-cent 25% fee and formats yuan via pure BigInt', () => {
    const cases: Array<[bigint, bigint, bigint]> = [
      [10_000n, 2_500n, 7_500n],
      [10_001n, 2_500n, 7_501n],
      [10_002n, 2_501n, 7_501n],
      [10_003n, 2_501n, 7_502n],
      [999_999n, 250_000n, 749_999n],
    ]
    for (const [gross, expectedFee, expectedNet] of cases) {
      const res = calculateWithdrawalFeeCents(gross)
      assert.equal(res.feeBps, 2500)
      assert.equal(res.feeCents, expectedFee)
      assert.equal(res.netCents, expectedNet)
      assert.equal(res.feeCents + res.netCents, gross)
    }
    // Explicit custom feeBps (e.g. legacy 15%) continues to compute accurately
    const legacy = calculateWithdrawalFeeCents(10_004n, 1500)
    assert.equal(legacy.feeBps, 1500)
    assert.equal(legacy.feeCents, 1_501n)
    assert.equal(legacy.netCents, 8_503n)
    assert.equal(formatCentsToYuanDecimal(5n), '0.05')
    assert.equal(formatCentsToYuanDecimal(1990n), '19.90')
    assert.equal(formatCentsToYuanDecimal(10_000_000n), '100000.00')
  })

  test('registers all 10 tx admin audit actions & unified 15-item LEDGER_REASONS matching 141001 SQL', () => {
    const expectedActions = [
      'site_pay.application.decide',
      'site_pay.site.status_update',
      'site_pay.payout.claim',
      'site_pay.payout.decide',
      'site_pay.payout.reconcile',
      'site_pay.patrol_alert.resolve',
      'site_pay.order.refund',
      'site_pay.refund.confirm',
      'site_pay.patrol.manual',
      'site_pay.ai_review.trigger',
    ] as const
    for (const action of expectedActions) {
      assert.deepEqual(ADMIN_AUDIT_ACTIONS[action], { kind: 'write', mode: 'tx' })
    }

    const dir = path.dirname(fileURLToPath(import.meta.url))
    const migSql = readFileSync(
      path.resolve(dir, '../../db/migrations/20261209141001_site_pay_credit_ledger_add_check.sql'),
      'utf8',
    )
    const match = /credit_ledger_reason_check_v2\s+CHECK\s*\(reason\s+IN\s*\(([\s\S]*?)\)\)/i.exec(migSql)
    assert.ok(match, 'expected credit_ledger_reason_check_v2 in 141001 migration SQL')
    const sqlReasons = Array.from(match![1]!.matchAll(/'([a-z0-9_]+)'/g)).map((m) => m[1]!).sort()
    const tsReasons = [...LEDGER_REASONS].sort()
    assert.deepEqual(tsReasons, sqlReasons)
    assert.equal(tsReasons.length, 15)
  })

  test('creditWalletFromSiteEarningsTx locks users FOR UPDATE, increments credits 1:1, and rejects <= 0n', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    let userCredits = 500n
    const mockClient = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params })
        if (sql.includes('SELECT credits::text')) return { rows: [{ credits: userCredits.toString() }] }
        if (sql.includes('UPDATE users SET credits')) {
          userCredits = BigInt(String(params[0]))
          return { rows: [] }
        }
        if (sql.includes('INSERT INTO credit_ledger')) return { rows: [{ id: '9001' }] }
        return { rows: [] }
      },
    } as unknown as PoolClient

    const res = await creditWalletFromSiteEarningsTx(mockClient, 42, 12_345n, 'sptr_test1', '测试转算力')
    assert.equal(res.ledger_id, 9001n)
    assert.equal(res.balance_after, 12_845n)
    assert.ok(queries[0]!.sql.includes('FOR UPDATE'))
    await assert.rejects(() => creditWalletFromSiteEarningsTx(mockClient, 42, 0n, 'sptr_zero'), TypeError)
  })
})

describe('SitePay Core — T2 Audit & Final Review Fixes (#01-#15, #18-#20)', () => {
  const siteId = '11111111-1111-4111-8111-111111111111'
  const defaultEdge = {
    edgeSiteId: siteId,
    edgeRevision: 1,
    edgeContentSha256: 'hash_content_v1',
  }

  function createFixture(opts?: { provider?: SitePaymentProvider; startTime?: Date }) {
    let clock = new Date(opts?.startTime ?? '2026-12-09T10:00:00Z')
    const repo = new InMemorySitePayRepo()
    repo.seedSite({
      siteId,
      slug: 'demo-tool',
      ownerUserId: 101,
      title: '演示数字工具站',
      customDomain: 'shop.demo.example',
      customDomainVerified: true,
      contentSha256: 'hash_content_v1',
      serverApiSha256: 'hash_api_v1',
      hasServerApi: true,
      edgeRevision: 1,
      visibility: 'public',
    })
    repo.addCollaborator(siteId, 102)

    const aiReviewer = createSitePayAiReviewer({
      completeFn: async (prompt) => {
        if (prompt.taskKind === 'application') {
          return JSON.stringify({
            riskLevel: 'green',
            recommendation: 'approve',
            plainSummary: '纯数字工具订阅服务，无实物和违规风险。',
            findings: [],
          })
        }
        if (prompt.taskKind === 'payout') {
          return JSON.stringify({
            riskLevel: 'green',
            recommendation: 'approve',
            plainSummary: '买家分散度正常，建议认领后打款。',
            findings: [],
          })
        }
        if (prompt.taskKind === 'publish_diff') {
          return JSON.stringify({
            riskLevel: 'green',
            recommendation: 'approve',
            plainSummary: '仅前端文案微调。',
            findings: [],
          })
        }
        return JSON.stringify({
          riskLevel: 'green',
          shouldAlert: false,
          severity: 'info',
          shouldFreezeSettlement: false,
          title: '巡检正常',
          plainSummary: '线上内容与核准用途一致。',
          findings: [],
        })
      },
    })

    const prov = opts?.provider ?? new DevMockSiteProvider()
    const service = createSitePayService({
      repo,
      publicBaseUrl: 'https://openclaude.example',
      sitesBaseDomain: 'sites.openclaude.example',
      provider: prov,
      providers: { [prov.name]: prov },
      devMockEnabled: prov.name === 'dev_mock',
      aiReviewer,
      fetchSitePreview: async () => '演示数字工具站：提供在线公式模板解锁，¥150/次',
      now: () => new Date(clock),
    })

    return {
      repo,
      service,
      advanceMs: (ms: number) => {
        clock = new Date(clock.getTime() + ms)
      },
      advanceHours: (h: number) => {
        clock = new Date(clock.getTime() + h * 3600_000)
      },
    }
  }

  test('#01 & #08: Hupijiao refund stays refund_pending, owner refund enforces expectedSiteId, prepayRef vs providerOrder (#14)', async () => {
    const hupi = new HupijiaoSiteProvider({
      appId: '20190001',
      appSecret: 'secret_hupi',
      notifyUrl: 'https://openclaude.example/api/site-pay/callbacks/hupijiao',
      client: {
        async createQr(input) {
          return {
            qrcodeUrl: 'https://api.xunhupay.com/qr.png',
            mobileUrl: null,
            providerOrder: `hupi_prepay_${input.orderNo}`,
            raw: {},
          }
        },
      },
    })
    const { repo, service } = createFixture({ provider: hupi })
    const app = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '模板站',
      pricingDesc: '¥100',
      refundPolicy: '7天',
      contactInfo: 'a@b.com',
    })
    await service.adminDecideApplication(1, app.id, { decision: 'approve' })

    const { order } = await service.createSiteCheckoutOrder({
      slug: 'demo-tool',
      ...defaultEdge,
      title: '模板',
      amountCents: 10_000n,
      buyerUserId: 201,
    })
    // #14: Hupijiao checkout stores prepayRef, leaves providerOrder null until verified callback
    assert.equal(order.prepayRef, `hupi_prepay_${order.orderNo}`)
    assert.equal(order.providerOrder, null)

    // Pay via signed Hupijiao callback with real open_order_id
    const form: Record<string, string> = {
      appid: '20190001',
      trade_order_id: order.orderNo,
      open_order_id: `hupi_tx_${order.orderNo}`,
      total_fee: '100.00',
      status: 'OD',
      time: '1765280000',
      nonce_str: 'n1',
    }
    form.hash = signHupijiao(form, 'secret_hupi')
    const cb = await service.handleProviderCallback(
      'hupijiao',
      makeFakeReq({}),
      Buffer.from(new URLSearchParams(form).toString(), 'utf8'),
    )
    assert.equal(cb.ok, true)
    assert.equal((await repo.getOrderByNo(order.orderNo))?.providerOrder, `hupi_tx_${order.orderNo}`)

    // #08: Owner refund with wrong expectedSiteId rejected 403 SITE_ID_MISMATCH
    await expectSitePayError(
      () =>
        service.requestSiteOrderRefund(
          101,
          false,
          order.orderNo,
          '跨站退款尝试',
          undefined,
          '99999999-9999-4999-8999-999999999999',
        ),
      403,
      'SITE_ID_MISMATCH',
    )

    // Request refund with matching siteId: MUST stay refund_pending
    const { order: refOrd, refund } = await service.requestSiteOrderRefund(
      101,
      false,
      order.orderNo,
      '买家申请退款',
      undefined,
      siteId,
    )
    assert.equal(refOrd.status, 'refund_pending')
    assert.equal(refund.status, 'refund_pending')
    assert.equal((await repo.getOrCreateCreatorAccount(101)).frozenCents, 0n)

    // Admin marks fail -> releases reserve back to frozen_cents & restores paid
    const failed = await service.adminConfirmManualRefund(1, refund.refundNo, {
      decision: 'fail',
      note: '买家撤回退款',
    })
    assert.equal(failed.order.status, 'paid')
    assert.equal(failed.refund.status, 'failed')
    assert.equal((await repo.getOrCreateCreatorAccount(101)).frozenCents, 10_000n)

    // Request refund again & confirm with unique manual receipt -> transitions to refunded
    const { refund: refund2 } = await service.requestSiteOrderRefund(101, false, order.orderNo, '再次申请退款', undefined, siteId)
    const confirmed = await service.adminConfirmManualRefund(1, refund2.refundNo, {
      decision: 'confirm',
      manualReceiptNo: 'WX-MANUAL-RCPT-001',
      note: '已人工原路退回',
    })
    assert.equal(confirmed.order.status, 'refunded')
    assert.equal(confirmed.refund.status, 'refunded')
    assert.equal(confirmed.refund.manualReceiptNo, 'WX-MANUAL-RCPT-001')
    assert.ok(repo.adminAudits.some((a) => a.action === 'site_pay.refund.confirm'))
  })

  test('#01 P0: Auto-provider refund 5xx/ABNORMAL keeps reserve frozen, unsent crash recovery resends on not_found, manual confirm gated by forceReconcile', async () => {
    let refundMode: 'throw_5xx' | 'abnormal' | 'closed' | 'success' = 'throw_5xx'
    let queryMode: 'not_found' | 'pending' | 'success' | 'closed' = 'not_found'
    let createRefundCalls = 0
    let polledRefundNos: string[] = []

    const mockWeChat: SitePaymentProvider = {
      name: 'wechat_v3',
      async createCheckout(input) {
        return { qrcodeUrl: `weixin://pay/${input.orderNo}`, h5Url: null, prepayRef: null, providerOrder: null, raw: {} }
      },
      async verifyCallback() {
        return { verified: false, orderNo: '', providerOrder: null, amountCents: 0n, status: 'pending', raw: {} }
      },
      async createRefund(input) {
        createRefundCalls++
        if (refundMode === 'throw_5xx') {
          throw new SitePayError(502, 'WECHAT_PAY_HTTP_502', 'gateway timeout')
        }
        if (refundMode === 'abnormal') {
          return {
            status: 'refund_pending',
            providerRefundId: `wxrf_${input.refundNo}`,
            deterministicFailure: false,
            failureReason: 'WECHAT_REFUND_ABNORMAL',
            raw: {},
          }
        }
        if (refundMode === 'closed') {
          return {
            status: 'failed',
            providerRefundId: `wxrf_${input.refundNo}`,
            deterministicFailure: true,
            failureReason: 'CLOSED',
            raw: {},
          }
        }
        return {
          status: 'refunded',
          providerRefundId: `wxrf_${input.refundNo}`,
          deterministicFailure: false,
          raw: {},
        }
      },
      async queryRefund(refundNo) {
        polledRefundNos.push(refundNo)
        if (queryMode === 'not_found') {
          return { status: 'not_found', providerRefundId: null, deterministicFailure: false, raw: {} }
        }
        if (queryMode === 'pending') {
          return { status: 'refund_pending', providerRefundId: `wxrf_${refundNo}`, deterministicFailure: false, raw: {} }
        }
        if (queryMode === 'closed') {
          return { status: 'failed', providerRefundId: `wxrf_${refundNo}`, deterministicFailure: true, failureReason: 'CLOSED', raw: {} }
        }
        return { status: 'refunded', providerRefundId: `wxrf_${refundNo}`, deterministicFailure: false, raw: {} }
      },
    }

    const { repo, service, advanceMs } = createFixture({ provider: mockWeChat })
    const app = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '工具',
      pricingDesc: '¥100',
      refundPolicy: '7天',
      contactInfo: 'a@b.com',
    })
    await service.adminDecideApplication(1, app.id, { decision: 'approve' })

    const { order } = await service.createSiteCheckoutOrder({
      slug: 'demo-tool',
      ...defaultEdge,
      title: '单品',
      amountCents: 10_000n,
      buyerUserId: 201,
    })
    await repo.markOrderPaidAndFreezeTx({
      orderNo: order.orderNo,
      provider: 'wechat_v3',
      providerOrder: '4200001',
      expectedAmountCents: 10_000n,
      callbackPayload: {},
      now: new Date('2026-12-09T10:01:00Z'),
    })

    // 1) createRefund throws 502 -> MUST stay refund_pending (dispatchState='unsent'), creator frozen stays 0n, alert raised
    const res1 = await service.requestSiteOrderRefund(101, false, order.orderNo, '测试5xx留挂', undefined, siteId)
    assert.equal(res1.order.status, 'refund_pending')
    assert.equal(res1.refund.status, 'refund_pending')
    assert.equal(res1.refund.dispatchState, 'unsent')
    assert.equal((await repo.getOrCreateCreatorAccount(101)).frozenCents, 0n)
    assert.ok((await repo.listOpenAlertsBySite(siteId, 10)).some((a) => a.autoAction === 'refund_reconciliation_required'))

    // 2) Manual confirm on wechat_v3 WITHOUT forceReconcile MUST be rejected 409
    await expectSitePayError(
      () =>
        service.adminConfirmManualRefund(1, res1.refund.refundNo, {
          decision: 'fail',
          note: '随意释放',
        }),
      409,
      'SITE_PAY_MANUAL_REFUND_NOT_ALLOWED_FOR_AUTO_PROVIDER',
    )

    // 3) Sweeper queries refund -> 'not_found' on 'unsent' refund -> resends createRefund idempotently!
    refundMode = 'abnormal'
    queryMode = 'not_found'
    const callsBefore = createRefundCalls
    advanceMs(1000)
    await service.runSweeperTick()
    assert.equal(createRefundCalls, callsBefore + 1)
    // ABNORMAL still stays refund_pending (now dispatched)
    const afterAbnormal = await repo.getRefundByNo(res1.refund.refundNo)
    assert.equal(afterAbnormal?.status, 'refund_pending')
    assert.equal(afterAbnormal?.dispatchState, 'dispatched')
    assert.ok(afterAbnormal?.lastPolledAt !== null)

    // 4) Sweeper queries again -> 'success' -> finalizes to refunded
    queryMode = 'success'
    advanceMs(1000)
    const tick2 = await service.runSweeperTick()
    assert.equal(tick2.reconciledRefunds, 1)
    assert.equal((await repo.getOrderByNo(order.orderNo))?.status, 'refunded')
    assert.equal((await repo.getRefundByNo(res1.refund.refundNo))?.dispatchState, 'confirmed')

    // 5) Explicit forceReconcile + >=10 char evidence IS allowed for admin emergency reconciliation on wechat_v3
    const { order: ord2 } = await service.createSiteCheckoutOrder({
      slug: 'demo-tool',
      ...defaultEdge,
      title: '单品2',
      amountCents: 5_000n,
      buyerUserId: 202,
    })
    await repo.markOrderPaidAndFreezeTx({
      orderNo: ord2.orderNo,
      provider: 'wechat_v3',
      providerOrder: '4200002',
      expectedAmountCents: 5_000n,
      callbackPayload: {},
      now: new Date('2026-12-09T10:02:00Z'),
    })
    refundMode = 'abnormal'
    const res2 = await service.requestSiteOrderRefund(101, false, ord2.orderNo, '异常对账', undefined, siteId)
    const forced = await service.adminConfirmManualRefund(1, res2.refund.refundNo, {
      decision: 'confirm',
      manualReceiptNo: 'WX-FORCE-RECON-001',
      note: '人工核对微信商户平台已退款',
      forceReconcile: true,
      reconciliationEvidence: '已在微信商户后台确认退款单 503999 已成功原路退回至买家零钱',
    })
    assert.equal(forced.refund.status, 'refunded')
    assert.ok(polledRefundNos.length >= 2)
  })

  test('#02, #11 & #14: Non-deterministic checkout error keeps pending+quota, deterministic 4xx cancels, closeOrder=false keeps quota, late callback compensates canceled & expired', async () => {
    let checkoutFailMode: 'none' | 'network_502' | 'deterministic_400' = 'network_502'
    let closeAllowed = false

    const testProv: SitePaymentProvider = {
      name: 'wechat_v3',
      async createCheckout(input) {
        if (checkoutFailMode === 'network_502') {
          throw new SitePayError(502, 'WECHAT_PAY_NETWORK_ERROR', 'socket hang up', false)
        }
        if (checkoutFailMode === 'deterministic_400') {
          throw new SitePayError(400, 'WECHAT_PAY_HTTP_400', 'PARAM_ERROR', true)
        }
        return { qrcodeUrl: `weixin://pay/${input.orderNo}`, h5Url: null, prepayRef: null, providerOrder: null, raw: {} }
      },
      async verifyCallback(_req, rawBody) {
        const parsed = JSON.parse(rawBody.toString('utf8')) as {
          orderNo: string
          providerOrder: string
          amountCents: string
        }
        return {
          verified: true,
          orderNo: parsed.orderNo,
          providerOrder: parsed.providerOrder,
          amountCents: BigInt(parsed.amountCents),
          status: 'paid',
          raw: parsed,
        }
      },
      async queryOrder() {
        return { status: 'pending', providerOrder: null, amountCents: null, raw: {} }
      },
      async closeOrder() {
        return { closed: closeAllowed, raw: {} }
      },
    }

    const { repo, service, advanceHours } = createFixture({ provider: testProv })
    const app = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '工具',
      pricingDesc: '¥50',
      refundPolicy: '7天',
      contactInfo: 'a@b.com',
    })
    await service.adminDecideApplication(1, app.id, { decision: 'approve' })

    const uKey = `${siteId}:2026-12-09`

    // 1) #11: Non-deterministic 502 MUST keep order pending & preserve daily quota
    await expectSitePayError(
      () =>
        service.createSiteCheckoutOrder({
          slug: 'demo-tool',
          ...defaultEdge,
          title: '网络超时单',
          amountCents: 5_000n,
          buyerUserId: 201,
        }),
      502,
      'WECHAT_PAY_NETWORK_ERROR',
    )
    const pendingOn502 = Array.from(repo.orders.values())[0]!
    assert.equal(pendingOn502.status, 'pending')
    assert.equal(repo.dailyUsage.get(uKey), 5_000n)

    // 2) #11: Deterministic 400 MUST cancel order & release daily quota
    checkoutFailMode = 'deterministic_400'
    await expectSitePayError(
      () =>
        service.createSiteCheckoutOrder({
          slug: 'demo-tool',
          ...defaultEdge,
          title: '确定拒收单',
          amountCents: 3_000n,
          buyerUserId: 202,
        }),
      400,
      'WECHAT_PAY_HTTP_400',
    )
    const canceledOn400 = Array.from(repo.orders.values())[1]!
    assert.equal(canceledOn400.status, 'canceled')
    assert.equal(repo.dailyUsage.get(uKey), 5_000n) // 3_000n released, 5_000n preserved

    // 3) #02: Late verified callback on CANCELED order MUST compensate into paid + frozen
    const lateCanceledCb = await service.handleProviderCallback(
      'wechat_v3',
      makeFakeReq({}),
      Buffer.from(
        JSON.stringify({ orderNo: canceledOn400.orderNo, providerOrder: 'wx_late_cancel', amountCents: '3000' }),
        'utf8',
      ),
    )
    assert.equal(lateCanceledCb.ok, true)
    assert.equal((await repo.getOrderByNo(canceledOn400.orderNo))?.status, 'paid')
    assert.equal((await repo.getOrCreateCreatorAccount(101)).frozenCents, 3_000n)
    assert.equal(repo.dailyUsage.get(uKey), 8_000n)

    // 4) #02: Sweeper expiry when closeOrder returns closed=false MUST keep pending & preserve daily quota!
    advanceHours(1)
    closeAllowed = false
    const tickFailClose = await service.runSweeperTick()
    assert.equal(tickFailClose.expiredOrders, 0)
    assert.equal((await repo.getOrderByNo(pendingOn502.orderNo))?.status, 'pending')
    assert.equal(repo.dailyUsage.get(uKey), 8_000n)

    // Now provider confirms closeOrder -> expires & releases 5_000n daily usage
    closeAllowed = true
    const tickClosed = await service.runSweeperTick()
    assert.equal(tickClosed.expiredOrders, 1)
    assert.equal((await repo.getOrderByNo(pendingOn502.orderNo))?.status, 'expired')
    assert.equal(repo.dailyUsage.get(uKey), 3_000n)

    // 5) #02: Late verified callback on EXPIRED order compensates into paid + frozen & re-accounts daily usage
    const lateExpiredCb = await service.handleProviderCallback(
      'wechat_v3',
      makeFakeReq({}),
      Buffer.from(
        JSON.stringify({ orderNo: pendingOn502.orderNo, providerOrder: 'wx_late_exp', amountCents: '5000' }),
        'utf8',
      ),
    )
    assert.equal(lateExpiredCb.ok, true)
    assert.equal((await repo.getOrderByNo(pendingOn502.orderNo))?.status, 'paid')
    assert.equal((await repo.getOrCreateCreatorAccount(101)).frozenCents, 8_000n)
    assert.equal(repo.dailyUsage.get(uKey), 8_000n)
  })

  test('#03, #04 & #13: Re-review clears old AI fields & blocks deciding ai_reviewing; stale paying -> reconciling & adminReconcileStalePayout', async () => {
    const { repo, service, advanceHours } = createFixture()
    const app = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '工具',
      pricingDesc: '¥150',
      refundPolicy: '7天',
      contactInfo: 'a@b.com',
    })

    // #03: Bump for re-review clears old ai_* fields and blocks adminDecideApplication while ai_reviewing
    const bumped = await repo.bumpApplicationForReReviewTx({
      adminId: 1,
      applicationId: app.id,
      now: new Date('2026-12-09T10:01:00Z'),
    })
    assert.equal(bumped.status, 'ai_reviewing')
    assert.equal(bumped.aiRiskLevel, null)
    assert.equal(bumped.aiSummary, null)
    await expectSitePayError(
      () => service.adminDecideApplication(1, app.id, { decision: 'approve' }),
      409,
      'SITE_PAY_AI_REVIEW_IN_PROGRESS',
    )
    // Finish review cleanly via CAS
    await repo.updateApplicationAiResultCas({
      applicationId: app.id,
      expectedReviewVersion: bumped.reviewVersion,
      status: 'pending_admin',
      aiModel: 'antigravity-gemini-4-hydrogen',
      aiRiskLevel: 'green',
      aiRecommendation: 'approve',
      aiSummary: 'fresh ok',
      aiFindings: [],
      aiSuggestedSingleLimitCents: null,
      aiSuggestedDailyLimitCents: null,
      now: new Date('2026-12-09T10:02:00Z'),
    })
    await service.adminDecideApplication(1, app.id, { decision: 'approve' })

    // Earn ¥300 across 2 orders, mature T+3
    const { order: o1 } = await service.createSiteCheckoutOrder({ slug: 'demo-tool', ...defaultEdge, title: 'A', amountCents: 15_000n, buyerUserId: 201 })
    const { order: o2 } = await service.createSiteCheckoutOrder({ slug: 'demo-tool', ...defaultEdge, title: 'B', amountCents: 15_000n, buyerUserId: 202 })
    await service.simulateMockPaid(o1.orderNo)
    await service.simulateMockPaid(o2.orderNo)
    advanceHours(73)
    await service.runSweeperTick()

    // #13: Idempotent credit transfer
    const t1 = await service.transferEarningsToCredits(101, 5_000n, 'idem-key-001', '买算力')
    assert.equal(t1.idempotentReplay, false)
    const t1Replay = await service.transferEarningsToCredits(101, 5_000n, 'idem-key-001', '买算力')
    assert.equal(t1Replay.idempotentReplay, true)
    assert.equal(t1Replay.transferId, t1.transferId)

    // #04: Payout claim -> TTL expires -> transitions to `reconciling`, blocking Admin 2 direct claim/approve/reject!
    const p1 = await service.requestCashWithdrawal(101, {
      grossCents: 10_000n,
      payeeType: 'alipay',
      payeeName: '张三',
      payeeAccount: '13800138000',
    })
    const claimed = await service.adminClaimPayout(1, p1.id)
    assert.equal(claimed.status, 'paying')

    // Expire the 30-min claim TTL
    advanceHours(1)
    // Second admin trying to claim triggers reconciling & gets 409 SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED
    await expectSitePayError(
      () => service.adminClaimPayout(2, p1.id),
      409,
      'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED',
    )
    assert.equal((await repo.getPayoutById(p1.id))?.status, 'reconciling')

    // Normal approve/reject blocked on reconciling
    await expectSitePayError(
      () => service.adminDecidePayout(2, p1.id, { decision: 'reject', note: '直接驳回' }),
      409,
      'SITE_PAY_PAYOUT_RECONCILIATION_REQUIRED',
    )

    // Reconcile confirm_unpaid_reopen -> returns to pending_admin with audit
    const reopened = await service.adminReconcileStalePayout(2, p1.id, {
      action: 'confirm_unpaid_reopen',
      reconciliationNote: '已在财务网银逐笔核对 10:00-11:30 流水，确认原管理员未向该账户出款',
    })
    assert.equal(reopened.status, 'pending_admin')
    assert.equal(reopened.claimedByAdminId, null)
    assert.ok(repo.adminAudits.some((a) => a.action === 'site_pay.payout.reconcile'))

    // Re-claim, expire again, then reconcile confirm_paid -> settled with unique reference
    await service.adminClaimPayout(2, p1.id)
    advanceHours(1)
    await service.runSweeperTick()
    assert.equal((await repo.getPayoutById(p1.id))?.status, 'reconciling')

    const settled = await service.adminReconcileStalePayout(2, p1.id, {
      action: 'confirm_paid',
      payoutReference: 'BANK-RECON-20261209-01',
      reconciliationNote: '财务网银查明原操作已成功打款，补录银行回单流水结案',
    })
    assert.equal(settled.status, 'settled')
    assert.equal(settled.payoutReference, 'BANK-RECON-20261209-01')
  })

  test('#05, #06, #09, #15 & #18: Edge revision/siteId enforcement, 4-way publish diff gate, L1 sequence & retiring delete guard', async () => {
    const { repo, service } = createFixture()

    // #18: assertSiteCanDelete sets retiring=true -> blocks future applications & checkout
    await service.assertSiteCanDelete(siteId)
    assert.equal(repo.configs.get(siteId)?.retiring, true)
    await expectSitePayError(
      () =>
        service.submitApplication(101, 'demo-tool', {
          businessSummary: '工具',
          pricingDesc: '¥50',
          refundPolicy: '7天',
          contactInfo: 'a@b.com',
        }),
      409,
      'SITE_PAY_SITE_RETIRING',
    )
    // Reset retiring + status for remainder of test
    repo.configs.get(siteId)!.retiring = false
    repo.configs.get(siteId)!.paymentStatus = 'none'

    const app = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '工具',
      pricingDesc: '¥50',
      refundPolicy: '7天',
      contactInfo: 'a@b.com',
    })
    await service.adminDecideApplication(1, app.id, { decision: 'approve' })
    // Seed approved baseline content summary + scriptSha256
    repo.configs.get(siteId)!.approvedContentSummary = 'v1 summary'
    repo.configs.get(siteId)!.approvedScriptSha256 = 'script_sha_v1'

    // #09: Mismatched edgeSiteId (different existing site vs route slug) rejected 403 SITE_ID_MISMATCH;
    // unknown edgeSiteId rejected 404 SITE_NOT_FOUND
    const otherSiteId = '22222222-2222-4222-8222-222222222222'
    repo.seedSite({
      siteId: otherSiteId,
      slug: 'other-site',
      ownerUserId: 999,
      title: '其他站点',
      customDomain: null,
      customDomainVerified: false,
      contentSha256: 'hash_other',
      serverApiSha256: '',
      hasServerApi: false,
      edgeRevision: 1,
      visibility: 'public',
    })
    await expectSitePayError(
      () =>
        service.createSiteCheckoutOrder({
          slug: 'demo-tool',
          edgeSiteId: otherSiteId,
          edgeRevision: 1,
          edgeContentSha256: 'hash_content_v1',
          title: '单品',
          amountCents: 5_000n,
          buyerUserId: 201,
        }),
      403,
      'SITE_ID_MISMATCH',
    )
    await expectSitePayError(
      () =>
        service.createSiteCheckoutOrder({
          slug: 'demo-tool',
          edgeSiteId: '99999999-9999-4999-8999-999999999999',
          edgeRevision: 1,
          edgeContentSha256: 'hash_content_v1',
          title: '单品',
          amountCents: 5_000n,
          buyerUserId: 201,
        }),
      404,
      'SITE_NOT_FOUND',
    )

    // #05: Mismatched edgeRevision rejected 403 SITE_PAY_RE_REVIEW_REQUIRED
    await expectSitePayError(
      () =>
        service.createSiteCheckoutOrder({
          slug: 'demo-tool',
          edgeSiteId: siteId,
          edgeRevision: 99,
          edgeContentSha256: 'hash_content_v1',
          title: '单品',
          amountCents: 5_000n,
          buyerUserId: 201,
        }),
      403,
      'SITE_PAY_RE_REVIEW_REQUIRED',
    )

    // Valid checkout
    const { order } = await service.createSiteCheckoutOrder({
      slug: 'demo-tool',
      ...defaultEdge,
      title: '单品',
      amountCents: 5_000n,
      buyerUserId: 201,
      buyerSub: 'clv_201',
      buyerTokenSiteId: siteId,
      returnUrl: '/thanks?ok=1',
    })
    assert.equal('buyerUserId' in order, false)
    assert.equal(order.returnUrl, 'https://shop.demo.example/thanks?ok=1')

    // #09: Runtime & visitor queries enforce expectedSiteId & tenant isolation
    await expectSitePayError(
      () => service.getSiteOrderForRuntime('demo-tool', order.orderNo, otherSiteId),
      403,
      'SITE_ID_MISMATCH',
    )
    await expectSitePayError(
      () => service.getVisitorOrderStatus('demo-tool', order.orderNo, otherSiteId),
      403,
      'SITE_ID_MISMATCH',
    )
    await expectSitePayError(
      () => service.getSiteOrderForRuntime('other-site', order.orderNo, otherSiteId),
      404,
      'SITE_PAY_ORDER_NOT_FOUND',
    )
    const vis = await service.getVisitorOrderStatus('demo-tool', order.orderNo, siteId)
    assert.deepEqual(Object.keys(vis).sort(), ['amountCents', 'expiresAt', 'orderNo', 'paidAt', 'status', 'title'])

    // #15: Sequence-based L1 evaluation increments l1EventSeq & prevents stale check clobber
    await service.simulateMockPaid(order.orderNo)
    const paidOrd = (await repo.getOrderByNo(order.orderNo))!
    assert.equal(paidOrd.l1EventSeq, 1)
    assert.equal(paidOrd.l1CheckedSeq, 1)
    // Simulate a second event (seq=2) while an older worker tries to consume seq=1 -> ignored
    paidOrd.l1EventSeq = 2
    const staleL1 = await repo.recordL1EvaluationTx({
      orderId: paidOrd.id,
      targetSeq: 1,
      siteId,
      slug: 'demo-tool',
      ownerUserId: 101,
      shouldAlert: false,
      now: new Date(),
    })
    assert.equal(staleL1, null)
    assert.equal(paidOrd.l1CheckedSeq, 1) // NOT overwritten; seq=2 still pending!
    assert.equal((await repo.findPendingL1Orders(10)).length, 1)

    // Advisory-only publish check: pre-publish tracks 'publishing' WITHOUT suspending paymentStatus
    await service.onSiteBeforePublish({
      siteId,
      slug: 'demo-tool',
      contentSha256: 'hash_content_v2',
      serverApiSha256: 'hash_api_v2',
      edgeRevision: 2,
    })
    assert.equal(repo.configs.get(siteId)?.paymentStatus, 'approved')
    assert.equal(repo.configs.get(siteId)?.pendingReReviewState, 'publishing')
    assert.equal((await repo.listPendingReReviewSites(10)).length, 0)

    // Script + server API changed & missing previousContentSummary: AI still runs, never pauses checkout!
    repo.sites.get(siteId)!.contentSha256 = 'hash_content_v2'
    repo.sites.get(siteId)!.serverApiSha256 = 'hash_api_v2'
    repo.sites.get(siteId)!.edgeRevision = 2
    repo.configs.get(siteId)!.approvedContentSummary = null
    await service.onSitePublished({
      siteId,
      slug: 'demo-tool',
      ownerUserId: 101,
      title: '演示数字工具站',
      previousContentSha256: 'hash_content_v1',
      previousServerApiSha256: 'hash_api_v1',
      contentSha256: 'hash_content_v2',
      serverApiSha256: 'hash_api_v2',
      contentSummary: 'v2 常规更新后端接口和脚本',
      previousScriptSha256: 'script_sha_v1',
      scriptSha256: 'script_sha_v2_CHANGED',
      edgeRevision: 2,
      hasServerApi: true,
    })
    assert.equal(repo.configs.get(siteId)?.paymentStatus, 'approved')
    assert.equal(repo.configs.get(siteId)?.approvedContentSha256, 'hash_content_v2')
    assert.equal(repo.configs.get(siteId)?.approvedServerApiSha256, 'hash_api_v2')
    assert.equal(repo.configs.get(siteId)?.approvedContentSummary, 'v2 常规更新后端接口和脚本')

    // Checkout immediately succeeds on newly published v2 revision
    const v2Order = await service.createSiteCheckoutOrder({
      slug: 'demo-tool',
      edgeSiteId: siteId,
      edgeRevision: 2,
      edgeContentSha256: 'hash_content_v2',
      title: '发版后正常收款单',
      amountCents: 2_000n,
      buyerUserId: 202,
    })
    assert.equal(v2Order.order.status, 'pending')

    // #19: Strict port check
    assert.throws(
      () =>
        normalizeSiteReturnUrl(
          'https://demo-tool.sites.openclaude.example:8443/ok',
          { slug: 'demo-tool', customDomain: null, customDomainVerified: false },
          'sites.openclaude.example',
        ),
      SitePayError,
    )
  })

  test('advisory-only patrol & publish diff: zero auto-suspend, zero auto-freeze, plain-Chinese advice, manual restore works across hash drift', async () => {
    const repo = new InMemorySitePayRepo()
    repo.seedSite({
      siteId,
      slug: 'demo-tool',
      ownerUserId: 101,
      title: '演示数字工具站',
      customDomain: null,
      customDomainVerified: false,
      contentSha256: 'hash_content_v1',
      serverApiSha256: 'hash_api_v1',
      hasServerApi: true,
      edgeRevision: 1,
      visibility: 'public',
    })
    const aiReviewer = createSitePayAiReviewer({
      completeFn: async (prompt) => {
        if (prompt.taskKind === 'publish_diff') {
          return JSON.stringify({
            riskLevel: 'yellow',
            recommendation: 'review',
            plainSummary: '本次发版调整了支付说明与服务端接口，建议打开站点核对一眼是否仍符合原核准用途。',
            findings: [{ severity: 'warn', category: 'diff', title: '接口与文案有较大改动', detail: '建议抽空人工确认。' }],
          })
        }
        if (prompt.taskKind === 'patrol') {
          // Even if the model proposes shouldFreezeSettlement=true and red risk, system MUST NOT auto-freeze.
          return JSON.stringify({
            riskLevel: 'red',
            shouldAlert: true,
            severity: 'high',
            shouldFreezeSettlement: true,
            title: '站点内容疑似偏离原用途，建议人工核查',
            plainSummary: '当前页面新增了未报备的代充服务入口，建议管理员打开核查并由人工决定是否暂停收款。',
            findings: [{ severity: 'high', category: 'patrol', title: '疑似新增未报备类目', detail: '建议人工查看首页。' }],
          })
        }
        return JSON.stringify({
          riskLevel: 'green',
          recommendation: 'approve',
          plainSummary: '合规',
          findings: [],
        })
      },
    })
    const prov = new DevMockSiteProvider()
    const service = createSitePayService({
      repo,
      aiReviewer,
      provider: prov,
      providers: { [prov.name]: prov },
      devMockEnabled: true,
      publicBaseUrl: 'https://openclaude.example',
      sitesBaseDomain: 'sites.openclaude.example',
      fetchSitePreview: async () => '<html><body>演示数字工具站</body></html>',
    })

    const app = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '数字工具',
      pricingDesc: '¥50',
      refundPolicy: '7天',
      contactInfo: 'a@b.com',
    })
    await service.adminDecideApplication(1, app.id, {
      decision: 'approve',
      singleLimitCents: 100_000n,
      dailyLimitCents: 500_000n,
    })
    repo.sites.get(siteId)!.contentSha256 = 'hash_content_v2'
    repo.sites.get(siteId)!.serverApiSha256 = 'hash_api_v2'
    repo.sites.get(siteId)!.edgeRevision = 2
    await service.onSiteBeforePublish({
      siteId,
      slug: 'demo-tool',
      contentSha256: 'hash_content_v2',
      serverApiSha256: 'hash_api_v2',
      edgeRevision: 2,
    })
    await service.onSitePublished({
      siteId,
      slug: 'demo-tool',
      ownerUserId: 101,
      title: '演示数字工具站',
      previousContentSha256: 'hash_content_v1',
      previousServerApiSha256: 'hash_api_v1',
      contentSha256: 'hash_content_v2',
      serverApiSha256: 'hash_api_v2',
      contentSummary: '调整支付说明',
      edgeRevision: 2,
      hasServerApi: true,
    })
    assert.equal(repo.configs.get(siteId)?.paymentStatus, 'approved')
    assert.equal(repo.configs.get(siteId)?.settlementFrozen, false)
    const publishAlerts = Array.from(repo.alerts.values()).filter((a) => a.source === 'publish_diff')
    assert.equal(publishAlerts.length, 1)
    assert.equal(publishAlerts[0]!.autoAction, null)
    assert.equal(publishAlerts[0]!.plainSummary.includes('server_api_sha256'), false)
    assert.equal(publishAlerts[0]!.plainSummary.includes('re_review_required'), false)

    // Checkout still works after flagged publish diff!
    const created = await service.createSiteCheckoutOrder({
      slug: 'demo-tool',
      edgeSiteId: siteId,
      edgeRevision: 2,
      edgeContentSha256: 'hash_content_v2',
      title: '工具包',
      amountCents: 60_000n, // >= ¥500 triggers L1 sameBuyerAmountCents24h threshold on pay!
      buyerUserId: 301,
    })
    await service.simulateMockPaid(created.order.orderNo)

    // 2) L1 real-time risk hit -> advisory alert ONLY, NEVER auto-freezes settlement!
    assert.equal(repo.configs.get(siteId)?.settlementFrozen, false)
    const l1Alerts = Array.from(repo.alerts.values()).filter((a) => a.source === 'l1_realtime')
    assert.equal(l1Alerts.length, 1)
    assert.equal(l1Alerts[0]!.autoAction, null)
    assert.equal(l1Alerts[0]!.plainSummary.includes('settlement_frozen=true'), false)

    // 3) L3 manual/periodic patrol returns red + shouldFreezeSettlement:true -> advisory alert ONLY, NEVER auto-freezes!
    await service.adminRunSitePatrol(1, siteId)
    assert.equal(repo.configs.get(siteId)?.settlementFrozen, false)
    assert.equal(repo.configs.get(siteId)?.paymentStatus, 'approved')
    const l3Alerts = Array.from(repo.alerts.values()).filter((a) => a.source === 'l3_periodic')
    assert.equal(l3Alerts.length, 1)
    assert.equal(l3Alerts[0]!.autoAction, null)

    // 4) Manual admin suspend + restore works cleanly even after hashes drifted from initial approval
    await service.adminUpdateSitePayStatus(1, siteId, { action: 'suspend', note: '人工暂停核查' })
    assert.equal(repo.configs.get(siteId)?.paymentStatus, 'suspended')
    await service.adminUpdateSitePayStatus(1, siteId, { action: 'restore', note: '人工核查通过恢复收款' })
    assert.equal(repo.configs.get(siteId)?.paymentStatus, 'approved')
    assert.equal(repo.configs.get(siteId)?.approvedContentSha256, 'hash_content_v2')
    assert.equal(repo.configs.get(siteId)?.approvedServerApiSha256, 'hash_api_v2')

    // 5) Guard real repo.ts never auto-downgrades publish_diff or auto-freezes L1/L3
    const repoSource = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../repo.ts'),
      'utf8',
    )
    assert.equal(repoSource.includes("'downgraded_to_re_review_required'"), false)
    assert.equal(repoSource.includes("SET payment_status = 're_review_required'"), false)
    assert.equal(repoSource.includes('L3 巡检高危自动熔断'), false)
  })

  test('#20: resolveSitePaymentProvidersFromConfig enforces strict development|test allowlist for dev_mock', () => {
    assert.throws(() =>
      resolveSitePaymentProvidersFromConfig({ NODE_ENV: 'production', SITE_PAY_DEV_MOCK_ENABLED: true }),
    )
    assert.throws(() =>
      resolveSitePaymentProvidersFromConfig({ NODE_ENV: '', SITE_PAY_DEV_MOCK_ENABLED: true }),
    )
    assert.throws(() =>
      resolveSitePaymentProvidersFromConfig({ NODE_ENV: 'staging', SITE_PAY_PROVIDER: 'dev_mock' }),
    )
    const devRes = resolveSitePaymentProvidersFromConfig({ NODE_ENV: 'test', SITE_PAY_DEV_MOCK_ENABLED: true })
    assert.equal(devRes.devMockEnabled, true)
    assert.equal(devRes.active?.name, 'dev_mock')
  })

  test('submitApplication autofills defaults for empty/partial input and reuses previousApp fields on resubmit', async () => {
    const { repo, service } = createFixture()

    // 1) Initial application with empty object {} autofills all 4 required fields
    const initial = await service.submitApplication(101, 'demo-tool', {})
    assert.equal(initial.triggerKind, 'initial')
    assert.equal(initial.status, 'pending_admin')
    assert.equal(
      initial.businessSummary,
      '为站点「演示数字工具站」提供在线数字服务或功能收款（由系统结合站点实际页面内容自动核验）',
    )
    assert.equal(
      initial.pricingDesc,
      '按站点页面实际展示价格收取（受平台单笔/单日限额约束）',
    )
    assert.equal(
      initial.refundPolicy,
      '数字服务交付异常或重复扣款，7 天内支持全额原路退款',
    )
    assert.equal(initial.contactInfo, '站点所有者账号（ID: 101）')

    const savedInitial = await repo.getApplicationById(initial.id)
    assert.equal(savedInitial?.businessSummary, initial.businessSummary)
    assert.equal(savedInitial?.pricingDesc, initial.pricingDesc)
    assert.equal(savedInitial?.refundPolicy, initial.refundPolicy)
    assert.equal(savedInitial?.contactInfo, initial.contactInfo)

    // Pending review conflict guard still holds
    await expectSitePayError(
      () => service.submitApplication(101, 'demo-tool', {}),
      409,
      'SITE_PAY_APPLICATION_CONFLICT',
    )

    // 2) Reject initial app, then resubmit with only partial field override -> reuses previousApp for omitted fields
    await service.adminDecideApplication(1, initial.id, {
      decision: 'reject',
      note: '请补充收费项说明',
    })
    const resubmitPartial = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '  AI 公式模板永久解锁  ',
      pricingDesc: '   ',
    })
    assert.equal(resubmitPartial.triggerKind, 'resubmit')
    assert.equal(resubmitPartial.businessSummary, 'AI 公式模板永久解锁')
    assert.equal(resubmitPartial.pricingDesc, initial.pricingDesc)
    assert.equal(resubmitPartial.refundPolicy, initial.refundPolicy)
    assert.equal(resubmitPartial.contactInfo, initial.contactInfo)

    // 3) Reject again, then resubmit with explicit full fields -> preserves caller values verbatim
    await service.adminDecideApplication(1, resubmitPartial.id, {
      decision: 'reject',
      note: '补充联系方式',
    })
    const resubmitFull = await service.submitApplication(101, 'demo-tool', {
      businessSummary: '完整业务说明',
      pricingDesc: '单次 ¥19.9',
      refundPolicy: '7 天无理由退款',
      contactInfo: 'owner@demo.example',
    })
    assert.equal(resubmitFull.businessSummary, '完整业务说明')
    assert.equal(resubmitFull.pricingDesc, '单次 ¥19.9')
    assert.equal(resubmitFull.refundPolicy, '7 天无理由退款')
    assert.equal(resubmitFull.contactInfo, 'owner@demo.example')

    // Approved conflict guard still holds
    await service.adminDecideApplication(1, resubmitFull.id, { decision: 'approve' })
    await expectSitePayError(
      () => service.submitApplication(101, 'demo-tool', {}),
      409,
      'SITE_PAY_APPLICATION_CONFLICT',
    )
  })
})

describe('SitePay Core — WeChat Pay V3 (#23/#01/#02), Sweeper & 4-step Migrations (#16/#17)', () => {
  test('#23 & #01: WeChat Pay V3 verifies response signatures, strict refund receipt cross-validation, 404 not_found & ABNORMAL stay pending', async () => {
    const merchantKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const platformKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })

    const apiV3Key = '0123456789abcdef0123456789abcdef'
    const fixedNowSec = 1765280000

    function makeSignedWeChatResponse(
      bodyObj: Record<string, unknown>,
      opts?: { status?: number; omitSerial?: boolean; tamperSig?: boolean },
    ): Response {
      const bodyText = JSON.stringify(bodyObj)
      const ts = String(fixedNowSec)
      const nonce = 'resp-nonce-1'
      const sig = opts?.tamperSig
        ? 'AAAA'
        : createSign('RSA-SHA256')
            .update(`${ts}\n${nonce}\n${bodyText}\n`, 'utf8')
            .sign(platformKeys.privateKey, 'base64')
      const headers = new Headers({
        'content-type': 'application/json',
        'wechatpay-timestamp': ts,
        'wechatpay-nonce': nonce,
        'wechatpay-signature': sig,
      })
      if (!opts?.omitSerial) headers.set('wechatpay-serial', 'PUB_KEY_ID_01')
      return new Response(bodyText, { status: opts?.status ?? 200, headers })
    }

    let responseMode: 'ok' | 'tampered' | 'missing_serial' | 'refund_ok' | 'refund_mismatch' | 'refund_404' | 'refund_abnormal' = 'ok'
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/v3/refund/domestic/refunds')) {
        if (responseMode === 'refund_404') {
          return makeSignedWeChatResponse({ code: 'RESOURCE_NOT_EXISTS', message: 'not found' }, { status: 404 })
        }
        if (responseMode === 'refund_mismatch') {
          return makeSignedWeChatResponse({
            refund_id: '5030001',
            out_refund_no: 'RF20261209-111',
            out_trade_no: 'SP20261209-111',
            status: 'SUCCESS',
            amount: { refund: 100 }, // MISMATCH (expected 9900)
          })
        }
        if (responseMode === 'refund_abnormal') {
          return makeSignedWeChatResponse({
            refund_id: '5030002',
            out_refund_no: 'RF20261209-111',
            out_trade_no: 'SP20261209-111',
            status: 'ABNORMAL',
            amount: { refund: 9900 },
          })
        }
        return makeSignedWeChatResponse({
          refund_id: '5030001',
          out_refund_no: 'RF20261209-111',
          out_trade_no: 'SP20261209-111',
          status: 'SUCCESS',
          amount: { refund: 9900 },
        })
      }
      if (responseMode === 'tampered') {
        return makeSignedWeChatResponse({ code_url: 'weixin://wxpay/bizpayurl?pr=abc' }, { tamperSig: true })
      }
      if (responseMode === 'missing_serial') {
        return makeSignedWeChatResponse({ code_url: 'weixin://wxpay/bizpayurl?pr=abc' }, { omitSerial: true })
      }
      return makeSignedWeChatResponse({ code_url: 'weixin://wxpay/bizpayurl?pr=valid' })
    }

    const provider = new WeChatPayV3Provider({
      mchId: '1900000109',
      appId: 'wx1234567890',
      serialNo: 'SERIAL_MCH_01',
      notifyUrl: 'https://openclaude.example/api/site-pay/callbacks/wechat',
      apiV3Key,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyId: 'PUB_KEY_ID_01',
      publicKeyPem: platformKeys.publicKey,
      nowSec: () => fixedNowSec,
      fetchImpl: mockFetch,
    })

    // Valid signed createCheckout succeeds
    const created = await provider.createCheckout({
      orderNo: 'SP20261209-111',
      amountCents: 9900n,
      title: '测试商品',
      scene: 'native',
      expiresAt: new Date(fixedNowSec * 1000 + 900_000),
    })
    assert.equal(created.qrcodeUrl, 'weixin://wxpay/bizpayurl?pr=valid')

    // Tampered response signature rejected (#23)
    responseMode = 'tampered'
    await expectSitePayError(
      () => provider.createCheckout({ orderNo: 'SP20261209-112', amountCents: 9900n, title: '测试', scene: 'native' }),
      502,
      'WECHAT_PAY_RESPONSE_SIGNATURE_INVALID',
    )

    // Missing serial rejected when publicKeyId configured (#23)
    responseMode = 'missing_serial'
    await expectSitePayError(
      () => provider.createCheckout({ orderNo: 'SP20261209-113', amountCents: 9900n, title: '测试', scene: 'native' }),
      502,
      'WECHAT_PAY_RESPONSE_SERIAL_MISMATCH',
    )

    // Signed refund with exact receipt match succeeds (#01)
    responseMode = 'refund_ok'
    const refundRes = await provider.createRefund({
      orderNo: 'SP20261209-111',
      providerOrder: '420001',
      refundNo: 'RF20261209-111',
      amountCents: 9900n,
      totalOrderCents: 9900n,
      reason: '退款',
    })
    assert.equal(refundRes.status, 'refunded')
    assert.equal(refundRes.providerRefundId, '5030001')

    // Receipt amount mismatch stays refund_pending (deterministicFailure: false) (#01)
    responseMode = 'refund_mismatch'
    const mismatchRes = await provider.createRefund({
      orderNo: 'SP20261209-111',
      providerOrder: '420001',
      refundNo: 'RF20261209-111',
      amountCents: 9900n,
      totalOrderCents: 9900n,
      reason: '退款',
    })
    assert.equal(mismatchRes.status, 'refund_pending')
    assert.equal(mismatchRes.deterministicFailure, false)

    // ABNORMAL stays refund_pending (deterministicFailure: false) (#01)
    responseMode = 'refund_abnormal'
    const abnormalRes = await provider.queryRefund('RF20261209-111', {
      orderNo: 'SP20261209-111',
      amountCents: 9900n,
    })
    assert.equal(abnormalRes.status, 'refund_pending')
    assert.equal(abnormalRes.deterministicFailure, false)

    // 404 RESOURCE_NOT_EXISTS returns not_found (#01)
    responseMode = 'refund_404'
    const notFoundRes = await provider.queryRefund('RF20261209-111', {
      orderNo: 'SP20261209-111',
      amountCents: 9900n,
    })
    assert.equal(notFoundRes.status, 'not_found')

    // Callback with missing serial is rejected when publicKeyId is configured (#23)
    const plainObj = {
      mchid: '1900000109',
      appid: 'wx1234567890',
      out_trade_no: 'SP20261209-111',
      transaction_id: '420001',
      trade_state: 'SUCCESS',
      amount: { total: 9900, currency: 'CNY' },
    }
    const nonce = '1234567890ab'
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'))
    cipher.setAAD(Buffer.from('transaction', 'utf8'))
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(plainObj), 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64')
    const bodyText = JSON.stringify({
      id: 'EV-1',
      resource: { algorithm: 'AEAD_AES_256_GCM', ciphertext: encrypted, associated_data: 'transaction', nonce },
    })
    const cbSig = createSign('RSA-SHA256')
      .update(`${fixedNowSec}\ncbn\n${bodyText}\n`, 'utf8')
      .sign(platformKeys.privateKey, 'base64')

    const noSerialCb = await provider.verifyCallback(
      makeFakeReq({ 'wechatpay-timestamp': String(fixedNowSec), 'wechatpay-nonce': 'cbn', 'wechatpay-signature': cbSig }),
      Buffer.from(bodyText, 'utf8'),
    )
    assert.equal(noSerialCb.verified, false)
    assert.equal(noSerialCb.errorCode, 'SERIAL_MISMATCH')

    const okCb = await provider.verifyCallback(
      makeFakeReq({
        'wechatpay-timestamp': String(fixedNowSec),
        'wechatpay-nonce': 'cbn',
        'wechatpay-signature': cbSig,
        'wechatpay-serial': 'PUB_KEY_ID_01',
      }),
      Buffer.from(bodyText, 'utf8'),
    )
    assert.equal(okCb.verified, true)
    assert.equal(okCb.amountCents, 9900n)

    assert.equal(
      verifyWeChatPayV3Signature({
        timestamp: String(fixedNowSec),
        nonce: 'cbn',
        body: bodyText,
        signatureBase64: cbSig,
        publicKeyPem: platformKeys.publicKey,
      }),
      true,
    )
    assert.ok(
      buildWeChatPayV3Authorization({
        method: 'POST',
        pathWithQuery: '/v3/pay/transactions/native',
        timestamp: String(fixedNowSec),
        nonceStr: 'n',
        body: '{}',
        mchId: '1900000109',
        serialNo: 'S1',
        privateKeyPem: merchantKeys.privateKey,
      }).includes('WECHATPAY2-SHA256-RSA2048'),
    )
  })

  test('#16 & #17: 6-step zero-lock migration chain (140900-141003) and lock-safe rollbacks', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const m0a = readFileSync(path.resolve(dir, '../../db/migrations/20261209140900_site_pay_plan_b_tables.sql'), 'utf8')
    const m0b = readFileSync(path.resolve(dir, '../../db/migrations/20261209140950_site_pay_plan_b_refunds_alerts.sql'), 'utf8')
    const m0c = readFileSync(path.resolve(dir, '../../db/migrations/20261209141000_site_pay_plan_b.sql'), 'utf8')
    const m0 = `${m0a}\n${m0b}\n${m0c}`
    const m1 = readFileSync(path.resolve(dir, '../../db/migrations/20261209141001_site_pay_credit_ledger_add_check.sql'), 'utf8')
    const m2 = readFileSync(path.resolve(dir, '../../db/migrations/20261209141002_site_pay_credit_ledger_validate.sql'), 'utf8')
    const m3 = readFileSync(path.resolve(dir, '../../db/migrations/20261209141003_site_pay_credit_ledger_swap.sql'), 'utf8')
    const mOrdersSwap = readFileSync(path.resolve(dir, '../../db/migrations/20261209150003_orders_provider_swap.sql'), 'utf8')
    const r0a = readFileSync(path.resolve(dir, '../../db/rollbacks/20261209140900_site_pay_plan_b_tables.sql'), 'utf8')
    const r0b = readFileSync(path.resolve(dir, '../../db/rollbacks/20261209140950_site_pay_plan_b_refunds_alerts.sql'), 'utf8')
    const r0c = readFileSync(path.resolve(dir, '../../db/rollbacks/20261209141000_site_pay_plan_b.sql'), 'utf8')
    const r3 = readFileSync(path.resolve(dir, '../../db/rollbacks/20261209141003_site_pay_credit_ledger_swap.sql'), 'utf8')

    // Step 0a+0b+0c (140900 + 140950 + 141000): split <8KB each for full DDL audit visibility; ZERO credit_ledger DDL!
    assert.ok(Buffer.byteLength(m0a, 'utf8') < 8192, '140900 must stay under 8KB DDL audit window')
    assert.ok(Buffer.byteLength(m0b, 'utf8') < 8192, '140950 must stay under 8KB DDL audit window')
    assert.ok(Buffer.byteLength(m0c, 'utf8') < 8192, '141000 must stay under 8KB DDL audit window')
    assert.ok(m0a.includes('-- order-dependency: 20261208160001_tape_payload_compression_and_tier'))
    assert.ok(m0b.includes('-- order-dependency: 20261209140900_site_pay_plan_b_tables'))
    assert.ok(m0c.includes('-- order-dependency: 20261209140950_site_pay_plan_b_refunds_alerts'))
    assert.equal(/GRANT\s+[^;]*\bDELETE\b/i.test(m0), false, 'initial site-pay table grants must never grant DELETE')
    assert.equal(m0.includes('ALTER TABLE credit_ledger'), false)
    assert.ok(m0.includes('pending_re_review_state'))
    assert.ok(m0.includes('approved_content_summary'))
    assert.ok(m0.includes('approved_script_sha256'))
    assert.ok(m0.includes('retiring'))
    assert.ok(m0.includes('prepay_ref'))
    assert.ok(m0.includes('l1_event_seq'))
    assert.ok(m0.includes('l1_checked_seq'))
    assert.ok(m0.includes('dispatch_state'))
    assert.ok(m0.includes('last_polled_at'))
    assert.ok(m0.includes("'reconciling'"))

    // Step 1 (141001): Single-statement ADD CONSTRAINT NOT VALID on credit_ledger
    assert.ok(m1.includes('-- order-dependency: 20261209141000_site_pay_plan_b'))
    assert.ok(m1.includes('ADD CONSTRAINT credit_ledger_reason_check_v2'))
    assert.ok(m1.includes('NOT VALID;'))
    assert.equal(m1.includes('DROP CONSTRAINT'), false)
    assert.equal(m1.includes('VALIDATE CONSTRAINT'), false)

    // Step 2 (141002): Single-statement VALIDATE CONSTRAINT
    assert.ok(m2.includes('-- order-dependency: 20261209141001_site_pay_credit_ledger_add_check'))
    assert.ok(m2.includes('ALTER TABLE credit_ledger VALIDATE CONSTRAINT credit_ledger_reason_check_v2;'))

    // Step 3 (141003): Short swap with read-only pg_constraint exact definition preflight
    assert.ok(m3.includes('-- order-dependency: 20261209141002_site_pay_credit_ledger_validate'))
    assert.ok(m3.includes('pg_get_constraintdef(c.oid)'))
    assert.ok(m3.includes("'site_earnings_transfer'::text"))
    assert.ok(m3.includes('DROP CONSTRAINT IF EXISTS credit_ledger_reason_check'))
    assert.ok(m3.includes('RENAME CONSTRAINT credit_ledger_reason_check_v2 TO credit_ledger_reason_check'))

    // Orders provider swap (150003) also verifies exact pg_constraint definition before dropping old check
    assert.ok(mOrdersSwap.includes('pg_get_constraintdef(c.oid)'))
    assert.ok(mOrdersSwap.includes("'hupijiao'::text, 'wechat_v3'::text"))

    // Rollbacks 0a, 0b & 0c lock their tables in ACCESS EXCLUSIVE MODE before emptiness check
    assert.ok(r0a.includes('IN ACCESS EXCLUSIVE MODE;'))
    assert.ok(r0a.includes('EXISTS (SELECT 1 FROM site_payment_configs)'))
    assert.ok(r0b.includes('IN ACCESS EXCLUSIVE MODE;'))
    assert.ok(r0b.includes('EXISTS (SELECT 1 FROM site_pay_refunds)'))
    assert.ok(r0c.includes('IN ACCESS EXCLUSIVE MODE;'))
    assert.ok(r0c.includes('EXISTS (SELECT 1 FROM creator_earning_ledger)'))
    assert.ok(r0c.includes('EXISTS (SELECT 1 FROM creator_payout_requests)'))

    // Rollback 3 does NOT run full-table VALIDATE under lock
    assert.ok(r3.includes('NOT VALID;'))
    assert.equal(/^\s*ALTER TABLE credit_ledger VALIDATE/m.test(r3), false)
  })

  test('sweeper handle & strict decimal yuan parser', async () => {
    const handle = startSitePaySweeper(
      {
        async runSweeperTick() {
          return {
            expiredOrders: 1,
            maturedOrders: 2,
            patrolledSites: 0,
            reconciledRefunds: 1,
            retriedL1Orders: 0,
            retriedReReviews: 0,
          }
        },
      },
      { intervalMs: 60_000, runOnStart: false },
    )
    const res = await handle.runNow()
    assert.equal(res.reconciledRefunds, 1)
    handle.stop()

    assert.equal(parseYuanDecimalToCents('12.34'), 1234n)
    assert.equal(parseYuanDecimalToCents('1e2'), null)
  })

  test('T2 P0-2, P1-2, P1-3 & P1-7: strict queryOrder receipt binding, unsigned 204/404 closeOrder re-query, and H5/checkout HTTPS domain allowlist', async () => {
    const merchantKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const platformKeys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const apiV3Key = '0123456789abcdef0123456789abcdef'
    const fixedNowSec = 1765280000

    function makeResp(
      bodyObj: Record<string, unknown> | null,
      opts?: { status?: number; unsigned?: boolean },
    ): Response {
      const status = opts?.status ?? 200
      const bodyText = bodyObj === null ? '' : JSON.stringify(bodyObj)
      if (opts?.unsigned) {
        return new Response(status === 204 && bodyObj === null ? null : bodyText, {
          status,
          headers: bodyObj === null ? {} : { 'content-type': 'application/json' },
        })
      }
      const ts = String(fixedNowSec)
      const nonce = 'sp-nonce-1'
      const sig = createSign('RSA-SHA256')
        .update(`${ts}\n${nonce}\n${bodyText}\n`, 'utf8')
        .sign(platformKeys.privateKey, 'base64')
      const headers = new Headers({
        'wechatpay-timestamp': ts,
        'wechatpay-nonce': nonce,
        'wechatpay-signature': sig,
        'wechatpay-serial': 'PUB_SP_01',
      })
      if (bodyObj !== null) headers.set('content-type', 'application/json')
      return new Response(status === 204 && bodyObj === null ? null : bodyText, { status, headers })
    }

    let h5ResponseUrl = 'https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=1'
    let queryBody: Record<string, unknown> = {}
    let queryStatus = 200
    let queryUnsigned = false
    let closeStatus = 204
    let closeUnsigned = true
    let closeBody: Record<string, unknown> | null = null

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.includes('/v3/pay/transactions/h5')) {
        return makeResp({ h5_url: h5ResponseUrl })
      }
      if (url.endsWith('/close')) {
        return makeResp(closeBody, { status: closeStatus, unsigned: closeUnsigned })
      }
      return makeResp(queryBody, { status: queryStatus, unsigned: queryUnsigned })
    }

    // Production without publicKeyId fails fast (P1-3)
    assert.throws(
      () =>
        new WeChatPayV3Provider({
          mchId: '1900000109',
          appId: 'wx1234567890',
          serialNo: 'SERIAL_MCH_01',
          notifyUrl: 'https://openclaude.example/api/site-pay/callbacks/wechat',
          apiV3Key,
          privateKeyPem: merchantKeys.privateKey,
          publicKeyPem: platformKeys.publicKey,
          nodeEnv: 'production',
        }),
      /publicKeyId/,
    )

    const wx = new WeChatPayV3Provider({
      mchId: '1900000109',
      appId: 'wx1234567890',
      serialNo: 'SERIAL_MCH_01',
      notifyUrl: 'https://openclaude.example/api/site-pay/callbacks/wechat',
      apiV3Key,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyId: 'PUB_SP_01',
      publicKeyPem: platformKeys.publicKey,
      nodeEnv: 'production',
      nowSec: () => fixedNowSec,
      fetchImpl: mockFetch,
    })

    // P1-7: WeChat H5 URL allowlist
    const okH5 = await wx.createCheckout({
      orderNo: 'SP-H5-OK',
      amountCents: 1000n,
      title: 'H5 商品',
      scene: 'h5',
    })
    assert.equal(okH5.h5Url, h5ResponseUrl)

    for (const badUrl of [
      'https://evil.example.com/pay',
      'https://evil-tenpay.com/pay',
      'http://wx.tenpay.com/pay',
      'https://user:pass@wx.tenpay.com/pay',
      'https://weixin.qq.com.evil.com/pay',
    ]) {
      h5ResponseUrl = badUrl
      await expectSitePayError(
        () => wx.createCheckout({ orderNo: 'SP-H5-BAD', amountCents: 1000n, title: 'H5', scene: 'h5' }),
        502,
        'WECHAT_PAY_INVALID_H5_URL',
      )
    }

    // P0-2: queryOrder strictly rejects cross-order / wrong-merchant / wrong-currency receipts
    queryStatus = 200
    queryUnsigned = false
    queryBody = {
      mchid: '1900000109',
      appid: 'wx1234567890',
      out_trade_no: 'SP-OTHER-ORDER',
      transaction_id: '420001',
      trade_state: 'SUCCESS',
      amount: { total: 1000, currency: 'CNY' },
    }
    assert.equal((await wx.queryOrder('SP-TARGET-1')).status, 'unknown')

    queryBody = {
      mchid: '1900000109',
      appid: 'wx1234567890',
      out_trade_no: 'SP-TARGET-1',
      transaction_id: '420001',
      trade_state: 'SUCCESS',
      amount: { total: 1000, currency: 'USD' },
    }
    assert.equal((await wx.queryOrder('SP-TARGET-1')).status, 'unknown')

    // P1-2: unsigned 204 on /close MUST re-query and NOT confirm closed if still NOTPAY or arbitrary 404
    closeStatus = 204
    closeUnsigned = true
    queryStatus = 200
    queryBody = {
      mchid: '1900000109',
      appid: 'wx1234567890',
      out_trade_no: 'SP-TARGET-1',
      trade_state: 'NOTPAY',
    }
    assert.equal((await wx.closeOrder('SP-TARGET-1')).closed, false)

    queryStatus = 404
    queryUnsigned = true
    queryBody = { code: 'ORDERNOTEXIST' }
    assert.equal((await wx.closeOrder('SP-TARGET-1')).closed, false)

    queryStatus = 404
    queryUnsigned = false
    queryBody = { code: 'ORDERNOTEXIST' }
    assert.equal((await wx.closeOrder('SP-TARGET-1')).closed, true)

    queryStatus = 200
    queryUnsigned = false
    queryBody = {
      mchid: '1900000109',
      appid: 'wx1234567890',
      out_trade_no: 'SP-TARGET-1',
      trade_state: 'CLOSED',
    }
    assert.equal((await wx.closeOrder('SP-TARGET-1')).closed, true)

    // P1-7: HupijiaoSiteProvider checkout URL allowlist
    let hupiQr = 'https://api.xunhupay.com/qr/1'
    let hupiH5 = 'https://pay.dpweixin.com/pay/1'
    const hupi = new HupijiaoSiteProvider({
      appId: '20190001',
      appSecret: 'secret_hupi',
      notifyUrl: 'https://openclaude.example/api/site-pay/callbacks/hupijiao',
      endpoint: 'https://custom-hupi.internal',
      nodeEnv: 'production',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            errcode: 0,
            url_qrcode: hupiQr,
            url: hupiH5,
            open_order_id: 'hp_1',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    const okHupi = await hupi.createCheckout({
      orderNo: 'SP-HP-1',
      amountCents: 1000n,
      title: 'HP',
      scene: 'native',
    })
    assert.equal(okHupi.h5Url, hupiH5)

    // Endpoint host itself is allowed over HTTPS
    hupiH5 = 'https://custom-hupi.internal/checkout/1'
    assert.equal(
      (await hupi.createCheckout({ orderNo: 'SP-HP-2', amountCents: 1000n, title: 'HP', scene: 'h5' }))
        .h5Url,
      hupiH5,
    )

    for (const badH5 of [
      'http://api.xunhupay.com/pay',
      'https://evil-xunhupay.com/pay',
      'https://user:pass@api.xunhupay.com/pay',
      'https://evil.example.com/pay',
    ]) {
      hupiH5 = badH5
      await expectSitePayError(
        () => hupi.createCheckout({ orderNo: 'SP-HP-BAD', amountCents: 1000n, title: 'HP', scene: 'h5' }),
        502,
        'HUPIJIAO_INVALID_H5_URL',
      )
    }
  })
})
