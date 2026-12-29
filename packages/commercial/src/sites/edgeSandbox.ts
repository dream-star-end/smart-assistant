import { warnEdgeCleanup } from './edgeCleanup.js'
import { rootLogger } from '../logging/logger.js'
import { hostExecutablePath } from '../configRegistry/hostProcessSettings.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import dns from 'node:dns'
import {
  constants,
  accessSync,
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { mkdir, realpath, rmdir, stat, writeFile } from 'node:fs/promises'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseIpLiteral } from '../transport/ipLiteral.js'
import { siteRequestOver } from '../transport/siteHttp.js'
import {
  siteEdgeSecret,
  resolveSiteAdmissionLimits,
  resolveSiteOutboundFetchLimit,
  siteSqliteModuleCandidates,
} from '../configRegistry/siteRuntime.js'
import {
  type ControlPlaneAiChatArgs,
  type ControlPlaneSitePayArgs,
  type ControlPlaneSitePgArgs,
  SAFE_SITE_PAY_ORDER_NO_RE,
  type SandboxApiResult,
  type SandboxRunMode,
  buildSandboxSpawnSpec,
  createSandboxIpcSession,
  createStdioLogCollector,
  writeLengthFrame,
} from './edgeSandboxHelpers.js'
import {
  type EdgeSandboxLogSink,
  type EdgeSseStreamCallbacks,
  SANDBOX_DEFAULT_API_TIMEOUT_MS,
  SANDBOX_DEFAULT_DB_TIMEOUT_MS,
  SANDBOX_MAX_OUTPUT_BYTES,
  type SiteDbRestoreResult,
  assertReadOnlySiteSql,
  assertSafeSiteSql,
} from './edgeSharedTypes.js'
import { SANDBOX_CHILD_SCRIPT } from './edgeSseStream.js'
import { type SiteDbInspectResponse, type SiteDbQueryResponse, SitesError } from './types.js'

export type { SandboxApiResult }
export {
  SANDBOX_DEFAULT_API_TIMEOUT_MS,
  SANDBOX_DEFAULT_DB_TIMEOUT_MS,
  SANDBOX_MAX_OUTPUT_BYTES,
  assertReadOnlySiteSql,
  assertSafeSiteSql,
}

const SANDBOX_MAX_RSS_BYTES = 256 * 1024 * 1024
/** Online `.backup()` writes up to 256 MiB into `--tmpfs /tmp` (counted in cgroup memory.max); user code never runs in this mode. */
const SANDBOX_BACKUP_MAX_MEMORY_BYTES = 512 * 1024 * 1024
const SANDBOX_MAX_PIDS = 24
export const GLOBAL_MAX_ACTIVE_OUTBOUND_FETCHES = resolveSiteOutboundFetchLimit()
const SANDBOX_MAX_FETCH_BODY_BYTES = 1024 * 1024
const SANDBOX_MAX_FETCH_RESPONSE_BYTES = 5 * 1024 * 1024
const SANDBOX_MAX_SITE_PAY_BODY_BYTES = 64 * 1024
const SANDBOX_MAX_SITE_PAY_RESPONSE_BYTES = 512 * 1024
const SANDBOX_MAX_SITE_PG_BODY_BYTES = 512 * 1024
const SANDBOX_MAX_SITE_PG_RESPONSE_BYTES = 4 * 1024 * 1024

export interface EdgeRuntimeSecretContext {
  edgeSecret: string
  siteId?: string
  contentSha256?: string
  edgeRevision?: number
  forwardedFor?: string
  rawAuthorization?: string
}

const edgeRuntimeContext = new AsyncLocalStorage<EdgeRuntimeSecretContext>()

export function runWithEdgeSecret<T>(
  edgeSecretOrCtx: string | EdgeRuntimeSecretContext,
  fn: () => T,
): T {
  const ctx: EdgeRuntimeSecretContext =
    typeof edgeSecretOrCtx === 'string' ? { edgeSecret: edgeSecretOrCtx } : edgeSecretOrCtx
  return edgeRuntimeContext.run(ctx, fn)
}

const CROSS_ORIGIN_SAFE_HEADERS = new Set(['accept', 'accept-language', 'user-agent'])

const startupLimits = resolveSiteAdmissionLimits()
export const GLOBAL_MAX_CONCURRENT = startupLimits.globalMaxConcurrent
export const GLOBAL_MAX_QUEUE = startupLimits.globalMaxQueue
export const PER_SITE_MAX_CONCURRENT = startupLimits.perSiteMaxConcurrent
export const PER_SITE_MAX_QUEUE = startupLimits.perSiteMaxQueue
export const ADMISSION_QUEUE_TIMEOUT_MS = 5_000

export const SANDBOX_SPAWN_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: '/usr/bin:/bin',
  HOME: '/tmp',
  TMPDIR: '/tmp',
  NODE_PATH: '/sandbox/node_modules',
})

const ALLOWED_SITE_DATA_FILES = new Set([
  'site.db',
  'site.db-wal',
  'site.db-shm',
  'site.db-journal',
])

interface QueuedWaiter {
  slug: string
  signal?: AbortSignal
  resolve: (release: () => void) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  onAbort?: () => void
}

export class EdgeSandboxAdmission {
  private globalActive = 0
  private readonly perSiteActive = new Map<string, number>()
  private readonly perSiteQueued = new Map<string, number>()
  private readonly exclusiveSites = new Set<string>()
  private readonly drainWaiters = new Map<string, Array<() => void>>()
  private readonly queue: QueuedWaiter[] = []

  constructor(
    private readonly limits = {
      ...resolveSiteAdmissionLimits(startupLimits),
      queueTimeoutMs: ADMISSION_QUEUE_TIMEOUT_MS,
    },
  ) {}

  private notifyDrained(slug: string): void {
    const waiters = this.drainWaiters.get(slug)
    if (!waiters || waiters.length === 0) return
    this.drainWaiters.delete(slug)
    for (const fn of waiters) fn()
  }

