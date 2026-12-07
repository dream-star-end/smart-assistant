import { createHash, randomBytes } from 'node:crypto'
import dns from 'node:dns'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { rootLogger } from '../logging/logger.js'
import { SitesError } from './types.js'

const thumbLog = rootLogger.child({ module: 'sites.thumbnail' })
const localRequire = createRequire(import.meta.url)

export const SITE_THUMBNAIL_VIEWPORT = { width: 1280, height: 800 } as const
export const SITE_THUMBNAIL_OUTPUT_WIDTH = 640
export const SITE_THUMBNAIL_OUTPUT_HEIGHT = 400
export const SITE_THUMBNAIL_WEBP_QUALITY = 82
export const DEFAULT_THUMBNAIL_MAX_CONCURRENCY = 2
export const DEFAULT_THUMBNAIL_IDLE_CLOSE_MS = 5 * 60 * 1000
export const DEFAULT_THUMBNAIL_NAV_TIMEOUT_MS = 8_000
export const DEFAULT_THUMBNAIL_SETTLE_DELAY_MS = 300
const DNS_CACHE_TTL_MS = 30_000
const DNS_LOOKUP_TIMEOUT_MS = 3_000

const SYSTEM_BROWSER_CANDIDATES = [
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
] as const

const SAFE_SITE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

export interface SiteThumbnailMeta {
  revision: number
  capturedAt: string
  sha256: string
  contentType: 'image/webp'
  sizeBytes: number
}

export interface SiteThumbnailRecord {
  buffer: Buffer
  meta: SiteThumbnailMeta
}

export interface SiteThumbnailCaptureTarget {
  siteId: string
  slug: string
  revision: number
  targetUrl: string
  customDomain?: string | null
  customDomainVerified?: boolean
}

export interface PlaywrightRouteLike {
  request(): { url(): string }
  abort(errorCode?: string): Promise<void>
  continue(): Promise<void>
}

export interface PlaywrightPageLike {
  route(pattern: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void): Promise<void>
  goto(url: string, options?: { waitUntil?: 'networkidle' | 'domcontentloaded' | 'load'; timeout?: number }): Promise<unknown>
  waitForLoadState?(state: 'domcontentloaded' | 'load' | 'networkidle', options?: { timeout?: number }): Promise<void>
  waitForTimeout?(timeout: number): Promise<void>
  url(): string
  screenshot(options?: { type?: 'png' | 'jpeg'; fullPage?: boolean }): Promise<Buffer>
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>
  close(): Promise<void>
}

export interface PlaywrightBrowserLike {
  newContext(options?: {
    viewport?: { width: number; height: number }
    deviceScaleFactor?: number
    reducedMotion?: 'reduce' | 'no-preference'
    javaScriptEnabled?: boolean
    ignoreHTTPSErrors?: boolean
  }): Promise<PlaywrightContextLike>
  close(): Promise<void>
  isConnected?(): boolean
  on?(event: string, listener: (...args: unknown[]) => void): void
}

export interface PlaywrightChromiumLike {
  launch(options?: {
    headless?: boolean
    executablePath?: string
    args?: string[]
  }): Promise<PlaywrightBrowserLike>
}

export interface SiteThumbnailServiceOptions {
  baseDomain: string
  storageDir?: string
  maxConcurrency?: number
  idleCloseMs?: number
  navigationTimeoutMs?: number
  settleDelayMs?: number
  browserExecutable?: string | null
  env?: NodeJS.ProcessEnv
  loadChromium?: () => PlaywrightChromiumLike
  encodeWebp?: (rawPng: Buffer) => Promise<Buffer>
  resolveHostIps?: (hostname: string) => Promise<string[]>
  allowInsecureTestTarget?: boolean
}

function isRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function findNewestPlaywrightChromium(cacheDir: string): string | null {
  let entries: string[]
  try {
    entries = readdirSync(cacheDir)
  } catch {
    return null
  }
  const revs = entries
    .map((name) => /^chromium-(\d+)$/.exec(name))
    .filter((m): m is RegExpExecArray => Boolean(m))
    .map((m) => ({ rev: Number(m[1]), dir: m[0] }))
    .sort((a, b) => b.rev - a.rev)
  for (const { dir } of revs) {
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const candidate = join(cacheDir, dir, sub)
      if (isRegularFile(candidate)) return candidate
    }
  }
  return null
}

/**
 * 解析站点封面截图使用的 Chrome/Chromium 可执行文件路径。
 * 优先级：OC_SITES_THUMB_BROWSER → OC_E2E_BROWSER → 系统 Chrome/Chromium →
 * ~/.cache/ms-playwright/chromium-* → /usr/local/share/ms-playwright/chromium-*。
 * 找不到时返回 null（优雅降级，不崩溃主进程）。
 */
export function resolveSiteThumbnailBrowserExecutable(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const thumbExplicit = env.OC_SITES_THUMB_BROWSER?.trim()
  if (thumbExplicit) {
    if (isRegularFile(thumbExplicit)) return thumbExplicit
    thumbLog.warn('OC_SITES_THUMB_BROWSER points to a non-existent file', { path: thumbExplicit })
    return null
  }
  const e2eExplicit = env.OC_E2E_BROWSER?.trim()
  if (e2eExplicit && isRegularFile(e2eExplicit)) {
    return e2eExplicit
  }
  for (const candidate of SYSTEM_BROWSER_CANDIDATES) {
    if (isRegularFile(candidate)) return candidate
  }
  const home = env.HOME?.trim() || homedir()
  const cacheDirs = Array.from(
    new Set([
      join(home, '.cache', 'ms-playwright'),
      '/root/.cache/ms-playwright',
      '/usr/local/share/ms-playwright',
    ]),
  )
  for (const cacheDir of cacheDirs) {
    const found = findNewestPlaywrightChromium(cacheDir)
    if (found) return found
  }
  return null
}

export function resolveSiteThumbnailStorageDir(env: NodeJS.ProcessEnv = process.env): string {
  const ocHome = env.OPENCLAUDE_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.openclaude')
  return join(ocHome, 'site-thumbnails')
}

function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  const zoneIdx = host.indexOf('%')
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx)
  }
  return host.replace(/\.+$/, '')
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out.push(n)
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!]
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmark
  if (a >= 224) return true // multicast & reserved (224.0.0.0/4, 240.0.0.0/4, 255.255.255.255)
  void d
  return false
}

function expandIpv6Groups(raw: string): number[] | null {
  let ip = raw.toLowerCase()
  const mappedDot = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip)
  if (mappedDot) {
    const octets = parseIpv4Octets(mappedDot[1]!)
    if (!octets) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    ip = `${ip.slice(0, mappedDot.index)}:${hi}:${lo}`
  }
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  if (groups.length !== 8) return null
  const nums: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    nums.push(Number.parseInt(g, 16))
  }
  return nums
}

/**
 * 判断给定 IP（IPv4 或 IPv6，含 IPv4-mapped IPv6）是否属于私网、回环、链路本地或保留地址。
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = normalizeHost(rawIp)
  const ipKind = isIP(ip)
  if (ipKind === 4) {
    const octets = parseIpv4Octets(ip)
    return octets ? isPrivateOrReservedIpv4Octets(octets[0], octets[1], octets[2], octets[3]) : true
  }
  if (ipKind === 6) {
    const groups = expandIpv6Groups(ip)
    if (!groups) return true
    const isAllZero = groups.every((g) => g === 0)
    if (isAllZero) return true // ::
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
    if (isLoopback) return true // ::1
    const isIpv4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)
    if (isIpv4Mapped) {
      const a = (groups[6]! >> 8) & 0xff
      const b = groups[6]! & 0xff
      const c = (groups[7]! >> 8) & 0xff
      const d = groups[7]! & 0xff
      return isPrivateOrReservedIpv4Octets(a, b, c, d)
    }
    const g0 = groups[0]!
    if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
    if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true // ff00::/8 multicast
    if (g0 === 0x2001 && groups[1] === 0x0db8) return true // 2001:db8::/32 documentation
    return false
  }
  return true
}

/**
 * 判断 hostname 字符串本身是否命中 SSRF 黑名单（localhost、内网后缀、私网/回环 IP、混淆数字 IP）。
 */
