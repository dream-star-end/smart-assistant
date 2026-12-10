import { type IncomingMessage, type ServerResponse, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { extname } from 'node:path'
import type { EdgeAnalyticsStore } from './edgeAnalytics.js'
import { runSiteApiWorker } from './edgeApiRunner.js'
import { proxyControlPlaneStreamingPost } from './edgeClient.js'
import {
  readBodyLimited,
  resolveCandidateFile,
  sendJsonResponse,
  sendSiteHtml,
  serveStaticFile,
  setPublicSiteSecurityHeaders,
} from './edgeHealthAndDbBackup.js'
import type { EdgeLogsRing } from './edgeLogsRing.js'
import type { EdgeRealtimeHub } from './edgeRealtimeHub.js'
import { runWithEdgeSecret, sharedSandboxAdmission } from './edgeSandbox.js'
import { SAFE_SITE_PAY_ORDER_NO_RE } from './edgeSandboxHelpers.js'
import type { StoredSiteMeta } from './edgeServerHandlers.js'
import {
  buildRobotsTxtContent,
  isInternalCronApiPath,
  renderStatusHtml,
  sanitizeRedirectTarget,
  stripPlatformCookies,
} from './edgeSharedTypes.js'
import { applySiteApiResponseHeaders } from './edgeSseStream.js'
import { type SitePreviewTokenPayload, SitesError } from './types.js'

const MAX_EVENT_BODY_BYTES = 4 * 1024
const MAX_VISITOR_AI_BODY_BYTES = 256 * 1024
const MAX_SITE_PAY_RESPONSE_BYTES = 512 * 1024
const SITE_PAY_PROXY_TIMEOUT_MS = 15_000
const VISITOR_AI_IDLE_TIMEOUT_MS = 120_000
/** Strictly below control-plane preCheck's 300s default reservation TTL. */
const VISITOR_AI_MAX_WALL_TIMEOUT_MS = 270_000

function isVisitorAiStreamRequest(body: Buffer): boolean {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { stream?: unknown }
    return parsed?.stream === true
  } catch {
    return false
  }
}

export interface PublicSiteRequestCtx {
  slug: string
  method: string
  isHttps: boolean
  hostHeader: string
  visitorIp: string
  userAgent: string
  referer: string | undefined
  isApiRequest: boolean
  indexingAllowed: boolean
  noIndex: boolean
  isProtected: boolean
  previewSession: SitePreviewTokenPayload | null
  meta: StoredSiteMeta
  currentReal: string
  serverEntryReal: string | null
  baseDomain: string
  controlPlaneOrigin: string
  edgeSecret?: string
  allowPrivateFetchForTest: boolean
  analytics: EdgeAnalyticsStore
  logsRing: EdgeLogsRing
  realtimeHub: EdgeRealtimeHub
  siteDirOf(slug: string): string
  readDecryptedSiteEnvStrict(slug: string): Record<string, string>
}

export function serveRobotsTxtResponse(
  res: ServerResponse,
  method: string,
  allowIndexing: boolean,
  cacheControl: string,
  noIndex: boolean,
): void {
  const bodyText = buildRobotsTxtContent(allowIndexing)
  setPublicSiteSecurityHeaders(res, noIndex)
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('Cache-Control', cacheControl)
  res.setHeader('Content-Length', String(Buffer.byteLength(bodyText)))
  res.end(method === 'HEAD' ? undefined : bodyText)
}

