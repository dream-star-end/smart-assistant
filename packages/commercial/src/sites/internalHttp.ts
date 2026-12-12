import type { IncomingMessage, ServerResponse } from 'node:http'
import { isRecord, readBoundedJson } from '@openclaude/kernel'
import { SITES_AGENT_INTERNAL_PREFIX } from '@openclaude/protocol'
import {
  ContainerIdentityError,
  type ContainerIdentityRepo,
  verifyContainerIdentity,
} from '../auth/containerIdentity.js'
import {
  HttpError,
  REQUEST_ID_HEADER,
  ensureRequestId,
  sendError,
  sendJson,
  setSecurityHeaders,
} from '../http/util.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import type { SiteDbPoolService } from './db-pool/service.js'
import { SiteDbPoolError } from './db-pool/types.js'
import type { SitesService } from './service.js'
import type { SiteLogsLevelFilter } from './siteOverhaulTypes.js'
import { SitesError, type SiteVisibility } from './types.js'

export interface SitesInternalDeps {
  identityRepo: ContainerIdentityRepo
  sites: SitesService
  siteDbPool?: SiteDbPoolService
  logger?: Logger
}

export type SitesInternalHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { hostUuid: string; boundIp: string },
) => Promise<void>

const JSON_MAX_BYTES = 64 * 1024

async function readBoundedBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new SitesError('INVALID_BUNDLE', `请求体超过 ${maxBytes} 字节上限`, 413)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function parseMetaHeader(headerVal: string | string[] | undefined): Record<string, unknown> {
  const raw = typeof headerVal === 'string' ? headerVal : Array.isArray(headerVal) ? headerVal[0] : ''
  if (!raw) return {}
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new SitesError('INVALID_INPUT', 'x-oc-site-meta 格式不合法', 400)
  }
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw: unknown
  try {
    raw = await readBoundedJson(req, JSON_MAX_BYTES)
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'PAYLOAD_TOO_LARGE') {
      throw new SitesError('INVALID_BUNDLE', `请求体超过 ${JSON_MAX_BYTES} 字节上限`, 413)
    }
    throw new SitesError('INVALID_INPUT', '请求体必须是合法 JSON', 400)
  }
  if (!isRecord(raw)) {
    throw new SitesError('INVALID_INPUT', '请求体必须是 JSON 对象', 400)
  }
  return raw
}

async function readOptionalJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readBoundedBuffer(req, JSON_MAX_BYTES)
  const trimmed = buf.toString('utf8').trim()
  if (!trimmed) return {}
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    throw new SitesError('INVALID_INPUT', '请求体必须是合法 JSON', 400)
  }
  if (!isRecord(raw)) {
    throw new SitesError('INVALID_INPUT', '请求体必须是 JSON 对象', 400)
  }
  return raw
}

function headerFirst(val: string | string[] | undefined): string | undefined {
  if (typeof val === 'string') return val.trim() || undefined
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0].trim() || undefined
  return undefined
}

function decodeInternalSeg(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new SitesError('INVALID_SLUG', 'invalid path segment encoding', 400)
  }
}

function parseBoolFlag(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase()
    if (lower === '1' || lower === 'true') return true
    if (lower === '0' || lower === 'false') return false
  }
  return undefined
}

function pickMetaOrQueryStr(
  meta: Record<string, unknown>,
  url: URL,
  key: string,
): string | undefined {
  return typeof meta[key] === 'string' ? (meta[key] as string) : (url.searchParams.get(key) ?? undefined)
}

function parseSourceDirMeta(
  req: IncomingMessage,
  url: URL,
  meta: Record<string, unknown>,
): string | null | undefined {
  const hdr = headerFirst(req.headers['x-oc-site-source-dir'])
  if (hdr !== undefined) return hdr
  if (meta.sourceDir === null || typeof meta.sourceDir === 'string') return meta.sourceDir
  return url.searchParams.get('sourceDir') ?? undefined
}

