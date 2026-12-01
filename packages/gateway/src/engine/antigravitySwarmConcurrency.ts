/**
 * Local Antigravity native swarm concurrency gate, working-set / `/proc/meminfo`
 * memory watermark gate, durable billing builder, turn-end I/O adapter, and
 * process-group reaper re-exports (OCV5-887, OCV5-945).
 *
 * Pure L2 `gateway-engines` module so both `antigravityAdapter.ts` (L2) and
 * `cgroupMemoryGuard.ts` / `remoteSwarmRuntime.ts` (L3) share a single memory authority.
 */
import { execFileSync } from 'node:child_process'
import {
  closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { AntigravityRouteRenewResult } from '../delegateAntigravityRoute.js'
import {
  type CgroupMemoryPaths, type CgroupMemoryReading, DEFAULT_CGROUP_V1_CURRENT_PATH,
  DEFAULT_CGROUP_V1_MAX_PATH, DEFAULT_CGROUP_V1_STAT_PATH, DEFAULT_CGROUP_V2_CURRENT_PATH,
  DEFAULT_CGROUP_V2_MAX_PATH, DEFAULT_CGROUP_V2_STAT_PATH, DEFAULT_MAX_RESIDENT_RUNNERS,
  DEFAULT_MEMORY_PRESSURE_RATIO, DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB, DEFAULT_PROC_MEMINFO_PATH,
  DEFAULT_SWARM_MEMORY_HARD_RATIO, DEFAULT_SWARM_MEMORY_MAX_WAIT_MS, DEFAULT_SWARM_MEMORY_POLL_MS,
  DEFAULT_SWARM_MEMORY_SOFT_RATIO, type ExpectedNativeRepoContext, type InspectedNativeWorktree,
  type NativeSwarmCleanupIo, cleanupKilledNativeSwarmWorktreesWithIo, ensureDefaultMaxOldSpaceSize,
  extractLocalGhostSignal, extractOwnedChildConvIds, formatSwarmMemoryPressureError,
  isTransientNativeWorktreePorcelain, parseCgroupPair, parseProcMeminfoUsage,
  parseReclaimableFileCacheBytes, parseShmemBytes, reconcileAndCleanupNativeSwarmWithIo,
  resolveMeminfoFallbackPath, resolveStatPath,
} from './antigravitySwarmCleanup.js'
import { CONVERSATION_ID_RE, readBoundedFileWithinRoot, recordOf } from './antigravitySwarmTelemetry.js'
import type { EngineBillingEvent, EngineExternalBillingEvent } from './engineEvents.js'
import { engineSessionId } from './engineSessionId.js'
import {
  hasAnyTrackedProcessGroupAlive, isProcessGroupAlive, reapCliProcessGroupWithDeadline,
  reapLingeringCliProcessGroup, releaseSwarmSlotAfterBoundedReap,
} from './processTreeReaper.js'

export {
  type CgroupMemoryPaths, type CgroupMemoryReading, DEFAULT_CGROUP_V1_CURRENT_PATH, DEFAULT_CGROUP_V1_MAX_PATH,
  DEFAULT_CGROUP_V1_STAT_PATH, DEFAULT_CGROUP_V2_CURRENT_PATH, DEFAULT_CGROUP_V2_MAX_PATH, DEFAULT_CGROUP_V2_STAT_PATH,
  DEFAULT_MAX_RESIDENT_RUNNERS, DEFAULT_MEMORY_PRESSURE_RATIO, DEFAULT_NODE_MAX_OLD_SPACE_SIZE_MB,
  DEFAULT_PROC_MEMINFO_PATH, DEFAULT_SWARM_MEMORY_HARD_RATIO, DEFAULT_SWARM_MEMORY_MAX_WAIT_MS,
  DEFAULT_SWARM_MEMORY_POLL_MS, DEFAULT_SWARM_MEMORY_SOFT_RATIO, ensureDefaultMaxOldSpaceSize,
  formatSwarmMemoryPressureError, hasAnyTrackedProcessGroupAlive, isProcessGroupAlive,
  isTransientNativeWorktreePorcelain, parseProcMeminfoUsage, parseReclaimableFileCacheBytes, parseShmemBytes,
  reapCliProcessGroupWithDeadline, reapLingeringCliProcessGroup, releaseSwarmSlotAfterBoundedReap,
}

const MAX_ROSTER_BYTES = 512 * 1024

export function listBrainSubdirsSync(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function tryLstatSync(targetPath: string) {
  try {
    return lstatSync(targetPath)
  } catch {
    return null
  }
}

function tryRealpathSync(targetPath: string): string | null {
  try {
    return realpathSync(targetPath)
  } catch {
    return null
  }
}

function safeCloseFdSync(fd: number | null): void {
  if (fd === null) return
  try {
    closeSync(fd)
  } catch (err) {
    void err
  }
}

function runGitTextSync(cwd: string, args: string[], timeout = 3_000): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
    })
  } catch {
    return null
  }
}