  private makeRelease(slug: string): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.globalActive = Math.max(0, this.globalActive - 1)
      const siteCur = this.perSiteActive.get(slug) ?? 0
      if (siteCur <= 1) {
        this.perSiteActive.delete(slug)
        this.notifyDrained(slug)
      } else {
        this.perSiteActive.set(slug, siteCur - 1)
      }
      this.drainQueue()
    }
  }

  private canStart(slug: string): boolean {
    if (this.exclusiveSites.has(slug)) return false
    if (this.globalActive >= this.limits.globalMaxConcurrent) return false
    const siteCur = this.perSiteActive.get(slug) ?? 0
    return siteCur < this.limits.perSiteMaxConcurrent
  }

  /**
   * Pauses new sandbox admissions for `slug`, waits for all in-flight sandboxes
   * (including their `cleanupSiteDataExtras` finalizers) to exit, runs `fn`
   * exclusively, and then resumes queued admissions.
   */
  async runExclusiveForSite<T>(slug: string, fn: () => Promise<T>, timeoutMs = 15_000): Promise<T> {
    if (this.exclusiveSites.has(slug)) {
      throw new SitesError('SLUG_BUSY', '站点正在执行数据库恢复，请稍后重试', 409, true)
    }
    this.exclusiveSites.add(slug)
    try {
      if ((this.perSiteActive.get(slug) ?? 0) > 0) {
        await new Promise<void>((resolveWait, rejectWait) => {
          const onDrain = (): void => {
            clearTimeout(timer)
            resolveWait()
          }
          const timer = setTimeout(() => {
            const list = this.drainWaiters.get(slug)
            if (list) {
              const idx = list.indexOf(onDrain)
              if (idx >= 0) list.splice(idx, 1)
              if (list.length === 0) this.drainWaiters.delete(slug)
            }
            rejectWait(
              new SitesError('SLUG_BUSY', '站点当前访问繁忙，请稍后重试数据库恢复', 503, true),
            )
          }, timeoutMs)
          const list = this.drainWaiters.get(slug) ?? []
          list.push(onDrain)
          this.drainWaiters.set(slug, list)
        })
      }
      return await fn()
    } finally {
      this.exclusiveSites.delete(slug)
      this.drainQueue()
    }
  }

  private grantSlot(slug: string): () => void {
    this.globalActive += 1
    this.perSiteActive.set(slug, (this.perSiteActive.get(slug) ?? 0) + 1)
    return this.makeRelease(slug)
  }

  private cleanupWaiter(waiter: QueuedWaiter): void {
    clearTimeout(waiter.timer)
    if (waiter.onAbort && waiter.signal) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
    const q = this.perSiteQueued.get(waiter.slug) ?? 0
    if (q <= 1) this.perSiteQueued.delete(waiter.slug)
    else this.perSiteQueued.set(waiter.slug, q - 1)
  }

  private drainQueue(): void {
    for (let i = 0; i < this.queue.length; ) {
      const waiter = this.queue[i]!
      if (waiter.signal?.aborted) {
        this.queue.splice(i, 1)
        this.cleanupWaiter(waiter)
        waiter.reject(new SitesError('SLUG_BUSY', '请求已取消', 499, false))
        continue
      }
      if (!this.canStart(waiter.slug)) {
        i += 1
        continue
      }
      this.queue.splice(i, 1)
      this.cleanupWaiter(waiter)
      waiter.resolve(this.grantSlot(waiter.slug))
      if (this.globalActive >= this.limits.globalMaxConcurrent) break
    }
  }

  acquire(slug: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new SitesError('SLUG_BUSY', '请求已取消', 499, false))
    }
    if (this.canStart(slug)) {
      return Promise.resolve(this.grantSlot(slug))
    }
    const siteQ = this.perSiteQueued.get(slug) ?? 0
    if (this.queue.length >= this.limits.globalMaxQueue || siteQ >= this.limits.perSiteMaxQueue) {
      return Promise.reject(new SitesError('SLUG_BUSY', '站点请求并发已满，请稍后重试', 429, true))
    }
    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      const waiter: QueuedWaiter = {
        slug,
        signal,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          const idx = this.queue.indexOf(waiter)
          if (idx >= 0) this.queue.splice(idx, 1)
          this.cleanupWaiter(waiter)
          rejectPromise(new SitesError('SLUG_BUSY', '站点请求排队超时，请稍后重试', 429, true))
        }, this.limits.queueTimeoutMs),
      }
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.queue.indexOf(waiter)
          if (idx >= 0) this.queue.splice(idx, 1)
          this.cleanupWaiter(waiter)
          rejectPromise(new SitesError('SLUG_BUSY', '请求已取消', 499, false))
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.perSiteQueued.set(slug, siteQ + 1)
      this.queue.push(waiter)
    })
  }
}

export const sharedSandboxAdmission = new EdgeSandboxAdmission()

let activeOutboundFetches = 0
let cachedBwrapBin: string | null | undefined
let cachedPrlimitBin: string | null | undefined
let cachedSqliteModPath: string | null | undefined

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveBwrapBinary(): string {
  if (cachedBwrapBin !== undefined) {
    if (!cachedBwrapBin)
      throw new SitesError('EDGE_UNAVAILABLE', '边缘安全沙箱 bwrap 不可用', 503, true)
    return cachedBwrapBin
  }
  const envPath = hostExecutablePath(':')
    .map((d) => join(d, 'bwrap'))
  for (const cand of ['/usr/bin/bwrap', '/bin/bwrap', ...envPath]) {
    if (isExecutable(cand)) {
      cachedBwrapBin = cand
      return cand
    }
  }
  cachedBwrapBin = null
  throw new SitesError('EDGE_UNAVAILABLE', '边缘安全沙箱 bwrap 不可用', 503, true)
}

function resolvePrlimitBinary(): string {
  if (cachedPrlimitBin !== undefined) {
    if (!cachedPrlimitBin) {
      throw new SitesError('EDGE_UNAVAILABLE', '边缘安全沙箱 prlimit 资源限制器不可用', 503, true)
    }
    return cachedPrlimitBin
  }
  for (const cand of ['/usr/bin/prlimit', '/bin/prlimit']) {
    if (isExecutable(cand)) {
      cachedPrlimitBin = cand
      return cand
    }
  }
  cachedPrlimitBin = null
  throw new SitesError('EDGE_UNAVAILABLE', '边缘安全沙箱 prlimit 资源限制器不可用', 503, true)
}

export function resolveBetterSqliteModulePath(): string | null {
  if (cachedSqliteModPath !== undefined) return cachedSqliteModPath
  const req = createRequire(import.meta.url)
  const candidates = siteSqliteModuleCandidates()

  for (const cand of candidates) {
    try {
      const resolved = req.resolve(cand)
      cachedSqliteModPath = resolved
      return resolved
    } catch (err) {
      // Candidate locations differ across hosts; keep searching if an optional path is absent.
      if ((err as NodeJS.ErrnoException)?.code !== 'MODULE_NOT_FOUND') {
        rootLogger.warn('sites_edge_sqlite_resolution_failed')
      }
    }
  }
  cachedSqliteModPath = null
  return null
}

function findPackageRoot(entryFile: string): string {
  const baseDir = dirname(realpathSync(entryFile))
  let cur = baseDir
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(cur, 'package.json'))) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return baseDir
}

let cachedSqliteMounts: Array<{ hostDir: string; containerDir: string }> | undefined

function isWorldTraversablePath(targetPath: string): boolean {
  let cur: string
  try {
    cur = realpathSync(targetPath)
    const leafSt = statSync(cur)
    const leafNeed = leafSt.isDirectory() ? 0o005 : 0o004
    if ((leafSt.mode & leafNeed) !== leafNeed) return false
  } catch {
    return false
  }
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
    try {
      const st = statSync(cur)
      if ((st.mode & 0o005) !== 0o005) return false
    } catch {
      return false
    }
  }
  return true
}

function makeTreeWorldReadable(rootDir: string): void {
  chmodSync(rootDir, 0o755)
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      makeTreeWorldReadable(full)
    } else {
      const st = statSync(full)
      const isExec = (st.mode & 0o111) !== 0 || full.endsWith('.node')
      chmodSync(full, isExec ? 0o755 : 0o644)
    }
  }
}

