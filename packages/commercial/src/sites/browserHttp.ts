import { configuredPublicOrigin } from '../configRegistry/publicOrigins.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { admitRequest } from '../middleware/requestAdmission.js'
import type { RequestContext } from '../http/handlers.js'
import {
  authenticateSitesWriteUser,
  parseSitesBrowserPatchBody,
  tryDispatchSitesOverhaulBrowserRoute,
  tryDispatchSitesPublicAndOauthRoute,
} from '../middleware/sitesPublicAndOauthRoutes.js'
import { enforceRequestContract } from '../middleware/contractValidator.js'
import { HttpError, readJsonBody, sendJson } from '../http/util.js'
import { readBodyLimited } from './edgeHealthAndDbBackup.js'
import {
  SITE_DB_MAX_BACKUP_BYTES,
  SITE_DB_MAX_CONCURRENT_RESTORES,
  SQLITE_HEADER_MAGIC,
} from './edgeSharedTypes.js'
import type { SitesService } from './service.js'
import { DEFAULT_SITE_MAX_TOTAL_BYTES, SitesError } from './types.js'

let activeBrowserDbRestores = 0

export interface SitesBrowserDeps {
  jwtSecret: string | Uint8Array
  sites?: SitesService
  verifyEmailUrlBase?: string
  v3Supervisor?: { pool?: Pool }
  verifyActiveAccount?: (userId: string) => Promise<boolean>
  skipDbActiveCheck?: boolean
}

function parseOptionalNullableFiniteNumber(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, 'INVALID_INPUT', `${field} must be a finite number or null`)
  }
  return value
}

function resolveBrowserParentOrigin(req: IncomingMessage, deps: SitesBrowserDeps): string {
  const configured = (deps.verifyEmailUrlBase ?? configuredPublicOrigin()).trim()
  if (configured) {
    try {
      return new URL(configured).origin
    } catch {
      /* fall through to host */
    }
  }
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
  const protoHeader =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]?.trim().toLowerCase()
      : ''
  const proto = protoHeader === 'https' ? 'https' : 'http'
  if (host) {
    try {
      return new URL(`${proto}://${host}`).origin
    } catch {
      /* ignore */
    }
  }
  throw new HttpError(400, 'INVALID_INPUT', '无法确定预览父页面来源')
}

function parsePositiveTargetUserId(raw: string): number {
  if (!/^[1-9]\d{0,18}$/.test(raw)) {
    throw new HttpError(400, 'INVALID_INPUT', 'invalid target user id')
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'invalid target user id')
  }
  return n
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

function mapSitesErrorToHttp(err: unknown): never {
  if (err instanceof SitesError) {
    throw new HttpError(err.status, err.code, err.message, {
      ...(err.retryable ? { retrySafe: 'safe' } : {}),
    })
  }
  throw err
}

