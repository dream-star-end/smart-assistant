import { type IncomingMessage, type ServerResponse, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import {
  type EdgeMetaEnvelope,
  SITE_EDGE_PREFIX,
  SITE_EDGE_V2_PREFIX,
  type SiteAnalyticsResponse,
  type SiteDbInspectResponse,
  type SiteDbQueryResponse,
  type SiteVisibility,
  SitesError,
  signEdgeHeaders,
} from './types.js'
import type { EdgeDeploymentListResponse } from './edgeDeployments.js'
import {
  type EdgeHealthzResponse, type EnhancedSiteAnalyticsResponse, SITE_DB_MAX_BACKUP_BYTES,
  type SiteCronInvokeResult, type SiteDbRestoreResult, type SiteLogsResponse,
} from './edgeSharedTypes.js'

export interface EdgeSiteStatusMeta {
  siteId?: string | null
  title: string
  visibility: SiteVisibility
  passwordSalt: string | null
  passwordHash: string | null
  spaMode: boolean
  allowIndexing?: boolean
  customDomain: string | null
  hasServerApi: boolean
  envDigest?: string
  previewAclVersion?: number
  fileCount: number
  sizeBytes: number
  contentSha256: string
}

export interface EdgeSiteTombstoneInfo {
  revision: number
  siteId: string | null
  op: 'delete' | 'rename'
  renamedTo: string | null
}

export interface EdgeSiteRetiredInfo {
  siteId: string
  revision: number
  op: 'delete' | 'rename'
  renamedTo: string | null
}

export interface EdgeSiteStatus {
  exists: boolean
  revision: number
  tombstoneRevision: number
  tombstone?: EdgeSiteTombstoneInfo
  retired?: EdgeSiteRetiredInfo
  meta?: EdgeSiteStatusMeta
}

export interface SitesEdgeClient {
  pushBundle(args: {
    slug: string
    revision: number
    gzippedBundle: Buffer
    meta: EdgeMetaEnvelope
    hasServerApi?: boolean
  }): Promise<{ needsEnvSync?: boolean; envDigest?: string }>
  pullBundle?(args: {
    slug: string
    siteId?: string
    expectedRevision?: number
  }): Promise<Buffer>
  updateMeta(args: {
    slug: string
    revision: number
    meta: EdgeMetaEnvelope
    encryptedEnvB64?: string
  }): Promise<void>
  syncEnv?(args: {
    slug: string
    siteId: string
    revision: number
    expectedBaseRevision: number
    envDigest: string
    encryptedEnvB64: string
  }): Promise<void>
  deleteSite(args: {
    slug: string
    siteId?: string
    revision: number
  }): Promise<void>
  renameSite(args: {
    slug: string
    siteId?: string
    newSlug: string
    revision: number
    expectedBaseRevision: number
  }): Promise<void>
  getAnalytics(args: {
    slug: string
    siteId?: string
    expectedRevision?: number
    days?: number
  }): Promise<EnhancedSiteAnalyticsResponse & SiteAnalyticsResponse>
  inspectDb(args: {
    slug: string
    siteId?: string
    expectedRevision?: number
    table?: string
    limit?: number
  }): Promise<SiteDbInspectResponse>
  executeDbSql(args: {
    slug: string
    siteId?: string
    expectedRevision?: number
    sql: string
    params?: unknown[]
    readOnly?: boolean
    limit?: number
  }): Promise<SiteDbQueryResponse & { rowCount?: number; durationMs?: number }>
  getSiteStatus(args: { slug: string; siteId?: string }): Promise<EdgeSiteStatus>
  getHealthz?(args?: { probe?: boolean }): Promise<EdgeHealthzResponse>
  getSiteLogs?(args: { slug: string; siteId?: string; expectedRevision?: number; limit?: number; level?: 'all' | 'error' | 'warn' | 'info' }): Promise<SiteLogsResponse>
  downloadDbBackup?(args: { slug: string; siteId?: string; expectedRevision?: number }): Promise<Buffer>
  restoreSiteDb?(args: { slug: string; siteId?: string; expectedRevision?: number; buffer: Buffer }): Promise<SiteDbRestoreResult>
  invokeSiteCron?(args: { slug: string; siteId?: string; expectedRevision?: number; path: string; jobId?: string }): Promise<SiteCronInvokeResult>
  listDeployments?(args: {
    slug: string
    siteId?: string
    expectedRevision?: number
  }): Promise<EdgeDeploymentListResponse>
  pullDeploymentBundle?(args: {
    slug: string
    siteId?: string
    expectedRevision?: number
    targetRevision: number
  }): Promise<Buffer>
}

const EDGE_REQUEST_TIMEOUT_MS = 30_000
const EDGE_CRON_REQUEST_TIMEOUT_MS = 65_000
export const EDGE_BUNDLE_PUSH_MIN_TIMEOUT_MS = 120_000
export const EDGE_BUNDLE_PUSH_MAX_TIMEOUT_MS = 210_000
export const EDGE_TRANSFER_REQUEST_TIMEOUT_MS = 120_000
const MAX_RESPONSE_BODY_BYTES = 1024 * 1024
export const MAX_BUNDLE_RESPONSE_BYTES = 128 * 1024 * 1024
const MAX_DB_BACKUP_RESPONSE_BYTES = SITE_DB_MAX_BACKUP_BYTES

export function computeEdgeBundlePushTimeoutMs(bundleBytes: number): number {
  const safeBytes = Number.isFinite(bundleBytes) && bundleBytes > 0 ? bundleBytes : 0
  const estimatedMs = 60_000 + Math.ceil((safeBytes / (1024 * 1024)) * 45_000)
  return Math.max(EDGE_BUNDLE_PUSH_MIN_TIMEOUT_MS, Math.min(EDGE_BUNDLE_PUSH_MAX_TIMEOUT_MS, estimatedMs))
}

function resolveEdgeTransferTimeoutMs(
  opts: { timeoutMs?: number; transferTimeoutMs?: number },
  computedMs: number,
): number {
  if (opts.transferTimeoutMs !== undefined) return opts.transferTimeoutMs
  return opts.timeoutMs ?? computedMs
}

function makeIdentityMeta(args: { siteId?: string; expectedRevision?: number; envDigest?: string }): EdgeMetaEnvelope | undefined {
  if (!args.siteId && args.expectedRevision === undefined && args.envDigest === undefined) {
    return undefined
  }
  return {
    ...(args.siteId ? { siteId: args.siteId } : {}),
    title: '',
    visibility: 'public',
    passwordSalt: null,
    passwordHash: null,
    spaMode: true,
    ...(args.envDigest !== undefined ? { envDigest: args.envDigest } : {}),
    ...(args.expectedRevision !== undefined ? { expectedBaseRevision: args.expectedRevision } : {}),
  }
}

interface SignedRequestArgs {
  prefix?: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  subPath: string
  query?: string
  revision: number
  body: Buffer
  contentType?: string
  meta?: EdgeMetaEnvelope
  maxResponseBytes?: number
  requestTimeoutMs?: number
}

type SendSignedTextFn = (args: SignedRequestArgs) => Promise<string>
type SendSignedBufferFn = (args: SignedRequestArgs) => Promise<Buffer>

const CONFLICT_ERROR_MAP: Readonly<
  Record<string, { code: 'DOMAIN_TAKEN' | 'SLUG_TAKEN' | 'SLUG_BUSY'; fallback: string; retryable: boolean }>
> = {
  DOMAIN_TAKEN: { code: 'DOMAIN_TAKEN', fallback: '该自定义域名已被占用', retryable: false },
  SLUG_TAKEN: { code: 'SLUG_TAKEN', fallback: '该子域名已被占用', retryable: false },
  SLUG_BUSY: { code: 'SLUG_BUSY', fallback: '站点请求繁忙', retryable: true },
}

function parseEdgeErrorBody(rawBuf: Buffer): { code: string; message: string } {
  try {
    const parsed = JSON.parse(rawBuf.toString('utf8')) as { error?: { code?: string; message?: string } }
    return { code: parsed.error?.code ?? '', message: parsed.error?.message ?? '' }
  } catch (err) {
    void err
    return { code: '', message: '' }
  }
}

function throwEdgeHttpError(status: number, rawBuf: Buffer): never {
  const { code: parsedCode, message: parsedMsg } = parseEdgeErrorBody(rawBuf)
  if (status === 409) {
    const conflict = CONFLICT_ERROR_MAP[parsedCode]
    if (conflict) {
      throw new SitesError(conflict.code, parsedMsg || conflict.fallback, 409, conflict.retryable)
    }
    throw new SitesError('STALE_REVISION', parsedMsg || '站点存在更晚的发布版本，请刷新后重试', 409, false)
  }
  if (status === 429) {
    throw new SitesError('SLUG_BUSY', parsedMsg || '站点请求繁忙，请稍后重试', 429, true)
  }
  if (status >= 400 && status < 500) {
    const mappedCode =
      parsedCode === 'SITE_NOT_FOUND' || parsedCode === 'SITE_DB_NOT_FOUND'
        ? 'SITE_NOT_FOUND'
        : 'INVALID_INPUT'
    throw new SitesError(mappedCode, parsedMsg || `边缘节点拒绝请求 (HTTP ${status})`, status, false)
  }
  throw new SitesError('EDGE_UNAVAILABLE', parsedMsg || `站点边缘节点异常 (HTTP ${status})`, 502, true)
}

function writeProxyResponseHeaders(
  res: ServerResponse,
  upRes: IncomingMessage,
  noIndex?: boolean,
): number {
  const status = upRes.statusCode ?? 502
  const ct = String(upRes.headers['content-type'] ?? 'application/json; charset=utf-8')
  const isSse = ct.toLowerCase().includes('text/event-stream')
  res.statusCode = status
  res.setHeader('Content-Type', ct)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (noIndex) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
  if (isSse) {
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders?.()
  } else {
    res.setHeader('Cache-Control', 'no-store')
  }
  return status
}

function pipeProxyUpstreamResponse(
  upRes: IncomingMessage,
  res: ServerResponse,
  noIndex: boolean | undefined,
  finish: (status: number) => void,
  onActivity?: () => void,
): void {
  const status = writeProxyResponseHeaders(res, upRes, noIndex)
  if (res.writableEnded || res.destroyed) {
    upRes.destroy()
    finish(499)
    return
  }

  let waitingDrain = false
  const onDrain = () => {
    waitingDrain = false
    if (!upRes.destroyed) upRes.resume()
  }
  const cleanup = () => {
    res.removeListener('drain', onDrain)
    res.removeListener('close', onDownstreamClose)
    res.removeListener('error', onDownstreamClose)
  }
  const onDownstreamClose = () => {
    cleanup()
    if (!res.writableEnded) {
      upRes.destroy()
      finish(499)
    }
  }
  res.once('close', onDownstreamClose)
  res.once('error', onDownstreamClose)

  upRes.on('data', (chunk: Buffer) => {
    onActivity?.()
    if (res.writableEnded || res.destroyed) {
      upRes.destroy()
      return
    }
    if (!res.write(chunk) && !waitingDrain && !res.writableEnded && !res.destroyed) {
      waitingDrain = true
      upRes.pause()
      res.once('drain', onDrain)
    }
  })
  upRes.once('end', () => {
    cleanup()
    if (!res.writableEnded && !res.destroyed) res.end()
    finish(status)
  })
  upRes.once('error', () => {
    cleanup()
    if (!res.writableEnded && !res.destroyed) res.destroy()
    finish(502)
  })
}

function handleProxyUpstreamError(res: ServerResponse, err: Error): void {
  if (!res.headersSent && !res.writableEnded) {
    res.statusCode = 502
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(
      JSON.stringify({
        error: { code: 'EDGE_UNAVAILABLE', message: `AI 代理请求失败: ${err.message}` },
      }),
    )
  } else if (!res.writableEnded) {
    res.end()
  }
}

const DEFAULT_STREAMING_PROXY_MAX_WALL_MS = 270_000

function createStreamingProxyTimers(
  idleTimeoutMs: number,
  maxWallMs: number,
  onTimeout: (reason: string) => void,
): { resetIdle: () => void; clearAll: () => void } {
  let cleared = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const wallTimer = setTimeout(() => onTimeout('upstream AI max duration exceeded'), maxWallMs)
  wallTimer.unref()
  const resetIdle = () => {
    if (cleared) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => onTimeout('upstream AI timeout'), idleTimeoutMs)
    idleTimer.unref()
  }
  const clearAll = () => {
    cleared = true
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    clearTimeout(wallTimer)
  }
  resetIdle()
  return { resetIdle, clearAll }
}