function resolveSqliteSandboxMounts(): Array<{ hostDir: string; containerDir: string }> {
  if (cachedSqliteMounts) return cachedSqliteMounts
  const sqliteEntry = resolveBetterSqliteModulePath()
  if (!sqliteEntry) {
    cachedSqliteMounts = []
    return cachedSqliteMounts
  }
  const reqSqlite = createRequire(sqliteEntry)
  const sqliteRoot = findPackageRoot(sqliteEntry)
  const rawMounts: Array<{ pkgName: string; hostDir: string; containerDir: string }> = [
    {
      pkgName: 'better-sqlite3',
      hostDir: sqliteRoot,
      containerDir: '/sandbox/node_modules/better-sqlite3',
    },
  ]
  try {
    const bindingsEntry = reqSqlite.resolve('bindings')
    rawMounts.push({
      pkgName: 'bindings',
      hostDir: findPackageRoot(bindingsEntry),
      containerDir: '/sandbox/node_modules/bindings',
    })
    const reqBindings = createRequire(bindingsEntry)
    const fileUriEntry = reqBindings.resolve('file-uri-to-path')
    rawMounts.push({
      pkgName: 'file-uri-to-path',
      hostDir: findPackageRoot(fileUriEntry),
      containerDir: '/sandbox/node_modules/file-uri-to-path',
    })
  } catch (err) {
    // Bundled SQLite distributions may not have separate binding packages.
    if ((err as NodeJS.ErrnoException)?.code !== 'MODULE_NOT_FOUND') {
      rootLogger.warn('sites_edge_sqlite_bindings_unavailable')
    }
  }

  if (rawMounts.every((m) => isWorldTraversablePath(m.hostDir))) {
    cachedSqliteMounts = rawMounts.map(({ hostDir, containerDir }) => ({ hostDir, containerDir }))
    return cachedSqliteMounts
  }

  const stageRoot = join(
    tmpdir(),
    `oc-sites-sqlite-rt-${process.pid}-${randomBytes(4).toString('hex')}`,
  )
  mkdirSync(stageRoot, { recursive: true, mode: 0o755 })
  chmodSync(stageRoot, 0o755)
  const staged: Array<{ hostDir: string; containerDir: string }> = []
  for (const m of rawMounts) {
    const dst = join(stageRoot, m.pkgName)
    cpSync(realpathSync(m.hostDir), dst, { recursive: true })
    makeTreeWorldReadable(dst)
    staged.push({ hostDir: dst, containerDir: m.containerDir })
  }
  process.once('exit', () => {
    try {
      rmSync(stageRoot, { recursive: true, force: true })
    } catch (err) {
      warnEdgeCleanup('sqlite_stage', err)
    }
  })
  cachedSqliteMounts = staged
  return cachedSqliteMounts
}

export function ensureSandboxDataDirWritable(siteDataDir: string): void {
  let existed = false
  try {
    const st = lstatSync(siteDataDir)
    if (st.isSymbolicLink()) {
      unlinkSync(siteDataDir)
    } else if (!st.isDirectory()) {
      throw new SitesError('INVALID_INPUT', 'site data path is not a directory', 400)
    } else {
      existed = true
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  if (!existed) {
    mkdirSync(siteDataDir, { recursive: true, mode: 0o777 })
  }
  let fd = -1
  try {
    fd = openSync(siteDataDir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
    fchmodSync(fd, 0o777)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new SitesError('INVALID_INPUT', 'site data directory cannot be a symlink', 400)
    }
    /* best effort when already owned by sandbox uid */
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch (err) {
        warnEdgeCleanup('data_fd', err)
      }
    }
  }
}

export function cleanupSiteDataExtras(siteDataDir: string): void {
  // One report per sweep, even if many entries cannot be removed. A concurrent
  // writer may already have removed an entry by the time we inspect it.
  let failure: unknown
  try {
    const dirSt = lstatSync(siteDataDir)
    if (dirSt.isSymbolicLink()) {
      unlinkSync(siteDataDir)
      return
    }
    if (!dirSt.isDirectory()) return
    for (const name of readdirSync(siteDataDir)) {
      const full = join(siteDataDir, name)
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink()) {
          unlinkSync(full)
        } else if (!ALLOWED_SITE_DATA_FILES.has(name) || !st.isFile()) {
          rmSync(full, { recursive: true, force: true })
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') failure ??= err
      }
    }
  } catch (err) {
    failure ??= err
  }
  if (failure) warnEdgeCleanup('site_data', failure)
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

async function setupSandboxCgroup(maxMemoryBytes = SANDBOX_MAX_RSS_BYTES): Promise<string | null> {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  const cgBase = '/sys/fs/cgroup'
  if (!(await pathExistsAsync(cgBase))) {
    if (isRoot) throw new SitesError('EDGE_UNAVAILABLE', '边缘安全沙箱 cgroup2 不可用', 503, true)
    return null
  }
  const cgDir = `${cgBase}/oc-site-${randomBytes(8).toString('hex')}`
  try {
    await mkdir(cgDir)
    await writeFile(`${cgDir}/memory.max`, String(maxMemoryBytes))
    if (await pathExistsAsync(`${cgDir}/memory.swap.max`)) {
      await writeFile(`${cgDir}/memory.swap.max`, '0')
    }
    await writeFile(`${cgDir}/pids.max`, String(SANDBOX_MAX_PIDS))
    return cgDir
  } catch {
    try {
      await rmdir(cgDir)
    } catch (err) {
      // Non-root hosts can have a read-only cgroup tree; no group was created there.
      if (isRoot) warnEdgeCleanup('cgroup', err)
    }
    if (isRoot) {
      throw new SitesError('EDGE_UNAVAILABLE', '无法创建沙箱 cgroup2 资源隔离组', 503, true)
    }
    return null
  }
}

async function teardownSandboxCgroup(cgDir: string | null): Promise<void> {
  if (!cgDir) return
  try {
    await writeFile(`${cgDir}/cgroup.kill`, '1')
  } catch (err) {
    // best-effort: the group may already be gone; final rmdir reports residual resources.
    void err
  }
  try {
    await rmdir(cgDir)
  } catch {
    const retryTimer = setTimeout(() => {
      void writeFile(`${cgDir}/cgroup.kill`, '1')
        .catch(() => undefined) // The final removal below also covers a racing exit.
        .finally(() => {
          void rmdir(cgDir).catch((err) => warnEdgeCleanup('cgroup', err))
        })
    }, 80)
    retryTimer.unref()
  }
}

function measureProcessTreeUsage(rootPid: number): { rssBytes: number; procCount: number } {
  const parentToChildren = new Map<number, number[]>()
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      const pid = Number(entry)
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const rparen = stat.lastIndexOf(')')
        if (rparen < 0) continue
        const rest = stat.slice(rparen + 2).split(' ')
        const ppid = Number.parseInt(rest[1] ?? '', 10)
        if (!Number.isFinite(ppid)) continue
        let arr = parentToChildren.get(ppid)
        if (!arr) {
          arr = []
          parentToChildren.set(ppid, arr)
        }
        arr.push(pid)
      } catch (err) {
        // best-effort: the host-wide /proc scan races exits and may include hidden processes.
        void err
      }
    }
  } catch {
    return { rssBytes: 0, procCount: 0 }
  }

  const queue = [rootPid]
  const seen = new Set<number>()
  let rssBytes = 0
  let procCount = 0
  while (queue.length > 0) {
    const pid = queue.shift()!
    if (seen.has(pid)) continue
    seen.add(pid)
    procCount += 1
    try {
      const statm = readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/)
      const pages = Number.parseInt(statm[1] ?? '', 10)
      if (Number.isFinite(pages) && pages > 0) rssBytes += pages * 4096
    } catch (err) {
      // best-effort: processes can exit after the scan; children still need accounting.
      void err
    }
    const kids = parentToChildren.get(pid)
    if (kids) queue.push(...kids)
  }
  return { rssBytes, procCount }
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10))
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function isPrivateOrReservedIp(ip: string): boolean {
  const clean =
    String(ip || '')
      .toLowerCase()
      .split('%')[0] ?? ''
  if (!clean) return true
  const family = parseIpLiteral(clean)?.family
  if (family === 4) return isPrivateOrReservedIpv4(clean)
  if (family === 6) {
    if (clean === '::' || clean === '::1') return true
    if (clean.startsWith('::ffff:')) return isPrivateOrReservedIpv4(clean.slice(7))
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true
    if (
      clean.startsWith('fe8') ||
      clean.startsWith('fe9') ||
      clean.startsWith('fea') ||
      clean.startsWith('feb')
    ) {
      return true
    }
    if (clean.startsWith('ff')) return true
    return false
  }
  return true
}

