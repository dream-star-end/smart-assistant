/**
 * OCV5-1172 — Site Pay Plan B HTTP routes:
 *   - §4.1 Owner console & Creator earnings (`requireAuth`)
 *   - §4.2 Edge runtime proxy (`x-oc-site-edge-secret` timingSafeEqual + `x-oc-site-slug`)
 *   - §4.3 Public visitor checkout & payment callbacks (unauthenticated, rate-limited & verified)
 */
import { timingSafeBufEqual } from '../crypto/digest.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RateLimitConfig } from '../middleware/rateLimit.js'
import type { SitePayService } from '../site-pay/service.js'
import {
  type PayoutPayeeType,
  SitePayError,
  parsePositiveCents,
} from '../site-pay/types.js'
import { authenticateActiveCommercialUser } from './activeUserAuth.js'
import { admitRequest } from '../middleware/requestAdmission.js'
import { getBearerToken } from './authHelpers.js'
import {
  type CommercialHttpDeps,
  type RequestContext,
  enforceRateLimit,
} from './routes/shared.js'
import {
  HttpError,
  readBinaryBody,
  readJsonBody,
  sendJson,
} from './util.js'

const ORDER_NO_RE = /^[A-Za-z0-9._-]{1,64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/
const MAX_CALLBACK_BODY_BYTES = 256 * 1024

const PAYEE_TYPES: ReadonlySet<string> = new Set<PayoutPayeeType>([
  'wechat',
  'alipay',
  'bank_personal',
  'bank_corporate',
])

const SITE_PAY_CHECKOUT_GET_RL: RateLimitConfig = {
  scope: 'site_pay_checkout_get',
  windowSeconds: 60,
  max: 120,
}
const SITE_PAY_MOCK_PAY_RL: RateLimitConfig = {
  scope: 'site_pay_mock_pay',
  windowSeconds: 60,
  max: 30,
}
const SITE_PAY_CALLBACK_RL: RateLimitConfig = {
  scope: 'site_pay_callback',
  windowSeconds: 60,
  max: 300,
}
const SITE_PAY_WRITE_RL: RateLimitConfig = {
  scope: 'site_pay_write',
  windowSeconds: 60,
  max: 30,
}

function requireSitePayService(deps: CommercialHttpDeps): SitePayService {
  if (!deps.sitePayService) {
    throw new HttpError(503, 'SITE_PAY_DISABLED', '站点支付服务尚未启用')
  }
  return deps.sitePayService
}

function mapSitePayError(err: unknown): never {
  if (err instanceof HttpError) throw err
  if (err instanceof SitePayError) {
    throw new HttpError(err.status, err.code, err.message)
  }
  throw err
}

function decodeSegment(raw: string, field = 'slug'): string {
  try {
    const decoded = decodeURIComponent(raw)
    if (!decoded || decoded.includes('/')) {
      throw new HttpError(400, 'VALIDATION', `invalid ${field}`)
    }
    return decoded
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(400, 'VALIDATION', `invalid ${field} encoding`)
  }
}

function assertValidOrderNo(raw: string): string {
  const orderNo = decodeSegment(raw, 'orderNo')
  if (!ORDER_NO_RE.test(orderNo)) {
    throw new HttpError(400, 'VALIDATION', 'invalid orderNo format')
  }
  return orderNo
}

function parsePositiveUserId(raw: string): number {
  if (!/^[1-9]\d{0,18}$/.test(raw)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid user id')
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid user id')
  }
  return n
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readJsonBody(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', 'request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

function requireNonEmptyString(
  obj: Record<string, unknown>,
  field: string,
  maxLen: number,
): string {
  const v = obj[field]
  if (typeof v !== 'string') {
    throw new HttpError(400, 'VALIDATION', `${field} is required`)
  }
  const trimmed = v.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    throw new HttpError(400, 'VALIDATION', `${field} must be 1..${maxLen} chars`)
  }
  return trimmed
}

function optionalString(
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

function parseOptionalLimit(raw: string | null, max = 100): number | undefined {
  if (raw === null || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0 || n > max) {
    throw new HttpError(400, 'VALIDATION', `limit must be 1..${max}`)
  }
  return n
}

function parseOptionalOffset(raw: string | null): number | undefined {
  if (raw === null || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new HttpError(400, 'VALIDATION', 'offset must be >= 0')
  }
  return n
}

function parseCentsField(obj: Record<string, unknown>, field: string): bigint {
  const raw = obj[field]
  if (raw === undefined || raw === null) {
    throw new HttpError(400, 'VALIDATION', `${field} is required`)
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new HttpError(400, 'VALIDATION', `${field} must be a positive integer (cents)`)
  }
  try {
    return parsePositiveCents(raw, field)
  } catch (err) {
    mapSitePayError(err)
  }
}

function timingSafeStringEqual(expected: string, provided: string): boolean {
  if (!expected || !provided) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeBufEqual(a, b)
}

function verifyEdgeRuntimeAuth(
  req: IncomingMessage,
  routeSlug: string,
  deps: CommercialHttpDeps,
): { edgeSiteId: string } {
  const rawSecret = req.headers['x-oc-site-edge-secret']
  const providedSecret = typeof rawSecret === 'string' ? rawSecret.trim() : ''
  if (!providedSecret) {
    throw new HttpError(401, 'EDGE_AUTH_REQUIRED', 'missing x-oc-site-edge-secret')
  }

  let secretOk = false
  if (deps.siteEdgeSecret) {
    secretOk = timingSafeStringEqual(deps.siteEdgeSecret, providedSecret)
  } else if (deps.sites) {
    secretOk = deps.sites.verifyEdgeSecret(providedSecret)
  }
  if (!secretOk) {
    throw new HttpError(403, 'EDGE_SECRET_INVALID', 'invalid x-oc-site-edge-secret')
  }

  const rawSlugHeader = req.headers['x-oc-site-slug']
  const headerSlug = typeof rawSlugHeader === 'string' ? rawSlugHeader.trim().toLowerCase() : ''
  if (!headerSlug || headerSlug !== routeSlug.trim().toLowerCase()) {
    throw new HttpError(403, 'SITE_SLUG_MISMATCH', 'x-oc-site-slug header does not match route slug')
  }

  // OCV5-1172 #05/#09: All Edge runtime calls must bind to immutable site_id from trusted Edge parent.
  const rawSiteIdHeader = req.headers['x-oc-site-id']
  const edgeSiteId = typeof rawSiteIdHeader === 'string' ? rawSiteIdHeader.trim() : ''
  if (!edgeSiteId || !UUID_RE.test(edgeSiteId)) {
    throw new HttpError(403, 'SITE_ID_MISMATCH', 'missing or invalid x-oc-site-id header')
  }

  return { edgeSiteId }
}

function requireEdgeVersionHeaders(req: IncomingMessage): {
  edgeRevision: number
  edgeContentSha256: string
} {
  const rawRev = req.headers['x-oc-site-revision']
  const revStr = typeof rawRev === 'string' ? rawRev.trim() : ''
  if (!/^[1-9]\d{0,15}$/.test(revStr)) {
    throw new HttpError(403, 'SITE_VERSION_REQUIRED', 'missing or invalid x-oc-site-revision header')
  }
  const edgeRevision = Number(revStr)
  if (!Number.isSafeInteger(edgeRevision) || edgeRevision <= 0) {
    throw new HttpError(403, 'SITE_VERSION_REQUIRED', 'invalid x-oc-site-revision header')
  }

  const rawSha = req.headers['x-oc-site-content-sha256']
  const edgeContentSha256 = typeof rawSha === 'string' ? rawSha.trim() : ''
  if (!edgeContentSha256 || edgeContentSha256.length > 128) {
    throw new HttpError(
      403,
      'SITE_VERSION_REQUIRED',
      'missing or invalid x-oc-site-content-sha256 header',
    )
  }

  return { edgeRevision, edgeContentSha256 }
}

function resolveRuntimeBuyerIp(req: IncomingMessage, ctx: RequestContext): string | null {
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0]?.trim()
    if (first && first.length <= 64) return first
  }
  return ctx.clientIp && ctx.clientIp !== 'unknown' ? ctx.clientIp : null
}

async function authenticateSitePayWriteUser(
  req: IncomingMessage,
  deps: CommercialHttpDeps,
): Promise<{ id: string; role: 'user' | 'admin'; jti: string }> {
  return authenticateActiveCommercialUser(req, deps.jwtSecret, {
    pool: deps.v3Supervisor?.pool,
    verifyActiveAccount: deps.verifyActiveAccount,
  })
}

function extractIdempotencyKey(
  req: IncomingMessage,
  body: Record<string, unknown>,
): string {
  const headerRaw = req.headers['idempotency-key']
  const fromHeader = typeof headerRaw === 'string' ? headerRaw.trim() : ''
  const fromBody = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : ''
  if (fromHeader && fromBody && fromHeader !== fromBody) {
    throw new HttpError(400, 'VALIDATION', 'Idempotency-Key header and body idempotencyKey mismatch')
  }
  const key = fromHeader || fromBody
  if (!key || !IDEMPOTENCY_KEY_RE.test(key)) {
    throw new HttpError(
      400,
      'VALIDATION',
      'Idempotency-Key header or body idempotencyKey is required (8..128 chars: A-Za-z0-9._:-)',
    )
  }
  return key
}

function hasAuthorizationHeader(req: IncomingMessage): boolean {
  const raw: unknown = req.headers.authorization
  if (typeof raw === 'string') return raw.trim().length > 0
  if (Array.isArray(raw)) return raw.some((v) => typeof v === 'string' && v.trim().length > 0)
  return false
}

function methodNotAllowed(method: string, allow: string): never {
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
    extraHeaders: { Allow: allow },
  })
}