export function proxyControlPlaneStreamingPost(args: {
  targetUrl: string
  authorization: string
  body: Buffer
  accept?: string
  slug: string
  origin: string
  res: ServerResponse
  noIndex?: boolean
  /** First-byte / inter-chunk idle timeout in ms (resets whenever upstream yields data). */
  timeoutMs?: number
  /** Hard overall wall-clock ceiling in ms to bound runaway streams. */
  maxWallMs?: number
}): Promise<number> {
  const target = new URL(args.targetUrl)
  const doReq = target.protocol === 'https:' ? httpsRequest : httpRequest
  const idleTimeoutMs = args.timeoutMs ?? 60_000
  const maxWallMs = args.maxWallMs ?? Math.max(idleTimeoutMs, DEFAULT_STREAMING_PROXY_MAX_WALL_MS)

  return new Promise<number>((resolveStatus) => {
    let settled = false
    let upstreamRes: IncomingMessage | null = null
    const finish = (status: number) => {
      if (settled) return
      settled = true
      timers.clearAll()
      args.res.removeListener('close', onClientClose)
      if (status === 499 && !upstreamReq.destroyed) {
        upstreamReq.destroy()
      }
      resolveStatus(status)
    }

    const timers = createStreamingProxyTimers(idleTimeoutMs, maxWallMs, (reason) => {
      if (settled) return
      const err = new Error(reason)
      if (upstreamRes) upstreamRes.destroy(err)
      else handleProxyUpstreamError(args.res, err)
      upstreamReq.destroy(err)
      if (!args.res.writableEnded && !args.res.destroyed) args.res.destroy()
      finish(502)
    })

    const upstreamReq = doReq(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method: 'POST',
        path: target.pathname + target.search,
        headers: {
          authorization: args.authorization,
          origin: args.origin,
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(args.body.length),
          accept: args.accept || 'text/event-stream, application/json',
          'x-oc-site-slug': args.slug,
        },
      },
      (upRes) => {
        upstreamRes = upRes
        timers.resetIdle()
        pipeProxyUpstreamResponse(upRes, args.res, args.noIndex, finish, timers.resetIdle)
      },
    )

    const onClientClose = () => {
      if (!args.res.writableEnded) {
        upstreamRes?.destroy()
        upstreamReq.destroy()
        finish(499)
      }
    }
    args.res.once('close', onClientClose)
    upstreamReq.on('error', (err) => {
      handleProxyUpstreamError(args.res, err)
      finish(502)
    })
    upstreamReq.write(args.body)
    upstreamReq.end()
  })
}

