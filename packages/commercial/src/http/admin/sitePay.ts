/**
 * OCV5-1172 — Admin control-plane HTTP routes for Site Pay Plan B (`/api/admin/site-pay/*`).
 *
 * Auth boundary:
 *   `router.ts` runs `requireAdminVerifyDb` before dispatch and attaches the verified admin
 *   via `setVerifiedAdminForRequest`. Direct handler calls fall back to `requireAdminVerifyDb`
 *   so handlers always fail closed (401/403).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { requireAdminVerifyDb } from '../../admin/requireAdmin.js'
import type { SitePayService } from '../../site-pay/service.js'
import { SitePayError, parsePositiveCents } from '../../site-pay/types.js'
import type { AuthedUser } from '../auth.js'
import type { CommercialHttpDeps, RequestContext } from '../routes/shared.js'
import { HttpError, clientIpOf, readJsonBody, sendJson, userAgentOf } from '../util.js'
import { parseNonNegativeInt, parsePositiveInt, translateRangeError } from './_shared.js'
import { getVerifiedAdminForRequest } from './modelPoolBindings.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ORDER_OR_REFUND_NO_RE = /^[A-Za-z0-9._-]{1,64}$/

const SITE_STATUS_ACTIONS = new Set([
  'suspend',
  'revoke',
  'restore',
  'update_limits',
  'freeze_settlement',
  'unfreeze_settlement',
] as const)

const ALERT_RESOLVE_ACTIONS = new Set([
  'resolve',
  'dismiss',
  'trip_breaker',
  'unfreeze',
] as const)

async function requireVerifiedAdmin(
  req: IncomingMessage,
  deps: CommercialHttpDeps,
): Promise<{ admin: AuthedUser; adminId: number }> {
  const admin =
    getVerifiedAdminForRequest(req) ?? (await requireAdminVerifyDb(req, deps.jwtSecret))
  if (admin.role !== 'admin') {
    throw new HttpError(403, 'FORBIDDEN', 'admin role required')
  }
  if (!/^[1-9]\d{0,18}$/.test(admin.id)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid admin user id')
  }
  const adminId = Number(admin.id)
  if (!Number.isSafeInteger(adminId) || adminId <= 0) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid admin user id')
  }
  return { admin, adminId }
}

function requireSitePayService(deps: CommercialHttpDeps): SitePayService {
  if (!deps.sitePayService) {
    throw new HttpError(503, 'SITE_PAY_DISABLED', '站点支付服务尚未启用')
  }
  return deps.sitePayService
}

function mapAdminSitePayError(err: unknown): never {
  if (err instanceof HttpError) throw err
  if (err instanceof SitePayError) {
    throw new HttpError(err.status, err.code, err.message)
  }
  if (err instanceof RangeError) {
    translateRangeError(err)
  }
  throw err
}

function auditMetaOf(req: IncomingMessage, ctx: RequestContext): {
  ip: string | null
  userAgent: string | null
} {
  return {
    ip: ctx?.clientIp ?? clientIpOf(req),
    userAgent: ctx?.userAgent ?? userAgentOf(req),
  }
}

async function readOptionalJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readJsonBody(req)
  if (body === undefined) return {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'VALIDATION', 'request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

function parseOptionalCentsField(
  obj: Record<string, unknown>,
  field: string,
): bigint | undefined {
  const raw = obj[field]
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new HttpError(400, 'VALIDATION', `${field} must be a positive integer (cents)`)
  }
  try {
    return parsePositiveCents(raw, field)
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

function parseOptionalString(
  obj: Record<string, unknown>,
  field: string,
  maxLen: number,
): string | undefined {
  const v = obj[field]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') {
    throw new HttpError(400, 'VALIDATION', `${field} must be a string`)
  }
  const trimmed = v.trim()
  if (trimmed.length > maxLen) {
    throw new HttpError(400, 'VALIDATION', `${field} must be <= ${maxLen} chars`)
  }
  return trimmed.length > 0 ? trimmed : undefined
}

function requireNote(obj: Record<string, unknown>, maxLen = 1000): string {
  const note = parseOptionalString(obj, 'note', maxLen)
  if (!note) {
    throw new HttpError(400, 'VALIDATION', 'note is required')
  }
  return note
}

function assertUuid(raw: string, field: string): string {
  if (!UUID_RE.test(raw)) {
    throw new HttpError(400, 'VALIDATION', `invalid ${field} UUID`, {
      issues: [{ path: field, message: raw }],
    })
  }
  return raw
}

function assertCodeSegment(raw: string, field: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'VALIDATION', `invalid ${field} encoding`, {
      issues: [{ path: field, message: raw }],
    })
  }
  if (!ORDER_OR_REFUND_NO_RE.test(decoded)) {
    throw new HttpError(400, 'VALIDATION', `invalid ${field} format`, {
      issues: [{ path: field, message: decoded }],
    })
  }
  return decoded
}

// ─── Applications ────────────────────────────────────────────────────────────

export async function handleAdminSitePayListApplications(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const status = url.searchParams.get('status') || undefined
    const limit = parsePositiveInt(url.searchParams.get('limit'), 'limit', 200)
    const offset = parseNonNegativeInt(url.searchParams.get('offset'), 'offset')
    const result = await service.adminListApplications({ status, limit, offset })
    sendJson(res, 200, result)
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

export async function handleAdminSitePayApplicationAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const { adminId } = await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const match = /^\/api\/admin\/site-pay\/applications\/([^/]+)\/(ai-review|decide)$/.exec(
      url.pathname,
    )
    if (!match) {
      throw new HttpError(404, 'NOT_FOUND', 'site-pay admin application route not found')
    }
    const applicationId = assertUuid(match[1]!, 'id')
    const action = match[2]!

    if (action === 'ai-review') {
      const application = await service.adminTriggerApplicationAiReview(
        adminId,
        applicationId,
        auditMetaOf(req, ctx),
      )
      sendJson(res, 200, { application })
      return
    }

    const body = await readOptionalJsonObject(req)
    const decision = body.decision
    if (decision !== 'approve' && decision !== 'reject') {
      throw new HttpError(400, 'VALIDATION', 'decision must be approve or reject')
    }
    const note = parseOptionalString(body, 'note', 1000)
    const singleLimitCents = parseOptionalCentsField(body, 'singleLimitCents')
    const dailyLimitCents = parseOptionalCentsField(body, 'dailyLimitCents')
    const { ip, userAgent } = auditMetaOf(req, ctx)
    const application = await service.adminDecideApplication(adminId, applicationId, {
      decision,
      note,
      singleLimitCents,
      dailyLimitCents,
      ip,
      userAgent,
    })
    sendJson(res, 200, { application })
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

// ─── Site status & manual patrol ─────────────────────────────────────────────

export async function handleAdminSitePaySiteAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const { adminId } = await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const match = /^\/api\/admin\/site-pay\/sites\/([^/]+)\/(status|patrol)$/.exec(url.pathname)
    if (!match) {
      throw new HttpError(404, 'NOT_FOUND', 'site-pay admin site route not found')
    }
    const siteId = assertUuid(match[1]!, 'siteId')
    const sub = match[2]!

    if (sub === 'patrol') {
      const result = await service.adminRunSitePatrol(adminId, siteId, auditMetaOf(req, ctx))
      if ('clean' in result) {
        sendJson(res, 200, result)
      } else {
        sendJson(res, 200, { clean: false, alert: result })
      }
      return
    }

    const body = await readOptionalJsonObject(req)
    const actionRaw = body.action
    if (
      typeof actionRaw !== 'string' ||
      !SITE_STATUS_ACTIONS.has(
        actionRaw as
          | 'suspend'
          | 'revoke'
          | 'restore'
          | 'update_limits'
          | 'freeze_settlement'
          | 'unfreeze_settlement',
      )
    ) {
      throw new HttpError(
        400,
        'VALIDATION',
        'action must be one of: suspend, revoke, restore, update_limits, freeze_settlement, unfreeze_settlement',
      )
    }
    const note = requireNote(body)
    const singleLimitCents = parseOptionalCentsField(body, 'singleLimitCents')
    const dailyLimitCents = parseOptionalCentsField(body, 'dailyLimitCents')
    const { ip, userAgent } = auditMetaOf(req, ctx)
    const config = await service.adminUpdateSitePayStatus(adminId, siteId, {
      action: actionRaw as
        | 'suspend'
        | 'revoke'
        | 'restore'
        | 'update_limits'
        | 'freeze_settlement'
        | 'unfreeze_settlement',
      note,
      singleLimitCents,
      dailyLimitCents,
      ip,
      userAgent,
    })
    sendJson(res, 200, { config })
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

// ─── Payouts ─────────────────────────────────────────────────────────────────

export async function handleAdminSitePayListPayouts(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const status = url.searchParams.get('status') || undefined
    const limit = parsePositiveInt(url.searchParams.get('limit'), 'limit', 200)
    const offset = parseNonNegativeInt(url.searchParams.get('offset'), 'offset')
    const result = await service.adminListPayouts({ status, limit, offset })
    sendJson(res, 200, result)
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

export async function handleAdminSitePayPayoutAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const { adminId } = await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const match = /^\/api\/admin\/site-pay\/payouts\/([^/]+)\/(ai-review|claim|decide|reconcile)$/.exec(
      url.pathname,
    )
    if (!match) {
      throw new HttpError(404, 'NOT_FOUND', 'site-pay admin payout route not found')
    }
    const payoutId = assertUuid(match[1]!, 'id')
    const action = match[2]!

    if (action === 'ai-review') {
      const payout = await service.adminTriggerPayoutAiReview(
        adminId,
        payoutId,
        auditMetaOf(req, ctx),
      )
      sendJson(res, 200, { payout })
      return
    }

    if (action === 'claim') {
      const payout = await service.adminClaimPayout(adminId, payoutId, auditMetaOf(req, ctx))
      sendJson(res, 200, { payout })
      return
    }

    if (action === 'reconcile') {
      const body = await readOptionalJsonObject(req)
      const reconcileAction = body.action
      if (reconcileAction !== 'confirm_paid' && reconcileAction !== 'confirm_unpaid_reopen') {
        throw new HttpError(
          400,
          'VALIDATION',
          'action must be confirm_paid or confirm_unpaid_reopen',
        )
      }
      const payoutReference = parseOptionalString(body, 'payoutReference', 200)
      if (reconcileAction === 'confirm_paid' && !payoutReference) {
        throw new HttpError(
          400,
          'VALIDATION',
          'payoutReference is required when action is confirm_paid',
        )
      }
      const reconciliationNote = parseOptionalString(body, 'reconciliationNote', 1000)
      if (
        !reconciliationNote ||
        (reconcileAction === 'confirm_unpaid_reopen' && reconciliationNote.length < 10)
      ) {
        throw new HttpError(
          400,
          'VALIDATION',
          reconcileAction === 'confirm_unpaid_reopen'
            ? 'reconciliationNote must be at least 10 characters when reopening unpaid payout'
            : 'reconciliationNote is required',
        )
      }
      const { ip, userAgent } = auditMetaOf(req, ctx)
      const payout = await service.adminReconcileStalePayout(adminId, payoutId, {
        action: reconcileAction,
        payoutReference,
        reconciliationNote,
        ip,
        userAgent,
      })
      sendJson(res, 200, { payout })
      return
    }

    const body = await readOptionalJsonObject(req)
    const decision = body.decision
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'freeze') {
      throw new HttpError(400, 'VALIDATION', 'decision must be approve, reject, or freeze')
    }
    const note = parseOptionalString(body, 'note', 1000)
    const payoutReference = parseOptionalString(body, 'payoutReference', 200)
    const { ip, userAgent } = auditMetaOf(req, ctx)
    const payout = await service.adminDecidePayout(adminId, payoutId, {
      decision,
      note,
      payoutReference,
      ip,
      userAgent,
    })
    sendJson(res, 200, { payout })
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

// ─── Patrol alerts ───────────────────────────────────────────────────────────

export async function handleAdminSitePayListAlerts(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const status = url.searchParams.get('status') || undefined
    const severity = url.searchParams.get('severity') || undefined
    const limit = parsePositiveInt(url.searchParams.get('limit'), 'limit', 200)
    const offset = parseNonNegativeInt(url.searchParams.get('offset'), 'offset')
    const result = await service.adminListPatrolAlerts({ status, severity, limit, offset })
    sendJson(res, 200, result)
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

export async function handleAdminSitePayAlertAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const { adminId } = await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const match = /^\/api\/admin\/site-pay\/alerts\/([^/]+)\/resolve$/.exec(url.pathname)
    if (!match) {
      throw new HttpError(404, 'NOT_FOUND', 'site-pay admin alert route not found')
    }
    const alertId = assertUuid(match[1]!, 'id')
    const body = await readOptionalJsonObject(req)
    const actionRaw = body.action
    if (
      typeof actionRaw !== 'string' ||
      !ALERT_RESOLVE_ACTIONS.has(
        actionRaw as 'resolve' | 'dismiss' | 'trip_breaker' | 'unfreeze',
      )
    ) {
      throw new HttpError(
        400,
        'VALIDATION',
        'action must be one of: resolve, dismiss, trip_breaker, unfreeze',
      )
    }
    const note = requireNote(body)
    const { ip, userAgent } = auditMetaOf(req, ctx)
    const alert = await service.adminResolvePatrolAlert(adminId, alertId, {
      action: actionRaw as 'resolve' | 'dismiss' | 'trip_breaker' | 'unfreeze',
      note,
      ip,
      userAgent,
    })
    sendJson(res, 200, { alert })
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

// ─── Orders & Refunds (OCV5-1172 #01 & #08) ──────────────────────────────────

export async function handleAdminSitePayOrderAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const { adminId } = await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const match = /^\/api\/admin\/site-pay\/orders\/([^/]+)\/refund$/.exec(url.pathname)
    if (!match) {
      throw new HttpError(404, 'NOT_FOUND', 'site-pay admin order route not found')
    }
    const orderNo = assertCodeSegment(match[1]!, 'orderNo')
    const body = await readOptionalJsonObject(req)
    const reason = parseOptionalString(body, 'reason', 500)
    if (!reason) {
      throw new HttpError(400, 'VALIDATION', 'reason is required')
    }
    const result = await service.requestSiteOrderRefund(
      adminId,
      true,
      orderNo,
      reason,
      auditMetaOf(req, ctx),
    )
    sendJson(res, 200, result)
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

export async function handleAdminSitePayListRefunds(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const status = url.searchParams.get('status') || undefined
    const limit = parsePositiveInt(url.searchParams.get('limit'), 'limit', 200)
    const offset = parseNonNegativeInt(url.searchParams.get('offset'), 'offset')
    const result = await service.adminListRefunds({ status, limit, offset })
    sendJson(res, 200, result)
  } catch (err) {
    mapAdminSitePayError(err)
  }
}

export async function handleAdminSitePayRefundAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const { adminId } = await requireVerifiedAdmin(req, deps)
    const service = requireSitePayService(deps)
    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const match = /^\/api\/admin\/site-pay\/refunds\/([^/]+)\/confirm$/.exec(url.pathname)
    if (!match) {
      throw new HttpError(404, 'NOT_FOUND', 'site-pay admin refund route not found')
    }
    const refundNo = assertCodeSegment(match[1]!, 'refundNo')
    const body = await readOptionalJsonObject(req)
    const decision = body.decision
    if (decision !== 'confirm' && decision !== 'fail') {
      throw new HttpError(400, 'VALIDATION', 'decision must be confirm or fail')
    }
    const manualReceiptNo = parseOptionalString(body, 'manualReceiptNo', 200)
    if (decision === 'confirm' && !manualReceiptNo) {
      throw new HttpError(400, 'VALIDATION', 'manualReceiptNo is required when confirming refund')
    }
    const forceReconcile = body.forceReconcile === true
    if (body.forceReconcile !== undefined && typeof body.forceReconcile !== 'boolean') {
      throw new HttpError(400, 'VALIDATION', 'forceReconcile must be a boolean')
    }
    const reconciliationEvidence = parseOptionalString(body, 'reconciliationEvidence', 2000)
    if (forceReconcile && !reconciliationEvidence) {
      throw new HttpError(
        400,
        'VALIDATION',
        'reconciliationEvidence is required when forceReconcile is true',
      )
    }
    const note = requireNote(body)
    const { ip, userAgent } = auditMetaOf(req, ctx)
    const result = await service.adminConfirmManualRefund(adminId, refundNo, {
      decision,
      manualReceiptNo,
      note,
      ...(forceReconcile ? { forceReconcile, reconciliationEvidence } : {}),
      ip,
      userAgent,
    })
    sendJson(res, 200, result)
  } catch (err) {
    mapAdminSitePayError(err)
  }
}
