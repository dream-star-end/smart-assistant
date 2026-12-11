import type { ServerResponse } from 'node:http'
import type { EdgeAnalyticsStore } from './edgeAnalytics.js'
import { restoreSiteDbBuffer } from './edgeDbRestore.js'
import { collectDeploymentSnapshotBundle, listAvailableDeployments } from './edgeDeployments.js'
import {
  type RetiredSiteRecord,
  collectBundleFromRelease,
  createSiteDbBackupBuffer,
  getEdgeHealthStatus,
  invokeEdgeSiteCron,
  sendJsonResponse,
} from './edgeHealthAndDbBackup.js'
import type { EdgeLogsRing } from './edgeLogsRing.js'
import { executeSiteSql, inspectSiteDatabase } from './edgeSqlite.js'
import {
  type EdgeMetaEnvelope,
  SITE_EDGE_PREFIX,
  SITE_EDGE_V2_PREFIX,
  type SiteVisibility,
  SitesError,
  validateSiteSlug,
} from './types.js'

export interface StoredSiteMeta {
  siteId?: string | null
  slug: string
  revision: number
  title: string
  visibility: SiteVisibility
  passwordSalt: string | null
  passwordHash: string | null
  spaMode: boolean
  allowIndexing?: boolean
  customDomain?: string | null
  hasServerApi?: boolean
  envDigest?: string
  previewAclVersion?: number
  fileCount: number
  sizeBytes: number
  contentSha256: string
  updatedAt: string
}

export interface TombstoneMeta {
  revision: number
  deletedAt: string
  siteId?: string | null
  op?: 'delete' | 'rename'
  renamedTo?: string | null
}

export interface ResolvedSiteFiles {
  meta: StoredSiteMeta
  currentReal: string
  serverEntryReal: string | null
}

export type ControlApiRouteKind =
  | 'site'
  | 'bundle'
  | 'meta'
  | 'env'
  | 'rename'
  | 'analytics'
  | 'logs'
  | 'invoke-cron'
  | 'db'
  | 'db-sql'
  | 'db-backup'
  | 'db-restore'
  | 'deployments'
  | 'deployment-bundle'

export interface MatchedControlRoute {
  kind: ControlApiRouteKind
  apiVersion: 1 | 2
  slug: string
}

export interface VerifiedControlMeta {
  revision: number
  nonce: string
  meta: EdgeMetaEnvelope | null
}

export interface ControlHandlerDeps {
  baseDomain: string
  controlPlaneOrigin: string
  maxSiteBytes: number
  allowPrivateFetchForTest: boolean
  analytics: EdgeAnalyticsStore
  logsRing: EdgeLogsRing
  siteDirOf(slug: string): string
  withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T>
  readMetaAndTombstone(slug: string): Promise<{
    meta: StoredSiteMeta | null
    tombstone: TombstoneMeta | null
    currentLink: string
  }>
  readRetiredSiteRecords(slug: string): Promise<Record<string, RetiredSiteRecord>>
  assertIdentityMatches(
    curMeta: StoredSiteMeta,
    reqSiteId: string | undefined,
    expectedRev?: number,
  ): void
  resolveSiteFiles(slug: string, allowDisabled: boolean): Promise<ResolvedSiteFiles | null>
  readDecryptedSiteEnvStrict(slug: string): Record<string, string>
}

const CONTROL_ROUTE_SUFFIXES: ReadonlyArray<{ suffix: string; kind: ControlApiRouteKind }> = [
  { suffix: '', kind: 'site' },
  { suffix: '/bundle', kind: 'bundle' },
  { suffix: '/meta', kind: 'meta' },
  { suffix: '/env', kind: 'env' },
  { suffix: '/rename', kind: 'rename' },
  { suffix: '/analytics', kind: 'analytics' },
  { suffix: '/logs', kind: 'logs' },
  { suffix: '/invoke-cron', kind: 'invoke-cron' },
  { suffix: '/db', kind: 'db' },
  { suffix: '/db/sql', kind: 'db-sql' },
  { suffix: '/db/backup', kind: 'db-backup' },
  { suffix: '/db/restore', kind: 'db-restore' },
  { suffix: '/deployments', kind: 'deployments' },
  { suffix: '/deployments/bundle', kind: 'deployment-bundle' },
]

