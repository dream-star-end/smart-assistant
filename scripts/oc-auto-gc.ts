#!/usr/bin/env tsx
/**
 * Safe disk garbage-collection tool (`oc-auto-gc`, OCP-01 / V6.2 Track 5).
 *
 * Defaults strictly to `--dry-run` (read-only plan). Only deletes eligible
 * temporary logs, stale artifacts, and build caches when explicit `--apply`
 * is passed, governed by `@openclaude/kernel` `LimitRegistry` retention-day
 * and byte-cap declarations (with `limit.hit` telemetry).
 *
 * Hard fail-closed safety invariants — NEVER deletes:
 *   1. Dirty git worktrees or any `.git` repository metadata
 *   2. Active release directories (`live`, `donor`, their symlink targets, or ancestors/descendants)
 *   3. Database files (`.db`, `.sqlite*`, `.sql`, `.dump`, `.pgdump`, WAL/SHM, PG data dirs)
 *   4. Anything outside the resolved governed root or across symlinks
 */
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '../packages/kernel/src/index.js'

export type GcCategory = 'temp-logs' | 'stale-artifacts' | 'build-cache'

export const GC_LIMIT_IDS = {
  tempLogsRetentionDays: 'gc.temp_logs.retention_days',
  tempLogsMaxBytes: 'gc.temp_logs.max_bytes',
  staleArtifactsRetentionDays: 'gc.stale_artifacts.retention_days',
  staleArtifactsMaxBytes: 'gc.stale_artifacts.max_bytes',
  buildCacheRetentionDays: 'gc.build_cache.retention_days',
  buildCacheMaxBytes: 'gc.build_cache.max_bytes',
} as const

export type GcLimitId = (typeof GC_LIMIT_IDS)[keyof typeof GC_LIMIT_IDS]

export const GC_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: GC_LIMIT_IDS.tempLogsRetentionDays,
    domain: 'ops.auto_gc',
    tier: 'L0_physical',
    unit: 'days',
    rationale:
      'Reap temporary diagnostic logs older than 7 days to keep root disk usage below the 88% capacity patrol threshold',
    onHit: 'truncate_with_ref',
    owner: 'platform-ops',
    tunable: true,
    value: 7,
  }),
  Object.freeze({
    id: GC_LIMIT_IDS.tempLogsMaxBytes,
    domain: 'ops.auto_gc',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Cap retained temporary log volume at 512 MiB by pruning oldest eligible log files first when total size exceeds budget',
    onHit: 'truncate_with_ref',
    owner: 'platform-ops',
    tunable: true,
    value: 512 * 1024 * 1024,
  }),
  Object.freeze({
    id: GC_LIMIT_IDS.staleArtifactsRetentionDays,
    domain: 'ops.auto_gc',
    tier: 'L0_physical',
    unit: 'days',
    rationale:
      'Remove stale generated artifacts and temporary verification bundles older than 14 days to prevent unbounded scratch growth',
    onHit: 'truncate_with_ref',
    owner: 'platform-ops',
    tunable: true,
    value: 14,
  }),
  Object.freeze({
    id: GC_LIMIT_IDS.staleArtifactsMaxBytes,
    domain: 'ops.auto_gc',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Cap retained stale artifact volume at 2 GiB so historical test/build outputs cannot crowd out live release storage',
    onHit: 'truncate_with_ref',
    owner: 'platform-ops',
    tunable: true,
    value: 2 * 1024 * 1024 * 1024,
  }),
  Object.freeze({
    id: GC_LIMIT_IDS.buildCacheRetentionDays,
    domain: 'ops.auto_gc',
    tier: 'L0_physical',
    unit: 'days',
    rationale:
      'Prune untouched build and bundler cache entries older than 7 days to reclaim disk while preserving active incremental builds',
    onHit: 'truncate_with_ref',
    owner: 'platform-ops',
    tunable: true,
    value: 7,
  }),
  Object.freeze({
    id: GC_LIMIT_IDS.buildCacheMaxBytes,
    domain: 'ops.auto_gc',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Cap local build cache size at 1 GiB by evicting least-recently-modified cache entries first when disk budget is exceeded',
    onHit: 'truncate_with_ref',
    owner: 'platform-ops',
    tunable: true,
    value: 1024 * 1024 * 1024,
  }),
])