function handlePublicOAuthLogin(res: ServerResponse, url: URL, ctx: PublicSiteRequestCtx): void {
  const redirectPath = sanitizeRedirectTarget(url.searchParams.get('redirect'))
  const state = url.searchParams.get('state')?.trim().slice(0, 256)
  const codeChallenge = url.searchParams.get('code_challenge')?.trim().slice(0, 128)
  const codeChallengeMethod = url.searchParams.get('code_challenge_method')?.trim().slice(0, 16)
  const scope = url.searchParams.get('scope')?.trim().slice(0, 64)
  const siteOrigin = `${ctx.isHttps ? 'https' : 'http'}://${ctx.hostHeader || `${ctx.slug}.${ctx.baseDomain}`}`
  const target = new URL('/api/sites/oauth/authorize', ctx.controlPlaneOrigin)
  target.searchParams.set('slug', ctx.slug)
  target.searchParams.set('redirect_uri', `${siteOrigin}${redirectPath}`)
  if (state) target.searchParams.set('state', state)
  if (codeChallenge) target.searchParams.set('code_challenge', codeChallenge)
  if (codeChallengeMethod) target.searchParams.set('code_challenge_method', codeChallengeMethod)
  if (scope) target.searchParams.set('scope', scope)
  setPublicSiteSecurityHeaders(res, ctx.noIndex)
  res.statusCode = 302
  res.setHeader('Location', target.toString())
  res.setHeader('Cache-Control', 'no-store')
  res.end()
}

async function handlePublicVisitorAiProxy(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: PublicSiteRequestCtx,
): Promise<void> {
  if (ctx.method === 'OPTIONS') {
    res.statusCode = 204
    res.setHeader('Allow', 'POST, OPTIONS')
    res.end()
    return
  }
  if (ctx.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS')
    sendJsonResponse(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } })
    return
  }
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
  if (!authHeader.toLowerCase().startsWith('bearer ') || authHeader.length < 12) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 401, {
      error: { code: 'UNAUTHORIZED', message: '需要访客身份令牌 (Authorization: Bearer ...)' },
    })
    return
  }
  const aiBody = await readBodyLimited(req, MAX_VISITOR_AI_BODY_BYTES)
  const wantStream = isVisitorAiStreamRequest(aiBody)
  const startedAt = Date.now()
  const upstreamStatus = await proxyControlPlaneStreamingPost({
    targetUrl: `${ctx.controlPlaneOrigin}/api/sites/${encodeURIComponent(ctx.slug)}/visitor-ai`,
    authorization: authHeader,
    body: aiBody,
    accept: typeof req.headers.accept === 'string' ? req.headers.accept : undefined,
    slug: ctx.slug,
    origin: `https://${ctx.slug}.${ctx.baseDomain}`,
    res,
    noIndex: ctx.noIndex,
    // Non-streaming JSON waits for control-plane completion before first byte; control-plane enforces real model-activity idle timeout (120s) + 270s wall cap.
    timeoutMs: wantStream ? VISITOR_AI_IDLE_TIMEOUT_MS : VISITOR_AI_MAX_WALL_TIMEOUT_MS + 10_000,
    maxWallMs: wantStream ? VISITOR_AI_MAX_WALL_TIMEOUT_MS : VISITOR_AI_MAX_WALL_TIMEOUT_MS + 10_000,
  })
  ctx.logsRing.recordHttp({
    slug: ctx.slug,
    method: 'POST',
    path: url.pathname,
    status: upstreamStatus,
    durationMs: Math.max(0, Date.now() - startedAt),
  })
  if (!ctx.previewSession) {
    ctx.analytics.recordHit({
      slug: ctx.slug,
      clientIp: ctx.visitorIp,
      userAgent: ctx.userAgent,
      isPageView: false,
      path: url.pathname,
      referer: ctx.referer,
      host: ctx.hostHeader,
      statusCode: upstreamStatus,
      isApi: true,
    })
  }
}

