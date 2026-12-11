import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join, sep } from 'node:path'
import { atomicWriteJson, sendJson } from '@openclaude/kernel'
import { runSiteApiWorker } from './edgeApiRunner.js'
import type { EdgeLogsRing } from './edgeLogsRing.js'
import {
  resolveBetterSqliteModulePath,
  resolveBwrapBinary,
  runInSiteSandbox,
} from './edgeSandbox.js'
import {
  type EdgeHealthzResponse,
  SANDBOX_MAX_API_TIMEOUT_MS,
  SITE_DB_BACKUP_TIMEOUT_MS,
  SITE_DB_MAX_BACKUP_BYTES,
  type SiteCronInvokeResult,
  hasImmutableAssetHint,
  injectPreviewBridgeIntoHtml,
  mimeTypeOf,
} from './edgeSharedTypes.js'
import {
  SITE_MAX_FILES,
  SITE_MAX_SINGLE_FILE_BYTES,
  SITE_SERVER_API_PATH,
  type SiteVisibility,
  SitesError,
  encodeSiteBundle,
} from './types.js'

export const HEALTHZ_PROBE_TTL_MS = 60_000
const MAX_DB_BACKUP_BYTES = SITE_DB_MAX_BACKUP_BYTES
const MAX_RETIRED_SITE_IDS_PER_SLUG = 64

export interface RetiredSiteRecord {
  revision: number
  op: 'delete' | 'rename'
  renamedTo: string | null
  retiredAt: string
}

interface RetiredSitesMeta {
  bySiteId: Record<string, RetiredSiteRecord | number>
}

interface BetterSqliteHandle {
  backup(destination: string): Promise<unknown>
  prepare(sql: string): { get(): Record<string, unknown> | undefined }
  close(): void
}

type BetterSqliteCtor = new (
  filename: string,
  opts?: { readonly?: boolean; fileMustExist?: boolean; timeout?: number },
) => BetterSqliteHandle

interface CachedProbe {
  expiresAtMs: number
  result: Omit<EdgeHealthzResponse, 'baseDomain'>
}

let cachedHealthProbe: CachedProbe | null = null
let inflightHealthProbe: Promise<Omit<EdgeHealthzResponse, 'baseDomain'>> | null = null

export function resetEdgeHealthCacheForTest(): void {
  cachedHealthProbe = null
  inflightHealthProbe = null
  cachedControlOrigins = null
}

const CONTROL_ORIGINS_FILENAME = 'control-origins.json'

interface CachedControlOrigins {
  filePath: string
  mtimeMs: number
  size: number
  map: Map<string, string>
}

let cachedControlOrigins: CachedControlOrigins | null = null

function normalizeControlOriginOverride(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return parsed.origin
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
    ) {
      return parsed.origin
    }
    return null
  } catch {
    return null
  }
}

function loadControlOriginsMap(filePath: string): Map<string, string> {
  const nextMap = new Map<string, string>()
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return nextMap
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const normalized = normalizeControlOriginOverride(v)
      if (normalized) nextMap.set(k.trim().toLowerCase(), normalized)
    }
  } catch {
    return nextMap
  }
  return nextMap
}

export function resolveControlPlaneOriginForSlug(
  dataRoot: string,
  defaultOrigin: string,
  slug: string,
): string {
  const filePath = join(dataRoot, CONTROL_ORIGINS_FILENAME)
  let st: { mtimeMs: number; size: number }
  try {
    st = statSync(filePath)
  } catch {
    if (cachedControlOrigins?.filePath === filePath) cachedControlOrigins = null
    return defaultOrigin
  }
  if (
    !cachedControlOrigins ||
    cachedControlOrigins.filePath !== filePath ||
    cachedControlOrigins.mtimeMs !== st.mtimeMs ||
    cachedControlOrigins.size !== st.size
  ) {
    cachedControlOrigins = {
      filePath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      map: loadControlOriginsMap(filePath),
    }
  }
  return cachedControlOrigins.map.get(slug.trim().toLowerCase()) ?? defaultOrigin
}

function loadLocalBetterSqliteCtor(): BetterSqliteCtor | null {
  const modPath = resolveBetterSqliteModulePath()
  if (!modPath) return null
  try {
    const loadMod = createRequire(import.meta.url)
    const loaded = loadMod(modPath) as BetterSqliteCtor | { default?: BetterSqliteCtor }
    if (typeof loaded === 'function') return loaded
    if (loaded && typeof loaded.default === 'function') return loaded.default
    return null
  } catch {
    return null
  }
}