export function isBlockedSsrfHostname(rawHostname: string): boolean {
  const host = normalizeHost(rawHostname)
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost.localdomain') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return true
  }
  if (isIP(host)) {
    return isPrivateOrReservedIp(host)
  }
  // 拦截十六进制/八进制/纯整数 IPv4 绕过（如 0x7f000001、2130706433、0177.0.0.1）
  if (/^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+)){0,3}$/i.test(host)) {
    return true
  }
  return false
}

/**
 * 严格校验待截目标 URL 必须归属于该站点的托管域名（`<slug>.<baseDomain>` 或已验证的自定义域名）。
 */
export function validateThumbnailTargetUrl(
  targetUrl: string,
  target: Pick<SiteThumbnailCaptureTarget, 'slug' | 'customDomain' | 'customDomainVerified'>,
  baseDomain: string,
  opts?: { allowInsecureTestTarget?: boolean },
): URL {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    throw new SitesError('INVALID_INPUT', '无效的封面截图目标地址', 400)
  }
  const allowInsecure = opts?.allowInsecureTestTarget === true
  if (parsed.protocol !== 'https:' && !(allowInsecure && parsed.protocol === 'http:')) {
    throw new SitesError('INVALID_INPUT', '封面截图目标必须为 HTTPS 地址', 400)
  }
  if (parsed.username || parsed.password) {
    throw new SitesError('INVALID_INPUT', '封面截图目标不允许包含凭据', 400)
  }
  if (!allowInsecure && parsed.port && parsed.port !== '443') {
    throw new SitesError('INVALID_INPUT', '封面截图目标不允许使用非标准端口', 400)
  }
  const host = normalizeHost(parsed.hostname)
  const expectedManagedHost = `${target.slug.trim().toLowerCase()}.${normalizeHost(baseDomain)}`
  const verifiedCustomHost =
    target.customDomain && target.customDomainVerified ? normalizeHost(target.customDomain) : null
  const matchesSiteHost = host === expectedManagedHost || (verifiedCustomHost !== null && host === verifiedCustomHost)
  if (!matchesSiteHost && !allowInsecure) {
    throw new SitesError('FORBIDDEN', `封面截图目标域名 "${host}" 不属于站点 "${target.slug}"`, 403)
  }
  if (!allowInsecure && isBlockedSsrfHostname(host)) {
    throw new SitesError('FORBIDDEN', '封面截图目标命中内网地址限制', 403)
  }
  return parsed
}

async function defaultResolveHostIps(hostname: string): Promise<string[]> {
  return await new Promise<string[]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), DNS_LOOKUP_TIMEOUT_MS)
    dns.promises
      .lookup(hostname, { all: true, verbatim: true })
      .then(
        (records) => {
          clearTimeout(timer)
          resolve(records.map((r) => r.address))
        },
        (err) => {
          clearTimeout(timer)
          reject(err)
        },
      )
  })
}

function defaultLoadChromium(): PlaywrightChromiumLike {
  try {
    const pw = localRequire('playwright-core') as { chromium?: PlaywrightChromiumLike }
    if (!pw?.chromium || typeof pw.chromium.launch !== 'function') {
      throw new Error('playwright-core chromium launcher is unavailable')
    }
    return pw.chromium
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new SitesError('THUMBNAIL_BROWSER_UNAVAILABLE', `无法加载 playwright-core: ${msg}`, 503)
  }
}