function parsePublishMetaExtras(
  req: IncomingMessage,
  url: URL,
  meta: Record<string, unknown>,
  slugOverride?: string,
) {
  const slug = slugOverride ?? pickMetaOrQueryStr(meta, url, 'slug')
  const title = pickMetaOrQueryStr(meta, url, 'title')
  const visibilityRaw = meta.visibility ?? url.searchParams.get('visibility') ?? undefined
  const password = pickMetaOrQueryStr(meta, url, 'password')
  const spaMode =
    typeof meta.spaMode === 'boolean'
      ? meta.spaMode
      : url.searchParams.has('spa')
        ? url.searchParams.get('spa') !== '0'
        : undefined
  const rawOrigin = typeof meta.originSessionId === 'string' ? meta.originSessionId.trim() : ''
  const originSessionId = rawOrigin ? rawOrigin.slice(0, 200) : null
  const sourceDir = parseSourceDirMeta(req, url, meta)
  const bindOriginSession =
    parseBoolFlag(headerFirst(req.headers['x-oc-site-bind-origin'])) ??
    parseBoolFlag(meta.bindOriginSession) ??
    parseBoolFlag(url.searchParams.get('bindOrigin')) ??
    false
  const allowIndexing =
    parseBoolFlag(headerFirst(req.headers['x-oc-site-allow-indexing'])) ??
    parseBoolFlag(meta.allowIndexing) ??
    parseBoolFlag(url.searchParams.get('allowIndexing'))
  return {
    slug,
    title,
    visibility: visibilityRaw as SiteVisibility | undefined,
    password,
    spaMode,
    originSessionId,
    sourceDir,
    bindOriginSession,
    allowIndexing,
  }
}

function parseExpectedSiteId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new SitesError('INVALID_INPUT', 'expectedSiteId 格式不合法', 400)
  const trimmed = raw.trim()
  if (trimmed.length < 8 || trimmed.length > 64) {
    throw new SitesError('INVALID_INPUT', 'expectedSiteId 格式不合法', 400)
  }
  return trimmed
}

function parseExpectedBaseRevision(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined
  const parsedRev = Number(raw)
  if (!Number.isSafeInteger(parsedRev) || parsedRev < 1) {
    throw new SitesError('INVALID_INPUT', 'expectedBaseRevision 必须是正整数', 400)
  }
  return parsedRev
}

function parseExpectedSha256(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/.test(raw)) {
    throw new SitesError('INVALID_INPUT', 'expectedBaseContentSha256 必须是 64 位小写十六进制 SHA-256', 400)
  }
  return raw
}

function parsePublishConcurrencyMeta(meta: Record<string, unknown>) {
  const expectedSiteId = parseExpectedSiteId(meta.expectedSiteId)
  const expectedBaseRevision = parseExpectedBaseRevision(meta.expectedBaseRevision)
  const expectedBaseContentSha256 = parseExpectedSha256(meta.expectedBaseContentSha256)
  if (meta.forceOverwrite !== undefined && meta.forceOverwrite !== null && typeof meta.forceOverwrite !== 'boolean') {
    throw new SitesError('INVALID_INPUT', 'forceOverwrite 必须是布尔值', 400)
  }
  return {
    ...(expectedSiteId !== undefined ? { expectedSiteId } : {}),
    ...(expectedBaseRevision !== undefined ? { expectedBaseRevision } : {}),
    ...(expectedBaseContentSha256 !== undefined ? { expectedBaseContentSha256 } : {}),
    ...(meta.forceOverwrite === true ? { forceOverwrite: true } : {}),
  }
}