function detectBwrapVersion(bwrapBin: string): Promise<string | null> {
  return new Promise((resolveVersion) => {
    execFile(bwrapBin, ['--version'], { timeout: 3_000 }, (err, stdout, stderr) => {
      if (err) {
        resolveVersion(null)
        return
      }
      const raw = `${stdout || ''} ${stderr || ''}`.trim()
      const m = /\b(\d+\.\d+(?:\.\d+)*)\b/.exec(raw)
      resolveVersion(m ? m[1]! : raw.slice(0, 64) || null)
    })
  })
}

async function runHealthProbeOnce(): Promise<Omit<EdgeHealthzResponse, 'baseDomain'>> {
  const probedAt = new Date().toISOString()
  let bwrapBin: string | null = null
  try {
    bwrapBin = resolveBwrapBinary()
  } catch {
    bwrapBin = null
  }
  const bwrapVersion = bwrapBin ? await detectBwrapVersion(bwrapBin) : null

  if (!bwrapBin) {
    let localSqliteOk = false
    const Ctor = loadLocalBetterSqliteCtor()
    if (Ctor) {
      let db: BetterSqliteHandle | null = null
      try {
        db = new Ctor(':memory:', { timeout: 1_000 })
        const row = db.prepare('SELECT 1 AS ok').get()
        localSqliteOk = Boolean(row && row.ok === 1)
      } catch {
        localSqliteOk = false
      } finally {
        try { db?.close() } catch (err) { void err }
      }
    }
    return {
      ok: false,
      sandboxOk: false,
      bwrapVersion: null,
      sqliteOk: localSqliteOk,
      probeCachedAt: probedAt,
      error: 'bwrap binary not available on edge host',
    }
  }

  try {
    const out = (await runInSiteSandbox({
      slug: '__oc_healthz_probe',
      mode: 'probe',
      initPayload: {},
      timeoutMs: 5_000,
      maxResponseBytes: 64 * 1024,
      preAdmitted: true,
    })) as { sandboxOk?: boolean; sqliteOk?: boolean }
    const sandboxOk = Boolean(out?.sandboxOk)
    const sqliteOk = Boolean(out?.sqliteOk)
    return {
      ok: sandboxOk && sqliteOk,
      sandboxOk,
      bwrapVersion,
      sqliteOk,
      probeCachedAt: probedAt,
      ...(!sandboxOk || !sqliteOk
        ? { error: !sandboxOk ? 'sandbox probe failed' : 'better-sqlite3 probe inside sandbox failed' }
        : {}),
    }
  } catch (err) {
    return {
      ok: false,
      sandboxOk: false,
      bwrapVersion,
      sqliteOk: resolveBetterSqliteModulePath() !== null,
      probeCachedAt: probedAt,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function getEdgeHealthStatus(opts: {
  baseDomain: string
  forceRefresh?: boolean
  nowMs?: number
}): Promise<EdgeHealthzResponse> {
  const nowMs = opts.nowMs ?? Date.now()
  if (!opts.forceRefresh && cachedHealthProbe && cachedHealthProbe.expiresAtMs > nowMs) {
    return { ...cachedHealthProbe.result, baseDomain: opts.baseDomain }
  }
  if (!inflightHealthProbe) {
    inflightHealthProbe = runHealthProbeOnce()
      .then((res) => {
        cachedHealthProbe = { expiresAtMs: Date.now() + HEALTHZ_PROBE_TTL_MS, result: res }
        return res
      })
      .finally(() => {
        inflightHealthProbe = null
      })
  }
  const fresh = await inflightHealthProbe
  return { ...fresh, baseDomain: opts.baseDomain }
}

export async function createSiteDbBackupBuffer(siteDir: string, slug = 'site'): Promise<Buffer | null> {
  const siteDataDir = join(siteDir, 'data')
  try {
    const st = await lstat(siteDataDir)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
  try {
    const out = await runInSiteSandbox({
      slug,
      mode: 'db-backup',
      siteDataDir,
      readOnlyDb: true,
      timeoutMs: SITE_DB_BACKUP_TIMEOUT_MS,
      maxResponseBytes: MAX_DB_BACKUP_BYTES,
      initPayload: { maxBackupBytes: MAX_DB_BACKUP_BYTES },
    })
    return Buffer.isBuffer(out) ? out : null
  } catch (err) {
    if (err instanceof SitesError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    if (msg === 'DB_TIMEOUT') {
      throw new SitesError('API_TIMEOUT', '数据库在线备份超时（已中止）', 504, true)
    }
    throw new SitesError('INTERNAL', `SQLite 在线备份失败: ${msg}`, 500)
  }
}

export function isLoopbackIp(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

export function sendJsonResponse(res: ServerResponse, status: number, payload: unknown): void {
  sendJson(res, status, payload, { 'Cache-Control': 'no-store' })
}

export function setPublicSiteSecurityHeaders(res: ServerResponse, noIndex = false): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  if (noIndex) res.setHeader('X-Robots-Tag', 'noindex, nofollow')
}

export function sendSiteHtml(
  res: ServerResponse,
  status: number,
  html: string,
  isPrivate = false,
  noIndex = false,
): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', isPrivate ? 'private, no-store' : 'no-store')
  if (isPrivate) {
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Vary', 'Cookie')
  }
  setPublicSiteSecurityHeaders(res, noIndex)
  res.end(html)
}

export async function readBodyLimited(
  req: IncomingMessage,
  maxBytes: number,
  opts?: { headBytes?: number; validateHead?: (head: Buffer) => void },
): Promise<Buffer> {
  const clRaw = req.headers['content-length']
  const clNum = typeof clRaw === 'string' && /^\d+$/.test(clRaw.trim()) ? Number(clRaw.trim()) : NaN
  if (Number.isFinite(clNum) && clNum > maxBytes) {
    throw new SitesError('INVALID_BUNDLE', `payload exceeds ${maxBytes} bytes`, 413)
  }
  const chunks: Buffer[] = []
  let total = 0
  let headChecked = false
  const headBytes = opts?.headBytes ?? 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      chunks.length = 0
      throw new SitesError('INVALID_BUNDLE', `payload exceeds ${maxBytes} bytes`, 413)
    }
    chunks.push(buf)
    if (!headChecked && opts?.validateHead && headBytes > 0 && total >= headBytes) {
      headChecked = true
      const head = chunks.length === 1 ? chunks[0]!.subarray(0, headBytes) : Buffer.concat(chunks, total).subarray(0, headBytes)
      try {
        opts.validateHead(head)
      } catch (err) {
        chunks.length = 0
        throw err
      }
    }
  }
  const out = Buffer.concat(chunks, total)
  chunks.length = 0
  return out
}

export async function writeFileAtomic(targetPath: string, data: string): Promise<void> {
  const tmp = `${targetPath}.tmp-${randomBytes(6).toString('hex')}`
  await writeFile(tmp, data, 'utf8')
  await rename(tmp, targetPath)
}

export async function readJsonIfExists<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

export async function purgeSiteRuntimeArtifacts(dir: string): Promise<void> {
  for (const [name, recursive] of [
    ['current', false],
    ['current-server', false],
    ['env.enc', false],
    ['analytics.json', false],
    ['data', true],
    ['releases', true],
    ['deployments.json', false],
    ['meta.json', false],
  ] as const) {
    await rm(join(dir, name), { recursive, force: true })
  }
}

function normalizeRetiredRecord(raw: RetiredSiteRecord | number): RetiredSiteRecord | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return { revision: raw, op: 'delete', renamedTo: null, retiredAt: '' }
  }
  if (raw && typeof raw === 'object' && typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision > 0) {
    return {
      revision: raw.revision,
      op: raw.op === 'rename' ? 'rename' : 'delete',
      renamedTo: typeof raw.renamedTo === 'string' ? raw.renamedTo : null,
      retiredAt: typeof raw.retiredAt === 'string' ? raw.retiredAt : '',
    }
  }
  return null
}