export function matchControlApiRoute(pathname: string): MatchedControlRoute | null {
  let apiVersion: 1 | 2 = 1
  let prefix = `${SITE_EDGE_PREFIX}/sites/`
  if (pathname.startsWith(`${SITE_EDGE_V2_PREFIX}/sites/`)) {
    apiVersion = 2
    prefix = `${SITE_EDGE_V2_PREFIX}/sites/`
  } else if (!pathname.startsWith(prefix)) {
    return null
  }
  const rest = pathname.slice(prefix.length)
  const slashIdx = rest.indexOf('/')
  const encodedSlug = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
  const tail = slashIdx === -1 ? '' : rest.slice(slashIdx)
  if (!encodedSlug) return null
  const matched = CONTROL_ROUTE_SUFFIXES.find((r) => r.suffix === tail)
  if (!matched) return null
  let rawSlug = ''
  try {
    rawSlug = decodeURIComponent(encodedSlug)
  } catch {
    throw new SitesError('INVALID_SLUG', 'invalid slug encoding', 400)
  }
  return { kind: matched.kind, apiVersion, slug: validateSiteSlug(rawSlug) }
}

export async function handleControlHealthz(
  res: ServerResponse,
  url: URL,
  baseDomain: string,
): Promise<void> {
  const probeParam = url.searchParams.get('probe')
  const forceRefresh = probeParam === '1' || probeParam === 'true'
  sendJsonResponse(res, 200, await getEdgeHealthStatus({ baseDomain, forceRefresh }))
}

async function loadLiveSiteForControl(
  deps: ControlHandlerDeps,
  slug: string,
  reqSiteId: string | undefined,
  reqExpRev: number | undefined,
): Promise<StoredSiteMeta> {
  const { meta: curMeta, tombstone } = await deps.readMetaAndTombstone(slug)
  if (!curMeta || (tombstone && tombstone.revision >= curMeta.revision)) {
    throw new SitesError('SITE_NOT_FOUND', 'site missing on edge', 404)
  }
  deps.assertIdentityMatches(curMeta, reqSiteId, reqExpRev)
  return curMeta
}

function buildSiteStatusPayload(
  curMeta: StoredSiteMeta | null,
  tombstone: TombstoneMeta | null,
  retiredRec: RetiredSiteRecord | undefined,
  requestedSiteId: string,
): Record<string, unknown> {
  const liveRevision =
    curMeta && (!tombstone || tombstone.revision < curMeta.revision) ? curMeta.revision : 0
  return {
    exists: liveRevision > 0,
    revision: liveRevision,
    tombstoneRevision: tombstone?.revision ?? 0,
    ...(tombstone
      ? {
          tombstone: {
            revision: tombstone.revision,
            siteId: tombstone.siteId ?? null,
            op: tombstone.op ?? 'delete',
            renamedTo: tombstone.renamedTo ?? null,
          },
        }
      : {}),
    ...(retiredRec
      ? {
          retired: {
            siteId: requestedSiteId,
            revision: retiredRec.revision,
            op: retiredRec.op,
            renamedTo: retiredRec.renamedTo,
          },
        }
      : {}),
    ...(liveRevision > 0 && curMeta
      ? {
          meta: {
            siteId: curMeta.siteId ?? null,
            title: curMeta.title,
            visibility: curMeta.visibility,
            passwordSalt: curMeta.passwordSalt,
            passwordHash: curMeta.passwordHash,
            spaMode: curMeta.spaMode,
            allowIndexing: curMeta.allowIndexing !== false,
            customDomain: curMeta.customDomain ?? null,
            hasServerApi: Boolean(curMeta.hasServerApi),
            envDigest: curMeta.envDigest ?? '',
            previewAclVersion: curMeta.previewAclVersion ?? 1,
            fileCount: curMeta.fileCount,
            sizeBytes: curMeta.sizeBytes,
            contentSha256: curMeta.contentSha256,
          },
        }
      : {}),
  }
}

