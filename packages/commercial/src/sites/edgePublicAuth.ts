import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  readBodyLimited,
  sendSiteHtml,
  setPublicSiteSecurityHeaders,
} from './edgeHealthAndDbBackup.js'
import type { ResolvedSiteFiles, StoredSiteMeta } from './edgeServerHandlers.js'
import {
  parseCookies,
  renderStatusHtml,
  renderUnlockHtml,
  sanitizeRedirectTarget,
  sitePreviewBridgeScript,
} from './edgeSharedTypes.js'
import {
  SITE_AUTH_COOKIE_NAME,
  SITE_PREVIEW_COOKIE_NAME,
  SITE_PREVIEW_TTL_SEC,
  type SitePreviewTokenPayload,
  signSitePreviewToken,
  verifySitePreviewToken,
} from './types.js'

export interface UnlockFailureRec {
  count: number
  inflight: number
  resetAt: number
}

export interface PublicPreviewDeps {
  secret: string
  resolveSiteFiles(slug: string, allowUnpublished?: boolean): Promise<ResolvedSiteFiles | null>
  resolvePreviewSession(
    req: IncomingMessage,
    slug: string,
    meta: StoredSiteMeta,
  ): SitePreviewTokenPayload | null
  consumePreviewBootNonce(nonce: string, expSec: number): boolean
}