function projectPublicVisitorOrderResponse(rawPayload: Buffer): Buffer | null {
  try {
    const parsed = JSON.parse(rawPayload.toString('utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rawOrder =
      parsed.order && typeof parsed.order === 'object' && !Array.isArray(parsed.order)
        ? (parsed.order as Record<string, unknown>)
        : typeof parsed.orderNo === 'string'
          ? parsed
          : null
    if (!rawOrder || typeof rawOrder.orderNo !== 'string' || typeof rawOrder.status !== 'string') {
      return null
    }
    return Buffer.from(
      JSON.stringify({
        order: {
          orderNo: rawOrder.orderNo,
          status: rawOrder.status,
          title: typeof rawOrder.title === 'string' ? rawOrder.title : '',
          amountCents:
            rawOrder.amountCents !== undefined && rawOrder.amountCents !== null
              ? String(rawOrder.amountCents)
              : '0',
          paidAt: typeof rawOrder.paidAt === 'string' ? rawOrder.paidAt : null,
          expiresAt: typeof rawOrder.expiresAt === 'string' ? rawOrder.expiresAt : null,
        },
      }),
      'utf8',
    )
  } catch {
    return null
  }
}

function proxyControlPlaneSitePayGet(args: {
  targetUrl: string
  edgeSecret: string
  slug: string
  siteId: string
  contentSha256: string
  edgeRevision: number
  origin: string
  authorization?: string
  forwardedFor?: string
  res: ServerResponse
  noIndex: boolean
}): Promise<number> {
  const target = new URL(args.targetUrl)
  const doReq = target.protocol === 'https:' ? httpsRequest : httpRequest
  const headers: Record<string, string> = {
    'x-oc-site-edge-secret': args.edgeSecret,
    'x-oc-site-slug': args.slug,
    'x-oc-site-id': args.siteId,
    'x-oc-site-content-sha256': args.contentSha256,
    'x-oc-site-revision': String(args.edgeRevision),
    origin: args.origin,
    accept: 'application/json',
    ...(args.authorization ? { authorization: args.authorization } : {}),
    ...(args.forwardedFor ? { 'x-forwarded-for': args.forwardedFor } : {}),
  }

  return new Promise<number>((resolveStatus) => {
    let settled = false
    let upstreamRes: IncomingMessage | null = null
    const finish = (status: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      args.res.removeListener('close', onClientClose)
      resolveStatus(status)
    }
    const failUpstream = (msg: string) => {
      if (!args.res.headersSent && !args.res.writableEnded) {
        setPublicSiteSecurityHeaders(args.res, args.noIndex)
        sendJsonResponse(args.res, 502, {
          error: { code: 'EDGE_UNAVAILABLE', message: `站点支付代理请求失败: ${msg}` },
        })
      } else if (!args.res.writableEnded) {
        args.res.end()
      }
      finish(502)
    }
    const onClientClose = () => {
      if (!args.res.writableEnded) {
        upstreamRes?.destroy()
        upstreamReq.destroy()
        finish(499)
      }
    }
    const timer = setTimeout(() => {
      upstreamRes?.destroy()
      upstreamReq.destroy(new Error('upstream site pay timeout'))
    }, SITE_PAY_PROXY_TIMEOUT_MS)
    timer.unref()

    const upstreamReq = doReq(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method: 'GET',
        path: target.pathname + target.search,
        headers,
      },
      (upRes) => {
        upstreamRes = upRes
        const status = upRes.statusCode ?? 502
        const ct = String(upRes.headers['content-type'] ?? 'application/json; charset=utf-8')
        const chunks: Buffer[] = []
        let total = 0
        upRes.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > MAX_SITE_PAY_RESPONSE_BYTES) {
            upRes.destroy()
            upstreamReq.destroy()
            failUpstream('upstream response too large')
            return
          }
          chunks.push(chunk)
        })
        upRes.once('end', () => {
          if (settled) return
          const rawPayload: Buffer = Buffer.concat(chunks)
          let outPayload: Buffer = rawPayload
          let outContentType = ct
          if (status >= 200 && status < 300) {
            const projected = projectPublicVisitorOrderResponse(rawPayload)
            if (!projected) {
              failUpstream('invalid visitor order response')
              return
            }
            outPayload = projected
            outContentType = 'application/json; charset=utf-8'
          }
          if (!args.res.headersSent && !args.res.writableEnded) {
            setPublicSiteSecurityHeaders(args.res, args.noIndex)
            args.res.statusCode = status
            args.res.setHeader('Content-Type', outContentType)
            args.res.setHeader('Cache-Control', 'no-store')
            args.res.setHeader('Content-Length', String(outPayload.length))
            args.res.end(outPayload)
          }
          finish(status)
        })
        upRes.once('error', (err) => failUpstream(err.message))
      },
    )
    args.res.once('close', onClientClose)
    upstreamReq.on('error', (err) => failUpstream(err.message))
    upstreamReq.end()
  })
}

