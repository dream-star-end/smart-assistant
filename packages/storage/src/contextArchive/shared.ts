import { createHash, randomUUID } from 'node:crypto'
import { type Dirent, existsSync, type Stats } from 'node:fs'
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

export interface ArchivedMemoryEntry {
  id: string
  batchId: string
  slug: string
  file: string
  originalRelPath: string
  archivedRelPath: string
  archivedAt: string
  reason: string
  actor: string
  bytes: number
  /** SHA-256 hex digest of the exact archived source bytes (B1 integrity verification). */
  sourceSha256?: string
  title?: string
  type?: string
}

export interface MergedBatchArtifact {
  batchId: string
  targetFile: string
  targetSha256: string
  sourceFiles: string[]
  createdAt: string
}

export interface ArchivedSkillEntry {
  id: string
  batchId: string
  name: string
  archivedRelPath: string
  archivedAt: string
  reason: string
  actor: string
  bytes: number
  description?: string
  /** Effective agent visibility scope inherited from active SkillStore. */
  agentIds?: string[]
}

export interface ArchiveUserSkillGuard {
  /** Reject archival under lock if live candidate priority >= maxPriorityExclusive (missing priority = 0). */
  maxPriorityExclusive?: number
  /** Require this active sibling skill to exist inside skillsDir under lock. */
  requireKeptSkillName?: string
  /** When `requireKeptSkillName` is set, require kept skill's effective agent scope to be a superset of candidate's scope. */
  checkScopeSuperset?: boolean
}

export interface ArchivedSearchHit {
  id: string
  batchId: string
  kind: 'memory' | 'skill'
  target: string
  title: string
  description: string
  reason: string
  archivedAt: string
  score: number
  snippet: string
}

export interface MemoryArchiveManifest {
  schemaVersion: 1
  entries: ArchivedMemoryEntry[]
  mergedArtifacts?: MergedBatchArtifact[]
}

export interface SkillArchiveManifest {
  schemaVersion: 1
  entries: ArchivedSkillEntry[]
}

export const MANIFEST_FILE = 'archive-manifest.json'
export const BATCHES_DIR = 'batches'
export const SAFE_BATCH_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/
export const MEM_CARRIER_RE = /^(mem-[a-zA-Z0-9-]{4,64})__(.+)$/
export const SKILL_CARRIER_RE = /^(skill-[a-zA-Z0-9-]{4,64})__(.+)$/

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export function memoryArchiveRoot(agentDir: string): string {
  return join(resolve(agentDir), 'memory-archive')
}

export function skillArchiveRoot(skillsDir: string): string {
  return join(dirname(resolve(skillsDir)), 'skills-archive')
}

export function normalizeBatchId(raw?: string): string {
  const trimmed = raw?.trim()
  if (trimmed && SAFE_BATCH_ID_RE.test(trimmed)) return trimmed
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)
  return `batch-${ts}-${randomUUID().slice(0, 8)}`
}

/**
 * Shared trusted-root + non-symlink ancestor check (B11).
 * Walks every path segment below `rootDir` down to `targetDir`, rejecting any
 * symlink or non-directory component and verifying `realpath` containment
 * inside `realpath(rootDir)`. When `opts.create` is true, missing directories
 * along the chain are created with `0700` only after all existing ancestors pass.
 */
export async function verifySafeSubdirWithinRoot(
  rootDir: string,
  targetDir: string,
  opts?: { create?: boolean },
): Promise<{ ok: true; realDir: string } | { ok: false; reason: string }> {
  const rootResolved = resolve(rootDir)
  const targetResolved = resolve(targetDir)
  if (targetResolved !== rootResolved && !targetResolved.startsWith(rootResolved + sep)) {
    return { ok: false, reason: 'outside_trusted_root' }
  }
  if (!existsSync(rootResolved)) {
    if (!opts?.create) return { ok: false, reason: 'root_missing' }
    await mkdir(rootResolved, { recursive: true, mode: 0o700 })
  }
  let realRoot: string
  try {
    const rootStat = await stat(rootResolved)
    if (!rootStat.isDirectory()) return { ok: false, reason: 'root_not_dir' }
    realRoot = await realpath(rootResolved)
  } catch {
    return { ok: false, reason: 'root_unreadable' }
  }

  const rel = relative(rootResolved, targetResolved)
  if (!rel) return { ok: true, realDir: realRoot }
  const segments = rel.split(sep).filter(Boolean)
  let cur = rootResolved
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return { ok: false, reason: 'invalid_segment' }
    cur = join(cur, seg)
    let st: Stats
    try {
      st = await lstat(cur)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { ok: false, reason: 'unreadable_dir' }
      }
      if (!opts?.create) return { ok: false, reason: 'missing_dir' }
      try {
        await mkdir(cur, { mode: 0o700 })
        st = await lstat(cur)
      } catch {
        return { ok: false, reason: 'unreadable_dir' }
      }
    }
    try {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: 'symlink_or_not_dir' }
      }
      const realCur = await realpath(cur)
      if (realCur !== realRoot && !realCur.startsWith(realRoot + sep)) {
        return { ok: false, reason: 'root_escape' }
      }
    } catch {
      return { ok: false, reason: 'unreadable_dir' }
    }
  }
  return { ok: true, realDir: await realpath(cur) }
}

export async function moveFileSafe(src: string, dst: string): Promise<void> {
  if (existsSync(dst)) {
    throw new Error(`archive destination already exists: ${basename(dst)}`)
  }
  await mkdir(dirname(dst), { recursive: true, mode: 0o700 })
  try {
    await rename(src, dst)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err
    await copyFile(src, dst)
    await chmod(dst, 0o600).catch(() => {
      /* best-effort */
    })
    await rm(src, { force: true })
  }
  await chmod(dst, 0o600).catch(() => {
    /* best-effort */
  })
}