async function handleControlGetSite(
  deps: ControlHandlerDeps,
  slug: string,
  res: ServerResponse,
  url: URL,
  verified: VerifiedControlMeta,
): Promise<void> {
  const requestedSiteId = verified.meta?.siteId || url.searchParams.get('siteId')?.trim() || ''
  await deps.withSlugLock(slug, async () => {
    const { meta: curMeta, tombstone } = await deps.readMetaAndTombstone(slug)
    const retiredRec = requestedSiteId
      ? (await deps.readRetiredSiteRecords(slug))[requestedSiteId]
      : undefined
    sendJsonResponse(res, 200, buildSiteStatusPayload(curMeta, tombstone, retiredRec, requestedSiteId))
  })
}

async function handleControlGetBundle(
  deps: ControlHandlerDeps,
  slug: string,
  res: ServerResponse,
  verified: VerifiedControlMeta,
): Promise<void> {
  const gzipped = await deps.withSlugLock(slug, async () => {
    await loadLiveSiteForControl(deps, slug, verified.meta?.siteId, verified.meta?.expectedBaseRevision)
    const files = await deps.resolveSiteFiles(slug, true)
    if (!files) throw new SitesError('SITE_NOT_FOUND', 'site release files missing on edge', 404)
    return collectBundleFromRelease(files.currentReal, files.serverEntryReal, deps.maxSiteBytes)
  })
  res.statusCode = 200
  res.setHeader('Content-Type', 'application/x-oc-site-bundle')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Length', String(gzipped.length))
  res.end(gzipped)
}

async function handleControlLogs(
  deps: ControlHandlerDeps,
  slug: string,
  res: ServerResponse,
  url: URL,
  verified: VerifiedControlMeta,
): Promise<void> {
  await deps.withSlugLock(slug, async () => {
    await loadLiveSiteForControl(deps, slug, verified.meta?.siteId, verified.meta?.expectedBaseRevision)
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const rawLevel = (url.searchParams.get('level') ?? 'all').toLowerCase()
    const level =
      rawLevel === 'error' || rawLevel === 'warn' || rawLevel === 'info' ? rawLevel : 'all'
    sendJsonResponse(res, 200, {
      logs: deps.logsRing.getLogs(slug, { limit: Number.isFinite(limit) ? limit : 100, level }),
    })
  })
}

async function handleControlDbBackup(
  deps: ControlHandlerDeps,
  slug: string,
  res: ServerResponse,
  verified: VerifiedControlMeta,
): Promise<void> {
  const backupBuf = await deps.withSlugLock(slug, async () => {
    await loadLiveSiteForControl(deps, slug, verified.meta?.siteId, verified.meta?.expectedBaseRevision)
    return createSiteDbBackupBuffer(deps.siteDirOf(slug), slug)
  })
  if (!backupBuf) {
    sendJsonResponse(res, 404, {
      error: { code: 'SITE_DB_NOT_FOUND', message: '站点尚未创建数据库文件' },
    })
    return
  }
  res.statusCode = 200
  res.setHeader('Content-Type', 'application/x-sqlite3')
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-backup.sqlite"`)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Length', String(backupBuf.length))
  res.end(backupBuf)
}

async function handleControlDbRestore(
  deps: ControlHandlerDeps,
  slug: string,
  body: Buffer,
  res: ServerResponse,
  verified: VerifiedControlMeta,
): Promise<void> {
  const result = await deps.withSlugLock(slug, async () => {
    await loadLiveSiteForControl(deps, slug, verified.meta?.siteId, verified.meta?.expectedBaseRevision)
    return restoreSiteDbBuffer(deps.siteDirOf(slug), body, slug)
  })
  sendJsonResponse(res, 200, result)
}