async function handlePublicSitePayProxy(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: PublicSiteRequestCtx,
): Promise<void> {
  const rawReqPath = (req.url ?? '').split('?')[0] ?? ''
  if (
    rawReqPath.startsWith('/__oc_site_pay/orders/') &&
    (rawReqPath.includes('..') || rawReqPath.includes('\\') || url.pathname !== rawReqPath)
  ) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 400, { error: { code: 'INVALID_ORDER_NO', message: '订单号格式无效' } })
    return
  }

  if (url.pathname === '/__oc_site_pay/orders') {
    if (ctx.method === 'OPTIONS') {
      res.statusCode = 204
      res.setHeader('Allow', 'OPTIONS')
      res.end()
      return
    }
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    if (ctx.method === 'POST') {
      sendJsonResponse(res, 403, {
        error: {
          code: 'SITE_PAY_SERVER_API_REQUIRED',
          message:
            '浏览器直连下单已禁用，请在站点服务端 API (server/api.mjs) 通过 ctx.pay.createOrder 按权威服务端定价创建订单',
        },
      })
      return
    }
    res.setHeader('Allow', 'OPTIONS')
    sendJsonResponse(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '不允许的请求方法' } })
    return
  }

  if (!url.pathname.startsWith('/__oc_site_pay/orders/')) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 404, { error: { code: 'NOT_FOUND', message: '不支持的站点支付路由' } })
    return
  }

  const rawOrderNo = url.pathname.slice('/__oc_site_pay/orders/'.length)
  if (!SAFE_SITE_PAY_ORDER_NO_RE.test(rawOrderNo)) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 400, { error: { code: 'INVALID_ORDER_NO', message: '订单号格式无效' } })
    return
  }
  if (ctx.method === 'OPTIONS') {
    res.statusCode = 204
    res.setHeader('Allow', 'GET, OPTIONS')
    res.end()
    return
  }
  if (ctx.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS')
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET' } })
    return
  }

  if (!ctx.edgeSecret || !ctx.meta.siteId || !ctx.meta.contentSha256) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 503, { error: { code: 'SITE_PAY_UNCONFIGURED', message: '站点支付代理未就绪' } })
    return
  }

  const rawAuthHdr = req.headers.authorization
  const authHeader = Array.isArray(rawAuthHdr)
    ? rawAuthHdr.join(', ').trim()
    : typeof rawAuthHdr === 'string'
      ? rawAuthHdr.trim()
      : ''
  const forwardedFor = ctx.visitorIp && ctx.visitorIp !== 'unknown' ? ctx.visitorIp : undefined
  const targetUrl = `${ctx.controlPlaneOrigin}/api/sites/${encodeURIComponent(ctx.slug)}/pay/runtime/orders/${encodeURIComponent(rawOrderNo)}?view=visitor`
  const startedAt = Date.now()
  const upstreamStatus = await proxyControlPlaneSitePayGet({
    targetUrl,
    edgeSecret: ctx.edgeSecret,
    slug: ctx.slug,
    siteId: ctx.meta.siteId,
    contentSha256: ctx.meta.contentSha256,
    edgeRevision: ctx.meta.revision,
    origin: `https://${ctx.slug}.${ctx.baseDomain}`,
    ...(authHeader ? { authorization: authHeader } : {}),
    ...(forwardedFor ? { forwardedFor } : {}),
    res,
    noIndex: ctx.noIndex,
  })
  ctx.logsRing.recordHttp({
    slug: ctx.slug,
    method: 'GET',
    path: url.pathname,
    status: upstreamStatus,
    durationMs: Math.max(0, Date.now() - startedAt),
  })
  if (!ctx.previewSession) {
    ctx.analytics.recordHit({
      slug: ctx.slug,
      clientIp: ctx.visitorIp,
      userAgent: ctx.userAgent,
      isPageView: false,
      path: url.pathname,
      referer: ctx.referer,
      host: ctx.hostHeader,
      statusCode: upstreamStatus,
      isApi: true,
    })
  }
}