export async function moveDirSafe(src: string, dst: string): Promise<void> {
  if (existsSync(dst)) {
    throw new Error(`archive destination already exists: ${basename(dst)}`)
  }
  await mkdir(dirname(dst), { recursive: true, mode: 0o700 })
  try {
    await rename(src, dst)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err
    await cp(src, dst, { recursive: true, verbatimSymlinks: false })
    await rm(src, { recursive: true, force: true })
  }
}

export async function dirSizeBytes(dirPath: string): Promise<number> {
  let total = 0
  const walk = async (cur: string, depth: number): Promise<void> => {
    if (depth > 8) return
    let entries: Dirent[]
    try {
      entries = await readdir(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(cur, entry.name)
      try {
        const st = await lstat(full)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) await walk(full, depth + 1)
        else if (st.isFile()) total += st.size
      } catch {
        // ignore transient errors
      }
    }
  }
  await walk(dirPath, 0)
  return total
}

/**
 * Strictly resolve an archived source path inside its dedicated archive root
 * (`memory-archive/` or `skills-archive/`), enforcing prefix match, no `..`,
 * non-symlink ancestors & leaf, expected entry type, and realpath containment.
 */
export async function resolveArchivedSourcePath(
  archiveRoot: string,
  expectedPrefix: 'memory-archive' | 'skills-archive',
  relPath: string,
  expectedKind: 'file' | 'dir',
): Promise<string | null> {
  if (!existsSync(archiveRoot)) return null
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const prefixWithSlash = `${expectedPrefix}/`
  if (!normalized.startsWith(prefixWithSlash)) return null
  const innerRel = normalized.slice(prefixWithSlash.length)
  if (!innerRel || innerRel.includes('..') || innerRel.startsWith('/')) return null

  const rootResolved = resolve(archiveRoot)
  const lexicalTarget = resolve(rootResolved, innerRel)
  if (!lexicalTarget.startsWith(rootResolved + sep)) return null

  try {
    const rootStat = await lstat(archiveRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null
    const realRoot = await realpath(archiveRoot)

    // Verify every intermediate ancestor directory inside archiveRoot is not a symlink
    const parentDir = dirname(lexicalTarget)
    const parentCheck = await verifySafeSubdirWithinRoot(archiveRoot, parentDir)
    if (!parentCheck.ok) return null

    const targetStat = await lstat(lexicalTarget)
    if (targetStat.isSymbolicLink()) return null
    if (expectedKind === 'file' && !targetStat.isFile()) return null
    if (expectedKind === 'dir' && !targetStat.isDirectory()) return null

    const realTarget = await realpath(lexicalTarget)
    if (!realTarget.startsWith(realRoot + sep)) return null

    if (expectedKind === 'dir') {
      const skillMdPath = join(realTarget, 'SKILL.md')
      const mdStat = await lstat(skillMdPath)
      if (mdStat.isSymbolicLink() || !mdStat.isFile()) return null
      const realMd = await realpath(skillMdPath)
      if (!realMd.startsWith(realTarget + sep)) return null
    }
    return realTarget
  } catch {
    return null
  }
}

export function extractSearchTerms(query: string): { normalizedQuery: string; terms: string[] } {
  const normalizedQuery = query.normalize('NFKC').toLocaleLowerCase().trim()
  if (!normalizedQuery) return { normalizedQuery: '', terms: [] }
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
  const seen = new Set<string>()
  const terms: string[] = []
  for (const part of segmenter.segment(normalizedQuery)) {
    if (!part.isWordLike) continue
    const seg = part.segment.trim()
    if (seg.length >= 2 || seg === normalizedQuery) {
      if (!seen.has(seg)) {
        seen.add(seg)
        terms.push(seg)
      }
    }
  }
  if (terms.length === 0) terms.push(normalizedQuery)
  return { normalizedQuery, terms }
}

export function scoreArchivedCandidate(
  query: string,
  terms: readonly string[],
  fields: { metaText: string; bodyText: string },
): { score: number; snippet: string } {
  const metaNorm = fields.metaText.normalize('NFKC').toLocaleLowerCase()
  const bodyNorm = fields.bodyText.normalize('NFKC').toLocaleLowerCase()
  let score = 0
  let firstBodyAt = -1

  if (query.length >= 2) {
    if (metaNorm.includes(query)) score += 60
    const idx = bodyNorm.indexOf(query)
    if (idx >= 0) {
      score += 30
      firstBodyAt = idx
    }
  }
  let matchedMetaTerms = 0
  let matchedBodyTerms = 0
  for (const term of terms) {
    if (metaNorm.includes(term)) {
      matchedMetaTerms += 1
      score += 20
    }
    const idx = bodyNorm.indexOf(term)
    if (idx >= 0) {
      matchedBodyTerms += 1
      score += 10
      if (firstBodyAt < 0 || idx < firstBodyAt) firstBodyAt = idx
    }
  }
  if (score === 0) return { score: 0, snippet: '' }
  if (terms.length >= 3 && score < 30 && matchedMetaTerms + matchedBodyTerms < 2) {
    return { score: 0, snippet: '' }
  }

  let snippet = ''
  if (fields.bodyText.trim()) {
    const start = firstBodyAt >= 0 ? Math.max(0, firstBodyAt - 60) : 0
    const rawExcerpt = fields.bodyText.slice(start, start + 200).replace(/\s+/g, ' ').trim()
    snippet = `${start > 0 ? '…' : ''}${rawExcerpt}${start + 200 < fields.bodyText.length ? '…' : ''}`
  }
  return { score, snippet }
}