async function resolveAndValidateHost(
  hostname: string,
  allowPrivate: boolean,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const bare = hostname.replace(/^\[|\]$/g, '')
  const literal = parseIpLiteral(bare)
  if (literal) {
    if (!allowPrivate && isPrivateOrReservedIp(bare)) {
      throw new Error('SSRF_BLOCKED: destination IP is not allowed')
    }
    return [{ address: bare, family: literal.family }]
  }
  const addrs = await dns.promises.lookup(bare, { all: true, verbatim: true })
  if (!addrs || addrs.length === 0) throw new Error('FETCH_DNS_EMPTY')
  const normalized: Array<{ address: string; family: 4 | 6 }> = []
  for (const item of addrs) {
    if (!allowPrivate && isPrivateOrReservedIp(item.address)) {
      throw new Error('SSRF_BLOCKED: destination resolves to private/internal IP')
    }
    normalized.push({ address: item.address, family: item.family === 6 ? 6 : 4 })
  }
  return normalized
}

async function executeTrustedOutboundFetch(
  reqPayload: {
    url: string
    method: string
    headers: Record<string, string>
    bodyBase64: string
    redirect: 'follow' | 'manual' | 'error'
  },
  opts: {
    allowPrivate: boolean
    signal: AbortSignal
    deadlineMs: number
  },
): Promise<{
  ok: boolean
  status: number
  statusText: string
  url: string
  redirected: boolean
  headers: Record<string, string>
  bodyBase64: string
}> {
  const maxOutboundFetches = resolveSiteOutboundFetchLimit(GLOBAL_MAX_ACTIVE_OUTBOUND_FETCHES)
  if (activeOutboundFetches >= maxOutboundFetches) {
    throw new Error('FETCH_BUSY: global outbound fetch concurrency reached')
  }
  activeOutboundFetches += 1
  try {
    let currentUrl = new URL(reqPayload.url)
    let method = reqPayload.method.toUpperCase()
    let headers: Record<string, string> = { ...reqPayload.headers }
    let bodyBuf: Buffer | null = reqPayload.bodyBase64
      ? Buffer.from(reqPayload.bodyBase64, 'base64')
      : null
    if (bodyBuf && bodyBuf.length > SANDBOX_MAX_FETCH_BODY_BYTES) {
      throw new Error('FETCH_REQUEST_TOO_LARGE')
    }

    for (let hop = 0; hop <= 5; hop += 1) {
      if (opts.signal.aborted) throw new Error('FETCH_ABORTED')
      const remainingMs = opts.deadlineMs - Date.now()
      if (remainingMs <= 20) throw new Error('FETCH_DEADLINE_EXCEEDED')
      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
        throw new Error('SSRF_BLOCKED: only http/https allowed')
      }
      const pinned = await resolveAndValidateHost(currentUrl.hostname, opts.allowPrivate)
      const mod = siteRequestOver(currentUrl.protocol === 'https:')
      const hopTimeoutMs = Math.min(6_000, remainingMs)

      const out = await new Promise<{
        status: number
        statusText: string
        headers: Record<string, string>
        location?: string
        body: Buffer
      }>((resolvePromise, rejectPromise) => {
        let done = false
        let resRef: NodeJS.ReadableStream | null = null
        const finish = (fn: () => void) => {
          if (done) return
          done = true
          clearTimeout(absTimer)
          opts.signal.removeEventListener('abort', onParentAbort)
          fn()
        }
        const onParentAbort = () => {
          req.destroy(new Error('FETCH_ABORTED'))
          if (resRef) {
            const sock = (resRef as { destroy?: (e?: Error) => void }).destroy
            if (typeof sock === 'function') sock.call(resRef)
          }
          finish(() => rejectPromise(new Error('FETCH_ABORTED')))
        }
        const absTimer = setTimeout(
          () => req.destroy(new Error('FETCH_TIMEOUT')),
          hopTimeoutMs,
        ).unref()
        opts.signal.addEventListener('abort', onParentAbort, { once: true })

        const req = mod(
          {
            protocol: currentUrl.protocol,
            hostname: currentUrl.hostname,
            port: currentUrl.port || (currentUrl.protocol === 'https:' ? 443 : 80),
            method,
            path: currentUrl.pathname + currentUrl.search,
            headers,
            signal: opts.signal,
            lookup(_host, lookupOpts, cb) {
              if (typeof lookupOpts === 'function') {
                return (lookupOpts as (err: null, addr: string, fam: number) => void)(
                  null,
                  pinned[0]!.address,
                  pinned[0]!.family,
                )
              }
              if (lookupOpts && typeof lookupOpts === 'object' && lookupOpts.all) {
                return (
                  cb as (err: null, addrs: Array<{ address: string; family: 4 | 6 }>) => void
                )(null, pinned)
              }
              return (cb as (err: null, addr: string, fam: number) => void)(
                null,
                pinned[0]!.address,
                pinned[0]!.family,
              )
            },
          },
          (res) => {
            resRef = res
            const status = res.statusCode ?? 502
            const respHeaders: Record<string, string> = {}
            for (const [k, v] of Object.entries(res.headers)) {
              respHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '')
            }
            const location =
              typeof res.headers.location === 'string' ? res.headers.location : undefined
            if ([301, 302, 303, 307, 308].includes(status) && location) {
              res.destroy()
              finish(() =>
                resolvePromise({
                  status,
                  statusText: res.statusMessage ?? '',
                  headers: respHeaders,
                  location,
                  body: Buffer.alloc(0),
                }),
              )
              return
            }
            const chunks: Buffer[] = []
            let total = 0
            res.on('data', (chunk: Buffer) => {
              total += chunk.length
              if (total > SANDBOX_MAX_FETCH_RESPONSE_BYTES) {
                req.destroy(new Error('FETCH_RESPONSE_TOO_LARGE'))
                res.destroy()
                return
              }
              chunks.push(chunk)
            })
            res.on('end', () => {
              finish(() =>
                resolvePromise({
                  status,
                  statusText: res.statusMessage ?? '',
                  headers: respHeaders,
                  body: Buffer.concat(chunks),
                }),
              )
            })
            res.on('error', (err) => finish(() => rejectPromise(err)))
          },
        )
        req.on('error', (err) => finish(() => rejectPromise(err)))
        if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf)
        req.end()
      })

      if (out.location) {
        if (reqPayload.redirect === 'manual') {
          return {
            ok: false,
            status: out.status,
            statusText: out.statusText,
            url: currentUrl.toString(),
            redirected: hop > 0,
            headers: out.headers,
            bodyBase64: '',
          }
        }
        if (reqPayload.redirect === 'error') {
          throw new Error('REDIRECT_BLOCKED')
        }
        if (hop >= 5) throw new Error('TOO_MANY_REDIRECTS')
        const nextUrl = new URL(out.location, currentUrl)
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          throw new Error('SSRF_BLOCKED: redirect to non-http protocol')
        }
        const sameOrigin = nextUrl.origin === currentUrl.origin
        if (!sameOrigin) {
          if ((out.status === 307 || out.status === 308) && method !== 'GET' && method !== 'HEAD') {
            throw new Error(
              'CROSS_ORIGIN_REDIRECT_BLOCKED: non-idempotent 307/308 cross-origin redirect forbidden',
            )
          }
          const safeAllowlistHeaders: Record<string, string> = {}
          for (const [k, v] of Object.entries(headers)) {
            if (CROSS_ORIGIN_SAFE_HEADERS.has(k.toLowerCase())) {
              safeAllowlistHeaders[k.toLowerCase()] = v
            }
          }
          headers = safeAllowlistHeaders
          if (method !== 'HEAD') method = 'GET'
          bodyBuf = null
        } else if (
          out.status === 303 ||
          ((out.status === 301 || out.status === 302) && method === 'POST')
        ) {
          method = 'GET'
          bodyBuf = null
          headers = Object.fromEntries(
            Object.entries(headers).filter(([k]) => {
              const lk = k.toLowerCase()
              return lk !== 'content-length' && lk !== 'content-type'
            }),
          )
        }
        currentUrl = nextUrl
        continue
      }

      return {
        ok: out.status >= 200 && out.status < 300,
        status: out.status,
        statusText: out.statusText,
        url: currentUrl.toString(),
        redirected: hop > 0,
        headers: out.headers,
        bodyBase64: out.body.toString('base64'),
      }
    }
    throw new Error('TOO_MANY_REDIRECTS')
  } finally {
    activeOutboundFetches = Math.max(0, activeOutboundFetches - 1)
  }
}

