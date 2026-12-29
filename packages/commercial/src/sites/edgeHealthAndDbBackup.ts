import { warnEdgeCleanup } from './edgeCleanup.js'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join, sep } from 'node:path'
import { constants as zlibConstants, createBrotliCompress, createGzip } from 'node:zlib'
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
  map: Promise<Map<string, string>>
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

async function loadControlOriginsMap(filePath: string): Promise<Map<string, string>> {
  const nextMap = new Map<string, string>()
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown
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

export async function resolveControlPlaneOriginForSlug(
  dataRoot: string,
  defaultOrigin: string,
  slug: string,
): Promise<string> {
  const filePath = join(dataRoot, CONTROL_ORIGINS_FILENAME)
  let st: { mtimeMs: number; size: number }
  try {
    st = await stat(filePath)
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
      // Concurrent visitors share the read for this exact file revision.
      map: loadControlOriginsMap(filePath),
    }
  }
  const origins = await cachedControlOrigins.map
  return origins.get(slug.trim().toLowerCase()) ?? defaultOrigin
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
        try { db?.close() } catch (err) { warnEdgeCleanup('sqlite_probe', err) }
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
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups')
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

const STATIC_COMPRESS_MIN_BYTES = 1024

export type ParsedByteRange =
  | { kind: 'none' }
  | { kind: 'unsatisfiable' }
  | { kind: 'range'; start: number; end: number }

export function isCompressibleMime(mime: string | undefined): boolean {
  if (!mime) return false
  const base = mime.split(';')[0]!.trim().toLowerCase()
  if (!base) return false
  if (base.startsWith('text/')) return true
  return (
    base === 'application/javascript' ||
    base === 'application/json' ||
    base === 'application/manifest+json' ||
    base === 'image/svg+xml' ||
    base === 'application/xml' ||
    base === 'application/wasm' ||
    base.endsWith('+json') ||
    base.endsWith('+xml')
  )
}

export function negotiateContentEncoding(
  rawHeader: string | string[] | undefined,
): 'br' | 'gzip' | null {
  const header = Array.isArray(rawHeader) ? rawHeader.join(',') : (rawHeader ?? '')
  if (!header.trim()) return null
  let brQ: number | null = null
  let gzipQ: number | null = null
  let starQ: number | null = null
  for (const part of header.split(',')) {
    const segs = part.split(';').map((s) => s.trim()).filter(Boolean)
    if (segs.length === 0) continue
    const coding = segs[0]!.toLowerCase()
    let q = 1
    for (let i = 1; i < segs.length; i += 1) {
      const m = /^q\s*=\s*([0-9]+(?:\.[0-9]+)?)$/i.exec(segs[i]!)
      if (m) {
        const parsed = Number(m[1])
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
      }
    }
    if (coding === 'br') brQ = q
    else if (coding === 'gzip' || coding === 'x-gzip') gzipQ = q
    else if (coding === '*') starQ = q
  }
  const effBr = brQ !== null ? brQ : (starQ ?? 0)
  const effGzip = gzipQ !== null ? gzipQ : (starQ ?? 0)
  if (effBr <= 0 && effGzip <= 0) return null
  return effBr >= effGzip ? 'br' : 'gzip'
}

function appendVaryHeader(res: ServerResponse, token: string): void {
  const existing = res.getHeader('Vary')
  const parts: string[] = []
  if (typeof existing === 'string') {
    for (const p of existing.split(',')) {
      const t = p.trim()
      if (t) parts.push(t)
    }
  } else if (Array.isArray(existing)) {
    for (const item of existing) {
      for (const p of String(item).split(',')) {
        const t = p.trim()
        if (t) parts.push(t)
      }
    }
  }
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    parts.push(token)
  }
  res.setHeader('Vary', parts.join(', '))
}

function stripWeakEtagPrefix(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed
}

export function matchesIfNoneMatch(
  rawHeader: string | string[] | undefined,
  strongEtag: string,
): boolean {
  const raw = Array.isArray(rawHeader) ? rawHeader.join(',') : (rawHeader ?? '')
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  const tags = trimmed.match(/(?:W\/)?"(?:[^"\\]|\\.)*"/g)
  if (!tags) return false
  return tags.some((tag) => stripWeakEtagPrefix(tag) === strongEtag)
}

function matchesIfRange(
  rawHeader: string | string[] | undefined,
  strongEtag: string,
  mtimeMs: number,
): boolean {
  const raw = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim()
  if (!raw) return true
  if (raw.startsWith('"') || raw.startsWith('W/')) {
    // RFC 9110 §13.1.5: If-Range requires strong entity-tag comparison; weak ETags never match.
    if (raw.startsWith('W/')) return false
    return raw === strongEtag
  }
  const parsedMs = Date.parse(raw)
  if (!Number.isFinite(parsedMs)) return false
  return Math.floor(mtimeMs / 1000) * 1000 === parsedMs
}