async function handlePublicAnalyticsEvent(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PublicSiteRequestCtx,
): Promise<void> {
  if (ctx.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    sendJsonResponse(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } })
    return
  }
  const rawBuf = await readBodyLimited(req, MAX_EVENT_BODY_BYTES)
  let parsed: Record<string, unknown>
  try {
    const obj = JSON.parse(rawBuf.toString('utf8')) as unknown
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('must be object')
    parsed = obj as Record<string, unknown>
  } catch {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 400, { error: { code: 'INVALID_INPUT', message: '事件格式必须是 JSON 对象' } })
    return
  }
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
  const slot = typeof parsed.slot === 'string' ? parsed.slot.trim() : undefined
  const target = typeof parsed.target === 'string' ? parsed.target.trim() : undefined
  if (!name || !/^[A-Za-z0-9_.:/-]{1,64}$/.test(name)) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 400, { error: { code: 'INVALID_INPUT', message: '无效的事件名称 name' } })
    return
  }
  if (!ctx.previewSession) ctx.analytics.recordEvent({ slug: ctx.slug, name, slot, target })
  setPublicSiteSecurityHeaders(res, ctx.noIndex)
  sendJsonResponse(res, 200, { ok: true })
}

async function handlePublicRealtimeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: PublicSiteRequestCtx,
): Promise<void> {
  const rawRoom = url.pathname.slice('/__oc_realtime/'.length)
  if (!rawRoom || rawRoom.includes('/')) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 400, { error: { code: 'INVALID_ROOM', message: '无效的 Realtime 房间路径' } })
    return
  }
  await ctx.realtimeHub.handleHttpRequest({
    slug: ctx.slug,
    rawRoom,
    req,
    res,
    clientIp: ctx.visitorIp,
    isProtected: ctx.isProtected,
    noIndex: ctx.noIndex,
    access: {
      visibility: ctx.meta.visibility,
      passwordHash: ctx.meta.passwordHash ?? null,
      previewAclVersion: ctx.meta.previewAclVersion ?? 1,
    },
  })
}

function buildForwardedApiHeaders(
  reqHeaders: IncomingMessage['headers'],
): Record<string, string> {
  const forwardHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(reqHeaders)) {
    const lower = k.toLowerCase()
    if (
      lower === 'x-oc-sites-signature' ||
      lower === 'x-oc-site-edge-secret' ||
      lower === 'x-oc-site-id' ||
      lower === 'x-oc-site-content-sha256' ||
      lower === 'x-oc-site-revision' ||
      lower === 'x-oc-site-cron' ||
      lower === 'x-oc-site-cron-job-id' ||
      lower.startsWith('x-oc-site-cron-')
    ) {
      continue
    }
    if (lower === 'cookie') {
      if (v !== undefined) {
        const sanitized = stripPlatformCookies(Array.isArray(v) ? v.join('; ') : v)
        if (sanitized) forwardHeaders[lower] = sanitized
      }
    } else if (lower === 'authorization') {
      if (v !== undefined) forwardHeaders[lower] = Array.isArray(v) ? v.join('; ') : v
    } else if (typeof v === 'string') {
      forwardHeaders[lower] = v
    }
  }
  return forwardHeaders
}