async function applyRateLimit(
  deps: CommercialHttpDeps,
  cfg: RateLimitConfig,
  identifier: string,
): Promise<void> {
  if (!deps.redis) return
  await enforceRateLimit(deps, cfg, identifier)
}

// ─── §4.1 & §4.2: `/api/sites/:slug/pay*` dispatcher ─────────────────────────

/**
 * Intercepts `/api/sites/:slug/pay` and `/api/sites/:slug/pay/*` routes before
 * `dispatchSitesBrowserRoute`. Returns `false` for all other `/api/sites/*` paths
 * so existing site CRUD/OAuth/visitor-ai routes remain untouched.
 */
export async function tryDispatchSitePaySlugRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
  const pathname = url.pathname
  const method = req.method ?? 'GET'

  const baseMatch = /^\/api\/sites\/([^/]+)\/pay(\/.*)?$/.exec(pathname)
  if (!baseMatch) return false

  const slug = decodeSegment(baseMatch[1]!, 'slug')
  const tail = baseMatch[2] ?? ''

  try {
    // ── §4.2 Edge runtime routes ──
    if (tail === '/runtime/orders') {
      const { edgeSiteId } = verifyEdgeRuntimeAuth(req, slug, deps)
      const service = requireSitePayService(deps)
      if (method === 'POST') {
        const { edgeRevision, edgeContentSha256 } = requireEdgeVersionHeaders(req)
        const body = await readJsonObject(req)
        const title = requireNonEmptyString(body, 'title', 128)
        const amountCents = parseCentsField(body, 'amountCents')
        const sku = optionalString(body, 'sku', 64)
        const returnUrl = optionalString(body, 'returnUrl', 1024) ?? null
        let metadata: Record<string, unknown> | undefined
        if (body.metadata !== undefined && body.metadata !== null) {
          if (typeof body.metadata !== 'object' || Array.isArray(body.metadata)) {
            throw new HttpError(400, 'VALIDATION', 'metadata must be a JSON object')
          }
          metadata = body.metadata as Record<string, unknown>
        }
        let scene: 'native' | 'h5' | undefined
        if (body.scene !== undefined && body.scene !== null) {
          if (body.scene !== 'native' && body.scene !== 'h5') {
            throw new HttpError(400, 'VALIDATION', 'scene must be native or h5')
          }
          scene = body.scene
        }

        // OCV5-1172 #10: Distinguish absent vs invalid visitor token; never trust self-reported body.buyerSub.
        let buyerUserId: number | null = null
        let buyerSub: string | null = null
        let buyerTokenSiteId: string | null = null
        if (hasAuthorizationHeader(req)) {
          const bearer = getBearerToken(req)
          const claims = bearer && deps.sites ? deps.sites.verifyVisitorToken(slug, bearer) : null
          if (!bearer || !claims) {
            throw new HttpError(401, 'INVALID_VISITOR_TOKEN', '访客身份令牌无效或已过期')
          }
          if (claims.siteId !== edgeSiteId) {
            throw new HttpError(401, 'INVALID_VISITOR_TOKEN', '访客身份令牌站点标识不匹配')
          }
          buyerUserId = claims.userId
          buyerSub = claims.sub
          buyerTokenSiteId = claims.siteId
        }

        const created = await service.createSiteCheckoutOrder({
          slug,
          edgeSiteId,
          edgeRevision,
          edgeContentSha256,
          sku,
          title,
          amountCents,
          returnUrl,
          metadata,
          buyerUserId,
          buyerSub,
          buyerTokenSiteId,
          buyerIp: resolveRuntimeBuyerIp(req, ctx),
          scene,
        })
        sendJson(res, 200, created)
        return true
      }
      if (method === 'GET') {
        const buyerSub = url.searchParams.get('buyerSub') ?? undefined
        const sku = url.searchParams.get('sku') ?? undefined
        const status = url.searchParams.get('status') ?? undefined
        const limit = parseOptionalLimit(url.searchParams.get('limit'), 100)
        const items = await service.listSiteOrdersForRuntime(slug, {
          expectedSiteId: edgeSiteId,
          buyerSub: buyerSub || undefined,
          sku: sku || undefined,
          status: status || undefined,
          limit,
        })
        sendJson(res, 200, { items })
        return true
      }
      methodNotAllowed(method, 'GET, POST')
    }

    const runtimeVisitorOrderMatch = /^\/runtime\/visitor-orders\/([^/]+)$/.exec(tail)
    if (runtimeVisitorOrderMatch) {
      const { edgeSiteId } = verifyEdgeRuntimeAuth(req, slug, deps)
      const service = requireSitePayService(deps)
      if (method !== 'GET') methodNotAllowed(method, 'GET')
      const orderNo = assertValidOrderNo(runtimeVisitorOrderMatch[1]!)
      const order = await service.getVisitorOrderStatus(slug, orderNo, edgeSiteId)
      sendJson(res, 200, { order })
      return true
    }

    const runtimeOrderMatch = /^\/runtime\/orders\/([^/]+)$/.exec(tail)
    if (runtimeOrderMatch) {
      const { edgeSiteId } = verifyEdgeRuntimeAuth(req, slug, deps)
      const service = requireSitePayService(deps)
      if (method !== 'GET') methodNotAllowed(method, 'GET')
      const orderNo = assertValidOrderNo(runtimeOrderMatch[1]!)
      const isVisitorScope =
        url.searchParams.get('view') === 'visitor' ||
        url.searchParams.get('scope') === 'visitor' ||
        req.headers['x-oc-site-pay-scope'] === 'visitor'
      const order = isVisitorScope
        ? await service.getVisitorOrderStatus(slug, orderNo, edgeSiteId)
        : await service.getSiteOrderForRuntime(slug, orderNo, edgeSiteId)
      sendJson(res, 200, { order })
      return true
    }

    // ── §4.1 Owner console routes (requireAuth on reads; active DB account check on writes) ──
    const isWriteMethod = method !== 'GET' && method !== 'HEAD'
    const user = isWriteMethod
      ? await authenticateSitePayWriteUser(req, deps)
      : await admitRequest('signed-in', req, deps)
    const userId = parsePositiveUserId(user.id)
    const service = requireSitePayService(deps)

    if (tail === '') {
      if (method !== 'GET') methodNotAllowed(method, 'GET')
      const overview = await service.getSitePayOverview(userId, slug)
      sendJson(res, 200, overview)
      return true
    }

    if (tail === '/apply') {
      if (method !== 'POST') methodNotAllowed(method, 'POST')
      await applyRateLimit(deps, SITE_PAY_WRITE_RL, `user:${userId}:apply`)
      const body = await readJsonObject(req)
      const businessSummary = optionalString(body, 'businessSummary', 2000)
      const pricingDesc = optionalString(body, 'pricingDesc', 1000)
      const refundPolicy = optionalString(body, 'refundPolicy', 1000)
      const contactInfo = optionalString(body, 'contactInfo', 300)
      const application = await service.submitApplication(userId, slug, {
        businessSummary,
        pricingDesc,
        refundPolicy,
        contactInfo,
      })
      sendJson(res, 200, { application })
      return true
    }

    if (tail === '/orders') {
      if (method !== 'GET') methodNotAllowed(method, 'GET')
      const status = url.searchParams.get('status') ?? undefined
      const limit = parseOptionalLimit(url.searchParams.get('limit'), 100)
      const offset = parseOptionalOffset(url.searchParams.get('offset'))
      const result = await service.listSiteOrders(userId, slug, {
        status: status || undefined,
        limit,
        offset,
      })
      sendJson(res, 200, result)
      return true
    }

    const refundMatch = /^\/orders\/([^/]+)\/refund$/.exec(tail)
    if (refundMatch) {
      if (method !== 'POST') methodNotAllowed(method, 'POST')
      await applyRateLimit(deps, SITE_PAY_WRITE_RL, `user:${userId}:refund`)
      const orderNo = assertValidOrderNo(refundMatch[1]!)
      const body = await readJsonObject(req)
      const reason = requireNonEmptyString(body, 'reason', 500)
      // OCV5-1172 #08: Owner console refund is strictly owner-only and bound to the route's immutable site_id.
      // Cross-site admin refunds use POST /api/admin/site-pay/orders/:orderNo/refund with DB admin verification.
      let expectedSiteId: string | null = null
      if (deps.sites?.enabled) {
        const site = await deps.sites.getSite(userId, slug)
        expectedSiteId = site.id
      } else {
        expectedSiteId = await service.resolveSiteIdBySlug(slug)
      }
      if (!expectedSiteId) {
        throw new HttpError(404, 'SITE_NOT_FOUND', '未找到对应站点')
      }
      const result = await service.requestSiteOrderRefund(
        userId,
        false,
        orderNo,
        reason,
        undefined,
        expectedSiteId,
      )
      sendJson(res, 200, result)
      return true
    }

    throw new HttpError(404, 'NOT_FOUND', 'site-pay route not found')
  } catch (err) {
    mapSitePayError(err)
  }
}