export async function readRetiredSiteRecordsFromDisk(
  siteDir: string,
  retiredFile: string,
): Promise<Record<string, RetiredSiteRecord>> {
  const out: Record<string, RetiredSiteRecord> = {}
  for (const file of [join(siteDir, 'retired.json'), retiredFile]) {
    const parsed = await readJsonIfExists<RetiredSitesMeta>(file)
    if (!parsed || typeof parsed.bySiteId !== 'object' || parsed.bySiteId === null) continue
    for (const [id, raw] of Object.entries(parsed.bySiteId)) {
      const rec = normalizeRetiredRecord(raw)
      if (!rec) continue
      const prev = out[id]
      if (!prev || rec.revision > prev.revision || (rec.revision === prev.revision && rec.retiredAt > prev.retiredAt)) {
        out[id] = rec
      }
    }
  }
  return out
}

export async function recordRetiredSiteRevisionToDisk(args: {
  dataRoot: string
  siteDir: string
  retiredFile: string
  siteId: string | null | undefined
  revision: number
  op?: 'delete' | 'rename'
  renamedTo?: string | null
}): Promise<void> {
  if (!args.siteId || !Number.isSafeInteger(args.revision) || args.revision <= 0) return
  await mkdir(join(args.dataRoot, 'retired'), { recursive: true })
  const prev = await readRetiredSiteRecordsFromDisk(args.siteDir, args.retiredFile)
  const cur = prev[args.siteId]
  const retiredAt = new Date().toISOString()
  const op = args.op ?? 'delete'
  const nextRec: RetiredSiteRecord =
    cur && cur.revision > args.revision
      ? cur
      : {
          revision: Math.max(cur?.revision ?? 0, args.revision),
          op: cur && cur.revision === args.revision ? cur.op : op,
          renamedTo:
            cur && cur.revision === args.revision ? cur.renamedTo : op === 'rename' ? (args.renamedTo ?? null) : null,
          retiredAt: cur?.retiredAt && cur.retiredAt > retiredAt ? cur.retiredAt : retiredAt,
        }
  const entries = Object.entries({ ...prev, [args.siteId]: nextRec })
  if (entries.length > MAX_RETIRED_SITE_IDS_PER_SLUG) {
    entries.sort((a, b) => b[1].retiredAt.localeCompare(a[1].retiredAt) || b[1].revision - a[1].revision)
    entries.length = MAX_RETIRED_SITE_IDS_PER_SLUG
  }
  await atomicWriteJson(
    args.retiredFile,
    { bySiteId: Object.fromEntries(entries) },
    { indent: 0, createDir: false, syncDir: false },
  )
}