async function readApiBodyWithTimeout(
  req: IncomingMessage,
  abortController: AbortController,
): Promise<Buffer> {
  const uploadTimer = setTimeout(() => {
    abortController.abort()
    req.destroy(new Error('REQUEST_BODY_TIMEOUT'))
  }, 10_000)
  uploadTimer.unref()
  try {
    return await readBodyLimited(req, 2 * 1024 * 1024)
  } finally {
    clearTimeout(uploadTimer)
  }
}

async function acquireApiAdmissionOrRespond(
  slug: string,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<(() => void) | null> {
  try {
    return await sharedSandboxAdmission.acquire(slug, signal)
  } catch (err) {
    if (err instanceof SitesError) {
      sendJsonResponse(res, err.status, {
        error: { code: err.code, message: err.message, retryable: err.retryable },
      })
      return null
    }
    sendJsonResponse(res, 429, { error: { code: 'SLUG_BUSY', message: 'too many requests' } })
    return null
  }
}

function runPublicApiWorkerWithSse(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: PublicSiteRequestCtx,
  apiBody: Buffer,
  decryptedEnv: Record<string, string>,
  secretValues: string[],
  signal: AbortSignal,
) {
  const queryObj: Record<string, string> = {}
  for (const [k, v] of url.searchParams.entries()) queryObj[k] = v

  const invoke = () =>
    runSiteApiWorker({
      slug: ctx.slug,
      siteDir: ctx.siteDirOf(ctx.slug),
      entryFilePath: ctx.serverEntryReal!,
      revision: ctx.meta.revision,
      method: ctx.method,
      url: req.url ?? url.pathname,
      pathname: url.pathname,
      query: queryObj,
      headers: buildForwardedApiHeaders(req.headers),
      body: apiBody,
      env: decryptedEnv,
      allowPrivateFetchForTest: ctx.allowPrivateFetchForTest,
      signal,
      preAdmitted: true,
      controlPlaneOrigin: ctx.controlPlaneOrigin,
      siteOrigin: `https://${ctx.slug}.${ctx.baseDomain}`,
      onLog: (entry) => {
        ctx.logsRing.append({
          slug: ctx.slug,
          stream: entry.stream,
          level: entry.level,
          path: url.pathname,
          message: entry.message,
          knownSecrets: secretValues,
        })
      },
      sseCallbacks: {
        onStart(info) {
          if (res.headersSent || res.writableEnded || res.destroyed) return
          res.statusCode = info.status
          applySiteApiResponseHeaders(res, info, {
            isProtected: ctx.isProtected,
            isHttps: ctx.isHttps,
            noIndex: ctx.noIndex,
            isSse: true,
          })
          res.flushHeaders?.()
        },
        onChunk(chunk) {
          if (!res.writableEnded && !res.destroyed) res.write(chunk)
        },
        onEnd() {
          if (!res.writableEnded && !res.destroyed) res.end()
        },
      },
    })
  const rawAuthVal = req.headers.authorization
  const rawAuthorization = Array.isArray(rawAuthVal)
    ? rawAuthVal.join(', ').trim()
    : typeof rawAuthVal === 'string'
      ? rawAuthVal.trim()
      : ''
  return ctx.edgeSecret
    ? runWithEdgeSecret(
        {
          edgeSecret: ctx.edgeSecret,
          ...(ctx.meta.siteId ? { siteId: ctx.meta.siteId } : {}),
          contentSha256: ctx.meta.contentSha256,
          edgeRevision: ctx.meta.revision,
          ...(ctx.visitorIp && ctx.visitorIp !== 'unknown' ? { forwardedFor: ctx.visitorIp } : {}),
          ...(rawAuthorization ? { rawAuthorization } : {}),
        },
        invoke,
      )
    : invoke()
}

async function handlePublicApiWorker(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: PublicSiteRequestCtx,
): Promise<void> {
  let decryptedEnv: Record<string, string>
  try {
    decryptedEnv = ctx.readDecryptedSiteEnvStrict(ctx.slug)
  } catch {
    sendJsonResponse(res, 500, { error: { code: 'INTERNAL', message: 'site env decryption failed' } })
    return
  }

  const abortController = new AbortController()
  const onClose = () => {
    if (!res.writableEnded) abortController.abort()
  }
  res.once('close', onClose)

  const releaseAdmission = await acquireApiAdmissionOrRespond(ctx.slug, res, abortController.signal)
  if (!releaseAdmission) {
    res.removeListener('close', onClose)
    return
  }

  const secretValues = Object.values(decryptedEnv).filter((v) => v.length >= 6)
  const apiStartedAt = Date.now()
  let out: Awaited<ReturnType<typeof runSiteApiWorker>>
  try {
    const apiBody = await readApiBodyWithTimeout(req, abortController)
    out = await runPublicApiWorkerWithSse(
      req,
      res,
      url,
      ctx,
      apiBody,
      decryptedEnv,
      secretValues,
      abortController.signal,
    )
  } finally {
    res.removeListener('close', onClose)
    releaseAdmission()
  }

  ctx.logsRing.recordHttp({
    slug: ctx.slug,
    method: ctx.method,
    path: url.pathname,
    status: out.status,
    durationMs: Math.max(0, Date.now() - apiStartedAt),
    knownSecrets: secretValues,
  })
  if (!ctx.previewSession) {
    ctx.analytics.recordHit({
      slug: ctx.slug,
      clientIp: ctx.visitorIp,
      userAgent: ctx.userAgent,
      isPageView: false,
      path: url.pathname,
      referer: ctx.referer,
      host: ctx.hostHeader,
      statusCode: out.status,
      isApi: true,
    })
  }
  if (out.streamed || res.writableEnded || res.destroyed) return

  applySiteApiResponseHeaders(
    res,
    { status: out.status, headers: out.headers, setCookies: out.setCookies ?? [] },
    { isProtected: ctx.isProtected, isHttps: ctx.isHttps, noIndex: ctx.noIndex, isSse: false },
  )
  res.statusCode = out.status
  res.setHeader('Content-Length', String(out.body.length))
  res.end(ctx.method === 'HEAD' ? undefined : out.body)
}

export async function tryHandlePublicSpecialRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: PublicSiteRequestCtx,
): Promise<boolean> {
  if (ctx.method === 'GET' && url.pathname === '/__oc_site_auth/login') {
    handlePublicOAuthLogin(res, url, ctx)
    return true
  }
  if (url.pathname === '/__oc_site_ai/v1/chat/completions') {
    await handlePublicVisitorAiProxy(req, res, url, ctx)
    return true
  }
  const rawReqPath = (req.url ?? '').split('?')[0] ?? ''
  if (
    url.pathname === '/__oc_site_pay' ||
    url.pathname.startsWith('/__oc_site_pay/') ||
    rawReqPath.startsWith('/__oc_site_pay/')
  ) {
    await handlePublicSitePayProxy(req, res, url, ctx)
    return true
  }
  if (url.pathname === '/__oc_event') {
    await handlePublicAnalyticsEvent(req, res, ctx)
    return true
  }
  if (url.pathname.startsWith('/__oc_realtime/')) {
    await handlePublicRealtimeRoute(req, res, url, ctx)
    return true
  }
  if (isInternalCronApiPath(url.pathname)) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 403, {
      error: { code: 'CRON_INTERNAL_ONLY', message: '定时任务专用路由仅允许平台调度器调用' },
    })
    return true
  }
  if (ctx.isApiRequest && ctx.serverEntryReal) {
    await handlePublicApiWorker(req, res, url, ctx)
    return true
  }
  if (ctx.isApiRequest && !ctx.serverEntryReal && ctx.meta.spaMode) {
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    sendJsonResponse(res, 404, {
      error: { code: 'API_NOT_CONFIGURED', message: '该站点未部署服务端 API' },
    })
    return true
  }
  return false
}

