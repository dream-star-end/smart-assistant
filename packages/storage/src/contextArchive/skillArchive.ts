import { randomUUID } from 'node:crypto'
import { type Dirent, existsSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'

import { atomicWriteJson } from '@openclaude/kernel'
import { acquireFileLock, scanMemoryContent } from '../memoryShared.js'
import {
  normalizeSkillAgentScope,
  normalizeSkillPriority,
  parseFrontmatter,
  resolveDefaultAgentId,
  SKILL_AGENT_SCOPE_FILE,
  validateSkillName,
} from '../skillStore.js'
import {
  type ArchivedSearchHit,
  type ArchivedSkillEntry,
  type ArchiveUserSkillGuard,
  BATCHES_DIR,
  dirSizeBytes,
  extractSearchTerms,
  MANIFEST_FILE,
  moveDirSafe,
  normalizeBatchId,
  resolveArchivedSourcePath,
  SAFE_BATCH_ID_RE,
  SKILL_CARRIER_RE,
  type SkillArchiveManifest,
  scoreArchivedCandidate,
  skillArchiveRoot,
  verifySafeSubdirWithinRoot,
} from './shared.js'

async function readSkillManifest(archiveRoot: string): Promise<ArchivedSkillEntry[]> {
  const manifestPath = join(archiveRoot, MANIFEST_FILE)
  try {
    const raw = await readFile(manifestPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<SkillArchiveManifest>
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.entries)) return []
    return parsed.entries.filter(
      (e): e is ArchivedSkillEntry =>
        Boolean(
          e &&
            typeof e === 'object' &&
            typeof e.id === 'string' &&
            typeof e.batchId === 'string' &&
            typeof e.name === 'string' &&
            validateSkillName(e.name).ok &&
            typeof e.archivedRelPath === 'string',
        ),
    )
  } catch {
    return []
  }
}

async function writeSkillManifest(
  archiveRoot: string,
  entries: ArchivedSkillEntry[],
): Promise<void> {
  await atomicWriteJson(
    join(archiveRoot, MANIFEST_FILE),
    {
      schemaVersion: 1,
      entries,
    } satisfies SkillArchiveManifest,
    { dirMode: 0o700 },
  )
}

/**
 * Single authoritative effective agent scope resolver for shared/archived user
 * skills (B2). Strictly mirrors active `SkillStore.agentScopeForLayer(..., 'shared')`:
 *   - Reads `<skillDir>/.openclaude-agent-scope.json` (regular non-symlink file
 *     contained within `skillDir`).
 *   - Normalizes `parsed.agentIds` via `normalizeSkillAgentScope(..., [resolveDefaultAgentId()])`.
 *   - Missing, unreadable, symlinked, or invalid sidecar ALWAYS falls back to
 *     `[resolveDefaultAgentId()]` (never reads frontmatter `agents` or `'*'`).
 */
export async function resolveEffectiveSkillAgentScope(skillDirAbs: string): Promise<string[]> {
  const fallback = [resolveDefaultAgentId()]
  try {
    const dirStat = await lstat(skillDirAbs)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return fallback
    const realDir = await realpath(skillDirAbs)
    const scopePath = join(realDir, SKILL_AGENT_SCOPE_FILE)
    if (!existsSync(scopePath)) return fallback
    const st = await lstat(scopePath)
    if (st.isSymbolicLink() || !st.isFile()) return fallback
    const realScope = await realpath(scopePath)
    if (!realScope.startsWith(realDir + sep)) return fallback
    const parsed = JSON.parse(await readFile(realScope, 'utf8')) as { agentIds?: unknown }
    return normalizeSkillAgentScope(parsed?.agentIds, fallback)
  } catch {
    return fallback
  }
}