function pipeAiSseResponse(
  res: IncomingMessage,
  req: ClientRequest,
  args: Pick<ControlPlaneAiChatArgs, 'reqId' | 'onFrame'>,
  status: number,
  finish: () => void,
): void {
  args.onFrame({ type: 'ai_chat_start', id: args.reqId, status })
  let total = 0
  res.on('data', (chunk: Buffer) => {
    total += chunk.length
    if (total > SANDBOX_MAX_FETCH_RESPONSE_BYTES) {
      req.destroy(new Error('AI_RESPONSE_TOO_LARGE'))
      return
    }
    args.onFrame({ type: 'ai_chat_chunk', id: args.reqId, dataBase64: chunk.toString('base64') })
  })
  res.on('end', () => {
    finish()
    args.onFrame({ type: 'ai_chat_end', id: args.reqId })
  })
  res.on('error', (err) => {
    finish()
    args.onFrame({ type: 'ai_chat_error', id: args.reqId, error: err.message })
  })
}

function emitBufferedAiResponse(
  args: Pick<ControlPlaneAiChatArgs, 'reqId' | 'wantStream' | 'onFrame'>,
  status: number,
  bodyBuf: Buffer,
): void {
  if (args.wantStream) {
    if (status >= 400) {
      args.onFrame({
        type: 'ai_chat_error',
        id: args.reqId,
        error: `AI_HTTP_${status}: ${bodyBuf.toString('utf8').slice(0, 300)}`,
      })
      return
    }
    args.onFrame({ type: 'ai_chat_start', id: args.reqId, status })
    if (bodyBuf.length > 0) {
      args.onFrame({
        type: 'ai_chat_chunk',
        id: args.reqId,
        dataBase64: bodyBuf.toString('base64'),
      })
    }
    args.onFrame({ type: 'ai_chat_end', id: args.reqId })
    return
  }
  args.onFrame({
    type: 'ai_chat_res',
    id: args.reqId,
    status,
    bodyBase64: bodyBuf.toString('base64'),
  })
}

function collectBufferedAiResponse(
  res: IncomingMessage,
  req: ClientRequest,
  args: Pick<ControlPlaneAiChatArgs, 'reqId' | 'wantStream' | 'onFrame'>,
  status: number,
  finish: () => void,
): void {
  const chunks: Buffer[] = []
  let total = 0
  res.on('data', (chunk: Buffer) => {
    total += chunk.length
    if (total > SANDBOX_MAX_FETCH_RESPONSE_BYTES) {
      req.destroy(new Error('AI_RESPONSE_TOO_LARGE'))
      return
    }
    chunks.push(chunk)
  })
  res.on('end', () => {
    finish()
    emitBufferedAiResponse(args, status, Buffer.concat(chunks))
  })
  res.on('error', (err) => {
    finish()
    args.onFrame({ type: 'ai_chat_error', id: args.reqId, error: err.message })
  })
}

function executeControlPlaneAiChat(args: ControlPlaneAiChatArgs): void {
  const target = new URL(
    `/api/sites/${encodeURIComponent(args.slug)}/visitor-ai`,
    args.controlPlaneOrigin,
  )
  const payloadBuf = Buffer.from(JSON.stringify(args.body), 'utf8')
  if (payloadBuf.length > 256 * 1024) {
    args.onFrame({ type: 'ai_chat_error', id: args.reqId, error: 'AI_REQUEST_TOO_LARGE' })
    return
  }
  const remainingMs = Math.max(200, args.deadlineMs - Date.now())
  const mod = siteRequestOver(target.protocol === 'https:')
  let finished = false
  let upResRef: IncomingMessage | null = null
  const finish = () => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    args.signal.removeEventListener('abort', onAbort)
  }
  const onAbort = () => {
    req.destroy(new Error('AI_ABORTED'))
    upResRef?.destroy()
    finish()
  }
  const timer = setTimeout(() => {
    req.destroy(new Error('AI_TIMEOUT'))
    upResRef?.destroy()
  }, remainingMs)
  timer.unref()
  args.signal.addEventListener('abort', onAbort, { once: true })

  const req = mod(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: 'POST',
      path: target.pathname + target.search,
      headers: {
        authorization: `Bearer ${args.visitorToken}`,
        ...(args.siteOrigin ? { origin: args.siteOrigin } : {}),
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(payloadBuf.length),
        accept: args.wantStream ? 'text/event-stream, application/json' : 'application/json',
        'x-oc-site-slug': args.slug,
      },
      signal: args.signal,
    },
    (res) => {
      upResRef = res
      const status = res.statusCode ?? 502
      const ct = String(res.headers['content-type'] ?? '').toLowerCase()
      if (args.wantStream && status >= 200 && status < 300 && ct.includes('text/event-stream')) {
        pipeAiSseResponse(res, req, args, status, finish)
        return
      }
      collectBufferedAiResponse(res, req, args, status, finish)
    },
  )
  req.on('error', (err) => {
    finish()
    args.onFrame({ type: 'ai_chat_error', id: args.reqId, error: err.message })
  })
  req.write(payloadBuf)
  req.end()
}