async function probeEdgeHealthz(
  sendSigned: SendSignedTextFn,
  args?: { probe?: boolean },
): Promise<EdgeHealthzResponse> {
  const raw = await sendSigned({
    method: 'GET',
    subPath: '/healthz',
    ...(args?.probe ? { query: 'probe=1' } : {}),
    revision: 1,
    body: Buffer.alloc(0),
  })
  return JSON.parse(raw) as EdgeHealthzResponse
}

async function fetchEdgeSiteLogs(
  sendSigned: SendSignedTextFn,
  args: {
    slug: string
    siteId?: string
    expectedRevision?: number
    limit?: number
    level?: 'all' | 'error' | 'warn' | 'info'
  },
): Promise<SiteLogsResponse> {
  const params = new URLSearchParams()
  params.set('limit', String(Math.max(1, Math.min(200, Math.trunc(args.limit || 100)))))
  params.set('level', args.level ?? 'all')
  const raw = await sendSigned({
    method: 'GET',
    subPath: `/sites/${encodeURIComponent(args.slug)}/logs`,
    query: params.toString(),
    revision: 1,
    body: Buffer.alloc(0),
    meta: makeIdentityMeta({ siteId: args.siteId, expectedRevision: args.expectedRevision }),
  })
  return JSON.parse(raw) as SiteLogsResponse
}