function verifySymlinkFreeDirChain(brainDir: string, dirSegments: readonly string[]): string | null {
  const rootStat = tryLstatSync(brainDir)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
  let cur = brainDir
  for (const seg of dirSegments) {
    cur = join(cur, seg)
    const st = tryLstatSync(cur)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
  }
  return cur
}

function readSafeNativeSwarmRosterWithDir(
  brainDir: string,
  conversationId: string,
): { roster: Record<string, unknown>; membersPath: string } | null {
  if (!CONVERSATION_ID_RE.test(conversationId)) return null
  const swarmDir = verifySymlinkFreeDirChain(brainDir, [conversationId, '.system_generated', 'swarm'])
  if (!swarmDir) return null
  const fullPath = join(swarmDir, 'members.json')
  const leafStat = tryLstatSync(fullPath)
  if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile()) return null
  let fd: number | null = null
  try {
    const flags =
      fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    fd = openSync(fullPath, flags)
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.dev !== leafStat.dev || fst.ino !== leafStat.ino) return null
    if (fst.size <= 0 || fst.size > MAX_ROSTER_BYTES) return null
    const roster = recordOf(JSON.parse(readFileSync(fd, 'utf8')) as unknown)
    return roster ? { roster, membersPath: fullPath } : null
  } catch {
    return null
  } finally {
    safeCloseFdSync(fd)
  }
}

function writeSafeNativeSwarmRosterAtomic(
  brainDir: string,
  conversationId: string,
  membersPath: string,
  roster: Record<string, unknown>,
): boolean {
  const swarmDir = verifySymlinkFreeDirChain(brainDir, [conversationId, '.system_generated', 'swarm'])
  if (!swarmDir || dirname(membersPath) !== swarmDir) return false
  const leafStat = tryLstatSync(membersPath)
  if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile()) return false
  const tmpPath = join(
    swarmDir,
    `.members.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
  )
  try {
    writeFileSync(tmpPath, `${JSON.stringify(roster, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmpPath, membersPath)
    return true
  } catch {
    try {
      unlinkSync(tmpPath)
    } catch (unlinkErr) {
      void unlinkErr
    }
    return false
  }
}

function findRegisteredLinkedWorktreeBranch(
  porcelain: string,
  realWt: string,
): { registered: boolean; branch: string | null } {
  const blocks = porcelain.split(/\n\n+/)
  for (let i = 1; i < blocks.length; i += 1) {
    const lines = blocks[i]!.split('\n')
    const wtLine = lines.find((l) => l.startsWith('worktree '))
    if (!wtLine) continue
    const rawEntry = wtLine.slice('worktree '.length).trim()
    const entryReal = tryRealpathSync(rawEntry) ?? resolve(rawEntry)
    if (entryReal !== realWt) continue
    const brLine = lines.find((l) => l.startsWith('branch refs/heads/'))
    return {
      registered: true,
      branch: brLine ? brLine.slice('branch refs/heads/'.length).trim() : null,
    }
  }
  return { registered: false, branch: null }
}

