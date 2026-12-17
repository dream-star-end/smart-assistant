import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { HttpError, readJsonBody, sendJson, setSecurityHeaders } from '../http/util.js'
import {
  authenticateActiveCommercialUser,
  checkCommercialAccountActiveDb,
} from './activeUserAuth.js'
import { getBearerToken } from './authHelpers.js'
import type { SitesService, UpdateSiteInput } from '../sites/service.js'
import {
  type SiteLogsLevelFilter,
  isPlatformSiteOriginFormat,
  parseReferralEventType,
} from '../sites/siteOverhaulTypes.js'
import { SitesError } from '../sites/types.js'

export interface SitesPublicRouteDeps {
  jwtSecret: string | Uint8Array
  sites?: SitesService
  verifyEmailUrlBase?: string
  v3Supervisor?: { pool?: Pool }
  verifyActiveAccount?: (userId: string) => Promise<boolean>
  skipDbActiveCheck?: boolean
}

export async function authenticateSitesWriteUser(
  req: IncomingMessage,
  deps: SitesPublicRouteDeps,
): Promise<{ id: string; role: 'user' | 'admin'; jti: string }> {
  return authenticateActiveCommercialUser(req, deps.jwtSecret, {
    pool: deps.v3Supervisor?.pool,
    verifyActiveAccount: deps.verifyActiveAccount,
    skipDbActiveCheck: deps.skipDbActiveCheck,
  })
}

function decodeSeg(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'INVALID_SLUG', 'invalid path segment encoding')
  }
}

function mapSitesError(err: unknown): never {
  if (err instanceof HttpError) throw err
  if (err instanceof SitesError) {
    throw new HttpError(err.status, err.code, err.message, {
      ...(err.retryable ? { retrySafe: 'safe' } : {}),
    })
  }
  throw err
}