async function fetchEdgeDbBackup(
  sendSignedBuffer: SendSignedBufferFn,
  args: { slug: string; siteId?: string; expectedRevision?: number },
  requestTimeoutMs?: number,
): Promise<Buffer> {
  return sendSignedBuffer({
    method: 'GET',
    subPath: `/sites/${encodeURIComponent(args.slug)}/db/backup`,
    revision: 1,
    body: Buffer.alloc(0),
    meta: makeIdentityMeta({ siteId: args.siteId, expectedRevision: args.expectedRevision }),
    maxResponseBytes: MAX_DB_BACKUP_RESPONSE_BYTES,
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
  })
}

async function triggerEdgeSiteCron(
  sendSigned: SendSignedTextFn,
  args: { slug: string; siteId?: string; expectedRevision?: number; path: string; jobId?: string },
): Promise<SiteCronInvokeResult> {
  const body = Buffer.from(
    JSON.stringify({
      siteId: args.siteId,
      expectedRevision: args.expectedRevision,
      path: args.path,
      ...(args.jobId ? { jobId: args.jobId } : {}),
    }),
    'utf8',
  )
  const raw = await sendSigned({
    method: 'POST',
    subPath: `/sites/${encodeURIComponent(args.slug)}/invoke-cron`,
    revision: 1,
    body,
    contentType: 'application/json; charset=utf-8',
    meta: makeIdentityMeta({ siteId: args.siteId, expectedRevision: args.expectedRevision }),
    requestTimeoutMs: EDGE_CRON_REQUEST_TIMEOUT_MS,
  })
  return JSON.parse(raw) as SiteCronInvokeResult
}