// ─── §4.1: Creator earnings & exits (`requireAuth`) ──────────────────────────

export async function handleGetCreatorEarnings(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const user = await admitRequest('signed-in', req, deps)
    const userId = parsePositiveUserId(user.id)
    const service = requireSitePayService(deps)
    const result = await service.getCreatorEarnings(userId)
    sendJson(res, 200, result)
  } catch (err) {
    mapSitePayError(err)
  }
}

export async function handleTransferEarningsToCredits(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const user = await authenticateSitePayWriteUser(req, deps)
    const userId = parsePositiveUserId(user.id)
    const service = requireSitePayService(deps)
    await applyRateLimit(deps, SITE_PAY_WRITE_RL, `user:${userId}:transfer`)
    const body = await readJsonObject(req)
    const amountCents = parseCentsField(body, 'amountCents')
    const idempotencyKey = extractIdempotencyKey(req, body)
    const memo = optionalString(body, 'memo', 300)
    const result = await service.transferEarningsToCredits(
      userId,
      amountCents,
      idempotencyKey,
      memo,
    )
    sendJson(res, 200, result)
  } catch (err) {
    mapSitePayError(err)
  }
}

export async function handleRequestCreatorWithdrawal(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const user = await authenticateSitePayWriteUser(req, deps)
    const userId = parsePositiveUserId(user.id)
    const service = requireSitePayService(deps)
    await applyRateLimit(deps, SITE_PAY_WRITE_RL, `user:${userId}:withdraw`)
    const body = await readJsonObject(req)
    const grossCents = parseCentsField(body, 'grossCents')
    const payeeTypeRaw = requireNonEmptyString(body, 'payeeType', 32)
    if (!PAYEE_TYPES.has(payeeTypeRaw)) {
      throw new HttpError(
        400,
        'VALIDATION',
        'payeeType must be one of: wechat, alipay, bank_personal, bank_corporate',
      )
    }
    const payeeName = requireNonEmptyString(body, 'payeeName', 120)
    const payeeAccount = requireNonEmptyString(body, 'payeeAccount', 200)
    const payeeBankName = optionalString(body, 'payeeBankName', 120) ?? null
    const creatorNote = optionalString(body, 'creatorNote', 500) ?? null
    const payout = await service.requestCashWithdrawal(userId, {
      grossCents,
      payeeType: payeeTypeRaw as PayoutPayeeType,
      payeeName,
      payeeAccount,
      payeeBankName,
      creatorNote,
    })
    sendJson(res, 200, { payout })
  } catch (err) {
    mapSitePayError(err)
  }
}