const CATEGORY_LIMITS: Record<GcCategory, { retention: GcLimitId; bytes: GcLimitId }> = {
  'temp-logs': {
    retention: GC_LIMIT_IDS.tempLogsRetentionDays,
    bytes: GC_LIMIT_IDS.tempLogsMaxBytes,
  },
  'stale-artifacts': {
    retention: GC_LIMIT_IDS.staleArtifactsRetentionDays,
    bytes: GC_LIMIT_IDS.staleArtifactsMaxBytes,
  },
  'build-cache': {
    retention: GC_LIMIT_IDS.buildCacheRetentionDays,
    bytes: GC_LIMIT_IDS.buildCacheMaxBytes,
  },
}

const DEFAULT_SUBDIR_TARGETS: ReadonlyArray<{ category: GcCategory; relDir: string }> = [
  { category: 'temp-logs', relDir: 'tmp/logs' },
  { category: 'temp-logs', relDir: 'logs' },
  { category: 'stale-artifacts', relDir: 'artifacts' },
  { category: 'stale-artifacts', relDir: 'tmp/artifacts' },
  { category: 'build-cache', relDir: '.cache' },
  { category: 'build-cache', relDir: '.vite' },
  { category: 'build-cache', relDir: 'coverage' },
]

const DB_FILE_RE =
  /(?:\.(?:db|sqlite|sqlite3|sql|dump|pgdump)|(?:\.db|\.sqlite|\.sqlite3)-(?:wal|shm|journal))$/i
const DB_DIR_NAME_RE = /^(?:pgdata|postgresql|postgres|pg_wal|pg_xlog|base)$/i
const RELEASE_DIR_SEGMENT_RE = /^(?:live|donor)$/i
const MS_PER_DAY = 86_400_000

export interface GcTargetSpec {
  category: GcCategory
  dir: string
}

export type ProtectedSkipReason =
  | 'dirty_git_worktree'
  | 'git_metadata'
  | 'active_release_dir'
  | 'database_file'
  | 'symlink_skipped'
  | 'outside_root'

export interface GcCandidate {
  path: string
  category: GcCategory
  sizeBytes: number
  mtimeMs: number
  ageDays: number
  reason: 'retention_days_exceeded' | 'byte_cap_exceeded'
  limitId: GcLimitId
}

export interface GcProtectedSkip {
  path: string
  reason: ProtectedSkipReason
  detail: string
}

export interface GcRunOptions {
  root: string
  apply?: boolean
  targets?: readonly GcTargetSpec[]
  protectedReleaseDirs?: readonly string[]
  limitOverrides?: Partial<Record<GcLimitId, number>>
  nowMs?: number
  onLimitHit?: LimitHitHandler
}

export interface GcRunReport {
  mode: 'dry-run' | 'apply'
  root: string
  scannedFiles: number
  totalScannedBytes: number
  plannedDeletions: GcCandidate[]
  deletedPaths: string[]
  failedDeletions: Array<{ path: string; error: string }>
  reclaimableBytes: number
  reclaimedBytes: number
  protectedSkipped: GcProtectedSkip[]
  limitHits: LimitHitEvent[]
}