function buildControlPlaneSitePayRequest(
  args: ControlPlaneSitePayArgs,
): { method: 'GET' | 'POST'; target: URL; bodyBuf: Buffer | null } | { error: string } {
  const basePath = `/api/sites/${encodeURIComponent(args.slug)}/pay/runtime/orders`
  if (args.op === 'createOrder') {
    const bodyBuf = Buffer.from(JSON.stringify(args.payload), 'utf8')
    if (bodyBuf.length > SANDBOX_MAX_SITE_PAY_BODY_BYTES) {
      return { error: 'PAY_REQUEST_TOO_LARGE' }
    }
    return { method: 'POST', target: new URL(basePath, args.controlPlaneOrigin), bodyBuf }
  }
  if (args.op === 'getOrder') {
    const orderNo = typeof args.payload.orderNo === 'string' ? args.payload.orderNo.trim() : ''
    if (!SAFE_SITE_PAY_ORDER_NO_RE.test(orderNo)) {
      return { error: 'INVALID_ORDER_NO' }
    }
    return {
      method: 'GET',
      target: new URL(`${basePath}/${encodeURIComponent(orderNo)}`, args.controlPlaneOrigin),
      bodyBuf: null,
    }
  }
  const target = new URL(basePath, args.controlPlaneOrigin)
  if (typeof args.payload.buyerSub === 'string' && args.payload.buyerSub.trim()) {
    target.searchParams.set('buyerSub', args.payload.buyerSub.trim().slice(0, 128))
  }
  if (typeof args.payload.sku === 'string' && args.payload.sku.trim()) {
    target.searchParams.set('sku', args.payload.sku.trim().slice(0, 64))
  }
  if (typeof args.payload.status === 'string' && args.payload.status.trim()) {
    target.searchParams.set('status', args.payload.status.trim().slice(0, 32))
  }
  if (typeof args.payload.limit === 'number' && Number.isFinite(args.payload.limit)) {
    target.searchParams.set(
      'limit',
      String(Math.max(1, Math.min(100, Math.trunc(args.payload.limit)))),
    )
  }
  return { method: 'GET', target, bodyBuf: null }
}

export function executeControlPlaneSitePay(args: ControlPlaneSitePayArgs): void {
  const spec = buildControlPlaneSitePayRequest(args)
  if ('error' in spec) {
    args.onFrame({ type: 'pay_res', id: args.reqId, error: spec.error })
    return
  }
  const { method, target, bodyBuf } = spec
  const remainingMs = Math.max(200, Math.min(15_000, args.deadlineMs - Date.now()))
  const mod = siteRequestOver(target.protocol === 'https:')
  let finished = false
  let upResRef: IncomingMessage | null = null
  const finish = () => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    args.signal.removeEventListener('abort', onAbort)
  }
  const onAbort = () => {
    req.destroy(new Error('PAY_ABORTED'))
    upResRef?.destroy()
    finish()
  }
  const timer = setTimeout(() => {
    req.destroy(new Error('PAY_TIMEOUT'))
    upResRef?.destroy()
  }, remainingMs)
  timer.unref()
  args.signal.addEventListener('abort', onAbort, { once: true })

  const headers: Record<string, string> = {
    'x-oc-site-edge-secret': args.edgeSecret,
    'x-oc-site-slug': args.slug,
    'x-oc-site-id': args.siteId,
    'x-oc-site-content-sha256': args.contentSha256,
    'x-oc-site-revision': String(args.edgeRevision),
    accept: 'application/json',
    ...(args.forwardedFor ? { 'x-forwarded-for': args.forwardedFor } : {}),
    ...(args.siteOrigin ? { origin: args.siteOrigin } : {}),
    ...(args.rawAuthorization ? { authorization: args.rawAuthorization } : {}),
  }
  if (bodyBuf) {
    headers['content-type'] = 'application/json; charset=utf-8'
    headers['content-length'] = String(bodyBuf.length)
  }

  const req = mod(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method,
      path: target.pathname + target.search,
      headers,
      signal: args.signal,
    },
    (res) => {
      upResRef = res
      const status = res.statusCode ?? 502
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > SANDBOX_MAX_SITE_PAY_RESPONSE_BYTES) {
          req.destroy(new Error('PAY_RESPONSE_TOO_LARGE'))
          res.destroy()
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        finish()
        const safePayload = sanitizeSitePaySandboxPayload(Buffer.concat(chunks), status)
        args.onFrame({
          type: 'pay_res',
          id: args.reqId,
          status,
          bodyBase64: safePayload.toString('base64'),
        })
      })
      res.on('error', (err) => {
        finish()
        args.onFrame({ type: 'pay_res', id: args.reqId, error: err.message })
      })
    },
  )
  req.on('error', (err) => {
    finish()
    args.onFrame({ type: 'pay_res', id: args.reqId, error: err.message })
  })
  if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf)
  req.end()
}

export function executeControlPlaneSitePg(args: ControlPlaneSitePgArgs): void {
  const subPath = args.op === 'tx' ? 'tx' : 'query'
  const target = new URL(
    `/api/sites/${encodeURIComponent(args.slug)}/pg/runtime/${subPath}`,
    args.controlPlaneOrigin,
  )
  const bodyBuf = Buffer.from(JSON.stringify(args.payload), 'utf8')
  if (bodyBuf.length > SANDBOX_MAX_SITE_PG_BODY_BYTES) {
    args.onFrame({ type: 'pg_res', id: args.reqId, error: 'PG_REQUEST_TOO_LARGE' })
    return
  }
  const remainingMs = Math.max(200, Math.min(35_000, args.deadlineMs - Date.now()))
  const mod = siteRequestOver(target.protocol === 'https:')
  let finished = false
  let upResRef: IncomingMessage | null = null
  const finish = () => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    args.signal.removeEventListener('abort', onAbort)
  }
  const onAbort = () => {
    req.destroy(new Error('PG_ABORTED'))
    upResRef?.destroy()
    finish()
  }
  const timer = setTimeout(() => {
    req.destroy(new Error('PG_TIMEOUT'))
    upResRef?.destroy()
  }, remainingMs)
  timer.unref()
  args.signal.addEventListener('abort', onAbort, { once: true })

  const req = mod(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: 'POST',
      path: target.pathname + target.search,
      headers: {
        'x-oc-site-edge-secret': args.edgeSecret,
        'x-oc-site-slug': args.slug,
        'x-oc-site-id': args.siteId,
        accept: 'application/json',
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(bodyBuf.length),
      },
      signal: args.signal,
    },
    (res) => {
      upResRef = res
      const status = res.statusCode ?? 502
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > SANDBOX_MAX_SITE_PG_RESPONSE_BYTES) {
          req.destroy(new Error('PG_RESPONSE_TOO_LARGE'))
          res.destroy()
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        finish()
        args.onFrame({
          type: 'pg_res',
          id: args.reqId,
          status,
          bodyBase64: Buffer.concat(chunks).toString('base64'),
        })
      })
      res.on('error', (err) => {
        finish()
        args.onFrame({ type: 'pg_res', id: args.reqId, error: err.message })
      })
    },
  )
  req.on('error', (err) => {
    finish()
    args.onFrame({ type: 'pg_res', id: args.reqId, error: err.message })
  })
  req.write(bodyBuf)
  req.end()
}