async function handleInternalPublish(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  userId: number,
  sites: SitesService,
  slugOverride?: string,
): Promise<void> {
  const meta = parseMetaHeader(req.headers['x-oc-site-meta'])
  const body = await readBoundedBuffer(req, sites.maxSiteBytes + 4 * 1024 * 1024)
  const extras = parsePublishMetaExtras(req, url, meta, slugOverride)
  const concurrency = parsePublishConcurrencyMeta(meta)
  const site = await sites.publishSite(userId, {
    ...extras,
    ...concurrency,
    gzippedBundle: body,
  })
  sendJson(res, 200, { site })
}

async function handleInternalCronRoute(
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
    const body = await readJsonObject(req)
    sendJson(
      res,
      200,
      await sites.upsertCronJob(userId, slug, {
        ...(typeof body.id === 'string' ? { id: body.id } : {}),
        name: typeof body.name === 'string' ? body.name : '',
        cronExpr: typeof body.cronExpr === 'string' ? body.cronExpr : '',
        path: typeof body.path === 'string' ? body.path : '',
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      }),
    )
    return
  }
  throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`)
}

async function tryDispatchInternalOpsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  sub: string,
  url: URL,
  userId: number,
  sites: SitesService,
): Promise<boolean> {
  const method = req.method ?? 'GET'
  const putSlugMatch = /^\/([^/]+)$/.exec(sub)
  if (method === 'PUT' && putSlugMatch) {
    await handleInternalPublish(req, res, url, userId, sites, decodeInternalSeg(putSlugMatch[1]!))
    return true
  }
  const logsMatch = /^\/([^/]+)\/logs$/.exec(sub)
  if (method === 'GET' && logsMatch) {
    const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const level: SiteLogsLevelFilter = url.searchParams.get('level') === 'error' ? 'error' : 'all'
    const logs = await sites.getSiteLogs(userId, decodeInternalSeg(logsMatch[1]!), {
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
      level,
    })
    sendJson(res, 200, { logs })
    return true
  }
  const backupMatch = /^\/([^/]+)\/db\/backup$/.exec(sub)
  if (method === 'GET' && backupMatch) {
    const { buffer, filename } = await sites.downloadDbBackup(userId, decodeInternalSeg(backupMatch[1]!))
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/x-sqlite3')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Length', String(buffer.length))
    res.end(buffer)
    return true
  }
  const probeMatch = /^\/([^/]+)\/probe-api$/.exec(sub)
  if (method === 'POST' && probeMatch) {
    sendJson(res, 200, await sites.probeSiteApi(userId, decodeInternalSeg(probeMatch[1]!)))
    return true
  }
  return false
}

async function tryDispatchInternalCronAndAttrRoute(
  req: IncomingMessage,
  res: ServerResponse,
  sub: string,
  url: URL,
  userId: number,
  sites: SitesService,
): Promise<boolean> {
  const method = req.method ?? 'GET'
  const cronRunMatch = /^\/([^/]+)\/cron\/([^/]+)\/run$/.exec(sub)
  if (method === 'POST' && cronRunMatch) {
    sendJson(
      res,
      200,
      await sites.runCronJobNow(userId, decodeInternalSeg(cronRunMatch[1]!), decodeInternalSeg(cronRunMatch[2]!)),
    )
    return true
  }
  const cronDelMatch = /^\/([^/]+)\/cron\/([^/]+)$/.exec(sub)
  if (method === 'DELETE' && cronDelMatch) {
    sendJson(
      res,
      200,
      await sites.deleteCronJob(userId, decodeInternalSeg(cronDelMatch[1]!), decodeInternalSeg(cronDelMatch[2]!)),
    )
    return true
  }
  const cronMatch = /^\/([^/]+)\/cron$/.exec(sub)
  if (cronMatch) {
    await handleInternalCronRoute(req, res, userId, decodeInternalSeg(cronMatch[1]!), sites)
    return true
  }
  const attrMatch = /^\/([^/]+)\/attribution$/.exec(sub)
  if (method === 'GET' && attrMatch) {
    const daysRaw = Number.parseInt(url.searchParams.get('days') ?? '30', 10)
    sendJson(res, 200, {
      attribution: await sites.getAttribution(
        userId,
        decodeInternalSeg(attrMatch[1]!),
        Number.isFinite(daysRaw) ? daysRaw : 30,
      ),
    })
    return true
  }
  return false
}

async function tryDispatchInternalPgRoute(
  req: IncomingMessage,
  res: ServerResponse,
  sub: string,
  userId: number,
  sites: SitesService,
  siteDbPool?: SiteDbPoolService,
): Promise<boolean> {
  const pgMatch = /^\/([^/]+)\/pg(\/.*)?$/.exec(sub)
  if (!pgMatch) return false

  if (!siteDbPool) {
    throw new HttpError(503, 'SITE_DB_POOL_DISABLED', '云端站点 PostgreSQL 池尚未启用')
  }

  const slug = decodeInternalSeg(pgMatch[1]!)
  const tail = pgMatch[2] ?? ''
  const method = (req.method ?? 'GET').toUpperCase()
  const site = await sites.getSite(userId, slug)

  if (tail === '' && method === 'GET') {
    sendJson(res, 200, await siteDbPool.getSitePgOverview(site.id, userId))
    return true
  }

  if (tail === '/provision' && method === 'POST') {
    if (site.accessRole !== 'owner') {
      throw new HttpError(403, 'FORBIDDEN', '仅站点所有者可开通云端 PostgreSQL')
    }
    const body = await readOptionalJsonObject(req)
    const out = await siteDbPool.provisionSiteDbWithEntitlement(site.id, {
      userId,
      ...(typeof body.preferredRegion === 'string' && body.preferredRegion.trim()
        ? { preferredRegion: body.preferredRegion.trim() }
        : {}),
    })
    sendJson(res, 200, out)
    return true
  }

  if (tail === '/sql' && method === 'POST') {
    if (site.accessRole !== 'owner') {
      throw new HttpError(403, 'FORBIDDEN', '仅站点所有者可执行云端 PostgreSQL SQL')
    }
    const body = await readJsonObject(req)
    if (typeof body.sql !== 'string' || !body.sql.trim()) {
      throw new SitesError('INVALID_INPUT', 'sql 必须是非空字符串', 400)
    }
    const result = await siteDbPool.executeRuntimeQuery(site.id, {
      sql: body.sql,
      ...(Array.isArray(body.params) ? { params: body.params } : {}),
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
      ...(typeof body.maxRows === 'number' ? { maxRows: body.maxRows } : {}),
    })
    sendJson(res, 200, { result })
    return true
  }

  if (tail === '' && method === 'DELETE') {
    if (site.accessRole !== 'owner') {
      throw new HttpError(403, 'FORBIDDEN', '仅站点所有者可删除云端 PostgreSQL')
    }
    const out = await siteDbPool.destroySiteDb(site.id)
    sendJson(res, 200, out)
    return true
  }

  if (tail === '' || tail === '/provision' || tail === '/sql') {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`)
  }
  throw new HttpError(404, 'NOT_FOUND', 'sites internal pg route not found')
}

