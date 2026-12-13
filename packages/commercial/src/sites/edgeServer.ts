import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { recordDeploymentAndPruneReleases } from './edgeDeployments.js'
import {
  DEFAULT_SITE_MAX_TOTAL_BYTES, SITE_AUTH_COOKIE_NAME, SITE_EDGE_PREFIX, SITE_EDGE_V2_PREFIX,
  SITE_EDGE_SIGNATURE_WINDOW_SEC, SITE_PREVIEW_COOKIE_NAME, SITE_PREVIEW_TTL_SEC, SITE_SERVER_API_PATH,
  type SitePreviewTokenPayload, SitesError, decodeSiteBundle, signSitePreviewToken, validateSiteSlug,
  verifyEdgeHeaderSignature, verifySitePreviewToken,
} from './types.js'
import { EdgeAnalyticsStore } from './edgeAnalytics.js'
import {
  isLoopbackIp,
  purgeSiteRuntimeArtifacts,
  readBodyLimited,
  readJsonIfExists,
  readRetiredSiteRecordsFromDisk,
  recordRetiredSiteRevisionToDisk,
  resolveControlPlaneOriginForSlug,
  sendJsonResponse,
  sendSiteHtml,
  setPublicSiteSecurityHeaders,
  writeFileAtomic,
} from './edgeHealthAndDbBackup.js'
import { EdgeLogsRing } from './edgeLogsRing.js'
import { EdgeRealtimeHub } from './edgeRealtimeHub.js'
import { runWithEdgeSecret } from './edgeSandbox.js'
import {
  type PublicSiteRequestCtx,
  handlePublicStaticRequest,
  serveRobotsTxtResponse,
  tryHandlePublicSpecialRoute,
} from './edgePublicHandlers.js'
import {
  type ControlHandlerDeps,
  type ResolvedSiteFiles,
  type StoredSiteMeta,
  type TombstoneMeta,
  handleControlHealthz,
  matchControlApiRoute,
  tryHandleControlReadOrOps,
} from './edgeServerHandlers.js'
import {
  type EdgeMetaEnvelopeExt, SITE_DB_MAX_BACKUP_BYTES, SITE_DB_MAX_CONCURRENT_RESTORES,
  SQLITE_HEADER_MAGIC, extractAllowIndexingFromHeader, extractSubdomainSlug,
  isSiteIndexingAllowed, parseCookies, renderStatusHtml, renderUnlockHtml, sanitizeRedirectTarget,
  sitePreviewBridgeScript,
} from './edgeSharedTypes.js'
import { computeEnvMapDigest, sealEdgeEnvMap, unsealEdgeEnvMap } from './envCrypto.js'

export interface SitesEdgeServerOptions {
  bind?: string
  port?: number
  dataRoot: string
  baseDomain: string
  secret: string
  maxSiteBytes?: number
  trustLoopbackOnlyForTlsAsk?: boolean
  unlockCookieTtlSec?: number
  allowPrivateFetchForTest?: boolean
  controlPlaneOrigin?: string
  realtimeHeartbeatMs?: number
}

const MAX_NONCE_CACHE = 10_000
const MAX_UNLOCK_FAIL_CACHE = 10_000
const UNLOCK_WINDOW_MS = 5 * 60_000
const UNLOCK_MAX_FAILS = 10
const DEFAULT_UNLOCK_COOKIE_TTL_SEC = 7 * 24 * 3600
const MAX_CONTROL_JSON_BYTES = 1024 * 1024
const MAX_UNLOCK_BODY_BYTES = 8 * 1024