export function createAutoGcLimitRegistry(options?: {
  overrides?: Partial<Record<GcLimitId, number>>
  onLimitHit?: LimitHitHandler
}): LimitRegistry {
  const overrides = options?.overrides
  const initial: LimitDeclaration[] = GC_LIMITS.map((decl) => {
    const override = overrides?.[decl.id as GcLimitId]
    if (override !== undefined && Number.isFinite(override) && override >= 0) {
      return Object.freeze({ ...decl, value: override })
    }
    return decl
  })
  return createLimitRegistry({ initial, onLimitHit: options?.onLimitHit })
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

function isInsideOrEqual(candidate: string, ancestor: string): boolean {
  const rel = path.relative(ancestor, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isDatabasePath(absPath: string, isDir: boolean): boolean {
  const base = path.basename(absPath)
  if (isDir) {
    if (DB_DIR_NAME_RE.test(base)) return true
    if (existsSync(path.join(absPath, 'PG_VERSION'))) return true
    return false
  }
  return DB_FILE_RE.test(base)
}

function hasActiveReleaseSegment(absPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, absPath)
  const segments = rel.split(path.sep).filter(Boolean)
  return segments.some((seg) => RELEASE_DIR_SEGMENT_RE.test(seg))
}

function discoverProtectedReleaseRealpaths(
  resolvedRoot: string,
  explicitDirs: readonly string[] = [],
): string[] {
  const protectedSet = new Set<string>()
  const addProtected = (p: string) => {
    const abs = path.resolve(p)
    protectedSet.add(abs)
    if (existsSync(abs)) {
      protectedSet.add(safeRealpath(abs))
    }
  }
  for (const dir of explicitDirs) addProtected(dir)
  for (const name of ['live', 'donor']) {
    const direct = path.join(resolvedRoot, name)
    if (existsSync(direct)) addProtected(direct)
    const releasesChild = path.join(resolvedRoot, 'releases', name)
    if (existsSync(releasesChild)) addProtected(releasesChild)
  }
  return [...protectedSet]
}

function matchesProtectedRelease(
  absPath: string,
  resolvedRoot: string,
  protectedRealpaths: readonly string[],
  includeAncestors = false,
): boolean {
  if (hasActiveReleaseSegment(absPath, resolvedRoot)) return true
  const resolved = safeRealpath(absPath)
  for (const prot of protectedRealpaths) {
    if (isInsideOrEqual(resolved, prot)) return true
    if (includeAncestors && isInsideOrEqual(prot, resolved)) return true
  }
  return false
}

function findEnclosingGitWorktree(startDir: string): string | null {
  let cur = path.resolve(startDir)
  while (true) {
    if (existsSync(path.join(cur, '.git'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

export function isDirtyGitWorktree(worktreeDir: string): boolean {
  try {
    const output = execFileSync('git', ['-C', worktreeDir, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    })
    return output.trim().length > 0
  } catch {
    // Fail-closed: if git status cannot be verified, treat worktree as dirty.
    return true
  }
}

interface ScannedFile {
  path: string
  category: GcCategory
  sizeBytes: number
  mtimeMs: number
  ageDays: number
}

function collectEligibleFiles(
  target: GcTargetSpec,
  resolvedRoot: string,
  protectedRealpaths: readonly string[],
  nowMs: number,
  dirtyCache: Map<string, boolean>,
  protectedSkipped: GcProtectedSkip[],
  out: ScannedFile[],
): void {
  const absTarget = path.resolve(resolvedRoot, target.dir)
  if (!isInsideOrEqual(absTarget, resolvedRoot)) {
    protectedSkipped.push({
      path: absTarget,
      reason: 'outside_root',
      detail: 'target escapes governed root directory',
    })
    return
  }
  if (!existsSync(absTarget)) return

  const checkDirtyWorktree = (dirPath: string): boolean => {
    const wt = findEnclosingGitWorktree(dirPath)
    if (!wt) return false
    const cached = dirtyCache.get(wt)
    if (cached !== undefined) return cached
    const dirty = isDirtyGitWorktree(wt)
    dirtyCache.set(wt, dirty)
    return dirty
  }

  const walk = (currentDir: string): void => {
    let dirStat
    try {
      dirStat = lstatSync(currentDir)
    } catch {
      return
    }
    if (dirStat.isSymbolicLink()) {
      protectedSkipped.push({
        path: currentDir,
        reason: 'symlink_skipped',
        detail: 'refused to traverse symbolic link',
      })
      return
    }
    if (!dirStat.isDirectory()) return
    if (path.basename(currentDir) === '.git') {
      protectedSkipped.push({
        path: currentDir,
        reason: 'git_metadata',
        detail: 'refused to inspect or delete .git metadata',
      })
      return
    }
    if (matchesProtectedRelease(currentDir, resolvedRoot, protectedRealpaths)) {
      protectedSkipped.push({
        path: currentDir,
        reason: 'active_release_dir',
        detail: 'refused to touch active live/donor release directory',
      })
      return
    }
    if (isDatabasePath(currentDir, true)) {
      protectedSkipped.push({
        path: currentDir,
        reason: 'database_file',
        detail: 'refused to touch database storage directory',
      })
      return
    }
    if (existsSync(path.join(currentDir, '.git')) || checkDirtyWorktree(currentDir)) {
      if (checkDirtyWorktree(currentDir)) {
        protectedSkipped.push({
          path: currentDir,
          reason: 'dirty_git_worktree',
          detail: 'refused to delete inside dirty git worktree',
        })
        return
      }
    }

    let entries
    try {
      entries = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name)
      if (!isInsideOrEqual(fullPath, resolvedRoot)) {
        protectedSkipped.push({
          path: fullPath,
          reason: 'outside_root',
          detail: 'path escapes governed root',
        })
        continue
      }
      if (entry.name === '.git') {
        protectedSkipped.push({
          path: fullPath,
          reason: 'git_metadata',
          detail: 'refused to delete .git directory or worktree pointer',
        })
        continue
      }
      let st
      try {
        st = lstatSync(fullPath)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        protectedSkipped.push({
          path: fullPath,
          reason: 'symlink_skipped',
          detail: 'refused to delete or follow symbolic link',
        })
        continue
      }
      if (matchesProtectedRelease(fullPath, resolvedRoot, protectedRealpaths)) {
        protectedSkipped.push({
          path: fullPath,
          reason: 'active_release_dir',
          detail: 'refused to touch active live/donor release path',
        })
        continue
      }
      if (st.isDirectory()) {
        walk(fullPath)
        continue
      }
      if (!st.isFile()) continue
      if (isDatabasePath(fullPath, false)) {
        protectedSkipped.push({
          path: fullPath,
          reason: 'database_file',
          detail: 'refused to delete database file',
        })
        continue
      }
      const ageDays = Math.max(0, (nowMs - st.mtimeMs) / MS_PER_DAY)
      out.push({
        path: fullPath,
        category: target.category,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        ageDays,
      })
    }
  }

  walk(absTarget)
}

function pruneEmptySubdirs(dir: string, targetRoot: string, protectedRealpaths: readonly string[]): void {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const child = path.join(dir, entry.name)
    if (entry.name === '.git' || existsSync(path.join(child, '.git'))) continue
    if (matchesProtectedRelease(child, targetRoot, protectedRealpaths, true)) continue
    if (isDatabasePath(child, true)) continue
    pruneEmptySubdirs(child, targetRoot, protectedRealpaths)
    try {
      if (readdirSync(child).length === 0) {
        rmSync(child, { recursive: false, force: false })
      }
    } catch {
      // Ignore non-empty or concurrently modified directories.
    }
  }
}

export function runAutoGc(options: GcRunOptions): GcRunReport {
  const apply = options.apply === true
  const resolvedRoot = safeRealpath(options.root)
  const nowMs = options.nowMs ?? Date.now()
  const limitHits: LimitHitEvent[] = []
  const registry = createAutoGcLimitRegistry({
    overrides: options.limitOverrides,
    onLimitHit: options.onLimitHit,
  })
  const enforceAndRecord = (id: GcLimitId, actual: number): void => {
    const decision = registry.enforce(id, actual)
    if (!decision.exceeded) return
    const decl = registry.get(id)
    if (!decl) return
    limitHits.push({
      event: 'limit.hit',
      limitId: decl.id,
      domain: decl.domain,
      tier: decl.tier,
      unit: decl.unit,
      actual: decision.actual,
      cap: decision.cap,
      actionTaken: decl.onHit,
      timestamp: new Date(nowMs).toISOString(),
    })
  }

  const protectedRealpaths = discoverProtectedReleaseRealpaths(
    resolvedRoot,
    options.protectedReleaseDirs,
  )
  const targets: readonly GcTargetSpec[] =
    options.targets && options.targets.length > 0
      ? options.targets
      : DEFAULT_SUBDIR_TARGETS.map((spec) => ({
          category: spec.category,
          dir: path.join(resolvedRoot, spec.relDir),
        }))

  const protectedSkipped: GcProtectedSkip[] = []
  const dirtyCache = new Map<string, boolean>()
  const byCategory = new Map<GcCategory, ScannedFile[]>()
  let scannedFiles = 0
  let totalScannedBytes = 0

  for (const target of targets) {
    const list = byCategory.get(target.category) ?? []
    byCategory.set(target.category, list)
    const before = list.length
    collectEligibleFiles(
      target,
      resolvedRoot,
      protectedRealpaths,
      nowMs,
      dirtyCache,
      protectedSkipped,
      list,
    )
    for (let i = before; i < list.length; i++) {
      scannedFiles += 1
      totalScannedBytes += list[i]!.sizeBytes
    }
  }

  const plannedDeletions: GcCandidate[] = []
  for (const [category, files] of byCategory.entries()) {
    const ids = CATEGORY_LIMITS[category]
    const retentionDays = registry.resolve(ids.retention)
    const maxBytes = registry.resolve(ids.bytes)
    const retained: ScannedFile[] = []

    for (const file of files) {
      if (file.ageDays > retentionDays) {
        enforceAndRecord(ids.retention, file.ageDays)
        plannedDeletions.push({
          ...file,
          reason: 'retention_days_exceeded',
          limitId: ids.retention,
        })
      } else {
        retained.push(file)
      }
    }

    let remainingBytes = retained.reduce((sum, f) => sum + f.sizeBytes, 0)
    if (remainingBytes > maxBytes) {
      enforceAndRecord(ids.bytes, remainingBytes)
      retained.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path))
      for (const file of retained) {
        if (remainingBytes <= maxBytes) break
        plannedDeletions.push({
          ...file,
          reason: 'byte_cap_exceeded',
          limitId: ids.bytes,
        })
        remainingBytes -= file.sizeBytes
      }
    }
  }

  const deletedPaths: string[] = []
  const failedDeletions: Array<{ path: string; error: string }> = []
  let reclaimedBytes = 0

  if (apply) {
    for (const item of plannedDeletions) {
      if (
        !isInsideOrEqual(item.path, resolvedRoot) ||
        matchesProtectedRelease(item.path, resolvedRoot, protectedRealpaths) ||
        isDatabasePath(item.path, false)
      ) {
        protectedSkipped.push({
          path: item.path,
          reason: 'active_release_dir',
          detail: 'blocked by apply-time re-check',
        })
        continue
      }
      try {
        const st = lstatSync(item.path)
        if (st.isSymbolicLink() || !st.isFile()) continue
        unlinkSync(item.path)
        deletedPaths.push(item.path)
        reclaimedBytes += item.sizeBytes
      } catch (err) {
        failedDeletions.push({
          path: item.path,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    for (const target of targets) {
      const absTarget = path.resolve(resolvedRoot, target.dir)
      if (isInsideOrEqual(absTarget, resolvedRoot) && existsSync(absTarget)) {
        pruneEmptySubdirs(absTarget, resolvedRoot, protectedRealpaths)
      }
    }
  }

  return {
    mode: apply ? 'apply' : 'dry-run',
    root: resolvedRoot,
    scannedFiles,
    totalScannedBytes,
    plannedDeletions,
    deletedPaths,
    failedDeletions,
    reclaimableBytes: plannedDeletions.reduce((sum, c) => sum + c.sizeBytes, 0),
    reclaimedBytes,
    protectedSkipped,
    limitHits,
  }
}

export function parseAutoGcArgs(argv: readonly string[]): {
  apply: boolean
  root: string
  targets: GcTargetSpec[]
  protectedReleaseDirs: string[]
  json: boolean
  help: boolean
} {
  let apply = false
  let root = process.env.OPENCLAUDE_GC_ROOT || process.cwd()
  const targets: GcTargetSpec[] = []
  const protectedReleaseDirs: string[] = []
  let json = false
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--dry-run') apply = false
    else if (arg === '--apply') apply = true
    else if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') help = true
    else if (arg === '--root' && argv[i + 1]) root = argv[++i]!
    else if ((arg === '--live-dir' || arg === '--donor-dir') && argv[i + 1]) {
      protectedReleaseDirs.push(argv[++i]!)
    } else if (arg === '--target' && argv[i + 1]) {
      const raw = argv[++i]!
      const sep = raw.indexOf(':')
      if (sep <= 0) throw new Error(`Invalid --target "${raw}": expected <category>:<path>`)
      const category = raw.slice(0, sep) as GcCategory
      const dir = raw.slice(sep + 1)
      if (!(category in CATEGORY_LIMITS) || !dir) {
        throw new Error(`Invalid --target category "${category}"`)
      }
      targets.push({ category, dir })
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }

  return { apply, root, targets, protectedReleaseDirs, json, help }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  let parsed
  try {
    parsed = parseAutoGcArgs(argv)
  } catch (err) {
    console.error(`[oc-auto-gc] ERROR: ${err instanceof Error ? err.message : String(err)}`)
    return 2
  }
  if (parsed.help) {
    console.log(
      'Usage: tsx scripts/oc-auto-gc.ts [--dry-run | --apply] [--root <dir>] [--target <temp-logs|stale-artifacts|build-cache>:<dir>] [--live-dir <dir>] [--donor-dir <dir>] [--json]',
    )
    return 0
  }
  const report = runAutoGc({
    root: parsed.root,
    apply: parsed.apply,
    targets: parsed.targets,
    protectedReleaseDirs: parsed.protectedReleaseDirs,
  })
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `[oc-auto-gc] mode=${report.mode} scanned=${report.scannedFiles} planned=${report.plannedDeletions.length} deleted=${report.deletedPaths.length} reclaimableBytes=${report.reclaimableBytes} reclaimedBytes=${report.reclaimedBytes} protectedSkipped=${report.protectedSkipped.length}`,
    )
  }
  return report.failedDeletions.length > 0 ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main())
}