async function readJsonObj(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readJsonBody(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', 'request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

function parseUserIdStrict(raw: string): number {
  if (!/^[1-9]\d{0,18}$/.test(raw)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid user id')
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid user id')
  }
  return n
}

function setCorsHeaders(res: ServerResponse, origin: string, methods: string): void {
  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Access-Control-Allow-Methods', methods)
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  res.setHeader('Access-Control-Max-Age', '600')
  res.setHeader('Vary', 'Origin')
}

function requestOriginOf(req: IncomingMessage): string | undefined {
  const raw = req.headers.origin
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

async function verifyVisitorActiveAccount(
  userId: number,
  deps: SitesPublicRouteDeps,
): Promise<boolean> {
  if (deps.skipDbActiveCheck) return true
  try {
    if (deps.verifyActiveAccount) {
      return await deps.verifyActiveAccount(String(userId))
    }
    return await checkCommercialAccountActiveDb(String(userId), deps.v3Supervisor?.pool)
  } catch {
    throw new HttpError(503, 'AUTH_DB_UNAVAILABLE', 'account verification unavailable')
  }
}

function escapeJsonForScriptTag(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

interface SsoContinuationPayload {
  slug: string
  redirectUri: string
  state: string
  codeChallenge: string
  scope: string
  requiresAiConsent: boolean
  siteTitle: string
  redirectOrigin: string
  returnTo: string
}

const SSO_CONTINUATION_STYLE = `body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#faf9f7;color:#1f2328;padding:16px}
.card{width:100%;max-width:400px;padding:24px 26px;border-radius:14px;background:#fff;box-shadow:0 4px 24px rgba(0,0,0,.07);text-align:center}
h1{margin:0 0 8px;font-size:17px;font-weight:600}
p{margin:0;font-size:14px;line-height:1.6}
.meta{margin-top:8px;padding:10px 12px;border-radius:10px;background:#f5f4f0;font-size:13px;text-align:left}
.origin{font-family:ui-monospace,monospace;font-size:12px;color:#57606a;word-break:break-all}
.warn{margin-top:12px;font-size:13px;color:#57606a;text-align:left}
.actions{margin-top:18px;display:flex;gap:10px}
button{flex:1;padding:10px 14px;border-radius:10px;border:1px solid #d0d7de;font-size:14px;font-weight:500;cursor:pointer;background:#fff;color:#1f2328}
button.primary{background:#c96442;border-color:#c96442;color:#fff}
button:disabled{opacity:.6;cursor:not-allowed}
.hidden{display:none}`

function renderSsoContinuationScript(): string {
  return `(async function () {
  var msgEl = document.getElementById('oc-sso-msg');
  var consentEl = document.getElementById('oc-sso-consent');
  var raw = document.getElementById('oc-sso-cfg');
  if (!raw || !raw.textContent) return;
  var cfg = JSON.parse(raw.textContent);
  var loginUrl = '/?returnTo=' + encodeURIComponent(cfg.returnTo) + '&login=1';
  async function tryRefresh(attempt) {
    var r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    var d = await r.json().catch(function () { return null; });
    if (r.status === 401 && attempt === 0 && d && d.error && d.error.code === 'REFRESH_RACE') {
      await new Promise(function (ok) { setTimeout(ok, 250); });
      return tryRefresh(1);
    }
    return { status: r.status, ok: r.ok, data: d };
  }
  async function submitAuthorize(token, aiConsentConfirmed) {
    var authRes = await fetch('/api/sites/oauth/authorize', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      body: JSON.stringify({
        slug: cfg.slug, redirectUri: cfg.redirectUri, state: cfg.state,
        codeChallenge: cfg.codeChallenge, codeChallengeMethod: 'S256',
        scope: cfg.scope, aiConsentConfirmed: aiConsentConfirmed === true
      })
    });
    if (authRes.status === 401) { window.location.replace(loginUrl); return; }
    var authData = await authRes.json().catch(function () { return null; });
    if (authRes.ok && authData && typeof authData.redirectUrl === 'string') {
      window.location.replace(authData.redirectUrl);
      return;
    }
    if (msgEl) { msgEl.classList.remove('hidden'); msgEl.textContent = (authData && authData.error && authData.error.message) || '站点授权失败，请返回重试'; }
  }
  try {
    var refreshed = await tryRefresh(0);
    var token = refreshed.ok && refreshed.data && typeof refreshed.data.access_token === 'string' ? refreshed.data.access_token : '';
    if (!token) { window.location.replace(loginUrl); return; }
    if (!cfg.requiresAiConsent) { await submitAuthorize(token, false); return; }
    var siteEl = document.getElementById('oc-sso-site');
    var originEl = document.getElementById('oc-sso-origin');
    var allowBtn = document.getElementById('oc-sso-allow');
    var denyBtn = document.getElementById('oc-sso-deny');
    if (siteEl) siteEl.textContent = cfg.siteTitle || cfg.slug;
    if (originEl) originEl.textContent = cfg.redirectOrigin;
    if (msgEl) msgEl.classList.add('hidden');
    if (consentEl) consentEl.classList.remove('hidden');
    if (allowBtn) allowBtn.addEventListener('click', function () {
      allowBtn.disabled = true;
      if (denyBtn) denyBtn.disabled = true;
      if (msgEl) { msgEl.textContent = '正在完成授权跳转…'; msgEl.classList.remove('hidden'); }
      submitAuthorize(token, true).catch(function () {
        if (msgEl) msgEl.textContent = '网络异常，无法完成站点授权，请刷新重试';
        allowBtn.disabled = false;
        if (denyBtn) denyBtn.disabled = false;
      });
    });
    if (denyBtn) denyBtn.addEventListener('click', function () {
      var u = new URL(cfg.redirectUri);
      u.searchParams.set('error', 'access_denied');
      u.searchParams.set('state', cfg.state);
      window.location.replace(u.toString());
    });
  } catch (_e) {
    if (msgEl) msgEl.textContent = '网络异常，无法完成站点授权，请刷新重试';
  }
})();`
}

function renderSsoContinuationHtml(nonce: string, payload: SsoContinuationPayload): string {
  const safeJson = escapeJsonForScriptTag(payload)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>从简账号授权</title>
<style nonce="${nonce}">
${SSO_CONTINUATION_STYLE}
</style>
</head>
<body>
<div class="card">
<p id="oc-sso-msg">正在验证登录状态并完成站点授权…</p>
<div id="oc-sso-consent" class="hidden">
<h1>确认站点 AI 额度授权</h1>
<div class="meta"><div id="oc-sso-site"></div><div id="oc-sso-origin" class="origin"></div></div>
<p class="warn">允许该站点读取公开昵称，并使用您的从简账户额度调用平台 AI 模型。</p>
<div class="actions"><button id="oc-sso-deny" type="button">拒绝并返回</button><button id="oc-sso-allow" type="button" class="primary">允许授权并继续</button></div>
</div>
</div>
<script id="oc-sso-cfg" type="application/json">${safeJson}</script>
<script nonce="${nonce}">
${renderSsoContinuationScript()}
</script>
</body>
</html>`
}

function sendSsoContinuationPage(res: ServerResponse, payload: SsoContinuationPayload): void {
  const nonce = randomBytes(16).toString('base64url')
  setSecurityHeaders(res)
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'none'",
      "connect-src 'self'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
    ].join('; '),
  )
  res.statusCode = 200
  res.end(renderSsoContinuationHtml(nonce, payload))
}

async function handleOauthAuthorizePost(
  req: IncomingMessage,
  res: ServerResponse,
  deps: SitesPublicRouteDeps,
): Promise<void> {
  const reqOrigin = requestOriginOf(req)
  if (reqOrigin) {
    const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
    let originHost = ''
    try { originHost = new URL(reqOrigin).host.toLowerCase() } catch { originHost = '' }
    if (!reqHost || !originHost || originHost !== reqHost) {
      throw new HttpError(403, 'FORBIDDEN', '跨站请求不允许确认站点授权')
    }
  }
  if (!getBearerToken(req)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'bearer token required')
  }
  const user = await authenticateSitesWriteUser(req, deps)
  const userId = parseUserIdStrict(user.id)
  const body = await readJsonObj(req)
  const slug = typeof body.slug === 'string' ? body.slug : ''
  const redirectUri =
    typeof body.redirectUri === 'string'
      ? body.redirectUri
      : typeof body.redirect_uri === 'string'
        ? body.redirect_uri
        : ''
  const state = typeof body.state === 'string' ? body.state : ''
  const codeChallenge =
    typeof body.codeChallenge === 'string'
      ? body.codeChallenge
      : typeof body.code_challenge === 'string'
        ? body.code_challenge
        : undefined
  const codeChallengeMethod =
    typeof body.codeChallengeMethod === 'string'
      ? body.codeChallengeMethod
      : typeof body.code_challenge_method === 'string'
        ? body.code_challenge_method
        : undefined
  const issued = await deps.sites!.authorizeSso({
    userId,
    slug,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    scope: body.scope,
    aiConsentConfirmed: body.aiConsentConfirmed === true,
  })
  sendJson(res, 200, issued)
}

async function handleOauthAuthorize(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SitesPublicRouteDeps,
): Promise<void> {
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'POST') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
      extraHeaders: { Allow: 'GET, POST' },
    })
  }
  if (!deps.sites) {
    throw new HttpError(503, 'SITES_DISABLED', '持久化站点托管功能尚未开启')
  }
  if (method === 'POST') {
    await handleOauthAuthorizePost(req, res, deps)
    return
  }
  const slug = url.searchParams.get('slug') ?? ''
  const redirectUri = url.searchParams.get('redirect_uri') ?? ''
  const state = url.searchParams.get('state') ?? ''
  const codeChallenge = url.searchParams.get('code_challenge') ?? undefined
  const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? undefined
  const scope = url.searchParams.get('scope') ?? undefined
  const prevalidated = await deps.sites.prevalidateSsoAuthorize({
    slug, redirectUri, state, codeChallenge, codeChallengeMethod, scope,
  })
  const accept = typeof req.headers.accept === 'string' ? req.headers.accept : ''
  const continuationPayload: SsoContinuationPayload = {
    slug: prevalidated.site.slug,
    redirectUri: prevalidated.targetUrl.toString(),
    state: prevalidated.state,
    codeChallenge: prevalidated.codeChallenge,
    scope: prevalidated.scopes.join(' '),
    requiresAiConsent: prevalidated.requiresAiConsent,
    siteTitle: prevalidated.site.title,
    redirectOrigin: prevalidated.targetUrl.origin,
    returnTo: `${url.pathname}${url.search}`,
  }
  if (prevalidated.requiresAiConsent) {
    if (accept.includes('text/html')) {
      sendSsoContinuationPage(res, continuationPayload)
      return
    }
    throw new HttpError(
      403,
      'CONSENT_REQUIRED',
      '该站点申请使用您的从简额度调用 AI 模型，需在主站明确点击确认授权',
    )
  }
  let user: { id: string }
  try {
    user = await authenticateSitesWriteUser(req, deps)
  } catch (err) {
    if (err instanceof HttpError && err.status === 401 && accept.includes('text/html')) {
      sendSsoContinuationPage(res, continuationPayload)
      return
    }
    throw err
  }
  const userId = parseUserIdStrict(user.id)
  const issued = await deps.sites.authorizeSso({
    userId,
    slug: prevalidated.site.slug,
    redirectUri: prevalidated.targetUrl.toString(),
    state: prevalidated.state,
    codeChallenge: prevalidated.codeChallenge,
    codeChallengeMethod: 'S256',
    scope: prevalidated.scopes,
  })
  res.statusCode = 302
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Location', issued.redirectUrl)
  res.end()
}

async function handleOauthToken(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SitesPublicRouteDeps,
): Promise<void> {
  const method = req.method ?? 'GET'
  if (!deps.sites) {
    throw new HttpError(503, 'SITES_DISABLED', '持久化站点托管功能尚未开启')
  }
  const origin = requestOriginOf(req)
  const originOpts = { allowLoopbackRedirect: deps.sites.allowLoopbackRedirect }
  if (method === 'OPTIONS') {
    const slugHint = url.searchParams.get('slug')
    if (slugHint) {
      const { allowedOrigin } = await deps.sites.assertValidSiteOriginForSlug(slugHint, origin)
      setCorsHeaders(res, allowedOrigin, 'POST, OPTIONS')
    } else if (origin && isPlatformSiteOriginFormat(origin, deps.sites.baseDomain, originOpts)) {
      setCorsHeaders(res, new URL(origin).origin, 'POST, OPTIONS')
    } else if (origin) {
      throw new HttpError(403, 'FORBIDDEN', 'Origin 不被允许进行站点 SSO 令牌交换')
    }
    res.statusCode = 204
    res.end()
    return
  }
  if (method !== 'POST') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
      extraHeaders: { Allow: 'POST, OPTIONS' },
    })
  }
  const body = await readJsonObj(req)
  if (typeof body.code !== 'string') {
    throw new HttpError(400, 'INVALID_INPUT', 'code must be a string')
  }
  const codeVerifier =
    typeof body.codeVerifier === 'string'
      ? body.codeVerifier
      : typeof body.code_verifier === 'string'
        ? body.code_verifier
        : undefined
  const exchanged = await deps.sites.exchangeSsoCode({ code: body.code, origin, codeVerifier })
  if (origin) {
    setCorsHeaders(res, exchanged.allowedOrigin, 'POST, OPTIONS')
  }
  sendJson(res, 200, {
    token: exchanged.token,
    expiresAt: exchanged.expiresAt,
    user: exchanged.user,
    scopes: exchanged.scopes,
  })
}

async function handleReferralTrack(
  req: IncomingMessage,
  res: ServerResponse,
  deps: SitesPublicRouteDeps,
): Promise<void> {
  const method = req.method ?? 'GET'
  if (!deps.sites) {
    throw new HttpError(503, 'SITES_DISABLED', '持久化站点托管功能尚未开启')
  }
  const origin = requestOriginOf(req)
  const originOpts = { allowLoopbackRedirect: deps.sites.allowLoopbackRedirect }
  if (method === 'OPTIONS') {
    if (origin && isPlatformSiteOriginFormat(origin, deps.sites.baseDomain, originOpts)) {
      setCorsHeaders(res, new URL(origin).origin, 'POST, OPTIONS')
    }
    res.statusCode = 204
    res.end()
    return
  }
  if (method !== 'POST') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
      extraHeaders: { Allow: 'POST, OPTIONS' },
    })
  }
  const body = await readJsonObj(req)
  const slug = typeof body.slug === 'string' ? body.slug : ''
  const eventType = parseReferralEventType(body.eventType)
  let referredUserId: number | null = null
  if (eventType === 'signup' || eventType === 'active') {
    const authed = await authenticateSitesWriteUser(req, deps)
    referredUserId = parseUserIdStrict(authed.id)
  }
  const out = await deps.sites.trackReferral({
    slug,
    slot: typeof body.slot === 'string' ? body.slot : undefined,
    eventType,
    visitorKey: typeof body.visitorKey === 'string' ? body.visitorKey : null,
    referredUserId,
  })
  if (origin && isPlatformSiteOriginFormat(origin, deps.sites.baseDomain, originOpts)) {
    setCorsHeaders(res, new URL(origin).origin, 'POST, OPTIONS')
  }
  sendJson(res, 200, out)
}

async function writeVisitorAiSse(
  res: ServerResponse,
  status: number,
  allowedOrigin: string,
  stream: AsyncIterable<string | Uint8Array>,
): Promise<void> {
  setCorsHeaders(res, allowedOrigin, 'POST, OPTIONS')
  res.statusCode = status
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-store')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  try {
    for await (const chunk of stream) {
      if (res.writableEnded || res.destroyed) break
      if (!res.write(chunk) && !res.writableEnded && !res.destroyed) {
        await new Promise<void>((resolve) => {
          const onResume = () => {
            res.off('drain', onResume)
            res.off('close', onResume)
            res.off('error', onResume)
            resolve()
          }
          res.once('drain', onResume)
          res.once('close', onResume)
          res.once('error', onResume)
        })
      }
    }
  } finally {
    if (!res.writableEnded && !res.destroyed) {
      res.end()
    }
  }
}

async function handleVisitorAi(
  req: IncomingMessage,
  res: ServerResponse,
  slug: string,
  deps: SitesPublicRouteDeps,
): Promise<void> {
  const method = req.method ?? 'GET'
  if (!deps.sites) {
    throw new HttpError(503, 'SITES_DISABLED', '持久化站点托管功能尚未开启')
  }
  const origin = requestOriginOf(req)
  if (method === 'OPTIONS') {
    const { allowedOrigin } = await deps.sites.assertValidSiteOriginForSlug(slug, origin)
    setCorsHeaders(res, allowedOrigin, 'POST, OPTIONS')
    res.statusCode = 204
    res.end()
    return
  }
  if (method !== 'POST') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
      extraHeaders: { Allow: 'POST, OPTIONS' },
    })
  }
  const visitorToken = getBearerToken(req) || undefined
  const body = await readJsonObj(req)
  const ac = new AbortController()
  const onClose = () => ac.abort()
  res.once('close', onClose)
  try {
    const { result, allowedOrigin } = await deps.sites.invokeVisitorAi({
      slug,
      origin,
      visitorToken,
      body,
      verifyActiveUser: (uid) => verifyVisitorActiveAccount(uid, deps),
      signal: ac.signal,
    })
    if (result.kind === 'sse') {
      await writeVisitorAiSse(res, result.status ?? 200, allowedOrigin, result.stream)
      return
    }
    setCorsHeaders(res, allowedOrigin, 'POST, OPTIONS')
    sendJson(res, result.status ?? 200, result.body)
  } finally {
    res.off('close', onClose)
  }
}

export async function tryDispatchSitesPublicAndOauthRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SitesPublicRouteDeps,
): Promise<boolean> {
  const pathname = url.pathname
  try {
    if (pathname === '/api/sites/oauth/authorize') {
      await handleOauthAuthorize(req, res, url, deps)
      return true
    }
    if (pathname === '/api/sites/oauth/token') {
      await handleOauthToken(req, res, url, deps)
      return true
    }
    if (pathname === '/api/sites/referrals/track') {
      await handleReferralTrack(req, res, deps)
      return true
    }
    const visitorAiMatch = /^\/api\/sites\/([^/]+)\/visitor-ai$/.exec(pathname)
    if (visitorAiMatch) {
      await handleVisitorAi(req, res, decodeSeg(visitorAiMatch[1]!), deps)
      return true
    }
    return false
  } catch (err) {
    mapSitesError(err)
  }
}

async function handleCronBrowserRoute(
  req: IncomingMessage,
  res: ServerResponse,
  userId: number,
  slug: string,
  sites: SitesService,
): Promise<void> {
  const method = req.method ?? 'GET'
  if (method === 'GET') {
    sendJson(res, 200, { jobs: await sites.listCronJobs(userId, slug) })
    return
  }
  if (method === 'POST') {
    const body = await readJsonObj(req)
    const out = await sites.upsertCronJob(userId, slug, {
      ...(typeof body.id === 'string' ? { id: body.id } : {}),
      name: typeof body.name === 'string' ? body.name : '',
      cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : '',
      path: typeof body.path === 'string' ? body.path : '',
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    })
    sendJson(res, 200, out)
    return
  }
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
    extraHeaders: { Allow: 'GET, POST' },
  })
}

function assertMethod(method: string, allowed: string): void {
  if (method !== allowed) {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
      extraHeaders: { Allow: allowed },
    })
  }
}

async function handleSiteDbAndLogsBrowser(
  req: IncomingMessage,
  res: ServerResponse,
  userId: number,
  url: URL,
  sites: SitesService,
): Promise<boolean> {
  const method = req.method ?? 'GET'
  const logsMatch = /^\/api\/sites\/([^/]+)\/logs$/.exec(url.pathname)
  if (logsMatch) {
    assertMethod(method, 'GET')
    const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const level: SiteLogsLevelFilter = url.searchParams.get('level') === 'error' ? 'error' : 'all'
    const logs = await sites.getSiteLogs(userId, decodeSeg(logsMatch[1]!), {
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      level,
    })
    sendJson(res, 200, { logs })
    return true
  }
  const dbQueryMatch = /^\/api\/sites\/([^/]+)\/db\/query$/.exec(url.pathname)
  if (dbQueryMatch) {
    assertMethod(method, 'POST')
    const body = await readJsonObj(req)
    const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : undefined
    const result = await sites.queryDbReadOnly(userId, decodeSeg(dbQueryMatch[1]!), {
      sql: typeof body.sql === 'string' ? body.sql : '',
      ...(limit !== undefined ? { limit } : {}),
    })
    sendJson(res, 200, { result })
    return true
  }
  const dbBackupMatch = /^\/api\/sites\/([^/]+)\/db\/backup$/.exec(url.pathname)
  if (dbBackupMatch) {
    assertMethod(method, 'GET')
    const { buffer, filename } = await sites.downloadDbBackup(userId, decodeSeg(dbBackupMatch[1]!))
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/x-sqlite3')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Length', String(buffer.length))
    res.end(buffer)
    return true
  }
  return false
}

async function handleSiteCronAndAttrBrowser(
  req: IncomingMessage,
  res: ServerResponse,
  userId: number,
  url: URL,
  sites: SitesService,
): Promise<boolean> {
  const method = req.method ?? 'GET'
  const cronRunMatch = /^\/api\/sites\/([^/]+)\/cron\/([^/]+)\/run$/.exec(url.pathname)
  if (cronRunMatch) {
    assertMethod(method, 'POST')
    sendJson(res, 200, await sites.runCronJobNow(userId, decodeSeg(cronRunMatch[1]!), decodeSeg(cronRunMatch[2]!)))
    return true
  }
  const cronDelMatch = /^\/api\/sites\/([^/]+)\/cron\/([^/]+)$/.exec(url.pathname)
  if (cronDelMatch) {
    assertMethod(method, 'DELETE')
    sendJson(res, 200, await sites.deleteCronJob(userId, decodeSeg(cronDelMatch[1]!), decodeSeg(cronDelMatch[2]!)))
    return true
  }
  const cronMatch = /^\/api\/sites\/([^/]+)\/cron$/.exec(url.pathname)
  if (cronMatch) {
    await handleCronBrowserRoute(req, res, userId, decodeSeg(cronMatch[1]!), sites)
    return true
  }
  const attrMatch = /^\/api\/sites\/([^/]+)\/attribution$/.exec(url.pathname)
  if (attrMatch) {
    assertMethod(method, 'GET')
    const daysRaw = Number.parseInt(url.searchParams.get('days') ?? '30', 10)
    const attribution = await sites.getAttribution(
      userId,
      decodeSeg(attrMatch[1]!),
      Number.isFinite(daysRaw) ? daysRaw : 30,
    )
    sendJson(res, 200, { attribution })
    return true
  }
  return false
}

export async function tryDispatchSitesOverhaulBrowserRoute(
  req: IncomingMessage,
  res: ServerResponse,
  userId: number,
  url: URL,
  sites: SitesService,
): Promise<boolean> {
  if (await handleSiteDbAndLogsBrowser(req, res, userId, url, sites)) return true
  return handleSiteCronAndAttrBrowser(req, res, userId, url, sites)
}

function readOptString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  if (val === undefined) return undefined
  if (typeof val !== 'string') throw new HttpError(400, 'INVALID_INPUT', `${key} must be a string`)
  return val
}

function readOptBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key]
  if (val === undefined) return undefined
  if (typeof val !== 'boolean') throw new HttpError(400, 'INVALID_INPUT', `${key} must be boolean`)
  return val
}

function readOptNullableString(obj: Record<string, unknown>, key: string): string | null | undefined {
  const val = obj[key]
  if (val === undefined || val === null) return val
  if (typeof val !== 'string') {
    throw new HttpError(400, 'INVALID_INPUT', `${key} must be string or null`)
  }
  return val
}

export function parseSitesBrowserPatchBody(patch: Record<string, unknown>): UpdateSiteInput {
  const out: UpdateSiteInput = {}
  const title = readOptString(patch, 'title')
  if (title !== undefined) out.title = title
  const visibility = readOptString(patch, 'visibility')
  if (visibility !== undefined) out.visibility = visibility as 'public' | 'password' | 'disabled'
  const password = readOptString(patch, 'password')
  if (password !== undefined) out.password = password
  const spaMode = readOptBool(patch, 'spaMode')
  if (spaMode !== undefined) out.spaMode = spaMode
  const allowIndexing = readOptBool(patch, 'allowIndexing')
  if (allowIndexing !== undefined) out.allowIndexing = allowIndexing
  const sourceDir = readOptNullableString(patch, 'sourceDir')
  if (sourceDir !== undefined) out.sourceDir = sourceDir
  const customDomain = readOptNullableString(patch, 'customDomain')
  if (customDomain !== undefined) out.customDomain = customDomain
  return out
}