function executeSignedEdgeHttp(params: {
  target: URL
  method: SignedRequestArgs['method']
  headers: Record<string, string>
  body: Buffer
  maxResBytes: number
  reqTimeout: number
}): Promise<{ status: number; rawBuf: Buffer }> {
  const { target, method, headers, body, maxResBytes, reqTimeout } = params
  const doReq = target.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise<{ status: number; rawBuf: Buffer }>((resolve, reject) => {
    let settled = false
    let activeRes: IncomingMessage | null = null
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const abortWithError = (err: Error) => {
      done(() => reject(err))
      activeRes?.destroy()
      req.destroy()
    }
    const req = doReq(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method,
        path: target.pathname + target.search,
        headers,
      },
      (res) => {
        activeRes = res
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > maxResBytes) {
            abortWithError(new Error('edge response exceeded size limit'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          done(() => resolve({ status: res.statusCode ?? 502, rawBuf: Buffer.concat(chunks) }))
        })
        res.on('error', (err) => done(() => reject(err)))
      },
    )
    const timer = setTimeout(() => abortWithError(new Error('edge request timed out')), reqTimeout)
    timer.unref()
    req.on('error', (err) => done(() => reject(err)))
    if (body.length > 0) req.write(body)
    req.end()
  })
}

export function createHttpSitesEdgeClient(opts: {
  baseUrl: string
  secret: string
  timeoutMs?: number
  transferTimeoutMs?: number
  maxSiteBytes?: number
}): SitesEdgeClient {
  const baseUrl = new URL(opts.baseUrl)
  const basePath = baseUrl.pathname.replace(/\/+$/, '')
  const timeoutMs = opts.timeoutMs ?? EDGE_REQUEST_TIMEOUT_MS
  const maxBundleResponseBytes =
    typeof opts.maxSiteBytes === 'number' && Number.isFinite(opts.maxSiteBytes) && opts.maxSiteBytes > 0
      ? Math.max(MAX_BUNDLE_RESPONSE_BYTES, Math.trunc(opts.maxSiteBytes) + 16 * 1024 * 1024)
      : MAX_BUNDLE_RESPONSE_BYTES

  async function sendSignedBuffer(args: SignedRequestArgs): Promise<Buffer> {
    const prefix = args.prefix ?? SITE_EDGE_PREFIX
    const pathname = `${basePath}${prefix}${args.subPath}`
    const target = new URL(`${pathname}${args.query ? `?${args.query}` : ''}`, baseUrl)
    const signedHeaders = signEdgeHeaders({
      secret: opts.secret,
      method: args.method,
      pathname: target.pathname,
      revision: args.revision,
      body: args.body,
      meta: args.meta,
    })

    const headers: Record<string, string> = {
      ...signedHeaders,
      'content-length': String(args.body.length),
    }
    if (args.contentType) {
      headers['content-type'] = args.contentType
    }

    const maxResBytes = args.maxResponseBytes ?? MAX_RESPONSE_BODY_BYTES
    const reqTimeout = args.requestTimeoutMs ?? timeoutMs

    const { status, rawBuf } = await executeSignedEdgeHttp({
      target,
      method: args.method,
      headers,
      body: args.body,
      maxResBytes,
      reqTimeout,
    }).catch((err) => {
      throw new SitesError(
        'EDGE_UNAVAILABLE',
        `站点边缘服务不可达: ${(err as Error).message}`,
        502,
        true,
      )
    })

    if (status >= 200 && status < 300) return rawBuf
    throwEdgeHttpError(status, rawBuf)
  }

  async function sendSigned(args: SignedRequestArgs): Promise<string> {
    return (await sendSignedBuffer(args)).toString('utf8')
  }

  return {
    async pushBundle({ slug, revision, gzippedBundle, meta, hasServerApi }) {
      const useV2 = Boolean(hasServerApi ?? meta.hasServerApi)
      const raw = await sendSigned({
        prefix: useV2 ? SITE_EDGE_V2_PREFIX : SITE_EDGE_PREFIX,
        method: 'PUT',
        subPath: `/sites/${encodeURIComponent(slug)}`,
        revision,
        body: gzippedBundle,
        contentType: 'application/x-oc-site-bundle',
        meta,
        requestTimeoutMs: resolveEdgeTransferTimeoutMs(opts, computeEdgeBundlePushTimeoutMs(gzippedBundle.length)),
      })
      try {
        const parsed = JSON.parse(raw) as { needsEnvSync?: boolean; envDigest?: string }
        return {
          ...(parsed.needsEnvSync ? { needsEnvSync: true } : {}),
          ...(typeof parsed.envDigest === 'string' ? { envDigest: parsed.envDigest } : {}),
        }
      } catch {
        return {}
      }
    },
    async pullBundle({ slug, siteId, expectedRevision }) {
      return sendSignedBuffer({
        method: 'GET',
        subPath: `/sites/${encodeURIComponent(slug)}/bundle`,
        revision: 1,
        body: Buffer.alloc(0),
        meta: makeIdentityMeta({ siteId, expectedRevision }),
        maxResponseBytes: maxBundleResponseBytes,
        requestTimeoutMs: resolveEdgeTransferTimeoutMs(opts, EDGE_TRANSFER_REQUEST_TIMEOUT_MS),
      })
    },
    async updateMeta({ slug, revision, meta, encryptedEnvB64 }) {
      const bodyPayload =
        encryptedEnvB64 !== undefined ? { ...meta, encryptedEnvB64 } : meta
      const body = Buffer.from(JSON.stringify(bodyPayload), 'utf8')
      await sendSigned({
        method: 'PATCH',
        subPath: `/sites/${encodeURIComponent(slug)}/meta`,
        revision,
        body,
        contentType: 'application/json; charset=utf-8',
        meta,
      })
    },
    async syncEnv({ slug, siteId, revision, expectedBaseRevision, envDigest, encryptedEnvB64 }) {
      const body = Buffer.from(
        JSON.stringify({ siteId, expectedBaseRevision, envDigest, encryptedEnvB64 }),
        'utf8',
      )
      await sendSigned({
        method: 'PUT',
        subPath: `/sites/${encodeURIComponent(slug)}/env`,
        revision,
        body,
        contentType: 'application/json; charset=utf-8',
        meta: makeIdentityMeta({ siteId, expectedRevision: expectedBaseRevision, envDigest }),
      })
    },
    async deleteSite({ slug, siteId, revision }) {
      await sendSigned({
        method: 'DELETE',
        subPath: `/sites/${encodeURIComponent(slug)}`,
        revision,
        body: Buffer.alloc(0),
        meta: makeIdentityMeta({ siteId }),
      })
    },
    async renameSite({ slug, siteId, newSlug, revision, expectedBaseRevision }) {
      const body = Buffer.from(
        JSON.stringify({ siteId, newSlug, expectedBaseRevision }),
        'utf8',
      )
      await sendSigned({
        method: 'POST',
        subPath: `/sites/${encodeURIComponent(slug)}/rename`,
        revision,
        body,
        contentType: 'application/json; charset=utf-8',
        meta: makeIdentityMeta({ siteId, expectedRevision: expectedBaseRevision }),
      })
    },
    async getAnalytics({ slug, siteId, expectedRevision, days = 30 }) {
      const raw = await sendSigned({
        method: 'GET',
        subPath: `/sites/${encodeURIComponent(slug)}/analytics`,
        query: `days=${Math.max(1, Math.min(90, Math.trunc(days || 30)))}`,
        revision: 1,
        body: Buffer.alloc(0),
        meta: makeIdentityMeta({ siteId, expectedRevision }),
      })
      return JSON.parse(raw) as EnhancedSiteAnalyticsResponse
    },
    async inspectDb({ slug, siteId, expectedRevision, table, limit = 100 }) {
      const params = new URLSearchParams()
      if (table) params.set('table', table)
      params.set('limit', String(limit))
      const raw = await sendSigned({
        method: 'GET',
        subPath: `/sites/${encodeURIComponent(slug)}/db`,
        query: params.toString(),
        revision: 1,
        body: Buffer.alloc(0),
        meta: makeIdentityMeta({ siteId, expectedRevision }),
      })
      return JSON.parse(raw) as SiteDbInspectResponse
    },
    async executeDbSql({ slug, siteId, expectedRevision, sql, params = [], readOnly, limit }) {
      const payload: Record<string, unknown> = { siteId, expectedRevision, sql, params }
      if (readOnly !== undefined) payload.readOnly = Boolean(readOnly)
      if (limit !== undefined) payload.limit = limit
      const body = Buffer.from(JSON.stringify(payload), 'utf8')
      const raw = await sendSigned({
        method: 'POST',
        subPath: `/sites/${encodeURIComponent(slug)}/db/sql`,
        revision: 1,
        body,
        contentType: 'application/json; charset=utf-8',
        meta: makeIdentityMeta({ siteId, expectedRevision }),
      })
      return JSON.parse(raw) as SiteDbQueryResponse & { rowCount?: number; durationMs?: number }
    },
    async getSiteStatus({ slug, siteId }) {
      const raw = await sendSigned({
        method: 'GET',
        subPath: `/sites/${encodeURIComponent(slug)}`,
        ...(siteId ? { query: `siteId=${encodeURIComponent(siteId)}` } : {}),
        revision: 1,
        body: Buffer.alloc(0),
        meta: makeIdentityMeta({ siteId }),
      })
      const parsed = JSON.parse(raw) as EdgeSiteStatus
      return {
        exists: Boolean(parsed.exists),
        revision: Number(parsed.revision || 0),
        tombstoneRevision: Number(parsed.tombstoneRevision || 0),
        ...(parsed.tombstone && typeof parsed.tombstone === 'object'
          ? { tombstone: parsed.tombstone }
          : {}),
        ...(parsed.retired && typeof parsed.retired === 'object' ? { retired: parsed.retired } : {}),
        ...(parsed.meta && typeof parsed.meta === 'object' ? { meta: parsed.meta } : {}),
      }
    },
    getHealthz: (args) => probeEdgeHealthz(sendSigned, args),
    getSiteLogs: (args) => fetchEdgeSiteLogs(sendSigned, args),
    downloadDbBackup: (args) =>
      fetchEdgeDbBackup(sendSignedBuffer, args, resolveEdgeTransferTimeoutMs(opts, EDGE_TRANSFER_REQUEST_TIMEOUT_MS)),
    restoreSiteDb: async (args) =>
      JSON.parse(await sendSigned({
        method: 'POST', subPath: `/sites/${encodeURIComponent(args.slug)}/db/restore`, revision: 1,
        body: args.buffer, contentType: 'application/x-sqlite3',
        meta: makeIdentityMeta({ siteId: args.siteId, expectedRevision: args.expectedRevision }),
        requestTimeoutMs: resolveEdgeTransferTimeoutMs(opts, EDGE_TRANSFER_REQUEST_TIMEOUT_MS),
      })) as SiteDbRestoreResult,
    invokeSiteCron: (args) => triggerEdgeSiteCron(sendSigned, args),
    async listDeployments({ slug, siteId, expectedRevision }) {
      const raw = await sendSigned({
        method: 'GET',
        subPath: `/sites/${encodeURIComponent(slug)}/deployments`,
        revision: 1,
        body: Buffer.alloc(0),
        meta: makeIdentityMeta({ siteId, expectedRevision }),
      })
      return JSON.parse(raw) as EdgeDeploymentListResponse
    },
    async pullDeploymentBundle({ slug, siteId, expectedRevision, targetRevision }) {
      return sendSignedBuffer({
        method: 'GET',
        subPath: `/sites/${encodeURIComponent(slug)}/deployments/bundle`,
        query: `revision=${Math.max(1, Math.trunc(targetRevision))}`,
        revision: 1,
        body: Buffer.alloc(0),
        meta: makeIdentityMeta({ siteId, expectedRevision }),
        maxResponseBytes: maxBundleResponseBytes,
      })
    },
  }
}
