import { createHash, randomBytes } from 'node:crypto'
import dns from 'node:dns'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import sharp from 'sharp'
import { createSiteThumbnailPaths } from '../configRegistry/siteThumbnailPaths.js'
import { rootLogger } from '../logging/logger.js'
import {
  classifyThumbnailHost,
  isBlockedSsrfHostname,
  isPrivateOrReservedIp,
  normalizeHost,
} from './siteThumbnailAddress.js'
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
export function resolveSiteThumbnailBrowserExecutable(env?: NodeJS.ProcessEnv): string | null {
  return findThumbnailBrowser(createSiteThumbnailPaths(env))
}

function findThumbnailBrowser(paths: ReturnType<typeof createSiteThumbnailPaths>): string | null {
  const thumbExplicit = paths.preferredBrowser()
  if (thumbExplicit) {
    if (isRegularFile(thumbExplicit)) return thumbExplicit
    thumbLog.warn('OC_SITES_THUMB_BROWSER points to a non-existent file', { path: thumbExplicit })
    return null
  }
  const e2eExplicit = paths.fallbackBrowser()
  if (e2eExplicit && isRegularFile(e2eExplicit)) {
    return e2eExplicit
  }
  for (const candidate of SYSTEM_BROWSER_CANDIDATES) {
    if (isRegularFile(candidate)) return candidate
  }
  for (const cacheDir of paths.cacheDirectories()) {
    const found = findNewestPlaywrightChromium(cacheDir)
    if (found) return found
  }
  return null
}

export { resolveSiteThumbnailStorageDir } from '../configRegistry/siteThumbnailPaths.js'

export { isBlockedSsrfHostname, isPrivateOrReservedIp }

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
  private readonly paths: ReturnType<typeof createSiteThumbnailPaths>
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
    this.paths = createSiteThumbnailPaths(opts.env)
    this.storageDir = opts.storageDir ?? this.paths.storageDir()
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
          : findThumbnailBrowser(this.paths)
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
    const policy = classifyThumbnailHost(host)
    if (policy !== 'resolve') return policy === 'blocked'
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