async function defaultEncodeWebp(rawPng: Buffer): Promise<Buffer> {
  return await sharp(rawPng)
    .resize(SITE_THUMBNAIL_OUTPUT_WIDTH, SITE_THUMBNAIL_OUTPUT_HEIGHT, {
      fit: 'cover',
      position: 'top',
    })
    .webp({ quality: SITE_THUMBNAIL_WEBP_QUALITY })
    .toBuffer()
}

function assertSafeSiteId(siteId: string): string {
  if (!SAFE_SITE_ID_RE.test(siteId)) {
    throw new SitesError('INVALID_INPUT', '非法的站点标识', 400)
  }
  return siteId
}

async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  await writeFile(tmpPath, data)
  try {
    await rename(tmpPath, filePath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer: NodeJS.Timeout | undefined
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new SitesError('THUMBNAIL_TIMEOUT', message, 504, true))
    }, timeoutMs)
    timer.unref?.()
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        if (timer) clearTimeout(timer)
        reject(err)
      },
    )
  })
}

export class SiteThumbnailService {
  readonly baseDomain: string
  readonly storageDir: string
  private readonly maxConcurrency: number
  private readonly idleCloseMs: number
  private readonly navigationTimeoutMs: number
  private readonly settleDelayMs: number
  private readonly explicitBrowserExecutable?: string | null
  private readonly env: NodeJS.ProcessEnv
  private readonly loadChromium: () => PlaywrightChromiumLike
  private readonly encodeWebp: (rawPng: Buffer) => Promise<Buffer>
  private readonly resolveHostIps: (hostname: string) => Promise<string[]>
  private readonly allowInsecureTestTarget: boolean

  private browser: PlaywrightBrowserLike | null = null
  private browserLaunchPromise: Promise<PlaywrightBrowserLike> | null = null
  private idleTimer: NodeJS.Timeout | null = null

  private activeCount = 0
  private readonly waitQueue: Array<() => void> = []
  private readonly inFlightBySiteId = new Map<string, { revision: number; promise: Promise<SiteThumbnailMeta> }>()
  private readonly pendingNextBySiteId = new Map<
    string,
    { target: SiteThumbnailCaptureTarget; deferred: Deferred<SiteThumbnailMeta> }
  >()
  private readonly siteDeleteEpoch = new Map<string, number>()
  private readonly dnsCache = new Map<string, { ips: string[]; expiresAt: number }>()

  constructor(opts: SiteThumbnailServiceOptions) {
    this.baseDomain = opts.baseDomain
    this.env = opts.env ?? process.env
    this.storageDir = opts.storageDir ?? resolveSiteThumbnailStorageDir(this.env)
    this.maxConcurrency = Math.max(1, Math.trunc(opts.maxConcurrency ?? DEFAULT_THUMBNAIL_MAX_CONCURRENCY))
    this.idleCloseMs = Math.max(10, Math.trunc(opts.idleCloseMs ?? DEFAULT_THUMBNAIL_IDLE_CLOSE_MS))
    this.navigationTimeoutMs = Math.max(100, Math.trunc(opts.navigationTimeoutMs ?? DEFAULT_THUMBNAIL_NAV_TIMEOUT_MS))
    this.settleDelayMs = Math.max(0, Math.trunc(opts.settleDelayMs ?? DEFAULT_THUMBNAIL_SETTLE_DELAY_MS))
    this.explicitBrowserExecutable = opts.browserExecutable
    this.loadChromium = opts.loadChromium ?? defaultLoadChromium
    this.encodeWebp = opts.encodeWebp ?? defaultEncodeWebp
    this.resolveHostIps = opts.resolveHostIps ?? defaultResolveHostIps
    this.allowInsecureTestTarget = opts.allowInsecureTestTarget === true
  }

  private webpPath(siteId: string): string {
    return join(this.storageDir, `${assertSafeSiteId(siteId)}.webp`)
  }