// ─── §4.3: Public visitor checkout & payment callbacks (unauthenticated) ─────

export async function handlePublicSitePayCheckout(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    const service = requireSitePayService(deps)

    const mockPayMatch = /^\/api\/site-pay\/checkout\/([^/]+)\/mock-pay$/.exec(pathname)
    if (mockPayMatch) {
      if (method !== 'POST') methodNotAllowed(method, 'POST')
      await applyRateLimit(deps, SITE_PAY_MOCK_PAY_RL, `ip:${ctx.clientIp}`)
      const orderNo = assertValidOrderNo(mockPayMatch[1]!)
      const order = await service.simulateMockPaid(orderNo)
      sendJson(res, 200, { order })
      return
    }

    const checkoutMatch = /^\/api\/site-pay\/checkout\/([^/]+)$/.exec(pathname)
    if (checkoutMatch) {
      if (method !== 'GET') methodNotAllowed(method, 'GET')
      await applyRateLimit(deps, SITE_PAY_CHECKOUT_GET_RL, `ip:${ctx.clientIp}`)
      const orderNo = assertValidOrderNo(checkoutMatch[1]!)
      const checkout = await service.getPublicCheckout(orderNo)
      sendJson(res, 200, { checkout })
      return
    }

    throw new HttpError(404, 'NOT_FOUND', 'site-pay checkout route not found')
  } catch (err) {
    mapSitePayError(err)
  }
}

async function handleSitePayProviderCallback(
  provider: 'wechat_v3' | 'hupijiao',
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  try {
    await applyRateLimit(deps, SITE_PAY_CALLBACK_RL, `ip:${ctx.clientIp}:${provider}`)
    const service = requireSitePayService(deps)
    const rawBody = await readBinaryBody(req, MAX_CALLBACK_BODY_BYTES)
    const result = await service.handleProviderCallback(provider, req, rawBody)
    res.statusCode = result.statusCode
    res.setHeader('Content-Type', result.contentType)
    res.setHeader('Cache-Control', 'no-store')
    res.end(result.responseBody)
  } catch (err) {
    mapSitePayError(err)
  }
}

export async function handleSitePayWechatCallback(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await handleSitePayProviderCallback('wechat_v3', req, res, ctx, deps)
}

export async function handleSitePayHupijiaoCallback(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await handleSitePayProviderCallback('hupijiao', req, res, ctx, deps)
}