export function parseCompatLocalSkillStorageId(
  rawProfile: string | undefined,
  agentId?: string,
): string | undefined {
  const raw = rawProfile?.trim()
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as {
      canonicalAgentId?: unknown
      localSkillStorageId?: unknown
    }
    const localId =
      typeof parsed?.localSkillStorageId === 'string' ? parsed.localSkillStorageId.trim() : ''
    const canonicalId =
      typeof parsed?.canonicalAgentId === 'string' ? parsed.canonicalAgentId.trim() : ''
    if (!localId) return undefined
    if (agentId && canonicalId && canonicalId !== agentId) return undefined
    return localId
  } catch {
    return undefined
  }
}

export function checkSkillScopeVisibleToAgent(
  agentIds: readonly string[] | undefined,
  agentId?: string,
  resolvedCompatLocalSkillStorageId?: string,
): boolean {
  const cleanAgent = agentId?.trim()
  if (!cleanAgent) return true
  const scope = normalizeSkillAgentScope(agentIds, [resolveDefaultAgentId()])
  if (scope.includes(cleanAgent)) return true
  const compatId = resolvedCompatLocalSkillStorageId?.trim()
  return Boolean(compatId && scope.includes(compatId))
}

/** True iff `keptScope` is a superset of `candidateScope`. */
export function isSkillScopeSuperset(
  keptScope: readonly string[],
  candidateScope: readonly string[],
): boolean {
  const fallback = [resolveDefaultAgentId()]
  const keptSet = new Set(normalizeSkillAgentScope(keptScope, fallback))
  const candList = normalizeSkillAgentScope(candidateScope, fallback)
  return candList.every((id) => keptSet.has(id))
}