function resolveExpectedRepoSync(dir: string | null | undefined): ExpectedNativeRepoContext | null {
  if (!dir) return null
  const topRaw = runGitTextSync(dir, ['rev-parse', '--show-toplevel'])?.trim()
  const commonRaw = runGitTextSync(dir, ['rev-parse', '--git-common-dir'])?.trim()
  if (!topRaw || !commonRaw) return null
  const coordinatorTopLevel = tryRealpathSync(resolve(dir, topRaw))
  const commonGitDir = tryRealpathSync(resolve(dir, commonRaw))
  return coordinatorTopLevel && commonGitDir ? { commonGitDir, coordinatorTopLevel } : null
}

function unlinkSafeUntrackedFilesSync(realWt: string, relPaths: readonly string[]): boolean {
  for (const rel of relPaths) {
    const segs = rel.split('/')
    if (segs.some((s) => !s || s === '.' || s === '..')) return false
    const parentDir = segs.length > 1 ? verifySymlinkFreeDirChain(realWt, segs.slice(0, -1)) : realWt
    if (!parentDir) return false
    const fullLeaf = join(parentDir, segs[segs.length - 1]!)
    const lst = tryLstatSync(fullLeaf)
    if (!lst) continue
    try {
      if (lst.isSymbolicLink() || lst.isFile()) unlinkSync(fullLeaf)
      else if (lst.isDirectory()) rmSync(fullLeaf, { recursive: true, force: true })
      else return false
    } catch { return false }
  }
  return true
}

function inspectNativeWorktreeSync(
  rawPath: string,
  expectedRepo?: ExpectedNativeRepoContext,
): InspectedNativeWorktree | null {
  const resolvedWt = resolve(rawPath)
  const wtStat = tryLstatSync(resolvedWt)
  if (!wtStat || wtStat.isSymbolicLink() || !wtStat.isDirectory()) return null
  const realWt = tryRealpathSync(resolvedWt)
  if (!realWt) return null
  const commonGitRaw = runGitTextSync(realWt, ['rev-parse', '--git-common-dir'])?.trim()
  if (!commonGitRaw) return null
  const commonGitDir = tryRealpathSync(resolve(realWt, commonGitRaw))
  const repoTop = commonGitDir ? dirname(commonGitDir) : null
  if (!commonGitDir || !repoTop || repoTop === realWt) return null
  if (expectedRepo) {
    if (commonGitDir !== expectedRepo.commonGitDir) return null
    if (realWt === expectedRepo.coordinatorTopLevel) return null
  }
  const listOut = runGitTextSync(repoTop, ['worktree', 'list', '--porcelain'], 4_000)
  if (listOut === null) return null
  const reg = findRegisteredLinkedWorktreeBranch(listOut, realWt)
  if (!reg.registered) return null
  const porcelainZ = runGitTextSync(realWt, ['status', '--porcelain=v1', '--ignored=matching', '-z', '-uall'], 4_000)
  const wtHead = runGitTextSync(realWt, ['rev-parse', 'HEAD'])?.trim() ?? ''
  if (porcelainZ === null) return null
  return { resolvedWt, realWt, commonGitDir, repoTop, checkedOutBranch: reg.branch, porcelainZ, wtHead }
}

function parseJsonRecordOrNull(raw: string): Record<string, unknown> | null {
  try { return recordOf(JSON.parse(raw) as unknown) } catch { return null }
}

function isGhostRosterBySiblingScan(
  brainDir: string,
  conversationId: string,
  roster: Record<string, unknown>,
): boolean {
  if (extractLocalGhostSignal(conversationId, roster)) return true
  const targetLower = conversationId.trim().toLowerCase()
  for (const entry of listBrainSubdirsSync(brainDir)) {
    if (!CONVERSATION_ID_RE.test(entry) || entry.toLowerCase() === targetLower) continue
    const raw = readBoundedFileWithinRoot(
      brainDir, [entry, '.system_generated', 'swarm', 'members.json'], MAX_ROSTER_BYTES,
    )
    if (!raw) continue
    const parsed = parseJsonRecordOrNull(raw)
    if (parsed && extractOwnedChildConvIds(entry, parsed).has(targetLower)) return true
  }
  return false
}