export async function resolveCandidateFile(currentReal: string, relPath: string): Promise<string | null> {
  const candidates: string[] = relPath === ''
    ? ['index.html']
    : [relPath, `${relPath}/index.html`, ...(!extname(relPath) ? [`${relPath}.html`] : [])]
  for (const cand of candidates) {
    const abs = join(currentReal, cand)
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(abs)
    } catch {
      continue
    }
    if (!st.isFile() || st.isSymbolicLink()) continue
    let resolved: string
    try {
      resolved = await realpath(abs)
    } catch {
      continue
    }
    if (resolved !== currentReal && !resolved.startsWith(currentReal + sep)) continue
    return resolved
  }
  return null
}

export async function collectBundleFromRelease(
  currentReal: string,
  serverEntryReal: string | null,
  maxTotalBytes: number,
): Promise<Buffer> {
  const items: Array<{ path: string; content: Buffer }> = []
  let totalBytes = 0

  async function walk(dir: string, relPrefix: string): Promise<void> {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (rel === '__oc_server' || rel.startsWith('__oc_server/') || entry.name === '.oc-site-dev') continue
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        const resolved = await realpath(full)
        if (resolved !== currentReal && !resolved.startsWith(currentReal + sep)) continue
        const data = await readFile(resolved)
        if (data.length > SITE_MAX_SINGLE_FILE_BYTES) {
          throw new SitesError('INVALID_BUNDLE', `单文件超过上限: ${rel}`, 413)
        }
        totalBytes += data.length
        if (totalBytes > maxTotalBytes) throw new SitesError('INVALID_BUNDLE', '站点总大小超过上限', 413)
        items.push({ path: rel, content: data })
        if (items.length > SITE_MAX_FILES) throw new SitesError('INVALID_BUNDLE', '站点文件数量超过上限', 400)
      }
    }
  }

  await walk(currentReal, '')
  if (serverEntryReal) {
    let serverBytes: Buffer | null = null
    try {
      serverBytes = await readFile(serverEntryReal)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    if (serverBytes) {
      totalBytes += serverBytes.length
      if (totalBytes > maxTotalBytes) throw new SitesError('INVALID_BUNDLE', '站点总大小超过上限', 413)
      items.push({ path: SITE_SERVER_API_PATH, content: serverBytes })
    }
  }
  return encodeSiteBundle(items, maxTotalBytes).gzipped
}