export async function verifySitePasswordAsync(
  password: string,
  salt: string,
  expectedHash: string,
): Promise<boolean> {
  if (!password || !salt || !/^[a-f0-9]{128}$/.test(expectedHash)) return false
  const actual = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) reject(err)
      else resolve(derivedKey)
    })
  })
  const expected = Buffer.from(expectedHash, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function readJsonSyncIfExists<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

function resolveEdgeServerConfig(opts: SitesEdgeServerOptions) {
  const dataRoot = opts.dataRoot
  const sitesDir = join(dataRoot, 'sites')
  mkdirSync(sitesDir, { recursive: true })
  const baseDomain = opts.baseDomain.toLowerCase()
  const controlPlaneOrigin = (opts.controlPlaneOrigin?.trim() || `https://${baseDomain}`).replace(
    /\/+$/,
    '',
  )
  return {
    dataRoot,
    sitesDir,
    baseDomain,
    controlPlaneOrigin,
    maxSiteBytes: opts.maxSiteBytes ?? DEFAULT_SITE_MAX_TOTAL_BYTES,
    trustLoopback: opts.trustLoopbackOnlyForTlsAsk ?? true,
    cookieTtlSec: opts.unlockCookieTtlSec ?? DEFAULT_UNLOCK_COOKIE_TTL_SEC,
    cookieSecret: createHmac('sha256', opts.secret).update('oc-site-auth-cookie-v1').digest(),
  }
}

export function createSitesEdgeServer(opts: SitesEdgeServerOptions): {
  server: Server
  listen(): Promise<{ port: number; address: string }>
  close(): Promise<void>
} {
  const {
    dataRoot,
    sitesDir,
    baseDomain,
    controlPlaneOrigin,
    maxSiteBytes,
    trustLoopback,
    cookieTtlSec,
    cookieSecret,
  } = resolveEdgeServerConfig(opts)

  const slugLocks = new Map<string, Promise<void>>()
  let activeEdgeDbRestores = 0
  const usedNonces = new Map<string, number>()
  const usedPreviewNonces = new Map<string, number>()
  const unlockFailures = new Map<string, { count: number; inflight: number; resetAt: number }>()
  const customDomainMap = new Map<string, string>()
  const analytics = new EdgeAnalyticsStore(sitesDir, opts.secret)
  const logsRing = new EdgeLogsRing()
  const realtimeHub = new EdgeRealtimeHub({ heartbeatMs: opts.realtimeHeartbeatMs })

  function rebuildCustomDomainMap(): void {
    customDomainMap.clear()
    try {
      for (const entry of readdirSync(sitesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const slug = entry.name
        const meta = readJsonSyncIfExists<StoredSiteMeta>(join(sitesDir, slug, 'meta.json'))
        const tomb = readJsonSyncIfExists<TombstoneMeta>(join(sitesDir, slug, 'tombstone.json'))
        if (!meta || (tomb && tomb.revision >= meta.revision)) continue
        const domain = typeof meta.customDomain === 'string' ? meta.customDomain.trim().toLowerCase() : ''
        if (domain) customDomainMap.set(domain, slug)
      }
    } catch (err) {
      void err
    }
  }
  rebuildCustomDomainMap()

  async function updateCustomDomainMapping(slug: string, nextDomain: string | null): Promise<void> {
    for (const [dom, owner] of customDomainMap) {
      if (owner === slug) customDomainMap.delete(dom)
    }
    if (nextDomain) customDomainMap.set(nextDomain.toLowerCase(), slug)
    const obj: Record<string, string> = {}
    for (const [dom, owner] of customDomainMap) obj[dom] = owner
    await writeFileAtomic(join(dataRoot, 'custom-domains.json'), JSON.stringify(obj))
  }

  function resolveSlugByHost(hostOrDomain: string): string | null {
    const sub = extractSubdomainSlug(hostOrDomain, baseDomain)
    if (sub) return sub
    const clean = hostOrDomain.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, '')
    return clean ? (customDomainMap.get(clean) ?? null) : null
  }

  function readDecryptedSiteEnvStrict(slug: string): Record<string, string> {
    const envPath = join(siteDirOf(slug), 'env.enc')
    if (!existsSync(envPath)) return {}
    return unsealEdgeEnvMap(opts.secret, slug, readFileSync(envPath, 'utf8').trim())
  }

  async function withMultiSlugLock<T>(slugs: string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(slugs)].sort()
    const runAt = (idx: number): Promise<T> =>
      idx >= sorted.length ? fn() : withSlugLock(sorted[idx]!, () => runAt(idx + 1))
    return runAt(0)
  }

  const sweepTimer = setInterval(() => {
    const nowMs = Date.now()
    for (const [k, exp] of usedNonces) if (exp <= nowMs) usedNonces.delete(k)
    for (const [k, exp] of usedPreviewNonces) if (exp <= nowMs) usedPreviewNonces.delete(k)
    for (const [k, v] of unlockFailures) {
      if (v.resetAt <= nowMs && v.inflight <= 0) unlockFailures.delete(k)
    }
  }, 60_000)
  sweepTimer.unref()

  async function withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    const prev = slugLocks.get(slug) ?? Promise.resolve()
    let release!: () => void
    const cur = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => cur, () => cur)
    slugLocks.set(slug, tail)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (slugLocks.get(slug) === tail) slugLocks.delete(slug)
    }
  }

  function recordNonce(nonce: string): void {
    const nowMs = Date.now()
    const existingExp = usedNonces.get(nonce)
    if (existingExp && existingExp > nowMs) {
      throw new SitesError('INVALID_INPUT', 'edge nonce replay rejected', 401)
    }
    if (usedNonces.size >= MAX_NONCE_CACHE) {
      for (const [k, exp] of usedNonces) {
        if (exp <= nowMs || usedNonces.size >= MAX_NONCE_CACHE) usedNonces.delete(k)
        if (usedNonces.size < MAX_NONCE_CACHE * 0.8) break
      }
    }
    usedNonces.set(nonce, nowMs + (SITE_EDGE_SIGNATURE_WINDOW_SEC + 60) * 1000)
  }

  function signSiteCookie(slug: string, passwordHash: string, expSec: number): string {
    const expHex = expSec.toString(16)
    const sig = createHmac('sha256', cookieSecret)
      .update(`${slug}:${passwordHash}:${expHex}`)
      .digest('hex')
    return `${expHex}.${sig}`
  }

  function verifySiteCookie(slug: string, passwordHash: string, rawVal: string | undefined): boolean {
    if (!rawVal) return false
    const parts = rawVal.split('.')
    if (parts.length !== 2) return false
    const [expHex, sig] = parts as [string, string]
    if (!/^[a-f0-9]{1,12}$/.test(expHex) || !/^[a-f0-9]{64}$/.test(sig)) return false
    const expSec = Number.parseInt(expHex, 16)
    if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(Date.now() / 1000)) return false
    const expected = createHmac('sha256', cookieSecret)
      .update(`${slug}:${passwordHash}:${expHex}`)
      .digest('hex')
    const a = Buffer.from(sig, 'hex')
    const b = Buffer.from(expected, 'hex')
    return a.length === b.length && timingSafeEqual(a, b)
  }

  function siteDirOf(slug: string): string {
    return join(sitesDir, slug)
  }

  function retiredFileOf(slug: string): string {
    return join(dataRoot, 'retired', `${slug}.json`)
  }

  async function readMetaAndTombstone(slug: string): Promise<{
    meta: StoredSiteMeta | null
    tombstone: TombstoneMeta | null
    currentLink: string
  }> {
    const dir = siteDirOf(slug)
    return {
      meta: await readJsonIfExists<StoredSiteMeta>(join(dir, 'meta.json')),
      tombstone: await readJsonIfExists<TombstoneMeta>(join(dir, 'tombstone.json')),
      currentLink: join(dir, 'current'),
    }
  }

  function readRetiredSiteRecords(slug: string) {
    return readRetiredSiteRecordsFromDisk(siteDirOf(slug), retiredFileOf(slug))
  }

  async function recordRetiredSiteRevision(
    slug: string,
    siteId: string | null | undefined,
    revision: number,
    op: 'delete' | 'rename' = 'delete',
    renamedTo: string | null = null,
  ): Promise<void> {
    await recordRetiredSiteRevisionToDisk({
      dataRoot,
      siteDir: siteDirOf(slug),
      retiredFile: retiredFileOf(slug),
      siteId,
      revision,
      op,
      renamedTo,
    })
  }

  async function maxSeenRevisionForSite(
    slug: string,
    curMeta: StoredSiteMeta | null,
    tombstone: TombstoneMeta | null,
    reqSiteId: string | null | undefined,
  ): Promise<number> {
    if (!reqSiteId) {
      return Math.max(curMeta?.revision ?? 0, tombstone?.revision ?? 0)
    }
    const curLive = Boolean(curMeta && (!tombstone || tombstone.revision < curMeta.revision))
    const curRev =
      curMeta && curMeta.siteId === reqSiteId && (curLive || !tombstone) ? curMeta.revision : 0
    const tombRev = tombstone && tombstone.siteId === reqSiteId ? tombstone.revision : 0
    const retiredRev = (await readRetiredSiteRecords(slug))[reqSiteId]?.revision ?? 0
    return Math.max(curRev, tombRev, retiredRev)
  }

  function assertIdentityMatches(
    curMeta: StoredSiteMeta,
    reqSiteId: string | undefined,
    expectedRev?: number,
  ): void {
    if (curMeta.siteId && reqSiteId !== curMeta.siteId) {
      throw new SitesError('STALE_REVISION', 'siteId mismatch on edge', 409)
    }
    if (expectedRev !== undefined && curMeta.revision !== expectedRev) {
      throw new SitesError('STALE_REVISION', 'edge revision mismatch', 409)
    }
  }

  async function resolveSiteFiles(
    slug: string,
    allowDisabled: boolean,
  ): Promise<ResolvedSiteFiles | null> {
    const { meta, tombstone, currentLink } = await readMetaAndTombstone(slug)
    if (!meta || (!allowDisabled && meta.visibility === 'disabled')) return null
    if (tombstone && tombstone.revision >= meta.revision) return null
    if (!existsSync(currentLink)) return null
    try {
      const currentReal = realpathSync(currentLink)
      const siteRoot = realpathSync(siteDirOf(slug))
      if (!currentReal.startsWith(siteRoot + sep)) return null
      let serverEntryReal: string | null = null
      const serverEntry = join(siteDirOf(slug), 'current-server', 'api.mjs')
      if (meta.hasServerApi && existsSync(serverEntry)) {
        const candidate = realpathSync(serverEntry)
        if (candidate.startsWith(siteRoot + sep)) serverEntryReal = candidate
      }
      return { meta, currentReal, serverEntryReal }
    } catch {
      return null
    }
  }

  function isSiteServable(slug: string) {
    return resolveSiteFiles(slug, false)
  }

  function consumePreviewBootNonce(nonce: string, expSec: number): boolean {
    const nowMs = Date.now()
    const existing = usedPreviewNonces.get(nonce)
    if (existing && existing > nowMs) return false
    if (usedPreviewNonces.size >= MAX_NONCE_CACHE) {
      for (const [k, exp] of usedPreviewNonces) {
        if (exp <= nowMs || usedPreviewNonces.size >= MAX_NONCE_CACHE) usedPreviewNonces.delete(k)
        if (usedPreviewNonces.size < MAX_NONCE_CACHE * 0.8) break
      }
    }
    usedPreviewNonces.set(nonce, Math.max(nowMs + 120_000, (expSec + 60) * 1000))
    return true
  }

  function resolvePreviewSession(
    req: IncomingMessage,
    slug: string,
    meta: StoredSiteMeta,
  ): SitePreviewTokenPayload | null {
    const token = parseCookies(req.headers.cookie)[SITE_PREVIEW_COOKIE_NAME]
    if (!token) return null
    const payload = verifySitePreviewToken({
      secret: opts.secret,
      token,
      expectedSlug: slug,
      expectedKind: 'sess',
    })
    if (!payload) return null
    if (meta.siteId && payload.siteId !== meta.siteId) return null
    if (payload.aclVersion < (meta.previewAclVersion ?? 1)) return null
    return payload
  }

  const controlDeps: ControlHandlerDeps = {
    baseDomain,
    controlPlaneOrigin,
    maxSiteBytes,
    allowPrivateFetchForTest: Boolean(opts.allowPrivateFetchForTest),
    analytics,
    logsRing,
    siteDirOf,
    withSlugLock,
    readMetaAndTombstone,
    readRetiredSiteRecords,
    assertIdentityMatches,
    resolveSiteFiles,
    readDecryptedSiteEnvStrict,
  }

  async function handleControlApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    if (
      method === 'GET' &&
      (pathname === `${SITE_EDGE_PREFIX}/healthz` || pathname === `${SITE_EDGE_V2_PREFIX}/healthz`)
    ) {
      await handleControlHealthz(res, url, baseDomain)
      return
    }

    const route = matchControlApiRoute(pathname)
    if (!route) {
      sendJsonResponse(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } })
      return
    }

    const { slug, apiVersion, kind } = route
    const isDbRestore = method === 'POST' && kind === 'db-restore'
    const maxBodyBytes =
      method === 'PUT' && kind === 'site'
        ? maxSiteBytes + 4 * 1024 * 1024
        : isDbRestore
          ? SITE_DB_MAX_BACKUP_BYTES
          : MAX_CONTROL_JSON_BYTES
    // Verify HMAC header signature BEFORE buffering any request body so
    // unauthenticated callers cannot exhaust Edge memory via large uploads.
    const verified = verifyEdgeHeaderSignature({
      secret: opts.secret,
      method,
      pathname,
      headers: req.headers,
    })
    recordNonce(verified.nonce)

    let restoreSlotAcquired = false
    if (isDbRestore) {
      if (activeEdgeDbRestores >= SITE_DB_MAX_CONCURRENT_RESTORES) {
        throw new SitesError('SLUG_BUSY', '当前数据库恢复任务并发已达上限，请稍后重试', 429, true)
      }
      activeEdgeDbRestores += 1
      restoreSlotAcquired = true
    }
    let body: Buffer = Buffer.alloc(0)
    try {
      body = await readBodyLimited(
        req,
        maxBodyBytes,
        isDbRestore
          ? {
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
            }
          : undefined,
      )
      const actualSha = createHash('sha256').update(body).digest('hex')
      if (actualSha !== verified.bodySha256) {
        throw new SitesError('INVALID_INPUT', 'edge payload sha256 mismatch', 400)
      }

      const cronMeta = route.kind === 'invoke-cron' ? (await readMetaAndTombstone(slug)).meta : null
      const edgeRuntimeCtx = cronMeta
        ? {
            edgeSecret: opts.secret,
            ...(cronMeta.siteId ? { siteId: cronMeta.siteId } : {}),
            contentSha256: cronMeta.contentSha256,
            edgeRevision: cronMeta.revision,
          }
        : opts.secret
      if (
        await runWithEdgeSecret(edgeRuntimeCtx, () =>
          tryHandleControlReadOrOps(controlDeps, route, method, body, res, url, verified),
        )
      ) {
        return
      }
    } finally {
      if (restoreSlotAcquired) {
        activeEdgeDbRestores = Math.max(0, activeEdgeDbRestores - 1)
      }
    }

    if (method === 'PUT' && kind === 'env') {
      let payload: { siteId?: unknown; expectedBaseRevision?: unknown; envDigest?: unknown; encryptedEnvB64?: unknown }
      try {
        payload = JSON.parse(body.toString('utf8')) as typeof payload
      } catch {
        throw new SitesError('INVALID_INPUT', 'invalid env json', 400)
      }
      const reqSiteId =
        verified.meta?.siteId ?? (typeof payload.siteId === 'string' ? payload.siteId : undefined)
      const reqBaseRev =
        typeof payload.expectedBaseRevision === 'number'
          ? payload.expectedBaseRevision
          : verified.meta?.expectedBaseRevision
      const envDigest = typeof payload.envDigest === 'string' ? payload.envDigest : ''
      const encryptedEnvB64 = typeof payload.encryptedEnvB64 === 'string' ? payload.encryptedEnvB64 : ''
      if (encryptedEnvB64) unsealEdgeEnvMap(opts.secret, slug, encryptedEnvB64)

      await withSlugLock(slug, async () => {
        const dir = siteDirOf(slug)
        const { meta: curMeta, tombstone } = await readMetaAndTombstone(slug)
        if (!curMeta || (tombstone && tombstone.revision >= curMeta.revision)) {
          throw new SitesError('SITE_NOT_FOUND', 'site missing on edge', 404)
        }
        if (curMeta.siteId && reqSiteId !== curMeta.siteId) {
          throw new SitesError('STALE_REVISION', 'siteId mismatch on edge', 409)
        }
        if (reqBaseRev !== undefined && curMeta.revision !== reqBaseRev) {
          throw new SitesError('STALE_REVISION', 'edge base revision mismatch', 409)
        }
        if (verified.revision < curMeta.revision) {
          if (curMeta.envDigest === envDigest) {
            sendJsonResponse(res, 200, { ok: true, idempotent: true, revision: curMeta.revision })
            return
          }
          throw new SitesError('STALE_REVISION', 'stale edge revision', 409)
        }
        if (encryptedEnvB64) await writeFileAtomic(join(dir, 'env.enc'), encryptedEnvB64)
        else rmSync(join(dir, 'env.enc'), { force: true })
        await writeFileAtomic(
          join(dir, 'meta.json'),
          JSON.stringify({
            ...curMeta,
            siteId: curMeta.siteId ?? reqSiteId ?? null,
            revision: verified.revision,
            envDigest,
            updatedAt: new Date().toISOString(),
          } satisfies StoredSiteMeta),
        )
        sendJsonResponse(res, 200, { ok: true, revision: verified.revision })
      })
      return
    }

    if (method === 'POST' && kind === 'rename') {
      let payload: { siteId?: unknown; newSlug?: unknown; expectedBaseRevision?: unknown }
      try {
        payload = JSON.parse(body.toString('utf8')) as typeof payload
      } catch {
        throw new SitesError('INVALID_INPUT', 'invalid rename json', 400)
      }
      const newSlug = validateSiteSlug(String(payload.newSlug ?? ''))
      const expectedBaseRevision =
        typeof payload.expectedBaseRevision === 'number'
          ? payload.expectedBaseRevision
          : verified.meta?.expectedBaseRevision
      const reqSiteId =
        verified.meta?.siteId ?? (typeof payload.siteId === 'string' ? payload.siteId : undefined)

      if (newSlug === slug) {
        sendJsonResponse(res, 200, { ok: true, slug })
        return
      }
      await withMultiSlugLock([slug, newSlug], async () => {
        const { meta: oldMeta, tombstone: oldTomb } = await readMetaAndTombstone(slug)
        const { meta: dstMeta, tombstone: dstTomb } = await readMetaAndTombstone(newSlug)

        if (
          oldTomb?.op === 'rename' &&
          oldTomb.revision === verified.revision &&
          oldTomb.renamedTo === newSlug &&
          (!oldTomb.siteId || !reqSiteId || oldTomb.siteId === reqSiteId) &&
          dstMeta?.revision === verified.revision &&
          (!dstMeta.siteId || !reqSiteId || dstMeta.siteId === reqSiteId)
        ) {
          sendJsonResponse(res, 200, { ok: true, idempotent: true, slug: newSlug, revision: verified.revision })
          return
        }

        const oldLiveRev =
          oldMeta && (!oldTomb || oldTomb.revision < oldMeta.revision) ? oldMeta.revision : 0
        if (!oldMeta || oldLiveRev <= 0) throw new SitesError('SITE_NOT_FOUND', 'source site missing on edge', 404)
        if (oldMeta.siteId && reqSiteId !== oldMeta.siteId) throw new SitesError('STALE_REVISION', 'siteId mismatch on edge', 409)
        if (expectedBaseRevision !== undefined && oldLiveRev !== expectedBaseRevision) {
          throw new SitesError('STALE_REVISION', 'edge base revision mismatch', 409)
        }
        if (dstMeta && (!dstTomb || dstTomb.revision < dstMeta.revision)) {
          throw new SitesError('SLUG_TAKEN', `子域名 "${newSlug}" 已被占用`, 409)
        }
        const effectiveCheckId = reqSiteId ?? oldMeta.siteId ?? undefined
        if (
          effectiveCheckId &&
          verified.revision <= (await maxSeenRevisionForSite(newSlug, dstMeta, dstTomb, effectiveCheckId))
        ) {
          throw new SitesError('STALE_REVISION', 'stale edge revision', 409)
        }
        const maxSeen = reqSiteId
          ? Math.max(
              oldMeta.revision,
              await maxSeenRevisionForSite(slug, oldMeta, oldTomb, reqSiteId),
              await maxSeenRevisionForSite(newSlug, dstMeta, dstTomb, reqSiteId),
            )
          : Math.max(oldMeta.revision, oldTomb?.revision ?? 0, dstMeta?.revision ?? 0, dstTomb?.revision ?? 0)
        if (verified.revision <= maxSeen) throw new SitesError('STALE_REVISION', 'stale edge revision', 409)

        const oldDir = siteDirOf(slug)
        const newDir = siteDirOf(newSlug)
        const oldEnvPath = join(oldDir, 'env.enc')
        const oldEnvRaw = existsSync(oldEnvPath) ? readFileSync(oldEnvPath) : null
        const oldMetaRaw = readFileSync(join(oldDir, 'meta.json'))
        const effectiveSiteId = oldMeta.siteId ?? reqSiteId ?? null
        const oldEnv = readDecryptedSiteEnvStrict(slug)
        const resealedEnv =
          Object.keys(oldEnv).length > 0 ? sealEdgeEnvMap(opts.secret, newSlug, oldEnv) : null
        const resolvedEnvDigest =
          oldMeta.envDigest ?? computeEnvMapDigest(oldEnv, effectiveSiteId ?? slug, opts.secret)

        rmSync(newDir, { recursive: true, force: true })
        renameSync(oldDir, newDir)

        try {
          const movedMeta: StoredSiteMeta = {
            ...oldMeta,
            siteId: effectiveSiteId,
            slug: newSlug,
            revision: verified.revision,
            envDigest: resolvedEnvDigest,
            updatedAt: new Date().toISOString(),
          }
          await writeFileAtomic(join(newDir, 'meta.json'), JSON.stringify(movedMeta))
          if (resealedEnv !== null) await writeFileAtomic(join(newDir, 'env.enc'), resealedEnv)
          else rmSync(join(newDir, 'env.enc'), { force: true })

          analytics.renameSlug(slug, newSlug)
          logsRing.renameSlug(slug, newSlug)
          realtimeHub.disconnectSlug(slug)
          realtimeHub.disconnectSlug(newSlug)
          await updateCustomDomainMapping(slug, null)
          if (movedMeta.customDomain) await updateCustomDomainMapping(newSlug, movedMeta.customDomain)
        } catch (err) {
          try {
            if (!existsSync(oldDir) && existsSync(newDir)) renameSync(newDir, oldDir)
            if (existsSync(oldDir)) {
              writeFileSync(join(oldDir, 'meta.json'), oldMetaRaw)
              if (oldEnvRaw !== null) writeFileSync(join(oldDir, 'env.enc'), oldEnvRaw)
              else rmSync(join(oldDir, 'env.enc'), { force: true })
            }
            analytics.renameSlug(newSlug, slug)
            logsRing.renameSlug(newSlug, slug)
            await updateCustomDomainMapping(newSlug, null)
            if (oldMeta.customDomain) await updateCustomDomainMapping(slug, oldMeta.customDomain)
          } catch (rollbackErr) {
            void rollbackErr
          }
          throw err
        }

        mkdirSync(oldDir, { recursive: true })
        const retiredRenameSiteId = oldMeta.siteId ?? reqSiteId ?? null
        await writeFileAtomic(
          join(oldDir, 'tombstone.json'),
          JSON.stringify({
            revision: verified.revision,
            deletedAt: new Date().toISOString(),
            siteId: retiredRenameSiteId,
            op: 'rename',
            renamedTo: newSlug,
          }),
        )
        await recordRetiredSiteRevision(slug, retiredRenameSiteId, verified.revision, 'rename', newSlug)
        sendJsonResponse(res, 200, { ok: true, slug: newSlug, revision: verified.revision })
      })
      return
    }

    if (method === 'PUT' && kind === 'site') {
      const decoded = decodeSiteBundle(body, maxSiteBytes)
      if (apiVersion === 1 && decoded.hasServerApi) {
        throw new SitesError('INVALID_BUNDLE', '包含服务端 API 的包必须通过 /v2 端点上传', 400)
      }
      const envelope: EdgeMetaEnvelopeExt = (verified.meta as EdgeMetaEnvelopeExt | null) ?? {
        title: slug,
        visibility: 'public',
        passwordSalt: null,
        passwordHash: null,
        spaMode: true,
      }
      const headerAllowIndexing =
        typeof envelope.allowIndexing === 'boolean'
          ? envelope.allowIndexing
          : extractAllowIndexingFromHeader(req.headers['x-oc-sites-meta'])

      await withSlugLock(slug, async () => {
        const dir = siteDirOf(slug)
        mkdirSync(join(dir, 'releases'), { recursive: true })
        const { meta: curMeta, tombstone } = await readMetaAndTombstone(slug)
        const liveRev =
          curMeta && (!tombstone || tombstone.revision < curMeta.revision) ? curMeta.revision : 0

        if (liveRev > 0 && curMeta) {
          if (
            (curMeta.siteId && envelope.siteId && curMeta.siteId !== envelope.siteId) ||
            (envelope.expectedBaseRevision === 0 && Boolean(curMeta.siteId) !== Boolean(envelope.siteId))
          ) {
            if (envelope.expectedBaseRevision === 0) {
              throw new SitesError('SLUG_TAKEN', `子域名 "${slug}" 已被占用`, 409)
            }
            throw new SitesError('STALE_REVISION', 'siteId mismatch on edge', 409)
          }
        }

        const siteMax = await maxSeenRevisionForSite(slug, curMeta, tombstone, envelope.siteId)
        if (verified.revision <= siteMax) {
          if (
            curMeta &&
            verified.revision === curMeta.revision &&
            curMeta.contentSha256 === decoded.contentSha256 &&
            (!tombstone || tombstone.revision < curMeta.revision) &&
            (!curMeta.siteId || !envelope.siteId || curMeta.siteId === envelope.siteId)
          ) {
            const effectiveId = curMeta.siteId ?? envelope.siteId ?? slug
            const diskDigest =
              curMeta.envDigest ??
              computeEnvMapDigest(readDecryptedSiteEnvStrict(slug), effectiveId, opts.secret)
            const needsEnvSync = envelope.envDigest !== undefined && envelope.envDigest !== diskDigest
            sendJsonResponse(res, 200, {
              ok: true,
              idempotent: true,
              revision: curMeta.revision,
              envDigest: diskDigest,
              ...(needsEnvSync ? { needsEnvSync: true } : {}),
            })
            return
          }
          throw new SitesError('STALE_REVISION', 'stale edge revision', 409)
        }
        if (envelope.expectedBaseRevision !== undefined && liveRev !== envelope.expectedBaseRevision) {
          throw new SitesError('STALE_REVISION', 'edge base revision mismatch', 409)
        }
        const nextDomain =
          envelope.customDomain !== undefined ? envelope.customDomain : (curMeta?.customDomain ?? null)
        if (nextDomain) {
          const holder = customDomainMap.get(nextDomain.toLowerCase())
          if (holder && holder !== slug) {
            throw new SitesError('DOMAIN_TAKEN', `自定义域名 "${nextDomain}" 已被占用`, 409)
          }
        }

        const diskEnvPath = join(dir, 'env.enc')
        const effectiveSiteId = envelope.siteId ?? curMeta?.siteId ?? slug
        const isSameLiveOwner = Boolean(
          liveRev > 0 && curMeta && (!envelope.siteId || !curMeta.siteId || curMeta.siteId === envelope.siteId),
        )
        let existingEnvDigest = ''
        if (!isSameLiveOwner) {
          rmSync(join(dir, 'data'), { recursive: true, force: true })
          rmSync(diskEnvPath, { force: true })
          rmSync(join(dir, 'analytics.json'), { force: true })
          rmSync(join(dir, 'deployments.json'), { force: true })
          analytics.deleteSlug(slug)
          logsRing.deleteSlug(slug)
          realtimeHub.disconnectSlug(slug)
        } else if (existsSync(diskEnvPath)) {
          existingEnvDigest =
            curMeta?.envDigest !== undefined
              ? curMeta.envDigest
              : computeEnvMapDigest(readDecryptedSiteEnvStrict(slug), effectiveSiteId, opts.secret)
        }

        const revName = `rev-${verified.revision}`
        const serverRevName = `${revName}-server`
        const tmpRelease = join(dir, 'releases', `.tmp-${revName}-${randomBytes(6).toString('hex')}`)
        const finalRelease = join(dir, 'releases', revName)
        const tmpServerDir = join(dir, 'releases', `.tmp-${serverRevName}-${randomBytes(6).toString('hex')}`)
        const finalServerDir = join(dir, 'releases', serverRevName)
        let serverFile: Buffer | null = null
        mkdirSync(tmpRelease, { recursive: true })
        try {
          for (const f of decoded.files) {
            if (f.path === SITE_SERVER_API_PATH) {
              serverFile = f.content
              continue
            }
            const targetFile = join(tmpRelease, f.path)
            mkdirSync(join(targetFile, '..'), { recursive: true })
            writeFileSync(targetFile, f.content)
          }
          rmSync(finalRelease, { recursive: true, force: true })
          renameSync(tmpRelease, finalRelease)

          if (serverFile) {
            mkdirSync(tmpServerDir, { recursive: true })
            writeFileSync(join(tmpServerDir, 'api.mjs'), serverFile)
            rmSync(finalServerDir, { recursive: true, force: true })
            renameSync(tmpServerDir, finalServerDir)
            const tmpSrvLink = join(dir, `.tmp-current-server-${randomBytes(6).toString('hex')}`)
            symlinkSync(join('releases', serverRevName), tmpSrvLink)
            renameSync(tmpSrvLink, join(dir, 'current-server'))
          } else {
            rmSync(join(dir, 'current-server'), { force: true })
          }

          if (envelope.envDigest === '' && existsSync(diskEnvPath)) {
            rmSync(diskEnvPath, { force: true })
            existingEnvDigest = ''
          }

          const resolvedAllowIndexing =
            headerAllowIndexing !== undefined
              ? headerAllowIndexing
              : isSameLiveOwner && curMeta?.allowIndexing !== undefined
                ? curMeta.allowIndexing
                : true

          const nextMeta: StoredSiteMeta = {
            siteId: envelope.siteId ?? curMeta?.siteId ?? null,
            slug,
            revision: verified.revision,
            title: envelope.title || slug,
            visibility: envelope.visibility,
            passwordSalt: envelope.passwordSalt,
            passwordHash: envelope.passwordHash,
            spaMode: envelope.spaMode,
            allowIndexing: resolvedAllowIndexing,
            customDomain: nextDomain,
            hasServerApi: Boolean(serverFile),
            envDigest: existingEnvDigest,
            previewAclVersion: Math.max(curMeta?.previewAclVersion ?? 1, envelope.previewAclVersion ?? 1),
            fileCount: decoded.fileCount,
            sizeBytes: decoded.sizeBytes,
            contentSha256: decoded.contentSha256,
            updatedAt: new Date().toISOString(),
          }
          await writeFileAtomic(join(dir, 'meta.json'), JSON.stringify(nextMeta))
          await updateCustomDomainMapping(slug, nextDomain)
          realtimeHub.disconnectOnAccessChange(slug, {
            visibility: nextMeta.visibility,
            passwordHash: nextMeta.passwordHash ?? null,
            previewAclVersion: nextMeta.previewAclVersion ?? 1,
          })

          const tmpLink = join(dir, `.tmp-current-${randomBytes(6).toString('hex')}`)
          symlinkSync(join('releases', revName), tmpLink)
          renameSync(tmpLink, join(dir, 'current'))
          rmSync(join(dir, 'tombstone.json'), { force: true })

          await recordDeploymentAndPruneReleases({
            siteDir: dir,
            isSameLiveOwner,
            entry: {
              revision: verified.revision,
              siteId: nextMeta.siteId ?? null,
              contentSha256: decoded.contentSha256,
              fileCount: decoded.fileCount,
              sizeBytes: decoded.sizeBytes,
              hasServerApi: Boolean(serverFile),
              serverApiSha256: decoded.serverApiSha256,
              publishedAt: nextMeta.updatedAt,
              actorUserId: envelope.deployActorId ?? null,
              actorLabel: envelope.deployActorLabel ?? null,
              note: envelope.deployNote ?? null,
              rollbackFromRevision: envelope.rollbackFromRevision ?? null,
            },
          })
        } catch (err) {
          rmSync(tmpRelease, { recursive: true, force: true })
          rmSync(tmpServerDir, { recursive: true, force: true })
          throw err
        }
        const needsEnvSync = envelope.envDigest !== undefined && envelope.envDigest !== existingEnvDigest
        sendJsonResponse(res, 200, {
          ok: true,
          revision: verified.revision,
          envDigest: existingEnvDigest,
          ...(needsEnvSync ? { needsEnvSync: true } : {}),
        })
      })
      return
    }

    if (method === 'PATCH' && kind === 'meta') {
      let bodyPayload: (EdgeMetaEnvelopeExt & { encryptedEnvB64?: unknown }) | null = null
      if (body.length > 0) {
        try {
          bodyPayload = JSON.parse(body.toString('utf8')) as EdgeMetaEnvelopeExt & { encryptedEnvB64?: unknown }
        } catch {
          throw new SitesError('INVALID_INPUT', 'invalid meta json', 400)
        }
      }
      const envelope = (verified.meta as EdgeMetaEnvelopeExt | null) ?? bodyPayload
      if (!envelope) throw new SitesError('INVALID_INPUT', 'missing meta envelope', 400)
      const incomingAllowIndexing =
        typeof bodyPayload?.allowIndexing === 'boolean'
          ? bodyPayload.allowIndexing
          : typeof envelope.allowIndexing === 'boolean'
            ? envelope.allowIndexing
            : extractAllowIndexingFromHeader(req.headers['x-oc-sites-meta'])

      const bodyEncryptedEnvB64 =
        typeof bodyPayload?.encryptedEnvB64 === 'string' ? bodyPayload.encryptedEnvB64 : undefined
      if (bodyEncryptedEnvB64) unsealEdgeEnvMap(opts.secret, slug, bodyEncryptedEnvB64)

      await withSlugLock(slug, async () => {
        const dir = siteDirOf(slug)
        const { meta: curMeta, tombstone } = await readMetaAndTombstone(slug)
        const siteMax = await maxSeenRevisionForSite(slug, curMeta, tombstone, envelope.siteId)
        if (!curMeta || (tombstone && tombstone.revision >= curMeta.revision)) {
          if (verified.revision <= siteMax) throw new SitesError('STALE_REVISION', 'stale edge revision', 409)
          throw new SitesError('SITE_NOT_FOUND', 'site missing on edge', 404)
        }
        if (curMeta.siteId && envelope.siteId && curMeta.siteId !== envelope.siteId) {
          throw new SitesError('STALE_REVISION', 'siteId mismatch on edge', 409)
        }
        if (verified.revision <= siteMax) {
          if (
            verified.revision === curMeta.revision &&
            (!curMeta.siteId || !envelope.siteId || curMeta.siteId === envelope.siteId) &&
            curMeta.title === envelope.title &&
            curMeta.visibility === envelope.visibility &&
            curMeta.passwordHash === envelope.passwordHash &&
            curMeta.spaMode === envelope.spaMode &&
            (incomingAllowIndexing === undefined ||
              (curMeta.allowIndexing !== false) === incomingAllowIndexing) &&
            (envelope.customDomain === undefined ||
              (curMeta.customDomain ?? null) === envelope.customDomain) &&
            (envelope.envDigest === undefined || (curMeta.envDigest ?? '') === envelope.envDigest) &&
            (envelope.previewAclVersion === undefined ||
              (curMeta.previewAclVersion ?? 1) >= envelope.previewAclVersion)
          ) {
            sendJsonResponse(res, 200, { ok: true, idempotent: true, revision: curMeta.revision })
            return
          }
          throw new SitesError('STALE_REVISION', 'stale edge revision', 409)
        }
        if (envelope.expectedBaseRevision !== undefined && curMeta.revision !== envelope.expectedBaseRevision) {
          throw new SitesError('STALE_REVISION', 'edge base revision mismatch', 409)
        }
        const nextDomain =
          envelope.customDomain !== undefined ? envelope.customDomain : (curMeta.customDomain ?? null)
        if (nextDomain) {
          const holder = customDomainMap.get(nextDomain.toLowerCase())
          if (holder && holder !== slug) {
            throw new SitesError('DOMAIN_TAKEN', `自定义域名 "${nextDomain}" 已被占用`, 409)
          }
        }
        if (bodyEncryptedEnvB64 !== undefined) {
          if (bodyEncryptedEnvB64 === '') rmSync(join(dir, 'env.enc'), { force: true })
          else await writeFileAtomic(join(dir, 'env.enc'), bodyEncryptedEnvB64)
        }
        const nextMeta: StoredSiteMeta = {
          ...curMeta,
          siteId: curMeta.siteId ?? envelope.siteId ?? null,
          revision: verified.revision,
          title: envelope.title || curMeta.slug,
          visibility: envelope.visibility,
          passwordSalt: envelope.passwordSalt,
          passwordHash: envelope.passwordHash,
          spaMode: envelope.spaMode,
          allowIndexing:
            incomingAllowIndexing !== undefined
              ? incomingAllowIndexing
              : curMeta.allowIndexing !== false,
          customDomain: nextDomain,
          hasServerApi:
            envelope.hasServerApi !== undefined ? envelope.hasServerApi : Boolean(curMeta.hasServerApi),
          envDigest: envelope.envDigest !== undefined ? envelope.envDigest : (curMeta.envDigest ?? ''),
          previewAclVersion: Math.max(curMeta.previewAclVersion ?? 1, envelope.previewAclVersion ?? 1),
          updatedAt: new Date().toISOString(),
        }
        await writeFileAtomic(join(dir, 'meta.json'), JSON.stringify(nextMeta))
        await updateCustomDomainMapping(slug, nextDomain)
        realtimeHub.disconnectOnAccessChange(slug, {
          visibility: nextMeta.visibility,
          passwordHash: nextMeta.passwordHash ?? null,
          previewAclVersion: nextMeta.previewAclVersion ?? 1,
        })
        sendJsonResponse(res, 200, { ok: true, revision: verified.revision })
      })
      return
    }

    if (method === 'DELETE' && kind === 'site') {
      await withSlugLock(slug, async () => {
        const dir = siteDirOf(slug)
        mkdirSync(dir, { recursive: true })
        const { meta: curMeta, tombstone } = await readMetaAndTombstone(slug)
        const reqSiteId = verified.meta?.siteId
        const liveRev =
          curMeta && (!tombstone || tombstone.revision < curMeta.revision) ? curMeta.revision : 0
        if (liveRev > 0 && curMeta && curMeta.siteId && reqSiteId && curMeta.siteId !== reqSiteId) {
          throw new SitesError('STALE_REVISION', 'siteId mismatch on edge', 409)
        }
        const siteMax = await maxSeenRevisionForSite(slug, curMeta, tombstone, reqSiteId)
        if (liveRev === 0 && tombstone) {
          if (tombstone.siteId && reqSiteId && tombstone.siteId !== reqSiteId) {
            throw new SitesError('STALE_REVISION', 'siteId mismatch on edge', 409)
          }
          if (verified.revision <= siteMax) {
            await updateCustomDomainMapping(slug, null)
            analytics.deleteSlug(slug)
            logsRing.deleteSlug(slug)
            realtimeHub.disconnectSlug(slug)
            await purgeSiteRuntimeArtifacts(dir)
            await recordRetiredSiteRevision(
              slug,
              tombstone.siteId ?? reqSiteId ?? null,
              tombstone.revision,
              tombstone.op ?? 'delete',
              tombstone.renamedTo ?? null,
            )
            sendJsonResponse(res, 200, { ok: true, idempotent: true, revision: siteMax })
            return
          }
        }
        if (verified.revision <= siteMax) throw new SitesError('STALE_REVISION', 'stale edge revision', 409)
        await updateCustomDomainMapping(slug, null)
        analytics.deleteSlug(slug)
        logsRing.deleteSlug(slug)
        realtimeHub.disconnectSlug(slug)
        const retiredDeleteSiteId = curMeta?.siteId ?? reqSiteId ?? null
        await purgeSiteRuntimeArtifacts(dir)
        await recordRetiredSiteRevision(slug, retiredDeleteSiteId, verified.revision, 'delete', null)
        await writeFileAtomic(
          join(dir, 'tombstone.json'),
          JSON.stringify({
            revision: verified.revision,
            deletedAt: new Date().toISOString(),
            siteId: retiredDeleteSiteId,
            op: 'delete',
          }),
        )
        sendJsonResponse(res, 200, { ok: true, revision: verified.revision })
      })
      return
    }

    sendJsonResponse(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed' } })
  }

  function resolveClientIp(req: IncomingMessage): string {
    const remoteIp = req.socket.remoteAddress
    const forwardedRealIp =
      isLoopbackIp(remoteIp) && typeof req.headers['x-real-ip'] === 'string'
        ? req.headers['x-real-ip'].trim()
        : ''
    return forwardedRealIp || remoteIp || 'unknown'
  }

  async function handlePublicSite(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : ''
    const slug = resolveSlugByHost(hostHeader)
    if (!slug) {
      sendSiteHtml(res, 404, renderStatusHtml('站点不存在', '未找到对应的托管站点域名。'))
      return
    }

    const method = req.method ?? 'GET'
    const isHttps =
      req.headers['x-forwarded-proto'] === 'https' ||
      (req.socket as { encrypted?: boolean }).encrypted === true

    if (method === 'GET' && url.pathname === '/__oc_site_preview_bootstrap') {
      const rawCode = url.searchParams.get('code') ?? undefined
      const previewFiles = await resolveSiteFiles(slug, true)
      const payload = previewFiles
        ? verifySitePreviewToken({
            secret: opts.secret,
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
        !consumePreviewBootNonce(payload.nonce, payload.expSec)
      ) {
        sendSiteHtml(
          res,
          401,
          renderStatusHtml('预览授权无效', '预览令牌已失效或已使用，请回到站点页面重新打开实时编辑。'),
          true,
          true,
        )
        return
      }
      const sessExpSec = Math.floor(Date.now() / 1000) + SITE_PREVIEW_TTL_SEC
      const sessionCookieToken = signSitePreviewToken({
        secret: opts.secret,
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
      return
    }

    if (method === 'GET' && url.pathname === '/__oc_site_preview_bridge.js') {
      const previewFiles = await resolveSiteFiles(slug, true)
      const session = previewFiles ? resolvePreviewSession(req, slug, previewFiles.meta) : null
      if (!session) {
        res.statusCode = 404
        res.setHeader('Cache-Control', 'no-store')
        res.end('not found')
        return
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
      return
    }

    const previewCandidate = await resolveSiteFiles(slug, true)
    const previewSession = previewCandidate
      ? resolvePreviewSession(req, slug, previewCandidate.meta)
      : null
    const active = previewSession ? previewCandidate : await isSiteServable(slug)
    if (!active) {
      sendSiteHtml(res, 404, renderStatusHtml('站点暂不可访问', '该站点尚未发布、已下线或已被删除。'))
      return
    }
    const { meta, currentReal, serverEntryReal } = active
    const visitorIp = resolveClientIp(req)
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : ''
    const referer = typeof req.headers.referer === 'string' ? req.headers.referer : undefined
    const isApiRequest = url.pathname === '/api' || url.pathname.startsWith('/api/')
    const indexingAllowed = isSiteIndexingAllowed(meta)
    const noIndex = !indexingAllowed
    const isProtected = meta.visibility !== 'public' || Boolean(previewSession)

    if (
      (method === 'GET' || method === 'HEAD') &&
      url.pathname === '/robots.txt' &&
      meta.visibility !== 'public' &&
      !previewSession
    ) {
      serveRobotsTxtResponse(res, method, false, 'no-store', true)
      return
    }

    if (meta.visibility === 'password' && !previewSession) {
      if (method === 'POST' && url.pathname === '/__oc_site_unlock') {
        const limitKey = `${visitorIp}:${slug}`
        const nowMs = Date.now()
        let rec = unlockFailures.get(limitKey)
        if (!rec || rec.resetAt <= nowMs) {
          rec = { count: 0, inflight: 0, resetAt: nowMs + UNLOCK_WINDOW_MS }
          if (unlockFailures.size >= MAX_UNLOCK_FAIL_CACHE) {
            for (const [k, v] of unlockFailures) {
              if (
                (v.resetAt <= nowMs && v.inflight <= 0) ||
                (v.inflight <= 0 && unlockFailures.size >= MAX_UNLOCK_FAIL_CACHE)
              ) {
                unlockFailures.delete(k)
              }
              if (unlockFailures.size < MAX_UNLOCK_FAIL_CACHE * 0.8) break
            }
          }
          unlockFailures.set(limitKey, rec)
        }
        if (rec.count >= UNLOCK_MAX_FAILS) {
          sendSiteHtml(
            res,
            429,
            renderUnlockHtml({ title: meta.title, redirectPath: '/', errorMsg: '尝试次数过多，请 5 分钟后再试' }),
            true,
            true,
          )
          return
        }

        rec.inflight += 1
        let rateLimited = false
        let redirectPath = '/'
        try {
          const form = new URLSearchParams((await readBodyLimited(req, MAX_UNLOCK_BODY_BYTES)).toString('utf8'))
          const password = form.get('password') ?? ''
          redirectPath = sanitizeRedirectTarget(form.get('redirect'))
          const curBeforeVerify = unlockFailures.get(limitKey)
          if (curBeforeVerify && curBeforeVerify.resetAt > Date.now() && curBeforeVerify.count >= UNLOCK_MAX_FAILS) {
            rateLimited = true
          } else if (
            meta.passwordSalt &&
            meta.passwordHash &&
            (await verifySitePasswordAsync(password, meta.passwordSalt, meta.passwordHash))
          ) {
            unlockFailures.delete(limitKey)
            const expSec = Math.floor(Date.now() / 1000) + cookieTtlSec
            const cookieParts = [
              `${SITE_AUTH_COOKIE_NAME}=${signSiteCookie(slug, meta.passwordHash, expSec)}`,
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
            return
          } else {
            let cur = unlockFailures.get(limitKey)
            const nowAfter = Date.now()
            if (!cur || cur.resetAt <= nowAfter) {
              rec.count = 0
              rec.resetAt = nowAfter + UNLOCK_WINDOW_MS
              cur = rec
              unlockFailures.set(limitKey, cur)
            }
            if (cur.count >= UNLOCK_MAX_FAILS) {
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
          return
        }
        sendSiteHtml(
          res,
          401,
          renderUnlockHtml({ title: meta.title, redirectPath, errorMsg: '口令不正确，请重试' }),
          true,
          true,
        )
        return
      }

      const authed =
        meta.passwordHash !== null &&
        verifySiteCookie(slug, meta.passwordHash, parseCookies(req.headers.cookie)[SITE_AUTH_COOKIE_NAME])
      if (!authed) {
        if (isApiRequest) {
          res.statusCode = 401
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.setHeader('Cache-Control', 'private, no-store')
          res.setHeader('Vary', 'Cookie')
          setPublicSiteSecurityHeaders(res, true)
          res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '该站点受口令保护' } }))
          return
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
        return
      }
    }

    const publicCtx: PublicSiteRequestCtx = {
      slug,
      method,
      isHttps,
      hostHeader,
      visitorIp,
      userAgent,
      referer,
      isApiRequest,
      indexingAllowed,
      noIndex,
      isProtected,
      previewSession,
      meta,
      currentReal,
      serverEntryReal,
      baseDomain,
      controlPlaneOrigin: resolveControlPlaneOriginForSlug(dataRoot, controlPlaneOrigin, slug),
      edgeSecret: opts.secret,
      allowPrivateFetchForTest: Boolean(opts.allowPrivateFetchForTest),
      analytics,
      logsRing,
      realtimeHub,
      siteDirOf,
      readDecryptedSiteEnvStrict,
    }
    if (await tryHandlePublicSpecialRoute(req, res, url, publicCtx)) return
    await handlePublicStaticRequest(req, res, url, publicCtx)
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const pathname = url.pathname

      if (
        pathname === `${SITE_EDGE_PREFIX}/healthz` ||
        pathname.startsWith(`${SITE_EDGE_PREFIX}/`) ||
        pathname === `${SITE_EDGE_V2_PREFIX}/healthz` ||
        pathname.startsWith(`${SITE_EDGE_V2_PREFIX}/`)
      ) {
        await handleControlApi(req, res, url)
        return
      }

      if (pathname === '/internal/tls-ask') {
        if (trustLoopback && !isLoopbackIp(req.socket.remoteAddress)) {
          res.statusCode = 403
          res.end('forbidden')
          return
        }
        const domain = url.searchParams.get('domain') ?? ''
        const slug = resolveSlugByHost(domain)
        if (!slug || !(await isSiteServable(slug))) {
          res.statusCode = 404
          res.end('denied')
          return
        }
        res.statusCode = 200
        res.end('ok')
        return
      }

      await handlePublicSite(req, res, url)
    })().catch((err) => {
      if (res.headersSent || res.writableEnded) {
        res.destroy()
        return
      }
      if (err instanceof SitesError) {
        sendJsonResponse(res, err.status, {
          error: { code: err.code, message: err.message, retryable: err.retryable },
        })
        return
      }
      sendJsonResponse(res, 500, { error: { code: 'INTERNAL', message: 'internal error' } })
    })
  })

  return {
    server,
    listen() {
      const bind = opts.bind ?? '127.0.0.1'
      const port = opts.port ?? 18980
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, bind, () => {
          server.removeListener('error', reject)
          const addr = server.address()
          resolve(!addr || typeof addr === 'string' ? { port, address: bind } : { port: addr.port, address: addr.address })
        })
      })
    },
    async close() {
      clearInterval(sweepTimer)
      realtimeHub.close()
      analytics.close()
      if (!server.listening) return
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

let isEntrypoint = false
if (typeof process.argv[1] === 'string') {
  try {
    isEntrypoint = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    isEntrypoint = import.meta.url === pathToFileURL(process.argv[1]).href
  }
}

if (isEntrypoint) {
  const edgeEnv = process.env
  const secret = (edgeEnv.OC_SITES_EDGE_SECRET ?? '').trim()
  if (secret.length < 32) {
    console.error('[sites-edge] OC_SITES_EDGE_SECRET must be at least 32 characters')
    process.exit(1)
  }
  const bind = process.env.OC_SITES_EDGE_BIND?.trim() || '127.0.0.1'
  const port = Number.parseInt(process.env.OC_SITES_EDGE_PORT?.trim() || '18980', 10)
  const dataRoot = process.env.OC_SITES_EDGE_DATA_ROOT?.trim() || '/var/lib/openclaude-sites'
  const baseDomain = process.env.OC_SITES_BASE_DOMAIN?.trim() || 'congjianai.com'
  const maxSiteBytes = Number.parseInt(
    process.env.OC_SITES_MAX_SITE_BYTES?.trim() || String(DEFAULT_SITE_MAX_TOTAL_BYTES),
    10,
  )
  const controlPlaneOrigin = edgeEnv.OC_SITES_CONTROL_ORIGIN?.trim() || undefined

  const edge = createSitesEdgeServer({ bind, port, dataRoot, baseDomain, secret, maxSiteBytes, controlPlaneOrigin })
  const addr = await edge.listen()
  console.log(`[sites-edge] listening on http://${addr.address}:${addr.port} baseDomain=${baseDomain} dataRoot=${dataRoot}`)
  const shutdown = () => {
    void edge.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