async function scanUnregisteredBatchSkills(
  archiveRoot: string,
  trackedRelPaths: ReadonlySet<string>,
): Promise<ArchivedSkillEntry[]> {
  const batchesRoot = join(archiveRoot, BATCHES_DIR)
  if (!existsSync(batchesRoot)) return []
  let batchDirs: Dirent[]
  try {
    batchDirs = await readdir(batchesRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const recovered: ArchivedSkillEntry[] = []
  for (const bDir of batchDirs) {
    if (!bDir.isDirectory() || bDir.name.startsWith('.') || !SAFE_BATCH_ID_RE.test(bDir.name)) {
      continue
    }
    const batchPath = join(batchesRoot, bDir.name)
    let skillDirs: Dirent[]
    try {
      skillDirs = await readdir(batchPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dir of skillDirs) {
      if (!dir.isDirectory() || dir.name.startsWith('.')) continue
      let id: string
      let skillName: string
      const m = SKILL_CARRIER_RE.exec(dir.name)
      if (m && validateSkillName(m[2]!).ok) {
        id = m[1]!
        skillName = m[2]!
      } else if (validateSkillName(dir.name).ok) {
        id = `orphan:${bDir.name}/${dir.name}`
        skillName = dir.name
      } else {
        continue
      }
      const relPath = `skills-archive/${BATCHES_DIR}/${bDir.name}/${dir.name}`
      if (trackedRelPaths.has(relPath)) continue
      const safeAbs = await resolveArchivedSourcePath(archiveRoot, 'skills-archive', relPath, 'dir')
      if (!safeAbs) continue
      try {
        const skillMd = join(safeAbs, 'SKILL.md')
        const st = await stat(skillMd)
        const raw = await readFile(skillMd, 'utf8')
        const { meta } = parseFrontmatter(raw)
        const bytes = await dirSizeBytes(safeAbs)
        const agentIds = await resolveEffectiveSkillAgentScope(safeAbs)
        recovered.push({
          id,
          batchId: bDir.name,
          name: skillName,
          archivedRelPath: relPath,
          archivedAt: st.mtime.toISOString(),
          reason: 'recovered_unregistered_archive',
          actor: 'recovery',
          bytes,
          ...(meta.description ? { description: meta.description } : {}),
          agentIds,
        })
      } catch {
        // ignore unreadable skill dir
      }
    }
  }
  return recovered
}

async function scanLegacyArchivedSkills(
  archiveRoot: string,
  trackedRelPaths: ReadonlySet<string>,
): Promise<ArchivedSkillEntry[]> {
  if (!existsSync(archiveRoot)) return []
  let buckets: Dirent[]
  try {
    buckets = await readdir(archiveRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const legacy: ArchivedSkillEntry[] = []
  for (const bucket of buckets) {
    if (!bucket.isDirectory() || bucket.name === BATCHES_DIR || bucket.name.startsWith('.')) {
      continue
    }
    const bucketPath = join(archiveRoot, bucket.name)
    let skillDirs: Dirent[]
    try {
      skillDirs = await readdir(bucketPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dir of skillDirs) {
      if (!dir.isDirectory() || !validateSkillName(dir.name).ok) continue
      const relPath = `skills-archive/${bucket.name}/${dir.name}`
      if (trackedRelPaths.has(relPath)) continue
      const safeAbs = await resolveArchivedSourcePath(archiveRoot, 'skills-archive', relPath, 'dir')
      if (!safeAbs) continue
      try {
        const skillMd = join(safeAbs, 'SKILL.md')
        const st = await stat(skillMd)
        const raw = await readFile(skillMd, 'utf8')
        const { meta } = parseFrontmatter(raw)
        const agentIds = await resolveEffectiveSkillAgentScope(safeAbs)
        legacy.push({
          id: `legacy:${bucket.name}/${dir.name}`,
          batchId: `legacy:${bucket.name}`,
          name: dir.name,
          archivedRelPath: relPath,
          archivedAt: st.mtime.toISOString(),
          reason: 'legacy_manual_archive',
          actor: 'manual',
          bytes: st.size,
          description: meta.description || undefined,
          agentIds,
        })
      } catch {
        // ignore unreadable legacy skill
      }
    }
  }
  return legacy
}

/**
 * Archive a user skill directory from `<skillsDir>/<name>` into
 * `<dirname(skillsDir)>/skills-archive/batches/<batchId>/<entryId>__<name>`,
 * persisting its effective `agentIds` scope and validating non-symlink boundaries.
 */
export async function archiveUserSkill(
  skillsDir: string,
  name: string,
  options: {
    reason: string
    actor?: string
    batchId?: string
    guard?: ArchiveUserSkillGuard
  },
): Promise<{
  batchId: string
  entry: ArchivedSkillEntry | null
  skippedReason?: string
}> {
  const batchId = normalizeBatchId(options.batchId)
  const actor = (options.actor ?? 'user').trim() || 'user'
  const reason = (options.reason || 'manual_archive').trim() || 'manual_archive'
  const cleanName = String(name ?? '').trim()
  if (!validateSkillName(cleanName).ok || basename(cleanName) !== cleanName) {
    return { batchId, entry: null, skippedReason: 'invalid_skill_name' }
  }

  const baseDir = dirname(resolve(skillsDir))
  const archiveRoot = skillArchiveRoot(skillsDir)

  // B11: Verify both skillsDir and skills-archive/batches/<batchId> under trusted baseDir
  const skillsDirCheck = await verifySafeSubdirWithinRoot(baseDir, skillsDir)
  if (!skillsDirCheck.ok) {
    return {
      batchId,
      entry: null,
      skippedReason:
        skillsDirCheck.reason === 'missing_dir' ? 'not_found' : 'unsafe_directory_boundary',
    }
  }
  const archRootCheck = await verifySafeSubdirWithinRoot(baseDir, archiveRoot, { create: true })
  if (!archRootCheck.ok) {
    return { batchId, entry: null, skippedReason: 'unsafe_directory_boundary' }
  }

  const release = await acquireFileLock(join(archRootCheck.realDir, '.archive.lock'))
  try {
    const batchDirCheck = await verifySafeSubdirWithinRoot(
      baseDir,
      join(archiveRoot, BATCHES_DIR, batchId),
      { create: true },
    )
    if (!batchDirCheck.ok) {
      return { batchId, entry: null, skippedReason: 'unsafe_directory_boundary' }
    }

    const realSkillsRoot = skillsDirCheck.realDir
    const srcDir = join(realSkillsRoot, cleanName)
    if (!existsSync(srcDir)) {
      return { batchId, entry: null, skippedReason: 'not_found' }
    }
    const st = await lstat(srcDir)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { batchId, entry: null, skippedReason: 'unsupported_skill_dir' }
    }
    const realSrc = await realpath(srcDir)
    if (!realSrc.startsWith(realSkillsRoot + sep)) {
      return { batchId, entry: null, skippedReason: 'path_escape' }
    }
    const skillMdPath = join(realSrc, 'SKILL.md')
    if (!existsSync(skillMdPath)) {
      return { batchId, entry: null, skippedReason: 'missing_skill_md' }
    }
    const mdStat = await lstat(skillMdPath)
    if (mdStat.isSymbolicLink() || !mdStat.isFile()) {
      return { batchId, entry: null, skippedReason: 'unsupported_skill_md' }
    }

    let description: string | undefined
    let rawSkillMd = ''
    let parsedPriority: number | undefined
    try {
      rawSkillMd = await readFile(skillMdPath, 'utf8')
      const { meta } = parseFrontmatter(rawSkillMd)
      if (meta.description) description = meta.description
      parsedPriority = normalizeSkillPriority(meta.priority)
    } catch {
      if (options.guard) {
        return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
      }
    }
    const agentIds = await resolveEffectiveSkillAgentScope(realSrc)

    // B8: Atomic in-lock guard re-validating live priority, kept sibling existence,
    // and authoritative effective agent scope superset BEFORE moving the directory.
    if (options.guard) {
      const { maxPriorityExclusive, requireKeptSkillName, checkScopeSuperset } = options.guard
      if (typeof maxPriorityExclusive === 'number') {
        const effectivePriority = parsedPriority ?? 0
        if (effectivePriority >= maxPriorityExclusive) {
          return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
        }
      }
      if (requireKeptSkillName !== undefined) {
        const keptName = String(requireKeptSkillName ?? '').trim()
        if (!keptName || keptName === cleanName || !validateSkillName(keptName).ok) {
          return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
        }
        const keptDir = join(realSkillsRoot, keptName)
        if (!existsSync(keptDir)) {
          return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
        }
        try {
          const keptStat = await lstat(keptDir)
          if (keptStat.isSymbolicLink() || !keptStat.isDirectory()) {
            return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
          }
          const realKept = await realpath(keptDir)
          if (!realKept.startsWith(realSkillsRoot + sep)) {
            return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
          }
          const keptMdPath = join(realKept, 'SKILL.md')
          const keptMdStat = await lstat(keptMdPath)
          if (keptMdStat.isSymbolicLink() || !keptMdStat.isFile()) {
            return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
          }
          const realKeptMd = await realpath(keptMdPath)
          if (!realKeptMd.startsWith(realKept + sep)) {
            return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
          }
          if (checkScopeSuperset) {
            const keptScope = await resolveEffectiveSkillAgentScope(realKept)
            if (!isSkillScopeSuperset(keptScope, agentIds)) {
              return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
            }
          }
        } catch {
          return { batchId, entry: null, skippedReason: 'guard_conflict_after_lock' }
        }
      }
    }

    const bytes = await dirSizeBytes(realSrc)
    const entryId = `skill-${randomUUID().slice(0, 12)}`
    const carrierName = `${entryId}__${cleanName}`
    const archivedRelPath = `skills-archive/${BATCHES_DIR}/${batchId}/${carrierName}`
    const dstDir = join(batchDirCheck.realDir, carrierName)

    await moveDirSafe(realSrc, dstDir)

    const entry: ArchivedSkillEntry = {
      id: entryId,
      batchId,
      name: cleanName,
      archivedRelPath,
      archivedAt: new Date().toISOString(),
      reason,
      actor,
      bytes,
      ...(description ? { description } : {}),
      agentIds,
    }
    const manifestEntries = await readSkillManifest(archiveRoot)
    manifestEntries.push(entry)
    await writeSkillManifest(archiveRoot, manifestEntries)

    return { batchId, entry }
  } finally {
    await release().catch(() => {
      /* best-effort */
    })
  }
}

/**
 * List all archived user skills (manifest-tracked + unregistered batch
 * carriers + legacy date buckets), newest first. Fail-open if absent.
 */
export async function listArchivedSkills(skillsDir: string): Promise<ArchivedSkillEntry[]> {
  const baseDir = dirname(resolve(skillsDir))
  const archiveRoot = skillArchiveRoot(skillsDir)
  const archCheck = await verifySafeSubdirWithinRoot(baseDir, archiveRoot)
  if (!archCheck.ok) return []
  const manifest = await readSkillManifest(archiveRoot)
  const existingManifest: ArchivedSkillEntry[] = []
  const trackedRel = new Set<string>()
  for (const entry of manifest) {
    const safeAbs = await resolveArchivedSourcePath(
      archiveRoot,
      'skills-archive',
      entry.archivedRelPath,
      'dir',
    )
    if (!safeAbs) continue
    let agentIds = entry.agentIds
    if (!agentIds) {
      agentIds = await resolveEffectiveSkillAgentScope(safeAbs)
    }
    existingManifest.push({ ...entry, agentIds })
    trackedRel.add(entry.archivedRelPath)
  }
  const unregistered = await scanUnregisteredBatchSkills(archiveRoot, trackedRel)
  for (const u of unregistered) trackedRel.add(u.archivedRelPath)
  const legacy = await scanLegacyArchivedSkills(archiveRoot, trackedRel)
  return [...existingManifest, ...unregistered, ...legacy].sort(
    (a, b) => b.archivedAt.localeCompare(a.archivedAt) || a.name.localeCompare(b.name),
  )
}

/**
 * Restore archived user skills by `id`, `name`, or `batchId`.
 * Idempotent and never clobbers an existing live skill directory.
 */
export async function restoreArchivedSkills(
  skillsDir: string,
  filter: { id?: string; name?: string; batchId?: string },
): Promise<{
  restored: ArchivedSkillEntry[]
  skipped: Array<{ id: string; name: string; reason: string }>
}> {
  const targetId = filter.id?.trim() || undefined
  const targetName = filter.name?.trim() || undefined
  const targetBatchId = filter.batchId?.trim() || undefined
  if (!targetId && !targetName && !targetBatchId) {
    return { restored: [], skipped: [] }
  }

  const baseDir = dirname(resolve(skillsDir))
  const archiveRoot = skillArchiveRoot(skillsDir)
  const archCheck = await verifySafeSubdirWithinRoot(baseDir, archiveRoot)
  if (!archCheck.ok) {
    return { restored: [], skipped: [] }
  }
  const skillsDirCheck = await verifySafeSubdirWithinRoot(baseDir, skillsDir, { create: true })
  if (!skillsDirCheck.ok) {
    return {
      restored: [],
      skipped: [
        {
          id: targetId ?? targetBatchId ?? targetName ?? 'unknown',
          name: targetName ?? '',
          reason: 'unsafe_directory_boundary',
        },
      ],
    }
  }
  const realSkillsDir = skillsDirCheck.realDir

  const release = await acquireFileLock(join(archCheck.realDir, '.archive.lock'))
  try {
    const manifestEntries = await readSkillManifest(archiveRoot)
    const trackedRel = new Set(manifestEntries.map((e) => e.archivedRelPath))
    const unregisteredEntries = await scanUnregisteredBatchSkills(archiveRoot, trackedRel)
    for (const u of unregisteredEntries) trackedRel.add(u.archivedRelPath)
    const legacyEntries = await scanLegacyArchivedSkills(archiveRoot, trackedRel)
    const allCandidates = [...manifestEntries, ...unregisteredEntries, ...legacyEntries].sort(
      (a, b) => b.archivedAt.localeCompare(a.archivedAt),
    )

    let matches = allCandidates.filter((entry) => {
      if (targetId && entry.id !== targetId) return false
      if (targetName && entry.name !== targetName) return false
      if (targetBatchId && entry.batchId !== targetBatchId) return false
      return true
    })
    // When restoring by name alone and multiple historical snapshots exist, restore only the newest.
    if (targetName && !targetId && !targetBatchId && matches.length > 1) {
      matches = [matches[0]!]
    }
    if (matches.length === 0) {
      return { restored: [], skipped: [] }
    }

    const restored: ArchivedSkillEntry[] = []
    const skipped: Array<{ id: string; name: string; reason: string }> = []
    const removedIds = new Set<string>()

    for (const entry of matches) {
      if (!validateSkillName(entry.name).ok || basename(entry.name) !== entry.name) {
        skipped.push({ id: entry.id, name: entry.name, reason: 'invalid_skill_name' })
        continue
      }
      const archivedAbs = await resolveArchivedSourcePath(
        archiveRoot,
        'skills-archive',
        entry.archivedRelPath,
        'dir',
      )
      if (!archivedAbs) {
        skipped.push({ id: entry.id, name: entry.name, reason: 'archive_missing_or_invalid' })
        continue
      }
      const liveDst = join(realSkillsDir, entry.name)
      if (existsSync(liveDst)) {
        skipped.push({ id: entry.id, name: entry.name, reason: 'target_exists' })
        continue
      }
      await moveDirSafe(archivedAbs, liveDst)
      restored.push(entry)
      removedIds.add(entry.id)
    }

    if (removedIds.size > 0) {
      const remaining = manifestEntries.filter((e) => !removedIds.has(e.id))
      if (remaining.length !== manifestEntries.length) {
        await writeSkillManifest(archiveRoot, remaining)
      }
    }

    return { restored, skipped }
  } finally {
    await release().catch(() => {
      /* best-effort */
    })
  }
}

export async function searchArchivedSkillsWithCompat(
  skillsDir: string,
  query: string,
  limit = 3,
  opts?: { agentId?: string; resolvedCompatLocalSkillStorageId?: string },
): Promise<ArchivedSearchHit[]> {
  const { normalizedQuery, terms } = extractSearchTerms(query)
  if (!normalizedQuery) return []
  const maxHits = Math.max(1, Math.min(20, Math.floor(limit)))
  const archiveRoot = skillArchiveRoot(skillsDir)
  const entries = await listArchivedSkills(skillsDir).catch(() => [])
  const hits: ArchivedSearchHit[] = []

  for (const entry of entries) {
    const safeAbs = await resolveArchivedSourcePath(
      archiveRoot,
      'skills-archive',
      entry.archivedRelPath,
      'dir',
    )
    if (!safeAbs) continue
    let raw: string
    try {
      raw = await readFile(join(safeAbs, 'SKILL.md'), 'utf8')
    } catch {
      // B10: Unverifiable content must NEVER degrade to metadata-only return
      continue
    }

    // B2: Enforce active SkillStore agent visibility scope (including compat identity)
    const effectiveScope = await resolveEffectiveSkillAgentScope(safeAbs)
    if (
      !checkSkillScopeVisibleToAgent(
        effectiveScope,
        opts?.agentId,
        opts?.resolvedCompatLocalSkillStorageId,
      )
    ) {
      continue
    }

    const { meta, body } = parseFrontmatter(raw)
    const description = entry.description || meta.description || ''
    const displayMeta = [entry.name, description, entry.reason].join('\n')
    if (!scanMemoryContent(raw).ok || !scanMemoryContent(displayMeta).ok) continue

    const metaText = [entry.name, description, entry.reason].join(' ')
    const scored = scoreArchivedCandidate(normalizedQuery, terms, { metaText, bodyText: body })
    if (scored.score <= 0) continue

    hits.push({
      id: entry.id,
      batchId: entry.batchId,
      kind: 'skill',
      target: entry.name,
      title: entry.name,
      description,
      reason: entry.reason,
      archivedAt: entry.archivedAt,
      score: scored.score,
      snippet: scored.snippet || description,
    })
  }

  return hits
    .sort((a, b) => b.score - a.score || b.archivedAt.localeCompare(a.archivedAt))
    .slice(0, maxHits)
}
