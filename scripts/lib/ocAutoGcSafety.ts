/**
 * Fail-closed path safety, ancestor protection, and TOCTOU verification helpers
 * for `scripts/oc-auto-gc.ts` (PR #1820 P0 #01 / #02 / #03).
 */
import { execFileSync } from 'node:child_process'
import {
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
} from 'node:fs'
import path from 'node:path'

export type ProtectedSkipReason =
  | 'dirty_git_worktree'
  | 'git_metadata'
  | 'active_release_dir'
  | 'database_file'
  | 'symlink_skipped'
  | 'outside_root'
  | 'skipped_toctou'

export interface GcProtectedSkip {
  path: string
  reason: ProtectedSkipReason
  detail: string
}

export interface FileFingerprint {
  dev: string
  ino: string
  size: number
  mtimeMs: number
  mtimeNs: string
  parentDev: string
  parentIno: string
}

export interface SymlinkEscapeCheckOk {
  ok: true
  absPath: string
  realPath: string
  lstat: BigIntStats
}

export interface SymlinkEscapeCheckFail {
  ok: false
  reason: 'outside_root' | 'symlink_skipped' | 'not_found'
  detail: string
}

export type SymlinkEscapeCheckResult = SymlinkEscapeCheckOk | SymlinkEscapeCheckFail

export const DB_FILE_RE =
  /(?:\.(?:db|sqlite|sqlite3|sql|dump|pgdump)|(?:\.db|\.sqlite|\.sqlite3)-(?:wal|shm|journal))$/i
const DB_DIR_NAME_RE = /^(?:pgdata|postgresql|postgres|pg_wal|pg_xlog|base)$/i
const PG_ANCESTOR_DIR_NAME_RE = /^(?:pgdata|postgresql|postgres|pg_wal|pg_xlog)$/i
const RELEASE_DIR_SEGMENT_RE = /^(?:live|donor|rel-[^/\\]+)$/i
const PG_SENTINEL_FILES = ['PG_VERSION', 'postgresql.conf'] as const