const nativeSwarmCleanupIo: NativeSwarmCleanupIo = {
  readRoster: readSafeNativeSwarmRosterWithDir,
  writeRoster: writeSafeNativeSwarmRosterAtomic,
  isGhostRoster: isGhostRosterBySiblingScan,
  resolveExpectedRepo: resolveExpectedRepoSync,
  tryRealpath: tryRealpathSync,
  pathExists: (p) => existsSync(p),
  inspectMemberWorktree: inspectNativeWorktreeSync,
  isMergedIntoTargetHead: (targetCwd, ref) =>
    runGitTextSync(targetCwd, ['merge-base', '--is-ancestor', ref, 'HEAD']) !== null,
  unlinkApprovedUntrackedFiles: unlinkSafeUntrackedFilesSync,
  removeWorktree: (targetCwd, realWt) =>
    runGitTextSync(targetCwd, ['worktree', 'remove', realWt], 8_000) !== null,
  deleteMergedBranch: (targetCwd, branch) => {
    void runGitTextSync(targetCwd, ['branch', '-d', branch])
  },
}

export function cleanupKilledNativeSwarmWorktrees(
  brainDir: string,
  conversationId: string | null | undefined,
  expectedWorkspaceCwd?: string | null,
): string[] {
  return cleanupKilledNativeSwarmWorktreesWithIo(
    nativeSwarmCleanupIo, brainDir, conversationId, expectedWorkspaceCwd,
  )
}

export function reconcileAndCleanupNativeSwarmOnTurnEnd(
  brainDir: string,
  conversationId: string | null | undefined,
  expectedWorkspaceCwd?: string | null,
  opts?: { allowRemove?: boolean },
): { reconciledMembers: string[]; cleanedWorktrees: string[]; preservedDirtyWorktrees: string[] } {
  return reconcileAndCleanupNativeSwarmWithIo(
    nativeSwarmCleanupIo, brainDir, conversationId, expectedWorkspaceCwd, opts,
  )
}

async function tryReadPair(
  currentPath: string,
  maxPath: string,
  statPath: string,
  version: 'v2' | 'v1',
): Promise<CgroupMemoryReading | null> {
  try {
    const [cur, max, stat] = await Promise.all([
      readFile(currentPath, 'utf8'),
      readFile(maxPath, 'utf8'),
      readFile(statPath, 'utf8').catch(() => null),
    ])
    return parseCgroupPair(cur, max, version, stat)
  } catch {
    return null
  }
}

function tryReadPairWithReader(
  readText: (filePath: string) => string | null,
  currentPath: string,
  maxPath: string,
  statPath: string,
  version: 'v2' | 'v1',
): CgroupMemoryReading | null {
  const cur = readText(currentPath)
  const max = readText(maxPath)
  if (cur === null || max === null) return null
  return parseCgroupPair(cur, max, version, readText(statPath))
}

export async function readCgroupMemoryUsage(
  paths?: CgroupMemoryPaths,
): Promise<CgroupMemoryReading | null> {
  const v2 = await tryReadPair(
    paths?.v2CurrentPath ?? DEFAULT_CGROUP_V2_CURRENT_PATH,
    paths?.v2MaxPath ?? DEFAULT_CGROUP_V2_MAX_PATH,
    resolveStatPath(paths?.v2StatPath, paths?.v2CurrentPath, paths?.v2MaxPath, DEFAULT_CGROUP_V2_STAT_PATH),
    'v2',
  )
  if (v2) return v2
  const v1 = await tryReadPair(
    paths?.v1CurrentPath ?? DEFAULT_CGROUP_V1_CURRENT_PATH,
    paths?.v1MaxPath ?? DEFAULT_CGROUP_V1_MAX_PATH,
    resolveStatPath(paths?.v1StatPath, paths?.v1CurrentPath, paths?.v1MaxPath, DEFAULT_CGROUP_V1_STAT_PATH),
    'v1',
  )
  if (v1) return v1
  const meminfoPath = resolveMeminfoFallbackPath(paths)
  if (!meminfoPath) return null
  try {
    return parseProcMeminfoUsage(await readFile(meminfoPath, 'utf8'))
  } catch {
    return null
  }
}