function validatePublicStaticPath(
  pathname: string,
  res: ServerResponse,
  isProtected: boolean,
  noIndex: boolean,
): { cleanRel: string; segs: string[] } | null {
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    sendSiteHtml(res, 400, renderStatusHtml('请求路径无效', 'URL 编码不合法。'), isProtected, noIndex)
    return null
  }
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    sendSiteHtml(res, 400, renderStatusHtml('请求路径无效', '包含非法路径字符。'), isProtected, noIndex)
    return null
  }
  const cleanRel = decodedPath.replace(/^\/+/, '').replace(/\/+$/, '')
  const segs = cleanRel ? cleanRel.split('/') : []
  if (segs.some((s) => !s || s === '.' || s === '..')) {
    sendSiteHtml(res, 400, renderStatusHtml('请求路径无效', '不允许包含相对跳转路径。'), isProtected, noIndex)
    return null
  }
  if (
    cleanRel === '__oc_server' ||
    cleanRel.startsWith('__oc_server/') ||
    segs.some((s) => s.toLowerCase() === '.oc-site-dev')
  ) {
    sendSiteHtml(res, 404, renderStatusHtml('页面不存在', '未找到请求的资源。'), isProtected, noIndex)
    return null
  }
  return { cleanRel, segs }
}

function recordStaticAnalytics(
  ctx: PublicSiteRequestCtx,
  pathname: string,
  isPageView: boolean,
): void {
  if (ctx.previewSession) return
  ctx.analytics.recordHit({
    slug: ctx.slug,
    clientIp: ctx.visitorIp,
    userAgent: ctx.userAgent,
    isPageView,
    path: pathname,
    referer: ctx.referer,
    host: ctx.hostHeader,
  })
}