export function isInsideOrEqual(candidate: string, ancestor: string): boolean {
  const rel = path.relative(ancestor, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function strictRealpath(target: string): string | null {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

export function tryLstatBigInt(target: string): BigIntStats | null {
  try {
    return lstatSync(target, { bigint: true })
  } catch {
    return null
  }
}

export function getAncestorChain(absPath: string): string[] {
  const chain: string[] = []
  let cur = path.resolve(absPath)
  while (true) {
    chain.push(cur)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return chain
}

function splitPathSegments(absPath: string): string[] {
  return path.resolve(absPath).split(path.sep).filter(Boolean)
}

export function pathHasReleaseSegment(absPath: string): boolean {
  return splitPathSegments(absPath).some((seg) => RELEASE_DIR_SEGMENT_RE.test(seg))
}

export function pathHasGitDirSegment(absPath: string): boolean {
  return splitPathSegments(absPath).some((seg) => seg === '.git')
}

/**
 * Segment-by-segment symlink rejection plus strict realpath containment check.
 * Rejects any intermediate or leaf symlink between `rootRealPath` and `targetPath`,
 * and fails closed if `realpath` fails or resolves outside `rootRealPath`.
 */
export function assertNoSymlinkEscape(
  rootRealPath: string,
  targetPath: string,
): SymlinkEscapeCheckResult {
  const verifiedRoot = strictRealpath(rootRealPath)
  const rootStat = tryLstatBigInt(rootRealPath)
  if (
    !verifiedRoot ||
    verifiedRoot !== path.resolve(rootRealPath) ||
    !rootStat ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory()
  ) {
    return {
      ok: false,
      reason: 'outside_root',
      detail: 'governed root is not a valid real directory',
    }
  }

  const absTarget = path.resolve(verifiedRoot, targetPath)
  if (!isInsideOrEqual(absTarget, verifiedRoot)) {
    return {
      ok: false,
      reason: 'outside_root',
      detail: 'path escapes governed root directory',
    }
  }

  const rel = path.relative(verifiedRoot, absTarget)
  if (rel === '') {
    return { ok: true, absPath: verifiedRoot, realPath: verifiedRoot, lstat: rootStat }
  }

  const segments = rel.split(path.sep).filter(Boolean)
  let cur = verifiedRoot
  let finalStat: BigIntStats = rootStat

  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]!)
    let st: BigIntStats
    try {
      st = lstatSync(cur, { bigint: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT') {
        return { ok: false, reason: 'not_found', detail: `path does not exist: ${cur}` }
      }
      return {
        ok: false,
        reason: code === 'ELOOP' ? 'symlink_skipped' : 'outside_root',
        detail: `failed to lstat segment ${cur}: ${code ?? 'unknown'}`,
      }
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'symlink_skipped',
        detail: `refused to traverse or touch symbolic link segment: ${cur}`,
      }
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return {
        ok: false,
        reason: 'outside_root',
        detail: `intermediate path segment is not a directory: ${cur}`,
      }
    }
    finalStat = st
  }

  const realTarget = strictRealpath(absTarget)
  if (!realTarget) {
    return {
      ok: false,
      reason: 'outside_root',
      detail: `realpath resolution failed for ${absTarget}`,
    }
  }
  if (!isInsideOrEqual(realTarget, verifiedRoot)) {
    return {
      ok: false,
      reason: 'outside_root',
      detail: `resolved realpath escapes governed root: ${realTarget}`,
    }
  }
  if (realTarget !== absTarget) {
    return {
      ok: false,
      reason: 'symlink_skipped',
      detail: `resolved realpath diverged from non-symlink path: ${realTarget}`,
    }
  }

  return { ok: true, absPath: absTarget, realPath: realTarget, lstat: finalStat }
}

export function discoverProtectedReleaseRealpaths(
  rawRoot: string,
  rootRealPath: string | null,
  explicitDirs: readonly string[] = [],
): string[] {
  const protectedSet = new Set<string>()
  const addProtected = (candidate: string): void => {
    const abs = path.resolve(candidate)
    protectedSet.add(abs)
    const real = strictRealpath(abs)
    if (real) protectedSet.add(real)
  }

  for (const dir of explicitDirs) addProtected(dir)

  const searchBases = new Set<string>(getAncestorChain(path.resolve(rawRoot)))
  if (rootRealPath) {
    for (const anc of getAncestorChain(rootRealPath)) searchBases.add(anc)
  }

  for (const base of searchBases) {
    for (const name of ['live', 'donor']) {
      const direct = path.join(base, name)
      if (tryLstatBigInt(direct)) addProtected(direct)
      const releasesChild = path.join(base, 'releases', name)
      if (tryLstatBigInt(releasesChild)) addProtected(releasesChild)
    }
  }

  return [...protectedSet]
}

export function matchesProtectedRelease(
  absPath: string,
  protectedRealpaths: readonly string[],
  includeAncestors = false,
): boolean {
  const resolvedLexical = path.resolve(absPath)
  if (pathHasReleaseSegment(resolvedLexical)) return true
  const resolvedReal = strictRealpath(resolvedLexical)
  if (resolvedReal && pathHasReleaseSegment(resolvedReal)) return true

  const candidates =
    resolvedReal && resolvedReal !== resolvedLexical
      ? [resolvedLexical, resolvedReal]
      : [resolvedLexical]

  for (const candidate of candidates) {
    for (const prot of protectedRealpaths) {
      if (isInsideOrEqual(candidate, prot)) return true
      if (includeAncestors && isInsideOrEqual(prot, candidate)) return true
    }
  }
  return false
}

export function isDatabaseOrPgProtected(
  absPath: string,
  isDir: boolean,
  rootRealPath?: string,
): boolean {
  const resolved = path.resolve(absPath)
  if (!isDir && DB_FILE_RE.test(path.basename(resolved))) return true

  const startDir = isDir ? resolved : path.dirname(resolved)
  for (const dir of getAncestorChain(startDir)) {
    const base = path.basename(dir)
    if (PG_ANCESTOR_DIR_NAME_RE.test(base)) return true
    if (
      rootRealPath &&
      dir !== rootRealPath &&
      isInsideOrEqual(dir, rootRealPath) &&
      DB_DIR_NAME_RE.test(base)
    ) {
      return true
    }
    for (const sentinel of PG_SENTINEL_FILES) {
      if (existsSync(path.join(dir, sentinel))) return true
    }
  }
  return false
}

export function findEnclosingGitWorktree(startDir: string): string | null {
  for (const cur of getAncestorChain(startDir)) {
    if (existsSync(path.join(cur, '.git'))) return cur
  }
  return null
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

export interface PathProtectionOptions {
  absPath: string
  isDir: boolean
  rootRealPath?: string
  protectedRealpaths: readonly string[]
  includeReleaseAncestors?: boolean
  dirtyCache?: Map<string, boolean>
}

export function checkPathProtection(opts: PathProtectionOptions): GcProtectedSkip | null {
  const lexical = path.resolve(opts.absPath)
  const real = strictRealpath(lexical)
  const pathsToCheck = real && real !== lexical ? [lexical, real] : [lexical]

  for (const p of pathsToCheck) {
    if (pathHasGitDirSegment(p)) {
      return {
        path: lexical,
        reason: 'git_metadata',
        detail: 'refused to touch .git metadata or ancestor inside .git',
      }
    }
  }

  if (
    matchesProtectedRelease(
      lexical,
      opts.protectedRealpaths,
      opts.includeReleaseAncestors === true,
    )
  ) {
    return {
      path: lexical,
      reason: 'active_release_dir',
      detail: 'refused to touch active live/donor/rel-* release directory',
    }
  }

  for (const p of pathsToCheck) {
    if (isDatabaseOrPgProtected(p, opts.isDir, opts.rootRealPath)) {
      return {
        path: lexical,
        reason: 'database_file',
        detail: 'refused to touch database file or PostgreSQL data directory',
      }
    }
  }

  for (const p of pathsToCheck) {
    const dirToInspect = opts.isDir ? p : path.dirname(p)
    const wt = findEnclosingGitWorktree(dirToInspect)
    if (!wt) continue
    let dirty: boolean
    if (opts.dirtyCache && opts.dirtyCache.has(wt)) {
      dirty = opts.dirtyCache.get(wt)!
    } else {
      dirty = isDirtyGitWorktree(wt)
      opts.dirtyCache?.set(wt, dirty)
    }
    if (dirty) {
      return {
        path: lexical,
        reason: 'dirty_git_worktree',
        detail: `refused to touch path inside dirty git worktree: ${wt}`,
      }
    }
  }

  return null
}

export function checkRootProtection(
  rawRoot: string,
  rootRealPath: string | null,
  protectedRealpaths: readonly string[],
  dirtyCache?: Map<string, boolean>,
): GcProtectedSkip | null {
  const rawCheck = checkPathProtection({
    absPath: rawRoot,
    isDir: true,
    rootRealPath: rootRealPath ?? undefined,
    protectedRealpaths,
    includeReleaseAncestors: false,
    dirtyCache,
  })
  if (rawCheck) return rawCheck

  if (rootRealPath && rootRealPath !== path.resolve(rawRoot)) {
    return checkPathProtection({
      absPath: rootRealPath,
      isDir: true,
      rootRealPath,
      protectedRealpaths,
      includeReleaseAncestors: false,
      dirtyCache,
    })
  }
  return null
}

export function captureFileFingerprint(
  filePath: string,
  fileStat: BigIntStats,
): FileFingerprint | null {
  const parentStat = tryLstatBigInt(path.dirname(filePath))
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) return null
  return {
    dev: fileStat.dev.toString(),
    ino: fileStat.ino.toString(),
    size: Number(fileStat.size),
    mtimeMs: Number(fileStat.mtimeMs),
    mtimeNs: fileStat.mtimeNs.toString(),
    parentDev: parentStat.dev.toString(),
    parentIno: parentStat.ino.toString(),
  }
}

export function verifyFingerprintBeforeUnlink(
  filePath: string,
  expected: FileFingerprint,
): { ok: true; currentMtimeMs: number } | { ok: false; detail: string } {
  const parentStat = tryLstatBigInt(path.dirname(filePath))
  if (
    !parentStat ||
    parentStat.isSymbolicLink() ||
    !parentStat.isDirectory() ||
    parentStat.dev.toString() !== expected.parentDev ||
    parentStat.ino.toString() !== expected.parentIno
  ) {
    return { ok: false, detail: 'parent directory identity changed before apply' }
  }

  const st = tryLstatBigInt(filePath)
  if (!st) return { ok: false, detail: 'target file vanished or became unreadable before apply' }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, detail: 'target is no longer a regular file' }
  }
  if (
    st.dev.toString() !== expected.dev ||
    st.ino.toString() !== expected.ino ||
    st.size !== BigInt(expected.size) ||
    st.mtimeNs.toString() !== expected.mtimeNs
  ) {
    return {
      ok: false,
      detail: 'file fingerprint (dev/ino/size/mtime) changed between scan and apply',
    }
  }

  let fd: number | null = null
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    const fst = fstatSync(fd, { bigint: true })
    if (
      !fst.isFile() ||
      fst.dev.toString() !== expected.dev ||
      fst.ino.toString() !== expected.ino ||
      fst.size !== BigInt(expected.size) ||
      fst.mtimeNs.toString() !== expected.mtimeNs
    ) {
      return {
        ok: false,
        detail: 'open handle fstat fingerprint mismatch before unlink',
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ELOOP') {
      return { ok: false, detail: 'target became a symbolic link (O_NOFOLLOW ELOOP)' }
    }
    if (code === 'ENOENT') {
      return { ok: false, detail: 'target vanished before open' }
    }
    if (code !== 'EACCES' && code !== 'EPERM') {
      return { ok: false, detail: `failed to open target for verification: ${code ?? 'unknown'}` }
    }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }

  return { ok: true, currentMtimeMs: Number(st.mtimeMs) }
}