function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new SitesError('INVALID_SLUG', 'invalid path segment encoding', 400)
  }
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false
  const normalizedTarget = etag.replace(/^W\//i, '').trim()
  for (const part of header.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    if (token.replace(/^W\//i, '').trim() === normalizedTarget) return true
  }
  return false
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readJsonBody(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', 'request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

export async function dispatchSitesBrowserRoute(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: SitesBrowserDeps,
): Promise<void> {
  const method = req.method ?? 'GET'
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'x.invalid'}`)
  const pathname = url.pathname

  if (await tryDispatchSitesPublicAndOauthRoute(req, res, url, deps)) {
    return
  }

  const isWriteMethod = method !== 'GET' && method !== 'HEAD'
  const user = isWriteMethod
    ? await authenticateSitesWriteUser(req, deps)
    : await admitRequest('signed-in', req, deps)
  const userId = parsePositiveUserId(user.id)

  if (!deps.sites) {
    if (method === 'GET' && pathname === '/api/sites') {
      sendJson(res, 200, {
        enabled: false,
        baseDomain: 'congjianai.com',
        maxPerUser: 20,
        maxSiteBytes: DEFAULT_SITE_MAX_TOTAL_BYTES,
        sites: [],
      })
      return
    }
    throw new HttpError(503, 'SITES_DISABLED', '持久化站点托管功能尚未开启')
  }

  try {
    if (method === 'GET' && pathname === '/api/sites') {
      sendJson(res, 200, await deps.sites.listSummary(userId))
      return
    }

    const inviteAcceptMatch = /^\/api\/site-invites\/([^/]+)\/accept$/.exec(pathname)
    if (inviteAcceptMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const token = decodePathSegment(inviteAcceptMatch[1]!)
      sendJson(res, 200, await deps.sites.acceptInvite(userId, token))
      return
    }

    const invitePreviewMatch = /^\/api\/site-invites\/([^/]+)$/.exec(pathname)
    if (invitePreviewMatch) {
      if (method !== 'GET') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'GET' },
        })
      }
      const token = decodePathSegment(invitePreviewMatch[1]!)
      sendJson(res, 200, { invite: await deps.sites.previewInvite(userId, token) })
      return
    }

    const previewSessionMatch = /^\/api\/sites\/([^/]+)\/preview-session$/.exec(pathname)
    if (previewSessionMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(previewSessionMatch[1]!)
      const parentOrigin = resolveBrowserParentOrigin(req, deps)
      const preview = await deps.sites.createPreviewSession(userId, slug, parentOrigin)
      sendJson(res, 200, { preview })
      return
    }

    const thumbnailRefreshMatch = /^\/api\/sites\/([^/]+)\/thumbnail\/refresh$/.exec(pathname)
    if (thumbnailRefreshMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(thumbnailRefreshMatch[1]!)
      const refreshed = await deps.sites.refreshSiteThumbnail(userId, slug)
      sendJson(res, 200, refreshed)
      return
    }

    const thumbnailMatch = /^\/api\/sites\/([^/]+)\/thumbnail$/.exec(pathname)
    if (thumbnailMatch) {
      if (method !== 'GET') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'GET' },
        })
      }
      const slug = decodePathSegment(thumbnailMatch[1]!)
      const result = await deps.sites.getSiteThumbnail(userId, slug)
      if (result.status === 'ready') {
        const ifNoneMatch =
          typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined
        res.setHeader('ETag', result.etag)
        res.setHeader('Cache-Control', result.revalidating ? 'no-store' : 'private, max-age=300')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('X-Thumbnail-Status', 'ready')
        if (result.revalidating) {
          res.setHeader('X-Thumbnail-Revalidating', '1')
        }
        if (!result.revalidating && matchesIfNoneMatch(ifNoneMatch, result.etag)) {
          res.statusCode = 304
          res.end()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', result.contentType)
        res.setHeader('Content-Length', String(result.buffer.length))
        res.end(result.buffer)
        return
      }
      if (result.status === 'pending') {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Thumbnail-Status', 'pending')
        sendJson(res, 202, { status: 'pending', revision: result.revision })
        return
      }
      throw new HttpError(404, 'THUMBNAIL_NOT_FOUND', '站点暂无可用封面')
    }

    const sharingMatch = /^\/api\/sites\/([^/]+)\/sharing$/.exec(pathname)
    if (sharingMatch) {
      if (method !== 'GET') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'GET' },
        })
      }
      const slug = decodePathSegment(sharingMatch[1]!)
      sendJson(res, 200, await deps.sites.getSharingState(userId, slug))
      return
    }

    const collabListMatch = /^\/api\/sites\/([^/]+)\/collaborators$/.exec(pathname)
    if (collabListMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(collabListMatch[1]!)
      const body = await readJsonObject(req)
      if (typeof body.email !== 'string') {
        throw new HttpError(400, 'INVALID_INPUT', 'email must be a string')
      }
      sendJson(
        res,
        200,
        await deps.sites.addCollaboratorByEmail(userId, slug, {
          email: body.email,
          role: body.role as 'editor' | 'viewer' | undefined,
        }),
      )
      return
    }

    const collabItemMatch = /^\/api\/sites\/([^/]+)\/collaborators\/([^/]+)$/.exec(pathname)
    if (collabItemMatch) {
      const slug = decodePathSegment(collabItemMatch[1]!)
      const targetUid = parsePositiveTargetUserId(decodePathSegment(collabItemMatch[2]!))
      if (method === 'PATCH') {
        const body = await readJsonObject(req)
        sendJson(
          res,
          200,
          await deps.sites.updateCollaboratorRole(
            userId,
            slug,
            targetUid,
            body.role as 'editor' | 'viewer',
          ),
        )
        return
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await deps.sites.removeCollaborator(userId, slug, targetUid))
        return
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
        extraHeaders: { Allow: 'PATCH, DELETE' },
      })
    }

    const leaveMatch = /^\/api\/sites\/([^/]+)\/leave$/.exec(pathname)
    if (leaveMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(leaveMatch[1]!)
      sendJson(res, 200, await deps.sites.leaveSite(userId, slug))
      return
    }

    const siteInvitesMatch = /^\/api\/sites\/([^/]+)\/invites$/.exec(pathname)
    if (siteInvitesMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(siteInvitesMatch[1]!)
      const body = await readJsonObject(req)
      if (body.role !== undefined && typeof body.role !== 'string') {
        throw new HttpError(400, 'INVALID_INPUT', 'role must be a string')
      }
      const expiresInHours = parseOptionalNullableFiniteNumber(body.expiresInHours, 'expiresInHours')
      const maxUses = parseOptionalNullableFiniteNumber(body.maxUses, 'maxUses')
      sendJson(
        res,
        200,
        await deps.sites.createInvite(userId, slug, {
          role: body.role as 'editor' | 'viewer' | undefined,
          expiresInHours,
          maxUses,
        }),
      )
      return
    }

    const siteInviteDelMatch = /^\/api\/sites\/([^/]+)\/invites\/([^/]+)$/.exec(pathname)
    if (siteInviteDelMatch) {
      if (method !== 'DELETE') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'DELETE' },
        })
      }
      const slug = decodePathSegment(siteInviteDelMatch[1]!)
      const inviteId = decodePathSegment(siteInviteDelMatch[2]!)
      sendJson(res, 200, await deps.sites.revokeInvite(userId, slug, inviteId))
      return
    }

    const renameMatch = /^\/api\/sites\/([^/]+)\/rename$/.exec(pathname)
    if (renameMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(renameMatch[1]!)
      const body = await readJsonObject(req)
      const site = await deps.sites.renameSite(
        userId,
        slug,
        typeof body.newSlug === 'string' ? body.newSlug : '',
      )
      sendJson(res, 200, { site })
      return
    }

    const verifyDomainMatch = /^\/api\/sites\/([^/]+)\/verify-domain$/.exec(pathname)
    if (verifyDomainMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(verifyDomainMatch[1]!)
      const site = await deps.sites.verifyCustomDomain(userId, slug)
      sendJson(res, 200, { site })
      return
    }

    const envSetMatch = /^\/api\/sites\/([^/]+)\/env$/.exec(pathname)
    if (envSetMatch) {
      if (method !== 'PUT') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'PUT' },
        })
      }
      const slug = decodePathSegment(envSetMatch[1]!)
      const body = await readJsonObject(req)
      if (typeof body.key !== 'string' || typeof body.value !== 'string') {
        throw new HttpError(400, 'INVALID_INPUT', 'key and value must be strings')
      }
      const result = await deps.sites.setEnvVar(userId, slug, {
        key: body.key,
        value: body.value,
        isSecret: body.isSecret === true,
      })
      sendJson(res, 200, result)
      return
    }

    const envDelMatch = /^\/api\/sites\/([^/]+)\/env\/([^/]+)$/.exec(pathname)
    if (envDelMatch) {
      if (method !== 'DELETE') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'DELETE' },
        })
      }
      const slug = decodePathSegment(envDelMatch[1]!)
      const envKey = decodePathSegment(envDelMatch[2]!)
      const envVars = await deps.sites.deleteEnvVar(userId, slug, envKey)
      sendJson(res, 200, { ok: true, envVars })
      return
    }

    const analyticsMatch = /^\/api\/sites\/([^/]+)\/analytics$/.exec(pathname)
    if (analyticsMatch) {
      if (method !== 'GET') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'GET' },
        })
      }
      const slug = decodePathSegment(analyticsMatch[1]!)
      const daysRaw = Number.parseInt(url.searchParams.get('days') ?? '30', 10)
      const analytics = await deps.sites.getAnalytics(
        userId,
        slug,
        Number.isFinite(daysRaw) ? daysRaw : 30,
      )
      sendJson(res, 200, { analytics })
      return
    }

    const deploymentsRollbackMatch = /^\/api\/sites\/([^/]+)\/deployments\/rollback$/.exec(pathname)
    if (deploymentsRollbackMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(deploymentsRollbackMatch[1]!)
      const body = await readJsonObject(req)
      const revision = typeof body.revision === 'number' ? body.revision : Number.NaN
      if (!Number.isSafeInteger(revision) || revision <= 0) {
        throw new HttpError(400, 'INVALID_INPUT', 'revision must be a positive integer')
      }
      const expectedRevision =
        body.expectedRevision === undefined
          ? undefined
          : typeof body.expectedRevision === 'number' &&
              Number.isSafeInteger(body.expectedRevision) &&
              body.expectedRevision > 0
            ? body.expectedRevision
            : (() => {
                throw new HttpError(400, 'INVALID_INPUT', 'expectedRevision must be a positive integer')
              })()
      sendJson(
        res,
        200,
        await deps.sites.rollbackDeployment(userId, slug, {
          targetRevision: revision,
          expectedRevision,
        }),
      )
      return
    }

    const deploymentsMatch = /^\/api\/sites\/([^/]+)\/deployments$/.exec(pathname)
    if (deploymentsMatch) {
      if (method !== 'GET') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'GET' },
        })
      }
      const slug = decodePathSegment(deploymentsMatch[1]!)
      sendJson(res, 200, await deps.sites.listDeployments(userId, slug))
      return
    }

    const dbMatch = /^\/api\/sites\/([^/]+)\/db$/.exec(pathname)
    if (dbMatch) {
      if (method !== 'GET') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'GET' },
        })
      }
      const slug = decodePathSegment(dbMatch[1]!)
      const table = url.searchParams.get('table') ?? undefined
      const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
      const db = await deps.sites.inspectDb(userId, slug, {
        table,
        limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      })
      sendJson(res, 200, { db })
      return
    }

    const dbRestoreMatch = /^\/api\/sites\/([^/]+)\/db\/restore$/.exec(pathname)
    if (dbRestoreMatch) {
      if (method !== 'POST') {
        throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
          extraHeaders: { Allow: 'POST' },
        })
      }
      const slug = decodePathSegment(dbRestoreMatch[1]!)
      const clRaw = req.headers['content-length']
      const clNum = typeof clRaw === 'string' && /^\d+$/.test(clRaw.trim()) ? Number(clRaw.trim()) : NaN
      if (Number.isFinite(clNum) && clNum > SITE_DB_MAX_BACKUP_BYTES) {
        throw new HttpError(413, 'INVALID_BUNDLE', `payload exceeds ${SITE_DB_MAX_BACKUP_BYTES} bytes`)
      }
      // Authorize site membership & edit permission BEFORE buffering the upload body.
      await deps.sites.assertCanRestoreDbBackup(userId, slug)
      if (activeBrowserDbRestores >= SITE_DB_MAX_CONCURRENT_RESTORES) {
        throw new HttpError(429, 'SLUG_BUSY', '当前数据库恢复任务较多，请稍后重试')
      }
      activeBrowserDbRestores += 1
      try {
        const rawBuf = await readBodyLimited(req, SITE_DB_MAX_BACKUP_BYTES, {
          headBytes: SQLITE_HEADER_MAGIC.length,
          validateHead: (head) => {
            if (!SQLITE_HEADER_MAGIC.equals(head)) {
              throw new SitesError(
                'INVALID_INPUT',
                '文件头魔数校验失败：仅支持标准 SQLite 3 (.sqlite / .db) 数据库备份文件',
                400,
              )
            }
          },
        })
        sendJson(res, 200, await deps.sites.restoreDbBackup(userId, slug, rawBuf))
      } finally {
        activeBrowserDbRestores = Math.max(0, activeBrowserDbRestores - 1)
      }
      return
    }

    if (await tryDispatchSitesOverhaulBrowserRoute(req, res, userId, url, deps.sites)) {
      return
    }

    const match = /^\/api\/sites\/([^/]+)$/.exec(pathname)
    if (!match) {
      throw new HttpError(404, 'NOT_FOUND', 'site route not found')
    }
    const slug = decodePathSegment(match[1]!)

    if (method === 'GET') {
      const site = await deps.sites.getSite(userId, slug)
      const envVars = site.accessRole === 'owner' ? await deps.sites.listEnvVars(userId, slug) : []
      sendJson(res, 200, { site, envVars })
      return
    }
    if (method === 'PATCH') {
      const patchBody = await readJsonObject(req)
      // OCV5-1151: boundary contract check (observe-only unless OC_CONTRACT_STRICT_REQ=1).
      enforceRequestContract('PATCH /api/sites/:slug', patchBody)
      const patch = parseSitesBrowserPatchBody(patchBody)
      const site = await deps.sites.updateSite(userId, slug, patch)
      sendJson(res, 200, { site })
      return
    }
    if (method === 'DELETE') {
      sendJson(res, 200, await deps.sites.deleteSite(userId, slug))
      return
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`, {
      extraHeaders: { Allow: 'GET, PATCH, DELETE' },
    })
  } catch (err) {
    if (err instanceof HttpError) throw err
    mapSitesErrorToHttp(err)
  }
}