export function parseByteRange(
  rawRange: string | string[] | undefined,
  size: number,
): ParsedByteRange {
  const raw = (Array.isArray(rawRange) ? rawRange[0] : rawRange)?.trim()
  if (!raw) return { kind: 'none' }
  const unitMatch = /^bytes=(.+)$/i.exec(raw)
  if (!unitMatch) return { kind: 'none' }
  const specList = unitMatch[1]!.split(',').map((s) => s.trim()).filter(Boolean)
  if (specList.length === 0) return { kind: 'unsatisfiable' }
  // Multi-range requests safely fall back to full 200 response
  if (specList.length > 1) return { kind: 'none' }
  const spec = specList[0]!
  const m = /^(\d*)-(\d*)$/.exec(spec)
  if (!m) return { kind: 'unsatisfiable' }
  const [, startStr, endStr] = m
  if (!startStr && !endStr) return { kind: 'unsatisfiable' }
  if (size <= 0) return { kind: 'unsatisfiable' }
  if (!startStr) {
    const suffix = Number(endStr)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    const start = Math.max(0, size - suffix)
    return { kind: 'range', start, end: size - 1 }
  }
  const start = Number(startStr)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
    return { kind: 'unsatisfiable' }
  }
  if (!endStr) {
    return { kind: 'range', start, end: size - 1 }
  }
  const rawEnd = Number(endStr)
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: 'unsatisfiable' }
  }
  return { kind: 'range', start, end: Math.min(rawEnd, size - 1) }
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
  const strongEtag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`
  const weakEtag = `W/${strongEtag}`
  const ext = extname(filePath).toLowerCase()
  const mime = mimeTypeOf(filePath)
  const isHtml = ext === '.html' || ext === '.htm'
  const isHead = req.method === 'HEAD'

  setPublicSiteSecurityHeaders(res, noIndex)
  res.setHeader('Content-Type', mime ?? 'application/octet-stream')
  res.setHeader('Accept-Ranges', 'bytes')
  if (!mime) res.setHeader('Content-Disposition', 'attachment')

  let allowEtag304 = false
  if (preview) {
    res.setHeader('Content-Security-Policy', `frame-ancestors ${preview.parentOrigin}`)
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Vary', 'Cookie')
    if (isHtml) {
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Pragma', 'no-cache')
      const htmlText = await readFile(filePath, 'utf8')
      const buf = Buffer.from(injectPreviewBridgeIntoHtml(htmlText, '/__oc_site_preview_bridge.js'), 'utf8')
      res.statusCode = status
      res.setHeader('Content-Length', String(buf.length))
      res.end(isHead ? undefined : buf)
      return
    }
    res.setHeader('Cache-Control', 'private, no-cache')
    allowEtag304 = true
  } else if (visibility !== 'public') {
    // Preserve B4 security invariant for password/protected sites (no disk cache / no ETag 304)
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Vary', 'Cookie')
  } else {
    if (isHtml || status >= 400) res.setHeader('Cache-Control', 'no-cache')
    else if (hasImmutableAssetHint(relHint)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    else res.setHeader('Cache-Control', 'public, max-age=300')
    allowEtag304 = true
  }

  const hasRangeHeader = status === 200 && Boolean(req.headers.range)
  const rangeEligible = hasRangeHeader && matchesIfRange(req.headers['if-range'], strongEtag, st.mtimeMs)
  const parsedRange: ParsedByteRange = rangeEligible
    ? parseByteRange(req.headers.range, st.size)
    : { kind: 'none' }

  const compressible = st.size >= STATIC_COMPRESS_MIN_BYTES && isCompressibleMime(mime)
  const chosenEncoding: 'br' | 'gzip' | null =
    !isHead && parsedRange.kind === 'none' && compressible
      ? negotiateContentEncoding(req.headers['accept-encoding'])
      : null

  if (compressible) {
    appendVaryHeader(res, 'Accept-Encoding')
  }

  if (allowEtag304) {
    res.setHeader('ETag', chosenEncoding ? weakEtag : strongEtag)
    if (status === 200 && matchesIfNoneMatch(req.headers['if-none-match'], strongEtag)) {
      res.statusCode = 304
      res.end()
      return
    }
  }

  if (parsedRange.kind === 'unsatisfiable') {
    res.statusCode = 416
    res.setHeader('Content-Range', `bytes */${st.size}`)
    res.setHeader('Content-Length', '0')
    res.end()
    return
  }

  if (parsedRange.kind === 'range') {
    const { start, end } = parsedRange
    const chunkLen = end - start + 1
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`)
    res.setHeader('Content-Length', String(chunkLen))
    if (isHead) {
      res.end()
      return
    }
    const stream = createReadStream(filePath, { start, end })
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500
      res.destroy()
    })
    res.once('close', () => {
      if (!stream.destroyed) stream.destroy()
    })
    stream.pipe(res)
    return
  }

  res.statusCode = status
  if (isHead) {
    res.setHeader('Content-Length', String(st.size))
    res.end()
    return
  }

  if (chosenEncoding) {
    res.setHeader('Content-Encoding', chosenEncoding)
    const stream = createReadStream(filePath)
    const compressor =
      chosenEncoding === 'br'
        ? createBrotliCompress({
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: st.size,
            },
          })
        : createGzip({ level: 6 })
    const onStreamError = () => {
      if (!res.headersSent) res.statusCode = 500
      if (!stream.destroyed) stream.destroy()
      if (!compressor.destroyed) compressor.destroy()
      res.destroy()
    }
    stream.on('error', onStreamError)
    compressor.on('error', onStreamError)
    res.once('close', () => {
      if (!stream.destroyed) stream.destroy()
      if (!compressor.destroyed) compressor.destroy()
    })
    stream.pipe(compressor).pipe(res)
    return
  }

  res.setHeader('Content-Length', String(st.size))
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