export async function handlePublicStaticRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: PublicSiteRequestCtx,
): Promise<void> {
  if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
    res.statusCode = 405
    res.setHeader('Allow', 'GET, HEAD')
    setPublicSiteSecurityHeaders(res, ctx.noIndex)
    res.end('Method Not Allowed')
    return
  }
  const validated = validatePublicStaticPath(url.pathname, res, ctx.isProtected, ctx.noIndex)
  if (!validated) return
  const { cleanRel, segs } = validated
  const previewCtx = ctx.previewSession ? { parentOrigin: ctx.previewSession.parentOrigin } : null

  const hit = await resolveCandidateFile(ctx.currentReal, cleanRel)
  if (hit) {
    const ext = extname(hit).toLowerCase()
    recordStaticAnalytics(ctx, url.pathname, ctx.method === 'GET' && (ext === '.html' || ext === '.htm'))
    await serveStaticFile(req, res, hit, cleanRel, 200, ctx.meta.visibility, previewCtx, ctx.noIndex)
    return
  }

  if (cleanRel === 'robots.txt') {
    const cacheCtrl = ctx.isProtected ? 'private, no-store' : 'public, max-age=300'
    serveRobotsTxtResponse(res, ctx.method, ctx.indexingAllowed, cacheCtrl, ctx.noIndex)
    return
  }

  const lastSeg = segs[segs.length - 1] ?? ''
  if (ctx.meta.spaMode && !lastSeg.includes('.')) {
    const spaIndex = await resolveCandidateFile(ctx.currentReal, '')
    if (spaIndex) {
      recordStaticAnalytics(ctx, url.pathname, ctx.method === 'GET')
      await serveStaticFile(req, res, spaIndex, 'index.html', 200, ctx.meta.visibility, previewCtx, ctx.noIndex)
      return
    }
  }

  recordStaticAnalytics(ctx, url.pathname, false)
  const custom404 = await resolveCandidateFile(ctx.currentReal, '404.html')
  if (custom404) {
    await serveStaticFile(req, res, custom404, '404.html', 404, ctx.meta.visibility, previewCtx, ctx.noIndex)
    return
  }
  sendSiteHtml(
    res,
    404,
    renderStatusHtml('页面不存在 (404)', '当前站点中没有找到请求的页面或文件。'),
    ctx.isProtected,
    ctx.noIndex,
  )
}