  private metaPath(siteId: string): string {
    return join(this.storageDir, `${assertSafeSiteId(siteId)}.meta.json`)
  }

  async readThumbnailMeta(siteId: string): Promise<SiteThumbnailMeta | null> {
    try {
      const raw = await readFile(this.metaPath(siteId), 'utf8')
      const parsed = JSON.parse(raw) as Partial<SiteThumbnailMeta>
      if (
        typeof parsed.revision !== 'number' ||
        !Number.isFinite(parsed.revision) ||
        typeof parsed.capturedAt !== 'string' ||
        typeof parsed.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(parsed.sha256)
      ) {
        return null
      }
      return {
        revision: parsed.revision,
        capturedAt: parsed.capturedAt,
        sha256: parsed.sha256,
        contentType: 'image/webp',
        sizeBytes: typeof parsed.sizeBytes === 'number' && parsed.sizeBytes >= 0 ? parsed.sizeBytes : 0,
      }
    } catch {
      return null
    }
  }

  async readThumbnail(siteId: string): Promise<SiteThumbnailRecord | null> {
    try {
      const [meta, buffer] = await Promise.all([
        this.readThumbnailMeta(siteId),
        readFile(this.webpPath(siteId)),
      ])
      if (!meta || buffer.length === 0) return null
      return {
        buffer,
        meta: {
          ...meta,
          sizeBytes: buffer.length,
        },
      }
    } catch {
      return null
    }
  }

  async deleteThumbnail(siteId: string): Promise<void> {
    const safeId = assertSafeSiteId(siteId)
    this.siteDeleteEpoch.set(safeId, (this.siteDeleteEpoch.get(safeId) ?? 0) + 1)
    const pending = this.pendingNextBySiteId.get(safeId)
    if (pending) {
      this.pendingNextBySiteId.delete(safeId)
      pending.deferred.reject(new SitesError('SITE_NOT_FOUND', '站点已删除，取消封面截图', 404))
    }
    await Promise.all([
      rm(this.webpPath(safeId), { force: true }).catch(() => undefined),
      rm(this.metaPath(safeId), { force: true }).catch(() => undefined),
    ])
  }

  enqueueBackground(target: SiteThumbnailCaptureTarget, opts?: { force?: boolean }): void {
    void this.capture(target, opts).catch((err) => {
      thumbLog.warn('background site thumbnail capture failed', {
        siteId: target.siteId,
        slug: target.slug,
        revision: target.revision,
        err: err instanceof Error ? err.message : String(err),
      })
    })
  }

  async capture(
    target: SiteThumbnailCaptureTarget,
    opts?: { force?: boolean; timeoutMs?: number },
  ): Promise<SiteThumbnailMeta> {
    assertSafeSiteId(target.siteId)
    validateThumbnailTargetUrl(target.targetUrl, target, this.baseDomain, {
      allowInsecureTestTarget: this.allowInsecureTestTarget,
    })

    const existing = this.inFlightBySiteId.get(target.siteId)
    if (existing) {
      if (!opts?.force && existing.revision >= target.revision) {
        return opts?.timeoutMs
          ? withTimeout(existing.promise, opts.timeoutMs, '封面生成超时，请稍后重试')
          : existing.promise
      }
      // 同一站点已有进行中的任务，合并为单次最新修订的后续重截（保证同一站点同时只跑 1 个截图）
      const prevPending = this.pendingNextBySiteId.get(target.siteId)
      const deferred = prevPending?.deferred ?? createDeferred<SiteThumbnailMeta>()
      this.pendingNextBySiteId.set(target.siteId, { target, deferred })
      return opts?.timeoutMs
        ? withTimeout(deferred.promise, opts.timeoutMs, '封面刷新超时，请稍后重试')
        : deferred.promise
    }

    const runPromise = this.runSingleFlight(target)
    return opts?.timeoutMs
      ? withTimeout(runPromise, opts.timeoutMs, '封面刷新超时，请稍后重试')
      : runPromise
  }