export async function tryHandlePreviewRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  slug: string,
  method: string,
  isHttps: boolean,
  deps: PublicPreviewDeps,
): Promise<boolean> {
  if (method === 'GET' && url.pathname === '/__oc_site_preview_bootstrap') {
    const rawCode = url.searchParams.get('code') ?? undefined
    const previewFiles = await deps.resolveSiteFiles(slug, true)
    const payload = previewFiles
      ? verifySitePreviewToken({
          secret: deps.secret,
          token: rawCode,
          expectedSlug: slug,
          expectedKind: 'boot',
        })
      : null
    const minAcl = previewFiles?.meta.previewAclVersion ?? 1
    if (
      !previewFiles ||
      !payload ||
      !payload.nonce ||
      (previewFiles.meta.siteId && payload.siteId !== previewFiles.meta.siteId) ||
      payload.aclVersion < minAcl ||
      !deps.consumePreviewBootNonce(payload.nonce, payload.expSec)
    ) {
      sendSiteHtml(
        res,
        401,
        renderStatusHtml('预览授权无效', '预览令牌已失效或已使用，请回到站点页面重新打开实时编辑。'),
        true,
        true,
      )
      return true
    }
    const sessExpSec = Math.floor(Date.now() / 1000) + SITE_PREVIEW_TTL_SEC
    const sessionCookieToken = signSitePreviewToken({
      secret: deps.secret,
      kind: 'sess',
      siteId: payload.siteId,
      slug,
      parentOrigin: payload.parentOrigin,
      aclVersion: payload.aclVersion,
      expSec: sessExpSec,
    })
    const cookieParts = [
      `${SITE_PREVIEW_COOKIE_NAME}=${sessionCookieToken}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${SITE_PREVIEW_TTL_SEC}`,
      ...(isHttps ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
    ]
    res.statusCode = 302
    res.setHeader('Set-Cookie', cookieParts.join('; '))
    res.setHeader('Location', sanitizeRedirectTarget(url.searchParams.get('path')))
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', `frame-ancestors ${payload.parentOrigin}`)
    res.end()
    return true
  }

  if (method === 'GET' && url.pathname === '/__oc_site_preview_bridge.js') {
    const previewFiles = await deps.resolveSiteFiles(slug, true)
    const session = previewFiles ? deps.resolvePreviewSession(req, slug, previewFiles.meta) : null
    if (!session) {
      res.statusCode = 404
      res.setHeader('Cache-Control', 'no-store')
      res.end('not found')
      return true
    }
    const script = Buffer.from(sitePreviewBridgeScript(session.parentOrigin), 'utf8')
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', `frame-ancestors ${session.parentOrigin}`)
    res.setHeader('Content-Length', String(script.length))
    res.end(script)
    return true
  }

  return false
}

export interface PasswordGateDeps {
  slug: string
  meta: StoredSiteMeta
  method: string
  isHttps: boolean
  isApiRequest: boolean
  visitorIp: string
  cookieTtlSec: number
  unlockWindowMs: number
  unlockMaxFails: number
  maxUnlockFailCache: number
  maxUnlockBodyBytes: number
  unlockFailures: Map<string, UnlockFailureRec>
  verifyPassword(password: string, salt: string, expectedHash: string): Promise<boolean>
  signSiteCookie(slug: string, passwordHash: string, expSec: number): string
  verifySiteCookie(slug: string, passwordHash: string, rawVal: string | undefined): boolean
}

export async function enforcePasswordGate(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: PasswordGateDeps,
): Promise<boolean> {
  const {
    slug,
    meta,
    method,
    isHttps,
    isApiRequest,
    visitorIp,
    cookieTtlSec,
    unlockWindowMs,
    unlockMaxFails,
    maxUnlockFailCache,
    maxUnlockBodyBytes,
    unlockFailures,
  } = deps

  if (method === 'POST' && url.pathname === '/__oc_site_unlock') {
    const limitKey = `${visitorIp}:${slug}`
    const nowMs = Date.now()
    let rec = unlockFailures.get(limitKey)
    if (!rec || rec.resetAt <= nowMs) {
      rec = { count: 0, inflight: 0, resetAt: nowMs + unlockWindowMs }
      if (unlockFailures.size >= maxUnlockFailCache) {
        for (const [k, v] of unlockFailures) {
          if (
            (v.resetAt <= nowMs && v.inflight <= 0) ||
            (v.inflight <= 0 && unlockFailures.size >= maxUnlockFailCache)
          ) {
            unlockFailures.delete(k)
          }
          if (unlockFailures.size < maxUnlockFailCache * 0.8) break
        }
      }
      unlockFailures.set(limitKey, rec)
    }
    if (rec.count >= unlockMaxFails) {
      sendSiteHtml(
        res,
        429,
        renderUnlockHtml({ title: meta.title, redirectPath: '/', errorMsg: '尝试次数过多，请 5 分钟后再试' }),
        true,
        true,
      )
      return true
    }

    rec.inflight += 1
    let rateLimited = false
    let redirectPath = '/'
    try {
      const form = new URLSearchParams((await readBodyLimited(req, maxUnlockBodyBytes)).toString('utf8'))
      const password = form.get('password') ?? ''
      redirectPath = sanitizeRedirectTarget(form.get('redirect'))
      const curBeforeVerify = unlockFailures.get(limitKey)
      if (curBeforeVerify && curBeforeVerify.resetAt > Date.now() && curBeforeVerify.count >= unlockMaxFails) {
        rateLimited = true
      } else if (
        meta.passwordSalt &&
        meta.passwordHash &&
        (await deps.verifyPassword(password, meta.passwordSalt, meta.passwordHash))
      ) {
        unlockFailures.delete(limitKey)
        const expSec = Math.floor(Date.now() / 1000) + cookieTtlSec
        const cookieParts = [
          `${SITE_AUTH_COOKIE_NAME}=${deps.signSiteCookie(slug, meta.passwordHash, expSec)}`,
          'Path=/',
          'HttpOnly',
          'SameSite=Lax',
          `Max-Age=${cookieTtlSec}`,
          ...(isHttps ? ['Secure'] : []),
        ]
        res.statusCode = 303
        res.setHeader('Set-Cookie', cookieParts.join('; '))
        res.setHeader('Location', redirectPath)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Vary', 'Cookie')
        res.setHeader('X-Robots-Tag', 'noindex, nofollow')
        res.end()
        return true
      } else {
        let cur = unlockFailures.get(limitKey)
        const nowAfter = Date.now()
        if (!cur || cur.resetAt <= nowAfter) {
          rec.count = 0
          rec.resetAt = nowAfter + unlockWindowMs
          cur = rec
          unlockFailures.set(limitKey, cur)
        }
        if (cur.count >= unlockMaxFails) {
          rateLimited = true
        } else {
          cur.count += 1
        }
      }
    } finally {
      rec.inflight = Math.max(0, rec.inflight - 1)
    }
    if (rateLimited) {
      sendSiteHtml(
        res,
        429,
        renderUnlockHtml({ title: meta.title, redirectPath: '/', errorMsg: '尝试次数过多，请 5 分钟后再试' }),
        true,
        true,
      )
      return true
    }
    sendSiteHtml(
      res,
      401,
      renderUnlockHtml({ title: meta.title, redirectPath, errorMsg: '口令不正确，请重试' }),
      true,
      true,
    )
    return true
  }

  const authed =
    meta.passwordHash !== null &&
    deps.verifySiteCookie(slug, meta.passwordHash, parseCookies(req.headers.cookie)[SITE_AUTH_COOKIE_NAME])
  if (!authed) {
    if (isApiRequest) {
      res.statusCode = 401
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Vary', 'Cookie')
      setPublicSiteSecurityHeaders(res, true)
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '该站点受口令保护' } }))
      return true
    }
    sendSiteHtml(
      res,
      401,
      renderUnlockHtml({
        title: meta.title,
        redirectPath: sanitizeRedirectTarget(url.pathname + url.search),
      }),
      true,
      true,
    )
    return true
  }

  return false
}