export function readCgroupMemoryUsageSync(
  paths: CgroupMemoryPaths | undefined,
  readText: (filePath: string) => string | null,
): CgroupMemoryReading | null {
  const v2 = tryReadPairWithReader(
    readText,
    paths?.v2CurrentPath ?? DEFAULT_CGROUP_V2_CURRENT_PATH,
    paths?.v2MaxPath ?? DEFAULT_CGROUP_V2_MAX_PATH,
    resolveStatPath(paths?.v2StatPath, paths?.v2CurrentPath, paths?.v2MaxPath, DEFAULT_CGROUP_V2_STAT_PATH),
    'v2',
  )
  if (v2) return v2
  const v1 = tryReadPairWithReader(
    readText,
    paths?.v1CurrentPath ?? DEFAULT_CGROUP_V1_CURRENT_PATH,
    paths?.v1MaxPath ?? DEFAULT_CGROUP_V1_MAX_PATH,
    resolveStatPath(paths?.v1StatPath, paths?.v1CurrentPath, paths?.v1MaxPath, DEFAULT_CGROUP_V1_STAT_PATH),
    'v1',
  )
  if (v1) return v1
  const meminfoPath = resolveMeminfoFallbackPath(paths)
  return meminfoPath ? parseProcMeminfoUsage(readText(meminfoPath)) : null
}

export interface SwarmMemoryGateOptions {
  softRatio?: number
  hardRatio?: number
  maxWaitMs?: number
  pollMs?: number
  scope?: 'local' | 'remote'
  signal?: AbortSignal
  now?: () => number
  readMemoryUsage?: () => Promise<CgroupMemoryReading | null> | CgroupMemoryReading | null
  onWaitStart?: (reading: CgroupMemoryReading) => void
  onHeartbeat?: () => void
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolveWait) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolveWait(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveWait(!signal?.aborted)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function awaitSwarmMemoryGate(
  opts?: SwarmMemoryGateOptions,
): Promise<{ waited: boolean; reading: CgroupMemoryReading | null }> {
  const softRatio = opts?.softRatio ?? DEFAULT_SWARM_MEMORY_SOFT_RATIO
  const hardRatio = Math.max(softRatio, opts?.hardRatio ?? DEFAULT_SWARM_MEMORY_HARD_RATIO)
  const maxWaitMs = Math.max(0, opts?.maxWaitMs ?? DEFAULT_SWARM_MEMORY_MAX_WAIT_MS)
  const pollMs = Math.max(15, opts?.pollMs ?? DEFAULT_SWARM_MEMORY_POLL_MS)
  const scope = opts?.scope ?? 'local'
  const nowFn = opts?.now ?? Date.now
  const readFn = opts?.readMemoryUsage ?? (() => readCgroupMemoryUsage())

  if (opts?.signal?.aborted) throw new Error('ANTIGRAVITY_SWARM_SLOT_CANCELLED')
  let reading = await readFn()
  if (!reading || reading.ratio <= softRatio) return { waited: false, reading }

  opts?.onWaitStart?.(reading)
  const deadline = nowFn() + maxWaitMs
  while (nowFn() < deadline) {
    if (opts?.signal?.aborted) throw new Error('ANTIGRAVITY_SWARM_SLOT_CANCELLED')
    opts?.onHeartbeat?.()
    const remaining = deadline - nowFn()
    if (remaining <= 0) break
    const ok = await sleepAbortable(Math.min(pollMs, remaining), opts?.signal)
    if (!ok) throw new Error('ANTIGRAVITY_SWARM_SLOT_CANCELLED')
    reading = await readFn()
    if (!reading || reading.ratio <= softRatio) return { waited: true, reading }
  }

  if (opts?.signal?.aborted) throw new Error('ANTIGRAVITY_SWARM_SLOT_CANCELLED')
  if (reading && reading.ratio > hardRatio) {
    throw new Error(formatSwarmMemoryPressureError(reading, hardRatio, scope))
  }
  return { waited: maxWaitMs > 0, reading }
}

export const DEFAULT_MAX_CONCURRENT_LOCAL_SWARMS = 0

let activeLocalSwarms = 0
let limitOverrideForTests: number | null = null
let memoryGateOverrideForTests: SwarmMemoryGateOptions | null = null
const waitQueue: SwarmSlotWaiter[] = []

export function setLocalSwarmMemoryGateForTests(opts: SwarmMemoryGateOptions | null): void {
  memoryGateOverrideForTests = opts
}

interface SwarmSlotWaiter {
  cancelled: boolean
  readonly limit: number
  grant: (release: () => void) => void
  abort: () => void
}

export function parseLocalSwarmConcurrencyCap(raw: string | undefined): number {
  const clean = (raw ?? '').trim().toLowerCase()
  if (!clean || clean === '0' || clean === 'unlimited' || clean === 'inf' || clean === 'infinity') {
    return Number.POSITIVE_INFINITY
  }
  const parsed = Number.parseInt(clean, 10)
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : Number.POSITIVE_INFINITY
}

function effectiveSwarmLimit(overrideLimit?: number): number {
  if (limitOverrideForTests !== null) {
    return Number.isFinite(limitOverrideForTests) && limitOverrideForTests >= 1
      ? Math.floor(limitOverrideForTests)
      : Number.POSITIVE_INFINITY
  }
  if (overrideLimit !== undefined) {
    return Number.isFinite(overrideLimit) && overrideLimit >= 1
      ? Math.floor(overrideLimit)
      : Number.POSITIVE_INFINITY
  }
  return DEFAULT_MAX_CONCURRENT_LOCAL_SWARMS >= 1
    ? DEFAULT_MAX_CONCURRENT_LOCAL_SWARMS
    : Number.POSITIVE_INFINITY
}

export function setLocalSwarmConcurrencyLimitForTests(limit: number | null): void {
  limitOverrideForTests = limit
  drainWaitQueue()
}

export function getLocalSwarmConcurrencyStateForTests(): {
  active: number
  queued: number
  limit: number
} {
  return {
    active: activeLocalSwarms,
    queued: waitQueue.filter((w) => !w.cancelled).length,
    limit: effectiveSwarmLimit(),
  }
}

function makeSlotRelease(): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    activeLocalSwarms = Math.max(0, activeLocalSwarms - 1)
    drainWaitQueue()
  }
}