function sanitizeSitePaySandboxPayload(rawBuf: Buffer, status: number): Buffer {
  if (status < 200 || status >= 300 || rawBuf.length === 0) return rawBuf
  try {
    const parsed = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawBuf
    let changed = false
    if (parsed.order && typeof parsed.order === 'object' && !Array.isArray(parsed.order)) {
      const ord = parsed.order as Record<string, unknown>
      if ('buyerUserId' in ord) {
        delete ord.buyerUserId
        changed = true
      }
    }
    if (Array.isArray(parsed.items)) {
      for (const item of parsed.items) {
        if (item && typeof item === 'object' && !Array.isArray(item) && 'buyerUserId' in item) {
          delete (item as Record<string, unknown>).buyerUserId
          changed = true
        }
      }
    }
    return changed ? Buffer.from(JSON.stringify(parsed), 'utf8') : rawBuf
  } catch {
    return rawBuf
  }
}

export function buildBwrapArgs(opts: {
  nodeReal: string
  sqliteMounts: Array<{ hostDir: string; containerDir: string }>
  serverDir?: string
  siteDataDir?: string
}): string[] {
  const args: string[] = [
    '--unshare-all',
    '--uid',
    '65534',
    '--gid',
    '65534',
    '--die-with-parent',
    '--new-session',
    '--setenv',
    'PATH',
    '/usr/bin:/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'NODE_PATH',
    '/sandbox/node_modules',
  ]

  if (existsSync('/usr')) args.push('--ro-bind', '/usr', '/usr')
  for (const sysPath of ['/bin', '/lib', '/lib64']) {
    try {
      const st = lstatSync(sysPath)
      if (st.isSymbolicLink()) {
        args.push('--symlink', readlinkSync(sysPath), sysPath)
      } else if (st.isDirectory()) {
        args.push('--ro-bind', sysPath, sysPath)
      }
    } catch (err) {
      // best-effort: compatibility paths differ across Linux distributions.
      void err
    }
  }
  if (existsSync('/etc/ld.so.cache')) {
    args.push('--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache')
  }
  if (!opts.nodeReal.startsWith('/usr/')) {
    const nodePrefix = resolve(dirname(opts.nodeReal), '..')
    args.push('--ro-bind', nodePrefix, nodePrefix)
  }

  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
  args.push('--dir', '/site', '--dir', '/sandbox', '--dir', '/sandbox/node_modules')

  for (const m of opts.sqliteMounts) {
    args.push('--ro-bind', m.hostDir, m.containerDir)
  }
  if (opts.serverDir) {
    args.push('--ro-bind', opts.serverDir, '/site/server')
  }
  if (opts.siteDataDir) {
    args.push('--bind', opts.siteDataDir, '/site/data')
  }

  args.push(opts.nodeReal, '--max-old-space-size=128', '-e', SANDBOX_CHILD_SCRIPT)
  return args
}

function isDbRequiredMode(mode: SandboxRunMode): boolean {
  return mode === 'db-inspect' || mode === 'db-sql' || mode === 'db-backup' || mode === 'db-restore'
}

function isWriteDataSandboxMode(opts: {
  mode: SandboxRunMode
  readOnlyDb?: boolean
  siteDataDir?: string
}): boolean {
  return (
    opts.mode !== 'db-inspect' &&
    opts.mode !== 'db-backup' &&
    opts.mode !== 'probe' &&
    !opts.readOnlyDb &&
    Boolean(opts.siteDataDir)
  )
}

function killSandboxChildTree(child: ReturnType<typeof spawn>, cgDir: string | null): void {
  if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (err) {
      warnEdgeCleanup('process_group', err)
    }
  }
  try {
    child.kill('SIGKILL')
  } catch (err) {
    warnEdgeCleanup('child', err)
  }
  if (cgDir) {
    // The awaited teardown retries this and reports a residual group.
    void writeFile(`${cgDir}/cgroup.kill`, '1').catch(() => undefined)
  }
}

function waitStreamEndOnce(stream: NodeJS.ReadableStream | null | undefined): Promise<void> {
  if (!stream) return Promise.resolve()
  const s = stream as NodeJS.EventEmitter & { readableEnded?: boolean; destroyed?: boolean }
  if (s.readableEnded || s.destroyed) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      s.removeListener('end', done)
      s.removeListener('close', done)
      s.removeListener('error', done)
      resolve()
    }
    s.once('end', done)
    s.once('close', done)
    s.once('error', done)
  })
}

function releaseSandboxStream(stream: (NodeJS.EventEmitter & { destroy?: () => void }) | null | undefined): void {
  if (!stream) return
  stream.removeAllListeners('data')
  stream.on('error', () => {})
  try {
    stream.destroy?.()
  } catch (err) {
    warnEdgeCleanup('stdio', err)
  }
}

async function drainAndReleaseSandboxChild(
  child: ReturnType<typeof spawn>,
  ipcStream: NodeJS.ReadableStream | undefined,
  stdioDrainPromise: Promise<unknown>,
  flushStdio: () => void,
): Promise<void> {
  releaseSandboxStream(child.stdin)
  releaseSandboxStream(ipcStream)
  child.unref()
  await Promise.race([
    stdioDrainPromise,
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 100)
      t.unref()
    }),
  ])
  flushStdio()
  releaseSandboxStream(child.stdout)
  releaseSandboxStream(child.stderr)
}

export async function runInSiteSandbox(opts: {
  slug: string
  mode: SandboxRunMode
  initPayload: Record<string, unknown>
  serverDir?: string
  siteDataDir?: string
  timeoutMs: number
  maxResponseBytes: number
  allowPrivateFetch?: boolean
  signal?: AbortSignal
  preAdmitted?: boolean
  readOnlyDb?: boolean
  controlPlaneOrigin?: string
  siteOrigin?: string
  edgeSecret?: string
  sseCallbacks?: EdgeSseStreamCallbacks
  onLog?: EdgeSandboxLogSink
}): Promise<
  | SandboxApiResult
  | SiteDbInspectResponse
  | SiteDbQueryResponse
  | SiteDbRestoreResult
  | Buffer
  | null
  | { sandboxOk: boolean; sqliteOk: boolean }