export async function serveStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  relHint: string,
  status = 200,
  visibility: SiteVisibility = 'public',
  preview?: { parentOrigin: string } | null,
  noIndex = false,
): Promise<void> {
  const st = await stat(filePath)
  const etag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`
  const ext = extname(filePath).toLowerCase()
  const mime = mimeTypeOf(filePath)

  setPublicSiteSecurityHeaders(res, noIndex)
  res.setHeader('Content-Type', mime ?? 'application/octet-stream')
  if (!mime) res.setHeader('Content-Disposition', 'attachment')

  if (preview) {
    res.setHeader('Content-Security-Policy', `frame-ancestors ${preview.parentOrigin}`)
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Vary', 'Cookie')
    if (ext === '.html' || ext === '.htm') {
      const htmlText = await readFile(filePath, 'utf8')
      const buf = Buffer.from(injectPreviewBridgeIntoHtml(htmlText, '/__oc_site_preview_bridge.js'), 'utf8')
      res.statusCode = status
      res.setHeader('Content-Length', String(buf.length))
      res.end(req.method === 'HEAD' ? undefined : buf)
      return
    }
  } else if (visibility !== 'public') {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Vary', 'Cookie')
  } else {
    if (ext === '.html' || ext === '.htm' || status >= 400) res.setHeader('Cache-Control', 'no-cache')
    else if (hasImmutableAssetHint(relHint)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    else res.setHeader('Cache-Control', 'public, max-age=300')
    res.setHeader('ETag', etag)
    if (status === 200 && req.headers['if-none-match'] === etag) {
      res.statusCode = 304
      res.end()
      return
    }
  }

  res.statusCode = status
  res.setHeader('Content-Length', String(st.size))
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(filePath)
  stream.on('error', () => {
    if (!res.headersSent) res.statusCode = 500
    res.destroy()
  })
  res.once('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
  stream.pipe(res)
}

export async function invokeEdgeSiteCron(args: {
  slug: string
  siteDir: string
  serverEntryReal: string
  revision: number
  rawPath: string
  jobId?: string
  env: Record<string, string>
  allowPrivateFetchForTest: boolean
  controlPlaneOrigin: string
  baseDomain: string
  logsRing: EdgeLogsRing
}): Promise<SiteCronInvokeResult> {
  const cronUrl = new URL(args.rawPath, 'http://localhost')
  const queryObj: Record<string, string> = {}
  for (const [k, v] of cronUrl.searchParams.entries()) queryObj[k] = v
  const secretValues = Object.values(args.env).filter((v) => v.length >= 6)
  const startedAt = Date.now()
  const out = await runSiteApiWorker({
    slug: args.slug,
    siteDir: args.siteDir,
    entryFilePath: args.serverEntryReal,
    revision: args.revision,
    method: 'POST',
    url: args.rawPath,
    pathname: cronUrl.pathname,
    query: queryObj,
    headers: {
      'x-oc-site-cron': '1',
      ...(args.jobId ? { 'x-oc-site-cron-job-id': args.jobId } : {}),
      'content-type': 'application/json; charset=utf-8',
    },
    body: Buffer.from(
      JSON.stringify({ cron: true, jobId: args.jobId ?? null, ts: new Date().toISOString() }),
      'utf8',
    ),
    env: args.env,
    timeoutMs: SANDBOX_MAX_API_TIMEOUT_MS,
    allowPrivateFetchForTest: args.allowPrivateFetchForTest,
    controlPlaneOrigin: args.controlPlaneOrigin,
    siteOrigin: `https://${args.slug}.${args.baseDomain}`,
    onLog: (entry) => {
      args.logsRing.append({
        slug: args.slug,
        stream: entry.stream,
        level: entry.level,
        path: cronUrl.pathname,
        message: entry.message,
        knownSecrets: secretValues,
      })
    },
  })
  const durationMs = Math.max(0, Date.now() - startedAt)
  args.logsRing.recordHttp({
    slug: args.slug,
    method: 'POST',
    path: cronUrl.pathname,
    status: out.status,
    durationMs,
    detail: args.jobId ? `[cron:${args.jobId}]` : '[cron]',
    knownSecrets: secretValues,
  })
  return {
    status: out.status,
    durationMs,
    bodyPreview: out.body.toString('utf8').slice(0, 1024),
  }
}