function drainWaitQueue(): void {
  while (waitQueue.length > 0) {
    const next = waitQueue[0]!
    if (next.cancelled) {
      waitQueue.shift()
      continue
    }
    const effectiveCap = limitOverrideForTests !== null ? effectiveSwarmLimit() : next.limit
    if (activeLocalSwarms >= effectiveCap) break
    waitQueue.shift()
    activeLocalSwarms += 1
    next.grant(makeSlotRelease())
  }
}

export interface LocalSwarmSlotAcquisition {
  readonly waited: boolean
  readonly promise: Promise<() => void>
  readonly cancel: () => void
}

function sleepShort(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

export async function probeRouteLease(
  onRenewRoute: () => Promise<boolean | AntigravityRouteRenewResult>,
): Promise<AntigravityRouteRenewResult> {
  try {
    const res = await onRenewRoute()
    if (res === true || res === 'ok') return 'ok'
    if (res === 'unconfigured') return 'unconfigured'
    if (res === false || res === 'revoked') return 'revoked'
    return 'transient_error'
  } catch {
    return 'transient_error'
  }
}

async function verifyQueuedRouteAndGateMemory(opts: {
  slotWaited: boolean
  release: () => void
  transientRetryDelayMs?: number
  signal?: AbortSignal
  memoryGate?: SwarmMemoryGateOptions
  nowFn: () => number
  onStatus: (detail: string) => void
  onHeartbeat: () => void
  onRenewRoute?: () => Promise<boolean | AntigravityRouteRenewResult>
  onRenewWarn?: (outcome: 'transient_error') => void
  setRelease: (fn: (() => void) | null) => void
}): Promise<boolean> {
  if (opts.slotWaited && opts.onRenewRoute) {
    let outcome = await probeRouteLease(opts.onRenewRoute)
    if (outcome === 'transient_error') {
      const retryDelayMs = Math.max(0, opts.transientRetryDelayMs ?? 250)
      if (retryDelayMs > 0) await sleepShort(retryDelayMs)
      outcome = await probeRouteLease(opts.onRenewRoute)
      if (outcome === 'transient_error') opts.onRenewWarn?.('transient_error')
    }
    if (outcome === 'revoked') {
      opts.release()
      opts.setRelease(null)
      throw new Error('ANTIGRAVITY_ROUTE_EXPIRED_IN_QUEUE: relay route expired while waiting for swarm slot')
    }
  }
  const memAc = new AbortController()
  const onExtAbort = () => memAc.abort()
  if (opts.signal?.aborted) memAc.abort()
  else opts.signal?.addEventListener('abort', onExtAbort, { once: true })
  opts.setRelease(() => {
    memAc.abort()
    opts.release()
  })
  try {
    const gateRes = await awaitSwarmMemoryGate({
      ...memoryGateOverrideForTests,
      ...opts.memoryGate,
      scope: 'local',
      now: opts.memoryGate?.now ?? memoryGateOverrideForTests?.now ?? opts.nowFn,
      signal: memAc.signal,
      onHeartbeat: () => {
        opts.onHeartbeat()
        memoryGateOverrideForTests?.onHeartbeat?.()
        opts.memoryGate?.onHeartbeat?.()
      },
      onWaitStart: (reading) => {
        opts.onStatus(`容器内存水位偏高（${(reading.ratio * 100).toFixed(1)}%），正在退避等待释放…`)
        memoryGateOverrideForTests?.onWaitStart?.(reading)
        opts.memoryGate?.onWaitStart?.(reading)
      },
    })
    opts.setRelease(opts.release)
    return gateRes.waited
  } catch (err) {
    opts.release()
    opts.setRelease(null)
    throw err
  } finally {
    opts.signal?.removeEventListener('abort', onExtAbort)
  }
}

export async function awaitLocalAntigravitySwarmSlotIfActive(opts: {
  compactionMode: string | undefined
  keepaliveMs: number
  renewRouteIntervalMs?: number
  transientRetryDelayMs?: number
  maxConcurrent?: number
  signal?: AbortSignal
  memoryGate?: SwarmMemoryGateOptions
  onStatus: (detail: string) => void
  onHeartbeat: () => void
  onRenewRoute?: () => Promise<boolean | AntigravityRouteRenewResult>
  onRenewWarn?: (outcome: 'transient_error') => void
  setRelease: (fn: (() => void) | null) => void
  now?: () => number
}): Promise<{ waited: boolean }> {
  if (opts.compactionMode !== 'on_full' && opts.compactionMode !== 'on_resumed') {
    return { waited: false }
  }
  const nowFn = opts.now ?? Date.now
  const slot = acquireLocalAntigravitySwarmSlot({
    maxConcurrent: opts.maxConcurrent,
    onWaitStart: (active, limit, pos) => {
      opts.onStatus(`等待蜂群容器内存槽位（运行中 ${active}/${limit}，排队 #${pos}）…`)
    },
  })
  opts.setRelease(slot.cancel)
  const renewEveryMs = Math.max(50, opts.renewRouteIntervalMs ?? 60_000)
  const tickMs = Math.max(20, Math.min(opts.keepaliveMs, renewEveryMs))
  let lastRenewAt = nowFn()
  let renewBusy = false
  const hb = slot.waited
    ? setInterval(() => {
        opts.onHeartbeat()
        if (opts.onRenewRoute && !renewBusy && nowFn() - lastRenewAt >= renewEveryMs) {
          lastRenewAt = nowFn()
          renewBusy = true
          void probeRouteLease(opts.onRenewRoute).finally(() => {
            renewBusy = false
          })
        }
      }, tickMs)
    : null
  hb?.unref()
  let release: (() => void) | null = null
  try {
    release = await slot.promise
    opts.setRelease(release)
  } finally {
    if (hb) clearInterval(hb)
  }
  const memWaited = await verifyQueuedRouteAndGateMemory({
    slotWaited: slot.waited,
    release,
    transientRetryDelayMs: opts.transientRetryDelayMs,
    signal: opts.signal,
    memoryGate: opts.memoryGate,
    nowFn,
    onStatus: opts.onStatus,
    onHeartbeat: opts.onHeartbeat,
    onRenewRoute: opts.onRenewRoute,
    onRenewWarn: opts.onRenewWarn,
    setRelease: opts.setRelease,
  })
  return { waited: slot.waited || memWaited }
}

export function acquireLocalAntigravitySwarmSlot(opts?: {
  maxConcurrent?: number
  onWaitStart?: (active: number, limit: number, position: number) => void
}): LocalSwarmSlotAcquisition {
  const limit = effectiveSwarmLimit(opts?.maxConcurrent)
  if (activeLocalSwarms < limit) {
    activeLocalSwarms += 1
    const release = makeSlotRelease()
    return { waited: false, promise: Promise.resolve(release), cancel: () => release() }
  }
  let settled = false
  let grantedRelease: (() => void) | null = null
  let waiterRef!: SwarmSlotWaiter
  const promise = new Promise<() => void>((resolveSlot, rejectSlot) => {
    waiterRef = {
      cancelled: false,
      limit,
      grant: (release) => {
        if (waiterRef.cancelled) {
          release()
          return
        }
        settled = true
        grantedRelease = release
        resolveSlot(release)
      },
      abort: () => {
        if (settled) return
        settled = true
        rejectSlot(new Error('ANTIGRAVITY_SWARM_SLOT_CANCELLED'))
      },
    }
    waitQueue.push(waiterRef)
    opts?.onWaitStart?.(activeLocalSwarms, limit, waitQueue.filter((w) => !w.cancelled).length)
  })
  return {
    waited: true,
    promise,
    cancel: () => {
      if (grantedRelease) {
        const rel = grantedRelease
        grantedRelease = null
        rel()
        return
      }
      if (!waiterRef.cancelled) {
        waiterRef.cancelled = true
        const idx = waitQueue.indexOf(waiterRef)
        if (idx >= 0) waitQueue.splice(idx, 1)
        waiterRef.abort()
      }
    },
  }
}

export function buildAntigravityDurableBillingEvent(args: {
  requestId: string
  sessionKey: string
  turnKey?: string
  parentTurnKey?: string
  parentSessionId?: string
  delegateAgentId?: string
  status: EngineExternalBillingEvent['status']
  terminalCode?: EngineExternalBillingEvent['terminalCode']
  interrupted: boolean
  budgetStop: boolean
  durationMs: number
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreationTokens: number
  }
}): EngineBillingEvent {
  const durableStatus: 'success' | 'error' = args.status === 'success' ? 'success' : 'error'
  const durableTerminalCode: EngineBillingEvent['terminalCode'] =
    durableStatus === 'error' && !args.budgetStop
      ? args.terminalCode === 'USER_CANCELLED' || args.interrupted
        ? 'USER_CANCELLED'
        : args.terminalCode === 'AUTH_UNAVAILABLE'
          ? 'AUTH_UNAVAILABLE'
          : args.terminalCode === 'QUOTA_UNAVAILABLE'
            ? 'QUOTA_UNAVAILABLE'
            : 'CODEX_ERROR'
      : undefined
  return {
    requestId: args.requestId,
    engine: 'antigravity',
    ...(args.turnKey && /^[0-9a-f]{64}$/.test(args.turnKey) ? { turnKey: args.turnKey } : {}),
    ...(args.parentTurnKey ? { parentTurnKey: args.parentTurnKey } : {}),
    ...(args.parentSessionId ? { parentSessionId: args.parentSessionId } : {}),
    ...(args.delegateAgentId ? { delegateAgentId: args.delegateAgentId } : {}),
    engineSessionId: engineSessionId(args.sessionKey),
    status: durableStatus,
    ...(durableTerminalCode ? { terminalCode: durableTerminalCode } : {}),
    durationMs: Math.max(0, Math.floor(args.durationMs)),
    usage: {
      input_tokens: Math.max(0, Math.floor(args.usage.inputTokens)),
      output_tokens: Math.max(0, Math.floor(args.usage.outputTokens)),
      cache_read_input_tokens: Math.max(0, Math.floor(args.usage.cacheReadTokens)),
      cache_creation_input_tokens: Math.max(0, Math.floor(args.usage.cacheCreationTokens)),
    },
  }
}