> {
  const bwrapBin = resolveBwrapBinary()
  const prlimitBin = resolvePrlimitBinary()
  const sqliteMounts = resolveSqliteSandboxMounts()
  const runtimeCtx = edgeRuntimeContext.getStore()
  const resolvedEdgeSecret =
    opts.edgeSecret ??
    runtimeCtx?.edgeSecret ??
    (siteEdgeSecret() || undefined)
  if (isDbRequiredMode(opts.mode) && sqliteMounts.length === 0) {
    throw new SitesError('INTERNAL', '内置站点数据库驱动 better-sqlite3 未就绪', 503)
  }

  const release = opts.preAdmitted
    ? () => {}
    : await sharedSandboxAdmission.acquire(opts.slug, opts.signal)

  let cgDir: string | null = null
  const isWriteDataMode = isWriteDataSandboxMode(opts)

  try {
    if (isWriteDataMode && opts.siteDataDir) {
      ensureSandboxDataDirWritable(opts.siteDataDir)
    }
    const nodeReal = await realpath(process.execPath)
    const bwrapArgs = buildBwrapArgs({
      nodeReal,
      sqliteMounts,
      serverDir: opts.serverDir,
      siteDataDir: opts.siteDataDir,
    })

    const sandboxMaxMemoryBytes =
      opts.mode === 'db-backup' || opts.mode === 'db-restore'
        ? SANDBOX_BACKUP_MAX_MEMORY_BYTES
        : SANDBOX_MAX_RSS_BYTES
    cgDir = await setupSandboxCgroup(sandboxMaxMemoryBytes)
    const { spawnCmd, spawnArgs, maxFrameBytes } = buildSandboxSpawnSpec({
      mode: opts.mode,
      bwrapBin,
      prlimitBin,
      bwrapArgs,
      cgDir,
      maxResponseBytes: opts.maxResponseBytes,
    })

    const child = spawn(spawnCmd, spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...SANDBOX_SPAWN_ENV },
      detached: true,
    })

    const startedAt = Date.now()
    const runFetchAbort = new AbortController()
    const stdioCollector = createStdioLogCollector(opts.onLog)
    child.stdout?.on('data', (chunk: Buffer) => stdioCollector.onStdout(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stdioCollector.onStderr(chunk))
    child.stdin?.on('error', () => {
      /* ignore EPIPE when child exits */
    })
    const stdioDrainPromise = Promise.all([
      waitStreamEndOnce(child.stdout),
      waitStreamEndOnce(child.stderr),
    ])

    const killTree = () => killSandboxChildTree(child, cgDir)
    const ipcStream = child.stdio[3] as NodeJS.ReadableStream | undefined
    if (!ipcStream) {
      killTree()
      await drainAndReleaseSandboxChild(child, undefined, stdioDrainPromise, () =>
        stdioCollector.flush(),
      )
      throw new Error('SANDBOX_IPC_MISSING')
    }

    try {
      return await new Promise((resolvePromise, rejectPromise) => {
        let settled = false
        let rssTimer: ReturnType<typeof setInterval> | null = null
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null

        const cleanupRun = () => {
          if (timeoutTimer) clearTimeout(timeoutTimer)
          if (rssTimer) clearInterval(rssTimer)
          if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort)
          runFetchAbort.abort()
          killTree()
        }

        const finishResolve = (val: unknown) => {
          if (settled) return
          settled = true
          cleanupRun()
          resolvePromise(val as never)
        }

        const finishReject = (err: Error) => {
          if (settled) return
          settled = true
          cleanupRun()
          const sseFallback = ipcSession.getActiveSseFallback()
          if (sseFallback) {
            resolvePromise(sseFallback)
            return
          }
          rejectPromise(err)
        }

        const scheduleTimeout = (ms: number) => {
          if (timeoutTimer) clearTimeout(timeoutTimer)
          timeoutTimer = setTimeout(
            () => {
              finishReject(new Error(opts.mode === 'api' ? 'API_TIMEOUT' : 'DB_TIMEOUT'))
            },
            Math.max(50, ms),
          )
          timeoutTimer.unref()
        }

        const sendToChild = (frame: Record<string, unknown>) => {
          if (!settled && !runFetchAbort.signal.aborted && child.stdin && !child.stdin.destroyed) {
            writeLengthFrame(child.stdin, frame)
          }
        }

        const ipcSession = createSandboxIpcSession({
          slug: opts.slug,
          mode: opts.mode,
          startedAt,
          initialDeadlineMs: startedAt + opts.timeoutMs,
          maxFrameBytes,
          maxResponseBytes: opts.maxResponseBytes,
          allowPrivateFetch: Boolean(opts.allowPrivateFetch),
          controlPlaneOrigin: opts.controlPlaneOrigin,
          siteOrigin: opts.siteOrigin,
          edgeSecret: resolvedEdgeSecret,
          siteId: runtimeCtx?.siteId,
          contentSha256: runtimeCtx?.contentSha256,
          edgeRevision: runtimeCtx?.edgeRevision,
          forwardedFor: runtimeCtx?.forwardedFor,
          rawAuthorization: runtimeCtx?.rawAuthorization,
          sseCallbacks: opts.sseCallbacks,
          fetchAbortSignal: runFetchAbort.signal,
          isSettled: () => settled,
          scheduleTimeout,
          sendToChild,
          finishResolve,
          finishReject,
          executeFetch: executeTrustedOutboundFetch,
          executeAiChat: executeControlPlaneAiChat,
          executeSitePay: executeControlPlaneSitePay,
          executeSitePg: executeControlPlaneSitePg,
        })

        const onAbort = () => finishReject(new Error('API_ABORTED'))
        if (opts.signal) {
          if (opts.signal.aborted) {
            onAbort()
            return
          }
          opts.signal.addEventListener('abort', onAbort, { once: true })
        }

        scheduleTimeout(opts.timeoutMs)

        if (child.pid) {
          const rootPid = child.pid
          rssTimer = setInterval(() => {
            if (settled) return
            const { rssBytes, procCount } = measureProcessTreeUsage(rootPid)
            if (rssBytes > sandboxMaxMemoryBytes || procCount > SANDBOX_MAX_PIDS) {
              finishReject(new Error('SANDBOX_OOM'))
            }
          }, 120)
          rssTimer.unref()
        }

        ipcStream.on('data', (chunk: Buffer) => ipcSession.onData(chunk))
        ipcStream.on('error', (err) =>
          finishReject(err instanceof Error ? err : new Error(String(err))),
        )
        child.once('error', (err) =>
          finishReject(err instanceof Error ? err : new Error(String(err))),
        )
        child.once('close', (code) => {
          if (!settled) {
            stdioCollector.flush()
            finishReject(
              new Error(
                `Sandbox exited unexpectedly (${code}): ${stdioCollector.getStderrText().slice(0, 200)}`,
              ),
            )
          }
        })

        try {
          writeLengthFrame(child.stdin!, { mode: opts.mode, ...opts.initPayload })
        } catch (err) {
          finishReject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    } finally {
      await drainAndReleaseSandboxChild(child, ipcStream, stdioDrainPromise, () =>
        stdioCollector.flush(),
      )
    }
  } finally {
    await teardownSandboxCgroup(cgDir)
    if (isWriteDataMode && opts.siteDataDir) {
      cleanupSiteDataExtras(opts.siteDataDir)
    }
    release()
  }
}