async function handleControlInvokeCron(
  deps: ControlHandlerDeps,
  slug: string,
  body: Buffer,
  res: ServerResponse,
  verified: VerifiedControlMeta,
): Promise<void> {
  let payload: { siteId?: unknown; expectedRevision?: unknown; path?: unknown; jobId?: unknown }
  try {
    payload = JSON.parse(body.toString('utf8')) as typeof payload
  } catch {
    throw new SitesError('INVALID_INPUT', 'invalid cron json', 400)
  }
  const rawCronPath = typeof payload.path === 'string' ? payload.path.trim() : ''
  if (!rawCronPath.startsWith('/api/') || rawCronPath.includes('..') || /[\r\n\0]/.test(rawCronPath)) {
    throw new SitesError('INVALID_INPUT', 'cron path 必须是以 /api/ 开头的合法路径', 400)
  }
  const jobId = typeof payload.jobId === 'string' ? payload.jobId.trim().slice(0, 128) : undefined
  const reqSiteId =
    verified.meta?.siteId ?? (typeof payload.siteId === 'string' ? payload.siteId : undefined)
  const reqExpRev =
    verified.meta?.expectedBaseRevision ??
    (typeof payload.expectedRevision === 'number' ? payload.expectedRevision : undefined)

  const cronCtx = await deps.withSlugLock(slug, async () => {
    const curMeta = await loadLiveSiteForControl(deps, slug, reqSiteId, reqExpRev)
    const files = await deps.resolveSiteFiles(slug, true)
    if (!files?.serverEntryReal) {
      throw new SitesError('INVALID_INPUT', '该站点未部署服务端 API，无法执行定时任务', 400)
    }
    return {
      revision: curMeta.revision,
      serverEntryReal: files.serverEntryReal,
      env: deps.readDecryptedSiteEnvStrict(slug),
    }
  })

  const result = await invokeEdgeSiteCron({
    slug,
    siteDir: deps.siteDirOf(slug),
    serverEntryReal: cronCtx.serverEntryReal,
    revision: cronCtx.revision,
    rawPath: rawCronPath,
    jobId,
    env: cronCtx.env,
    allowPrivateFetchForTest: deps.allowPrivateFetchForTest,
    controlPlaneOrigin: deps.controlPlaneOrigin,
    baseDomain: deps.baseDomain,
    logsRing: deps.logsRing,
  })
  sendJsonResponse(res, 200, result)
}

async function handleControlDbSql(
  deps: ControlHandlerDeps,
  slug: string,
  body: Buffer,
  res: ServerResponse,
  verified: VerifiedControlMeta,
): Promise<void> {
  let payload: {
    siteId?: unknown
    expectedRevision?: unknown
    sql?: unknown
    params?: unknown
    readOnly?: unknown
    limit?: unknown
  }
  try {
    payload = JSON.parse(body.toString('utf8')) as typeof payload
  } catch {
    throw new SitesError('INVALID_INPUT', 'invalid sql json', 400)
  }
  if (typeof payload.sql !== 'string') throw new SitesError('INVALID_INPUT', 'sql must be string', 400)
  const reqSiteId =
    verified.meta?.siteId ?? (typeof payload.siteId === 'string' ? payload.siteId : undefined)
  const reqExpRev =
    verified.meta?.expectedBaseRevision ??
    (typeof payload.expectedRevision === 'number' ? payload.expectedRevision : undefined)
  const params = Array.isArray(payload.params) ? payload.params : []
  const readOnly = payload.readOnly === true
  const limit = typeof payload.limit === 'number' && Number.isFinite(payload.limit) ? payload.limit : undefined
  const result = await deps.withSlugLock(slug, async () => {
    await loadLiveSiteForControl(deps, slug, reqSiteId, reqExpRev)
    return executeSiteSql(deps.siteDirOf(slug), payload.sql as string, params, slug, { readOnly, limit })
  })
  sendJsonResponse(res, 200, result)
}