async function tryDispatchInternalOverhaulRoute(
  req: IncomingMessage,
  res: ServerResponse,
  sub: string,
  url: URL,
  userId: number,
  sites: SitesService,
): Promise<boolean> {
  if (await tryDispatchInternalOpsRoute(req, res, sub, url, userId, sites)) return true
  return tryDispatchInternalCronAndAttrRoute(req, res, sub, url, userId, sites)
}

export function makeSitesInternalHandler(deps: SitesInternalDeps): SitesInternalHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'sitesInternal' })
  const prefixNoSlash = SITES_AGENT_INTERNAL_PREFIX.replace(/\/$/, '')

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)

    const url = new URL(req.url ?? '/', 'http://x.invalid')
    const sub = url.pathname.startsWith(prefixNoSlash)
      ? url.pathname.slice(prefixNoSlash.length) || '/'
      : url.pathname
    const method = req.method ?? 'GET'

    try {
      let userId: number
      try {
        const identity = await verifyContainerIdentity(
          deps.identityRepo,
          ctx,
          req.headers.authorization,
        )
        userId = identity.userId
      } catch (err) {
        if (err instanceof ContainerIdentityError) {
          log.warn('identity_failed', { errcode: err.code })
          throw new HttpError(401, 'UNAUTHORIZED', 'container identity verification failed')
        }
        throw err
      }

      if (method === 'GET' && sub === '/list') {
        sendJson(res, 200, await deps.sites.listSummary(userId))
        return
      }

      if (method === 'GET' && sub === '/detail') {
        const slug = url.searchParams.get('slug') ?? ''
        sendJson(res, 200, { site: await deps.sites.getSite(userId, slug) })
        return
      }

      if (method === 'GET' && sub === '/pull') {
        const slug = url.searchParams.get('slug') ?? ''
        const { site, gzippedBundle } = await deps.sites.pullSiteBundle(userId, slug)
        const metaB64 = Buffer.from(
          JSON.stringify({
            siteId: site.id,
            slug: site.slug,
            title: site.title,
            edgeRevision: site.edgeRevision,
            contentSha256: site.contentSha256,
            hasServerApi: site.hasServerApi,
            accessRole: site.accessRole,
          }),
          'utf8',
        ).toString('base64url')
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/x-oc-site-bundle')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('x-oc-site-meta', metaB64)
        res.setHeader('Content-Length', String(gzippedBundle.length))
        res.end(gzippedBundle)
        return
      }

      if (method === 'POST' && sub === '/publish') {
        await handleInternalPublish(req, res, url, userId, deps.sites)
        return
      }

      if (method === 'PATCH' && sub === '/item') {
        const slug = url.searchParams.get('slug') ?? ''
        const patch = await readJsonObject(req)
        if (patch.spaMode !== undefined && typeof patch.spaMode !== 'boolean') {
          throw new SitesError('INVALID_INPUT', 'spaMode 必须是布尔值', 400)
        }
        if (patch.allowIndexing !== undefined && typeof patch.allowIndexing !== 'boolean') {
          throw new SitesError('INVALID_INPUT', 'allowIndexing 必须是布尔值', 400)
        }
        if (patch.sourceDir !== undefined && patch.sourceDir !== null && typeof patch.sourceDir !== 'string') {
          throw new SitesError('INVALID_INPUT', 'sourceDir 必须是字符串或 null', 400)
        }
        if (
          patch.customDomain !== undefined &&
          patch.customDomain !== null &&
          typeof patch.customDomain !== 'string'
        ) {
          throw new SitesError('INVALID_INPUT', 'customDomain 必须是字符串或 null', 400)
        }
        const site = await deps.sites.updateSite(userId, slug, {
          ...(patch.title !== undefined ? { title: String(patch.title) } : {}),
          ...(patch.visibility !== undefined
            ? { visibility: patch.visibility as SiteVisibility }
            : {}),
          ...(patch.password !== undefined ? { password: String(patch.password) } : {}),
          ...(patch.spaMode !== undefined ? { spaMode: patch.spaMode as boolean } : {}),
          ...(patch.allowIndexing !== undefined ? { allowIndexing: patch.allowIndexing as boolean } : {}),
          ...(patch.sourceDir !== undefined ? { sourceDir: patch.sourceDir as string | null } : {}),
          ...(patch.customDomain !== undefined
            ? { customDomain: patch.customDomain as string | null }
            : {}),
        })
        sendJson(res, 200, { site })
        return
      }

      if (method === 'POST' && sub === '/rename') {
        const slug = url.searchParams.get('slug') ?? ''
        const body = await readJsonObject(req)
        const site = await deps.sites.renameSite(
          userId,
          slug,
          typeof body.newSlug === 'string' ? body.newSlug : '',
        )
        sendJson(res, 200, { site })
        return
      }

      if (method === 'POST' && sub === '/verify-domain') {
        const slug = url.searchParams.get('slug') ?? ''
        const site = await deps.sites.verifyCustomDomain(userId, slug)
        sendJson(res, 200, { site })
        return
      }

      if (method === 'GET' && sub === '/env/list') {
        const slug = url.searchParams.get('slug') ?? ''
        sendJson(res, 200, { envVars: await deps.sites.listEnvVars(userId, slug) })
        return
      }

      if (method === 'PUT' && sub === '/env/set') {
        const slug = url.searchParams.get('slug') ?? ''
        const body = await readJsonObject(req)
        if (typeof body.key !== 'string' || typeof body.value !== 'string') {
          throw new SitesError('INVALID_INPUT', 'key 和 value 必须是字符串', 400)
        }
        const result = await deps.sites.setEnvVar(userId, slug, {
          key: body.key,
          value: body.value,
          isSecret: body.isSecret === true,
        })
        sendJson(res, 200, result)
        return
      }

      if (method === 'DELETE' && sub === '/env/unset') {
        const slug = url.searchParams.get('slug') ?? ''
        const key = url.searchParams.get('key') ?? ''
        const envVars = await deps.sites.deleteEnvVar(userId, slug, key)
        sendJson(res, 200, { ok: true, envVars })
        return
      }

      if (method === 'GET' && sub === '/analytics') {
        const slug = url.searchParams.get('slug') ?? ''
        const days = Number.parseInt(url.searchParams.get('days') ?? '30', 10)
        sendJson(res, 200, {
          analytics: await deps.sites.getAnalytics(userId, slug, Number.isFinite(days) ? days : 30),
        })
        return
      }

      if (method === 'GET' && sub === '/db/inspect') {
        const slug = url.searchParams.get('slug') ?? ''
        const table = url.searchParams.get('table') ?? undefined
        const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
        sendJson(res, 200, {
          db: await deps.sites.inspectDb(userId, slug, {
            table,
            limit: Number.isFinite(limit) ? limit : 100,
          }),
        })
        return
      }

      if (method === 'POST' && sub === '/db/sql') {
        const slug = url.searchParams.get('slug') ?? ''
        const body = await readJsonObject(req)
        if (typeof body.sql !== 'string') {
          throw new SitesError('INVALID_INPUT', 'sql 必须是字符串', 400)
        }
        const params = Array.isArray(body.params) ? body.params : []
        const result = await deps.sites.executeDbSql(userId, slug, {
          sql: body.sql,
          params,
        })
        sendJson(res, 200, { result })
        return
      }

      if (method === 'DELETE' && sub === '/item') {
        const slug = url.searchParams.get('slug') ?? ''
        sendJson(res, 200, await deps.sites.deleteSite(userId, slug))
        return
      }

      if (await tryDispatchInternalPgRoute(req, res, sub, userId, deps.sites, deps.siteDbPool)) {
        return
      }

      if (await tryDispatchInternalOverhaulRoute(req, res, sub, url, userId, deps.sites)) {
        return
      }

      throw new HttpError(404, 'NOT_FOUND', 'sites internal route not found')
    } catch (err) {
      if (err instanceof SiteDbPoolError) {
        sendError(res, err.status, err.code, err.message, requestId)
        return
      }
      if (err instanceof SitesError) {
        sendError(
          res,
          err.status,
          err.code,
          err.message,
          requestId,
          undefined,
          undefined,
          err.retryable ? { retrySafe: 'safe' } : undefined,
        )
        return
      }
      if (err instanceof HttpError) {
        sendError(res, err.status, err.code, err.message, requestId)
        return
      }
      log.error('sites_internal_error', { err: (err as Error)?.message })
      sendError(res, 500, 'INTERNAL', 'internal server error', requestId)
    }
  }
}
