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
 *   1. Dirty git worktrees or any `.git` repository metadata (full ancestor chain)
 *   2. Active release directories (`live`, `donor`, `rel-*`, symlink targets, ancestors/descendants)
 *   3. Database files (`.db`, `.sqlite*`, `.sql`, `.dump`, `.pgdump`, WAL/SHM, PG data dirs & ancestors)
 *   4. Anything outside the resolved governed root, across intermediate/leaf symlinks, or mutated post-scan (TOCTOU)
 */
import { type Dirent, existsSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '../packages/kernel/src/index.js'
import {
  type FileFingerprint,
  type GcProtectedSkip,
  type ProtectedSkipReason,
  assertNoSymlinkEscape,
  captureFileFingerprint,
  checkPathProtection,
  checkRootProtection,
  discoverProtectedReleaseRealpaths,
  isDirtyGitWorktree,
  strictRealpath,
  verifyFingerprintBeforeUnlink,
} from './lib/ocAutoGcSafety.js'

export {
  assertNoSymlinkEscape,
  isDirtyGitWorktree,
  type FileFingerprint,
  type GcProtectedSkip,
  type ProtectedSkipReason,
}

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

const MS_PER_DAY = 86_400_000

export interface GcTargetSpec {
  category: GcCategory
  dir: string
}

export interface GcCandidate {
  path: string
  category: GcCategory
  sizeBytes: number
  mtimeMs: number
  ageDays: number
  fingerprint: FileFingerprint
  reason: 'retention_days_exceeded' | 'byte_cap_exceeded'
  limitId: GcLimitId
}

export interface GcRunOptions {
  root: string
  apply?: boolean
  targets?: readonly GcTargetSpec[]
  protectedReleaseDirs?: readonly string[]
  limitOverrides?: Partial<Record<GcLimitId, number>>
  nowMs?: number
  onLimitHit?: LimitHitHandler
  /** Optional hook invoked immediately before each `--apply` deletion (for TOCTOU tests/coordination). */
  beforeApplyDelete?: (candidate: GcCandidate) => void
}

export interface GcRunReport {
  mode: 'dry-run' | 'apply'
  root: string
  targetCount: number
  missingTargets: string[]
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

interface ScannedFile {
  path: string
  category: GcCategory
  sizeBytes: number
  mtimeMs: number
  ageDays: number
  fingerprint: FileFingerprint
}

function collectEligibleFiles(
  target: GcTargetSpec,
  rootRealPath: string,
  protectedRealpaths: readonly string[],
  nowMs: number,
  dirtyCache: Map<string, boolean>,
  protectedSkipped: GcProtectedSkip[],
  missingTargets: string[],
  out: ScannedFile[],
): void {
  const absTarget = path.resolve(rootRealPath, target.dir)
  const targetSafe = assertNoSymlinkEscape(rootRealPath, absTarget)
  if (!targetSafe.ok) {
    if (targetSafe.reason === 'not_found') {
      missingTargets.push(absTarget)
    } else {
      protectedSkipped.push({
        path: absTarget,
        reason: targetSafe.reason,
        detail: targetSafe.detail,
      })
    }
    return
  }

  const targetProt = checkPathProtection({
    absPath: targetSafe.absPath,
    isDir: targetSafe.lstat.isDirectory(),
    rootRealPath,
    protectedRealpaths,
    dirtyCache,
  })
  if (targetProt) {
    protectedSkipped.push(targetProt)
    return
  }

  if (!targetSafe.lstat.isDirectory()) return

  const walk = (currentDir: string): void => {
    const dirSafe = assertNoSymlinkEscape(rootRealPath, currentDir)
    if (!dirSafe.ok) {
      if (dirSafe.reason !== 'not_found') {
        protectedSkipped.push({
          path: currentDir,
          reason: dirSafe.reason,
          detail: dirSafe.detail,
        })
      }
      return
    }
    if (!dirSafe.lstat.isDirectory()) return

    const dirProt = checkPathProtection({
      absPath: dirSafe.absPath,
      isDir: true,
      rootRealPath,
      protectedRealpaths,
      dirtyCache,
    })
    if (dirProt) {
      protectedSkipped.push(dirProt)
      return
    }

    let entries: Dirent[]
    try {
      entries = readdirSync(dirSafe.absPath, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const fullPath = path.join(dirSafe.absPath, entry.name)
      if (entry.name === '.git') {
        protectedSkipped.push({
          path: fullPath,
          reason: 'git_metadata',
          detail: 'refused to delete .git directory or worktree pointer',
        })
        continue
      }

      const entrySafe = assertNoSymlinkEscape(rootRealPath, fullPath)
      if (!entrySafe.ok) {
        if (entrySafe.reason !== 'not_found') {
          protectedSkipped.push({
            path: fullPath,
            reason: entrySafe.reason,
            detail: entrySafe.detail,
          })
        }
        continue
      }

      const entryProt = checkPathProtection({
        absPath: entrySafe.absPath,
        isDir: entrySafe.lstat.isDirectory(),
        rootRealPath,
        protectedRealpaths,
        dirtyCache,
      })
      if (entryProt) {
        protectedSkipped.push(entryProt)
        continue
      }

      if (entrySafe.lstat.isDirectory()) {
        walk(entrySafe.absPath)
        continue
      }
      if (!entrySafe.lstat.isFile()) continue

      const fingerprint = captureFileFingerprint(entrySafe.absPath, entrySafe.lstat)
      if (!fingerprint) continue

      const ageDays = Math.max(0, (nowMs - fingerprint.mtimeMs) / MS_PER_DAY)
      out.push({
        path: entrySafe.absPath,
        category: target.category,
        sizeBytes: fingerprint.size,
        mtimeMs: fingerprint.mtimeMs,
        ageDays,
        fingerprint,
      })
    }
  }

  walk(targetSafe.absPath)
}

function pruneEmptySubdirs(
  dir: string,
  rootRealPath: string,
  protectedRealpaths: readonly string[],
): void {
  const dirSafe = assertNoSymlinkEscape(rootRealPath, dir)
  if (!dirSafe.ok || !dirSafe.lstat.isDirectory()) return
  if (
    checkPathProtection({
      absPath: dirSafe.absPath,
      isDir: true,
      rootRealPath,
      protectedRealpaths,
      includeReleaseAncestors: true,
    })
  ) {
    return
  }

  let entries: Dirent[]
  try {
    entries = readdirSync(dirSafe.absPath, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (entry.name === '.git') continue
    const child = path.join(dirSafe.absPath, entry.name)
    if (child === rootRealPath) continue
    const childSafe = assertNoSymlinkEscape(rootRealPath, child)
    if (!childSafe.ok || !childSafe.lstat.isDirectory()) continue
    if (existsSync(path.join(childSafe.absPath, '.git'))) continue
    if (
      checkPathProtection({
        absPath: childSafe.absPath,
        isDir: true,
        rootRealPath,
        protectedRealpaths,
        includeReleaseAncestors: true,
      })
    ) {
      continue
    }
    pruneEmptySubdirs(childSafe.absPath, rootRealPath, protectedRealpaths)
    const recheck = assertNoSymlinkEscape(rootRealPath, childSafe.absPath)
    if (!recheck.ok || !recheck.lstat.isDirectory()) continue
    if (
      checkPathProtection({
        absPath: recheck.absPath,
        isDir: true,
        rootRealPath,
        protectedRealpaths,
        includeReleaseAncestors: true,
      })
    ) {
      continue
    }
    try {
      if (readdirSync(recheck.absPath).length === 0) {
        rmSync(recheck.absPath, { recursive: false, force: false })
      }
    } catch {
      // Ignore non-empty or concurrently modified directories.
    }
  }
}

export function runAutoGc(options: GcRunOptions): GcRunReport {
  const apply = options.apply === true
  const rawRoot = path.resolve(options.root)
  const rootRealPath = strictRealpath(rawRoot)
  const nowMs = options.nowMs ?? Date.now()
  const limitHits: LimitHitEvent[] = []
  const protectedSkipped: GcProtectedSkip[] = []

  const emptyReport = (reportRoot: string): GcRunReport => ({
    mode: apply ? 'apply' : 'dry-run',
    root: reportRoot,
    targetCount: 0,
    missingTargets: [],
    scannedFiles: 0,
    totalScannedBytes: 0,
    plannedDeletions: [],
    deletedPaths: [],
    failedDeletions: [],
    reclaimableBytes: 0,
    reclaimedBytes: 0,
    protectedSkipped,
    limitHits,
  })

  const protectedRealpaths = discoverProtectedReleaseRealpaths(
    rawRoot,
    rootRealPath,
    options.protectedReleaseDirs,
  )
  const dirtyCache = new Map<string, boolean>()

  const rootProt = checkRootProtection(rawRoot, rootRealPath, protectedRealpaths, dirtyCache)
  if (rootProt) {
    protectedSkipped.push(rootProt)
    return emptyReport(rootRealPath ?? rawRoot)
  }

  if (!rootRealPath) {
    protectedSkipped.push({
      path: rawRoot,
      reason: 'outside_root',
      detail: 'governed root does not exist or realpath resolution failed',
    })
    return emptyReport(rawRoot)
  }

  const rootSelfCheck = assertNoSymlinkEscape(rootRealPath, rootRealPath)
  if (!rootSelfCheck.ok) {
    protectedSkipped.push({
      path: rawRoot,
      reason: rootSelfCheck.reason === 'not_found' ? 'outside_root' : rootSelfCheck.reason,
      detail: rootSelfCheck.detail,
    })
    return emptyReport(rootRealPath)
  }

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

  const targets: readonly GcTargetSpec[] =
    options.targets && options.targets.length > 0
      ? options.targets
      : DEFAULT_SUBDIR_TARGETS.map((spec) => ({
          category: spec.category,
          dir: path.join(rootRealPath, spec.relDir),
        }))

  const byCategory = new Map<GcCategory, ScannedFile[]>()
  const missingTargets: string[] = []
  let scannedFiles = 0
  let totalScannedBytes = 0

  for (const target of targets) {
    const list = byCategory.get(target.category) ?? []
    byCategory.set(target.category, list)
    const before = list.length
    collectEligibleFiles(
      target,
      rootRealPath,
      protectedRealpaths,
      nowMs,
      dirtyCache,
      protectedSkipped,
      missingTargets,
      list,
    )
    for (let i = before; i < list.length; i++) {
      scannedFiles += 1
      totalScannedBytes += list[i]!.sizeBytes
    }
  }

  const plannedDeletions: GcCandidate[] = []
  const categoryRetentionDays = new Map<GcCategory, number>()

  for (const [category, files] of byCategory.entries()) {
    const ids = CATEGORY_LIMITS[category]
    const retentionDays = registry.resolve(ids.retention)
    const maxBytes = registry.resolve(ids.bytes)
    categoryRetentionDays.set(category, retentionDays)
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
      options.beforeApplyDelete?.(item)

      const freshProtectedRealpaths = discoverProtectedReleaseRealpaths(
        rawRoot,
        rootRealPath,
        options.protectedReleaseDirs,
      )
      const freshRootProt = checkRootProtection(rawRoot, rootRealPath, freshProtectedRealpaths)
      if (freshRootProt) {
        protectedSkipped.push({
          path: item.path,
          reason: 'skipped_toctou',
          detail: `root protection changed before apply (${freshRootProt.reason}): ${freshRootProt.detail}`,
        })
        continue
      }

      const safeCheck = assertNoSymlinkEscape(rootRealPath, item.path)
      if (!safeCheck.ok) {
        protectedSkipped.push({
          path: item.path,
          reason: 'skipped_toctou',
          detail: `path safety check failed before apply (${safeCheck.reason}): ${safeCheck.detail}`,
        })
        continue
      }

      const freshProt = checkPathProtection({
        absPath: safeCheck.absPath,
        isDir: false,
        rootRealPath,
        protectedRealpaths: freshProtectedRealpaths,
      })
      if (freshProt) {
        protectedSkipped.push({
          path: item.path,
          reason: 'skipped_toctou',
          detail: `protection state changed before apply (${freshProt.reason}): ${freshProt.detail}`,
        })
        continue
      }

      const fpCheck = verifyFingerprintBeforeUnlink(safeCheck.absPath, item.fingerprint)
      if (!fpCheck.ok) {
        protectedSkipped.push({
          path: item.path,
          reason: 'skipped_toctou',
          detail: fpCheck.detail,
        })
        continue
      }

      if (item.reason === 'retention_days_exceeded') {
        const retentionDays = categoryRetentionDays.get(item.category) ?? 0
        const freshAgeDays = Math.max(0, (nowMs - fpCheck.currentMtimeMs) / MS_PER_DAY)
        if (!(freshAgeDays > retentionDays)) {
          protectedSkipped.push({
            path: item.path,
            reason: 'skipped_toctou',
            detail: 'file no longer satisfies retention expiry threshold before apply',
          })
          continue
        }
      }

      try {
        unlinkSync(safeCheck.absPath)
        deletedPaths.push(safeCheck.absPath)
        reclaimedBytes += item.sizeBytes
      } catch (err) {
        failedDeletions.push({
          path: safeCheck.absPath,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const postProtectedRealpaths = discoverProtectedReleaseRealpaths(
      rawRoot,
      rootRealPath,
      options.protectedReleaseDirs,
    )
    if (!checkRootProtection(rawRoot, rootRealPath, postProtectedRealpaths)) {
      for (const target of targets) {
        const absTarget = path.resolve(rootRealPath, target.dir)
        pruneEmptySubdirs(absTarget, rootRealPath, postProtectedRealpaths)
      }
    }
  }

  return {
    mode: apply ? 'apply' : 'dry-run',
    root: rootRealPath,
    targetCount: targets.length,
    missingTargets,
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
  let parsed: ReturnType<typeof parseAutoGcArgs>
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
      `[oc-auto-gc] mode=${report.mode} scanned=${report.scannedFiles} planned=${report.plannedDeletions.length} deleted=${report.deletedPaths.length} reclaimableBytes=${report.reclaimableBytes} reclaimedBytes=${report.reclaimedBytes} protectedSkipped=${report.protectedSkipped.length} missingTargets=${report.missingTargets.length}`,
    )
    if (
      report.scannedFiles === 0 &&
      report.targetCount > 0 &&
      report.missingTargets.length === report.targetCount
    ) {
      console.warn(
        `[oc-auto-gc] WARN: zero target directories matched under root=${report.root} (missingTargets=${report.missingTargets.length}/${report.targetCount})`,
      )
    }
  }
  return report.failedDeletions.length > 0 ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main())
}