async function tryHandleControlGet(
  deps: ControlHandlerDeps,
  route: MatchedControlRoute,
  res: ServerResponse,
  url: URL,
  verified: VerifiedControlMeta,
): Promise<boolean> {
  const { slug, kind } = route
  if (kind === 'site') {
    await handleControlGetSite(deps, slug, res, url, verified)
    return true
  }
  if (kind === 'bundle') {
    await handleControlGetBundle(deps, slug, res, verified)
    return true
  }
  if (kind === 'analytics') {
    await deps.withSlugLock(slug, async () => {
      await loadLiveSiteForControl(deps, slug, verified.meta?.siteId, verified.meta?.expectedBaseRevision)
      const days = Number.parseInt(url.searchParams.get('days') ?? '30', 10)
      sendJsonResponse(res, 200, deps.analytics.getSummary(slug, Number.isFinite(days) ? days : 30))
    })
    return true
  }
  if (kind === 'logs') {
    await handleControlLogs(deps, slug, res, url, verified)
    return true
  }
  if (kind === 'db-backup') {
    await handleControlDbBackup(deps, slug, res, verified)
    return true
  }
  if (kind === 'deployments') {
    const result = await deps.withSlugLock(slug, async () => {
      const curMeta = await loadLiveSiteForControl(
        deps,
        slug,
        verified.meta?.siteId,
        verified.meta?.expectedBaseRevision,
      )
      return listAvailableDeployments({ siteDir: deps.siteDirOf(slug), curMeta })
    })
    sendJsonResponse(res, 200, result)
    return true
  }
  if (kind === 'deployment-bundle') {
    const revRaw = Number.parseInt(url.searchParams.get('revision') ?? '', 10)
    const gzipped = await deps.withSlugLock(slug, async () => {
      const curMeta = await loadLiveSiteForControl(
        deps,
        slug,
        verified.meta?.siteId,
        verified.meta?.expectedBaseRevision,
      )
      const collected = await collectDeploymentSnapshotBundle({
        siteDir: deps.siteDirOf(slug),
        curMeta,
        targetRevision: revRaw,
        maxSiteBytes: deps.maxSiteBytes,
      })
      return collected.gzipped
    })
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/x-oc-site-bundle')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Length', String(gzipped.length))
    res.end(gzipped)
    return true
  }
  if (kind === 'db') {
    const table = url.searchParams.get('table') ?? undefined
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const siteData = await deps.withSlugLock(slug, async () => {
      await loadLiveSiteForControl(deps, slug, verified.meta?.siteId, verified.meta?.expectedBaseRevision)
      return inspectSiteDatabase(deps.siteDirOf(slug), table, Number.isFinite(limit) ? limit : 100, slug)
    })
    sendJsonResponse(res, 200, siteData)
    return true
  }
  return false
}

export async function tryHandleControlReadOrOps(
  deps: ControlHandlerDeps,
  route: MatchedControlRoute,
  method: string,
  body: Buffer,
  res: ServerResponse,
  url: URL,
  verified: VerifiedControlMeta,
): Promise<boolean> {
  if (method === 'GET') {
    return tryHandleControlGet(deps, route, res, url, verified)
  }
  if (method === 'POST' && route.kind === 'invoke-cron') {
    await handleControlInvokeCron(deps, route.slug, body, res, verified)
    return true
  }
  if (method === 'POST' && route.kind === 'db-sql') {
    await handleControlDbSql(deps, route.slug, body, res, verified)
    return true
  }
  if (method === 'POST' && route.kind === 'db-restore') {
    await handleControlDbRestore(deps, route.slug, body, res, verified)
    return true
  }
  return false
}