  private runSingleFlight(target: SiteThumbnailCaptureTarget): Promise<SiteThumbnailMeta> {
    const promise = this.withConcurrencySlot(() => this.executeCapture(target)).finally(() => {
      const current = this.inFlightBySiteId.get(target.siteId)
      if (current?.promise === promise) {
        this.inFlightBySiteId.delete(target.siteId)
      }
      const next = this.pendingNextBySiteId.get(target.siteId)
      if (next) {
        this.pendingNextBySiteId.delete(target.siteId)
        this.runSingleFlight(next.target).then(next.deferred.resolve, next.deferred.reject)
      }
    })
    this.inFlightBySiteId.set(target.siteId, { revision: target.revision, promise })
    return promise
  }

  private async withConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeCount >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve)
      })
    }
    this.activeCount += 1
    this.clearIdleTimer()
    try {
      return await fn()
    } finally {
      this.activeCount -= 1
      const nextWake = this.waitQueue.shift()
      if (nextWake) {
        nextWake()
      } else {
        this.scheduleIdleClose()
      }
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer()
    if (this.activeCount > 0 || this.waitQueue.length > 0 || !this.browser) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.activeCount === 0 && this.waitQueue.length === 0) {
        void this.closeBrowser()
      }
    }, this.idleCloseMs)
    this.idleTimer.unref?.()
  }

  private async acquireBrowser(): Promise<PlaywrightBrowserLike> {
    if (this.browser && (typeof this.browser.isConnected !== 'function' || this.browser.isConnected())) {
      return this.browser
    }
    if (this.browserLaunchPromise) {
      return await this.browserLaunchPromise
    }

    const launchPromise = (async () => {
      const executablePath =
        this.explicitBrowserExecutable !== undefined
          ? this.explicitBrowserExecutable
          : resolveSiteThumbnailBrowserExecutable(this.env)
      if (!executablePath) {
        throw new SitesError(
          'THUMBNAIL_BROWSER_UNAVAILABLE',
          '当前服务器未检测到可用的 Chrome/Chromium，已降级展示占位封面',
          503,
        )
      }
      const chromium = this.loadChromium()
      const browser = await chromium.launch({
        headless: true,
        executablePath,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-background-networking',
          '--mute-audio',
        ],
      })
      browser.on?.('disconnected', () => {
        if (this.browser === browser) {
          this.browser = null
        }
      })
      this.browser = browser
      return browser
    })().finally(() => {
      if (this.browserLaunchPromise === launchPromise) {
        this.browserLaunchPromise = null
      }
    })

    this.browserLaunchPromise = launchPromise
    return await launchPromise
  }

  async closeBrowser(): Promise<void> {
    this.clearIdleTimer()
    const current = this.browser
    this.browser = null
    if (current) {
      await current.close().catch(() => undefined)
    }
  }

  async close(): Promise<void> {
    await this.closeBrowser()
  }

  private async lookupIpsCached(hostname: string): Promise<string[]> {
    const now = Date.now()
    const cached = this.dnsCache.get(hostname)
    if (cached && cached.expiresAt > now) {
      return cached.ips
    }
    const ips = await this.resolveHostIps(hostname)
    if (this.dnsCache.size > 512) {
      this.dnsCache.clear()
    }
    this.dnsCache.set(hostname, { ips, expiresAt: now + DNS_CACHE_TTL_MS })
    return ips
  }

  async shouldBlockRequestUrl(requestUrl: string, allowedTargetHost?: string): Promise<boolean> {
    let parsed: URL
    try {
      parsed = new URL(requestUrl)
    } catch {
      return true
    }
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return true
    }
    const host = normalizeHost(parsed.hostname)
    if (this.allowInsecureTestTarget && allowedTargetHost && host === normalizeHost(allowedTargetHost)) {
      return false
    }
    if (isBlockedSsrfHostname(host)) {
      return true
    }
    if (isIP(host)) {
      return isPrivateOrReservedIp(host)
    }
    try {
      const ips = await this.lookupIpsCached(host)
      if (ips.some((ip) => isPrivateOrReservedIp(ip))) {
        return true
      }
    } catch {
      // DNS 暂时失败时不放行到已知私有段之外的特殊处理，交由浏览器网络层自然报错
    }
    return false
  }

  private async executeCapture(target: SiteThumbnailCaptureTarget): Promise<SiteThumbnailMeta> {
    const parsedTarget = validateThumbnailTargetUrl(target.targetUrl, target, this.baseDomain, {
      allowInsecureTestTarget: this.allowInsecureTestTarget,
    })
    const startEpoch = this.siteDeleteEpoch.get(target.siteId) ?? 0
    const browser = await this.acquireBrowser()
    const context = await browser.newContext({
      viewport: { ...SITE_THUMBNAIL_VIEWPORT },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce',
      javaScriptEnabled: true,
      ignoreHTTPSErrors: false,
    })

    try {
      const page = await context.newPage()
      await page.route('**/*', async (route) => {
        const reqUrl = route.request().url()
        const blocked = await this.shouldBlockRequestUrl(reqUrl, parsedTarget.hostname)
        if (blocked) {
          await route.abort('blockedbyclient').catch(() => undefined)
          return
        }
        await route.continue().catch(() => undefined)
      })

      try {
        await page.goto(parsedTarget.toString(), {
          waitUntil: 'networkidle',
          timeout: this.navigationTimeoutMs,
        })
      } catch (navErr) {
        const currentUrl = typeof page.url === 'function' ? page.url() : ''
        if (!currentUrl || currentUrl === 'about:blank') {
          await page.goto(parsedTarget.toString(), {
            waitUntil: 'domcontentloaded',
            timeout: this.navigationTimeoutMs,
          })
        } else {
          // networkidle 超时但主文档已加载，降级等 domcontentloaded 后截当前帧
          thumbLog.debug('thumbnail networkidle timed out, falling back to current frame', {
            siteId: target.siteId,
            slug: target.slug,
            err: navErr instanceof Error ? navErr.message : String(navErr),
          })
          await page.waitForLoadState?.('domcontentloaded', { timeout: 2_000 }).catch(() => undefined)
        }
      }

      if (this.settleDelayMs > 0) {
        if (typeof page.waitForTimeout === 'function') {
          await page.waitForTimeout(this.settleDelayMs)
        } else {
          await new Promise((r) => setTimeout(r, this.settleDelayMs))
        }
      }

      const rawPng = await page.screenshot({ type: 'png', fullPage: false })
      const webpBuffer = await this.encodeWebp(rawPng)
      if (webpBuffer.length === 0) {
        throw new SitesError('THUMBNAIL_CAPTURE_FAILED', '生成的封面图像为空', 502, true)
      }

      if ((this.siteDeleteEpoch.get(target.siteId) ?? 0) !== startEpoch) {
        throw new SitesError('SITE_NOT_FOUND', '站点已删除，丢弃过期封面截图', 404)
      }

      const sha256 = createHash('sha256').update(webpBuffer).digest('hex')
      const meta: SiteThumbnailMeta = {
        revision: target.revision,
        capturedAt: new Date().toISOString(),
        sha256,
        contentType: 'image/webp',
        sizeBytes: webpBuffer.length,
      }

      await mkdir(this.storageDir, { recursive: true })
      await writeFileAtomic(this.webpPath(target.siteId), webpBuffer)
      await writeFileAtomic(this.metaPath(target.siteId), JSON.stringify(meta))
      return meta
    } catch (err) {
      if (err instanceof SitesError) throw err
      const msg = err instanceof Error ? err.message : String(err)
      throw new SitesError('THUMBNAIL_CAPTURE_FAILED', `站点封面截图失败: ${msg}`, 502, true)
    } finally {
      await context.close().catch(() => undefined)
    }
  }
}
