import { randomUUID } from 'node:crypto'
import { type Dirent, existsSync, type Stats } from 'node:fs'
import { lstat, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'

import { atomicWriteJson } from '@openclaude/kernel'
import { createMemoryDirForAgentDir, MemoryBoundaryError } from '../memoryDir.js'
import { MEMORY_FILE_RE, parseMemoryFrontmatter } from '../memoryFrontmatter.js'
import { scanMemoryContent } from '../memoryShared.js'
import {
  type ArchivedMemoryEntry,
  type ArchivedSearchHit,
  BATCHES_DIR,
  extractSearchTerms,
  MANIFEST_FILE,
  MEM_CARRIER_RE,
  type MemoryArchiveManifest,
  type MergedBatchArtifact,
  memoryArchiveRoot,
  moveFileSafe,
  normalizeBatchId,
  resolveArchivedSourcePath,
  SAFE_BATCH_ID_RE,
  scoreArchivedCandidate,
  sha256Hex,
  verifySafeSubdirWithinRoot,
} from './shared.js'

export async function readMemoryManifestData(archiveRoot: string): Promise<{
  entries: ArchivedMemoryEntry[]
  mergedArtifacts: MergedBatchArtifact[]
}> {
  const manifestPath = join(archiveRoot, MANIFEST_FILE)
  try {
    const raw = await readFile(manifestPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<MemoryArchiveManifest>
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.entries)) {
      return { entries: [], mergedArtifacts: [] }
    }
    const entries = parsed.entries.filter(
      (e): e is ArchivedMemoryEntry =>
        Boolean(
          e &&
            typeof e === 'object' &&
            typeof e.id === 'string' &&
            typeof e.batchId === 'string' &&
            typeof e.file === 'string' &&
            MEMORY_FILE_RE.test(e.file) &&
            typeof e.archivedRelPath === 'string',
        ),
    )
    const mergedArtifacts = Array.isArray(parsed.mergedArtifacts)
      ? parsed.mergedArtifacts.filter(
          (a): a is MergedBatchArtifact =>
            Boolean(
              a &&
                typeof a === 'object' &&
                typeof a.batchId === 'string' &&
                typeof a.targetFile === 'string' &&
                MEMORY_FILE_RE.test(a.targetFile) &&
                typeof a.targetSha256 === 'string' &&
                /^[0-9a-f]{64}$/i.test(a.targetSha256) &&
                Array.isArray(a.sourceFiles),
            ),
        )
      : []
    return { entries, mergedArtifacts }
  } catch {
    return { entries: [], mergedArtifacts: [] }
  }
}

export async function writeMemoryManifestData(
  archiveRoot: string,
  entries: ArchivedMemoryEntry[],
  mergedArtifacts: MergedBatchArtifact[],
): Promise<void> {
  await atomicWriteJson(
    join(archiveRoot, MANIFEST_FILE),
    {
      schemaVersion: 1,
      entries,
      ...(mergedArtifacts.length > 0 ? { mergedArtifacts } : {}),
    } satisfies MemoryArchiveManifest,
    { dirMode: 0o700 },
  )
}

/**
 * Scan `memory-archive/batches/<batchId>/*` for carriers that landed on disk
 * (e.g. process crashed between file move and manifest commit) so they remain
 * discoverable and restorable through public list/restore APIs.
 */
async function scanUnregisteredBatchMemories(
  archiveRoot: string,
  trackedRelPaths: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<ArchivedMemoryEntry[]> {
  const batchesRoot = join(archiveRoot, BATCHES_DIR)
  if (!existsSync(batchesRoot)) return []
  let batchDirs: Dirent[]
  try {
    batchDirs = await readdir(batchesRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const recovered: ArchivedMemoryEntry[] = []
  for (const bDir of batchDirs) {
    signal?.throwIfAborted()
    if (!bDir.isDirectory() || bDir.name.startsWith('.') || !SAFE_BATCH_ID_RE.test(bDir.name)) {
      continue
    }
    const batchPath = join(batchesRoot, bDir.name)
    let files: Dirent[]
    try {
      files = await readdir(batchPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const f of files) {
      signal?.throwIfAborted()
      if (!f.isFile() || f.name.startsWith('.')) continue
      let id: string
      let originalFile: string
      const m = MEM_CARRIER_RE.exec(f.name)
      if (m && MEMORY_FILE_RE.test(m[2]!)) {
        id = m[1]!
        originalFile = m[2]!
      } else if (MEMORY_FILE_RE.test(f.name)) {
        id = `orphan:${bDir.name}/${f.name}`
        originalFile = f.name
      } else {
        continue
      }
      const relPath = `memory-archive/${BATCHES_DIR}/${bDir.name}/${f.name}`
      if (trackedRelPaths.has(relPath)) continue
      const safeAbs = await resolveArchivedSourcePath(archiveRoot, 'memory-archive', relPath, 'file')
      if (!safeAbs) continue
      try {
        const st = await stat(safeAbs)
        const raw = await readFile(safeAbs, 'utf8')
        const { fm } = parseMemoryFrontmatter(raw)
        recovered.push({
          id,
          batchId: bDir.name,
          slug: originalFile.replace(/\.md$/i, ''),
          file: originalFile,
          originalRelPath: `memory/${originalFile}`,
          archivedRelPath: relPath,
          archivedAt: st.mtime.toISOString(),
          reason: 'recovered_unregistered_archive',
          actor: 'recovery',
          bytes: st.size,
          ...(fm.name ? { title: fm.name } : {}),
          ...(fm.type ? { type: fm.type } : {}),
        })
      } catch {
        // ignore unreadable file
      }
    }
  }
  return recovered
}

/**
 * Scan legacy loose `memory-archive/*.md` files (e.g. from earlier manual slimming)
 * that are not tracked in `archive-manifest.json`.
 */
async function scanLegacyArchivedMemories(
  archiveRoot: string,
  trackedRelPaths: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<ArchivedMemoryEntry[]> {
  if (!existsSync(archiveRoot)) return []
  let entries: Dirent[]
  try {
    entries = await readdir(archiveRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const legacy: ArchivedMemoryEntry[] = []
  for (const entry of entries) {
    signal?.throwIfAborted()
    if (!entry.isFile() || !MEMORY_FILE_RE.test(entry.name)) continue
    const relPath = `memory-archive/${entry.name}`
    if (trackedRelPaths.has(relPath)) continue
    const safeAbs = await resolveArchivedSourcePath(archiveRoot, 'memory-archive', relPath, 'file')
    if (!safeAbs) continue
    try {
      const st = await stat(safeAbs)
      const raw = await readFile(safeAbs, 'utf8')
      const { fm } = parseMemoryFrontmatter(raw)
      legacy.push({
        id: `legacy:${entry.name}`,
        batchId: 'legacy-manual',
        slug: entry.name.replace(/\.md$/i, ''),
        file: entry.name,
        originalRelPath: `memory/${entry.name}`,
        archivedRelPath: relPath,
        archivedAt: st.mtime.toISOString(),
        reason: 'legacy_manual_archive',
        actor: 'manual',
        bytes: st.size,
        title: fm.name || undefined,
        type: fm.type || undefined,
      })
    } catch {
      // ignore unreadable file
    }
  }
  return legacy
}

/**
 * Internal locked archival primitive shared by `archiveMemoryFiles` and
 * `applySemanticMemoryMerge`. Caller MUST already hold `withExclusiveMemoryLock`
 * and have validated `realMemDir` and `realBatchDir` via `verifySafeSubdirWithinRoot`.
 */
export async function archiveMemoryFilesLocked(
  realMemDir: string,
  realBatchDir: string,
  manifestEntries: ArchivedMemoryEntry[],
  files: readonly string[],
  options: { reason: string; actor: string; batchId: string },
): Promise<{
  archived: ArchivedMemoryEntry[]
  skipped: Array<{ file: string; reason: string }>
  bytesSaved: number
}> {
  const archived: ArchivedMemoryEntry[] = []
  const skipped: Array<{ file: string; reason: string }> = []
  let bytesSaved = 0
  const nowIso = new Date().toISOString()

  for (const file of files) {
    if (!MEMORY_FILE_RE.test(file) || basename(file) !== file) {
      skipped.push({ file, reason: 'invalid_filename' })
      continue
    }
    const srcPath = join(realMemDir, file)
    if (!existsSync(srcPath)) {
      skipped.push({ file, reason: 'not_found' })
      continue
    }
    let st: Stats
    try {
      st = await lstat(srcPath)
    } catch {
      skipped.push({ file, reason: 'not_found' })
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      skipped.push({ file, reason: 'unsupported_file_type' })
      continue
    }
    const realSrc = await realpath(srcPath)
    if (!realSrc.startsWith(realMemDir + sep)) {
      skipped.push({ file, reason: 'path_escape' })
      continue
    }

    const rawBuf = await readFile(realSrc)
    const raw = rawBuf.toString('utf8')
    const bytes = rawBuf.byteLength
    const sourceSha256 = sha256Hex(rawBuf)
    const { fm } = parseMemoryFrontmatter(raw)
    const entryId = `mem-${randomUUID().slice(0, 12)}`
    const carrierName = `${entryId}__${file}`
    const archivedRelPath = `memory-archive/${BATCHES_DIR}/${options.batchId}/${carrierName}`
    const dstPath = join(realBatchDir, carrierName)

    await moveFileSafe(realSrc, dstPath)

    const entry: ArchivedMemoryEntry = {
      id: entryId,
      batchId: options.batchId,
      slug: file.replace(/\.md$/i, ''),
      file,
      originalRelPath: `memory/${file}`,
      archivedRelPath,
      archivedAt: nowIso,
      reason: options.reason,
      actor: options.actor,
      bytes,
      sourceSha256,
      ...(fm.name ? { title: fm.name } : {}),
      ...(fm.type ? { type: fm.type } : {}),
    }
    manifestEntries.push(entry)
    archived.push(entry)
    bytesSaved += bytes
  }

  return { archived, skipped, bytesSaved }
}

/**
 * Archive one or more Core memory files from `<agentDir>/memory/` into
 * `<agentDir>/memory-archive/batches/<batchId>/<entryId>__<file>` under
 * `MemoryDir` exclusive lock, updating `archive-manifest.json` and reconciling
 * `MEMORY.md`.
 */
export async function archiveMemoryFiles(
  agentDir: string,
  files: readonly string[],
  options: { reason: string; actor?: string; batchId?: string },
): Promise<{
  batchId: string
  archived: ArchivedMemoryEntry[]
  skipped: Array<{ file: string; reason: string }>
  bytesSaved: number
}> {
  const batchId = normalizeBatchId(options.batchId)
  const actor = (options.actor ?? 'user').trim() || 'user'
  const reason = (options.reason || 'manual_archive').trim() || 'manual_archive'
  const uniqueFiles = [...new Set(files.map((f) => String(f ?? '').trim()).filter(Boolean))]
  if (uniqueFiles.length === 0) {
    return { batchId, archived: [], skipped: [], bytesSaved: 0 }
  }

  const memdir = createMemoryDirForAgentDir(agentDir)
  const archiveRoot = memoryArchiveRoot(agentDir)

  try {
    return await memdir.withExclusiveMemoryLock(
      async ({ dirPath, reconcileIndex }) => {
        // B11: Fail-closed directory boundary validation BEFORE first move
        const memDirCheck = await verifySafeSubdirWithinRoot(agentDir, dirPath)
        if (!memDirCheck.ok) {
          return {
            batchId,
            archived: [],
            skipped: uniqueFiles.map((file) => ({
              file,
              reason:
                memDirCheck.reason === 'missing_dir' ? 'not_found' : 'unsafe_directory_boundary',
            })),
            bytesSaved: 0,
          }
        }
        const batchDirCheck = await verifySafeSubdirWithinRoot(
          agentDir,
          join(archiveRoot, BATCHES_DIR, batchId),
          { create: true },
        )
        if (!batchDirCheck.ok) {
          return {
            batchId,
            archived: [],
            skipped: uniqueFiles.map((file) => ({ file, reason: 'unsafe_directory_boundary' })),
            bytesSaved: 0,
          }
        }

        const manifestData = await readMemoryManifestData(archiveRoot)
        const { archived, skipped, bytesSaved } = await archiveMemoryFilesLocked(
          memDirCheck.realDir,
          batchDirCheck.realDir,
          manifestData.entries,
          uniqueFiles,
          { reason, actor, batchId },
        )

        if (archived.length > 0) {
          await writeMemoryManifestData(
            archiveRoot,
            manifestData.entries,
            manifestData.mergedArtifacts,
          )
          await reconcileIndex()
        }

        return { batchId, archived, skipped, bytesSaved }
      },
      { checkDirs: [archiveRoot] },
    )
  } catch (err) {
    if (err instanceof MemoryBoundaryError) {
      return {
        batchId,
        archived: [],
        skipped: uniqueFiles.map((file) => ({ file, reason: 'unsafe_directory_boundary' })),
        bytesSaved: 0,
      }
    }
    throw err
  }
}

// Optional competitive probes share a short foreground deadline. Bound
// concurrent filesystem work and retain manifest order (including score
// ties). Ordinary listing, restoration and fallback stay serial.
async function verifiedArchiveRows<T>(
  entries: readonly ArchivedMemoryEntry[],
  signal: AbortSignal | undefined,
  read: (entry: ArchivedMemoryEntry) => Promise<T | undefined>,
): Promise<T[]> {
  const rows: T[] = []
  const width = signal ? 4 : 1
  for (let i = 0; i < entries.length; i += width) {
    signal?.throwIfAborted()
    const batch = await Promise.all(entries.slice(i, i + width).map(read))
    for (const row of batch) if (row !== undefined) rows.push(row)
  }
  signal?.throwIfAborted()
  return rows
}

/**
 * List all archived Core memories (manifest-tracked + unregistered batch
 * carriers + legacy loose `.md` files), newest first. Fail-open if absent.
 */
export async function listArchivedMemories(agentDir: string, signal?: AbortSignal): Promise<ArchivedMemoryEntry[]> {
  signal?.throwIfAborted()
  const archiveRoot = memoryArchiveRoot(agentDir)
  const archCheck = await verifySafeSubdirWithinRoot(agentDir, archiveRoot)
  if (!archCheck.ok) return []
  const { entries: manifest } = await readMemoryManifestData(archiveRoot)
  const existingManifest = await verifiedArchiveRows(manifest, signal, async entry => {
    const safeAbs = await resolveArchivedSourcePath(
      archiveRoot,
      'memory-archive',
      entry.archivedRelPath,
      'file',
    )
    return safeAbs ? entry : undefined
  })
  const trackedRel = new Set(existingManifest.map(entry => entry.archivedRelPath))
  const unregistered = await scanUnregisteredBatchMemories(archiveRoot, trackedRel, signal)
  for (const u of unregistered) trackedRel.add(u.archivedRelPath)
  const legacy = await scanLegacyArchivedMemories(archiveRoot, trackedRel, signal)
  return [...existingManifest, ...unregistered, ...legacy].sort(
    (a, b) => b.archivedAt.localeCompare(a.archivedAt) || a.file.localeCompare(b.file),
  )
}

function planPreservedEditedFileName(originalFile: string, realMemDir: string): string {
  const stem = originalFile.replace(/\.md$/i, '').slice(0, 42)
  const shortTs = Date.now().toString(36).slice(-6)
  let candidate = `${stem}-edited-${shortTs}.md`
  if (existsSync(join(realMemDir, candidate)) || !MEMORY_FILE_RE.test(candidate)) {
    const rand = randomUUID().replace(/-/g, '').slice(0, 6)
    candidate = `${stem.slice(0, 36)}-edited-${rand}.md`
  }
  return candidate
}

/**
 * Restore archived Core memories by single `id` or whole `batchId` under
 * `MemoryDir` exclusive lock, updating `archive-manifest.json` and reconciling
 * `MEMORY.md`.
 *
 * B1 guarantee: For whole-batch undo of a semantic merge, verifies archived
 * sources FIRST, then compares the live synthetic merged file's sha256 against
 * the recorded `mergedArtifacts` sha256. Unedited exact artifacts are removed;
 * manually edited artifacts are NEVER deleted (kept in place or atomically
 * renamed to `<slug>-edited-<ts>.md` on name collision, and listed in
 * `preservedEditedFiles`).
 */
export async function restoreArchivedMemories(
  agentDir: string,
  filter: { id?: string; batchId?: string },
): Promise<{
  restored: ArchivedMemoryEntry[]
  skipped: Array<{ id: string; file: string; reason: string }>
  preservedEditedFiles: string[]
}> {
  const targetId = filter.id?.trim() || undefined
  const targetBatchId = filter.batchId?.trim() || undefined
  if (!targetId && !targetBatchId) {
    return { restored: [], skipped: [], preservedEditedFiles: [] }
  }

  const memdir = createMemoryDirForAgentDir(agentDir)
  const archiveRoot = memoryArchiveRoot(agentDir)

  try {
    return await memdir.withExclusiveMemoryLock(
      async ({ dirPath, reconcileIndex }) => {
        // B11: Verify both archiveRoot and live memory/ stay inside trusted agentDir without symlinks
        const archCheck = await verifySafeSubdirWithinRoot(agentDir, archiveRoot)
        if (!archCheck.ok) {
          return { restored: [], skipped: [], preservedEditedFiles: [] }
        }
        const memDirCheck = await verifySafeSubdirWithinRoot(agentDir, dirPath, { create: true })
        if (!memDirCheck.ok) {
          return {
            restored: [],
            skipped: [
              {
                id: targetId ?? targetBatchId ?? 'unknown',
                file: '',
                reason: 'unsafe_directory_boundary',
              },
            ],
            preservedEditedFiles: [],
          }
        }
        const realMemDir = memDirCheck.realDir

        const manifestData = await readMemoryManifestData(archiveRoot)
        const manifestEntries = manifestData.entries
        let mergedArtifacts = [...manifestData.mergedArtifacts]

        const trackedRel = new Set(manifestEntries.map((e) => e.archivedRelPath))
        const unregisteredEntries = await scanUnregisteredBatchMemories(archiveRoot, trackedRel)
        for (const u of unregisteredEntries) trackedRel.add(u.archivedRelPath)
        const legacyEntries = await scanLegacyArchivedMemories(archiveRoot, trackedRel)

        const allCandidates = [...manifestEntries, ...unregisteredEntries, ...legacyEntries]
        const matches = allCandidates.filter((entry) => {
          if (targetId && entry.id !== targetId) return false
          if (targetBatchId && entry.batchId !== targetBatchId) return false
          return true
        })

        if (matches.length === 0) {
          return { restored: [], skipped: [], preservedEditedFiles: [] }
        }
        // A batch restore must not bypass an explicit pause, even if the
        // live name is free. Reject before touching synthetic merge targets.
        const paused = await memdir.pausedFileNames()
        if (matches.some(entry => paused.has(entry.file))) {
          return { restored: [], preservedEditedFiles: [], skipped: matches.map(({ id, file }) =>
            ({ id, file, reason: paused.has(file) ? 'paused' : 'batch_conflict' })) }
        }

        // B1 step 1: Verify EVERY matched archived source exists AND passes full content/byte integrity
        // BEFORE touching or removing any live/synthetic file.
        const verifiedMatches: Array<{ entry: ArchivedMemoryEntry; archivedAbs: string }> = []
        const skipped: Array<{ id: string; file: string; reason: string }> = []
        for (const entry of matches) {
          if (!MEMORY_FILE_RE.test(entry.file) || basename(entry.file) !== entry.file) {
            skipped.push({ id: entry.id, file: entry.file, reason: 'invalid_filename' })
            continue
          }
          const archivedAbs = await resolveArchivedSourcePath(
            archiveRoot,
            'memory-archive',
            entry.archivedRelPath,
            'file',
          )
          if (!archivedAbs) {
            skipped.push({ id: entry.id, file: entry.file, reason: 'archive_missing_or_invalid' })
            continue
          }
          let rawBuf: Buffer
          try {
            rawBuf = await readFile(archivedAbs)
          } catch {
            skipped.push({ id: entry.id, file: entry.file, reason: 'archive_corrupted' })
            continue
          }
          const expectedSha =
            typeof entry.sourceSha256 === 'string' && /^[0-9a-f]{64}$/i.test(entry.sourceSha256)
              ? entry.sourceSha256.toLowerCase()
              : null
          if (expectedSha) {
            const actualSha = sha256Hex(rawBuf)
            const expectedBytes =
              typeof entry.bytes === 'number' && entry.bytes >= 0 ? entry.bytes : null
            if (
              actualSha !== expectedSha ||
              (expectedBytes !== null && rawBuf.byteLength !== expectedBytes)
            ) {
              skipped.push({ id: entry.id, file: entry.file, reason: 'archive_corrupted' })
              continue
            }
          } else {
            const expectedBytes =
              typeof entry.bytes === 'number' && entry.bytes > 0 ? entry.bytes : null
            if (
              rawBuf.byteLength === 0 ||
              (expectedBytes !== null && rawBuf.byteLength !== expectedBytes)
            ) {
              skipped.push({ id: entry.id, file: entry.file, reason: 'archive_corrupted' })
              continue
            }
          }
          verifiedMatches.push({ entry, archivedAbs })
        }

        if (verifiedMatches.length === 0) {
          return { restored: [], skipped, preservedEditedFiles: [] }
        }

        const restored: ArchivedMemoryEntry[] = []
        const removedIds = new Set<string>()
        const preservedEditedFiles: string[] = []
        let liveMutated = false

        // Detect synthetic merged artifacts belonging to targetBatchId (for whole-batch undo)
        const batchArtifacts =
          targetBatchId && !targetId
            ? mergedArtifacts.filter((a) => a.batchId === targetBatchId)
            : []
        const syntheticFiles = new Set<string>(batchArtifacts.map((a) => a.targetFile))
        if (targetBatchId && !targetId) {
          try {
            const liveEntries = await readdir(realMemDir, { withFileTypes: true })
            for (const liveEntry of liveEntries) {
              if (!liveEntry.isFile() || !MEMORY_FILE_RE.test(liveEntry.name)) continue
              const full = join(realMemDir, liveEntry.name)
              try {
                const st = await lstat(full)
                if (st.isSymbolicLink() || !st.isFile()) continue
                const realFull = await realpath(full)
                if (!realFull.startsWith(realMemDir + sep)) continue
                const raw = await readFile(realFull, 'utf8')
                const { fm } = parseMemoryFrontmatter(raw)
                if (fm.source === 'auto-merge' && fm.merge_batch === targetBatchId) {
                  syntheticFiles.add(liveEntry.name)
                }
              } catch {
                // ignore unreadable live file
              }
            }
          } catch {
            // ignore
          }
        }

        // B1 step 2: If this whole-batch undo targets a semantic merge batch and ANY archived source
        // failed integrity verification, NEVER delete the synthetic merged file and abort batch restore
        // so the intact merged artifact remains live without partial duplication.
        if (targetBatchId && !targetId && syntheticFiles.size > 0 && skipped.length > 0) {
          for (const { entry } of verifiedMatches) {
            skipped.push({ id: entry.id, file: entry.file, reason: 'batch_archive_corrupted' })
          }
          return { restored: [], skipped, preservedEditedFiles: [] }
        }

        // B1 step 3: Whole-batch undo of semantic merge only when ALL batch sources verified intact
        if (targetBatchId && !targetId && skipped.length === 0 && syntheticFiles.size > 0) {
          const expectedShaByFile = new Map<string, string>(
            batchArtifacts.map((a) => [a.targetFile, a.targetSha256.toLowerCase()]),
          )
          const restoringFileNames = new Set(verifiedMatches.map((m) => m.entry.file))
          for (const targetFile of syntheticFiles) {
            const liveFull = join(realMemDir, targetFile)
            if (!existsSync(liveFull)) continue
            try {
              const st = await lstat(liveFull)
              if (st.isSymbolicLink() || !st.isFile()) continue
              const realFull = await realpath(liveFull)
              if (!realFull.startsWith(realMemDir + sep)) continue
              const liveRaw = await readFile(realFull, 'utf8')
              const liveSha = sha256Hex(liveRaw)
              const expectedSha = expectedShaByFile.get(targetFile)

              if (expectedSha && liveSha === expectedSha) {
                // Exact unedited auto-merged artifact -> safe to remove
                await rm(realFull, { force: true })
                liveMutated = true
              } else {
                // Edited by user (or no recorded hash proof) -> NEVER delete!
                if (restoringFileNames.has(targetFile)) {
                  const preservedName = planPreservedEditedFileName(targetFile, realMemDir)
                  await moveFileSafe(realFull, join(realMemDir, preservedName))
                  preservedEditedFiles.push(preservedName)
                  liveMutated = true
                } else {
                  preservedEditedFiles.push(targetFile)
                }
              }
            } catch {
              // fail-closed: preserve file on any read error
              preservedEditedFiles.push(targetFile)
            }
          }

          mergedArtifacts = mergedArtifacts.filter((a) => a.batchId !== targetBatchId)
        }

        // B1 step 4: Restore verified archived sources into realMemDir
        for (const { entry, archivedAbs } of verifiedMatches) {
          const liveDst = join(realMemDir, entry.file)
          if (existsSync(liveDst)) {
            skipped.push({ id: entry.id, file: entry.file, reason: 'target_exists' })
            continue
          }
          await moveFileSafe(archivedAbs, liveDst)
          restored.push(entry)
          removedIds.add(entry.id)
          liveMutated = true
        }

        const remainingEntries = manifestEntries.filter((e) => !removedIds.has(e.id))
        if (
          remainingEntries.length !== manifestEntries.length ||
          mergedArtifacts.length !== manifestData.mergedArtifacts.length
        ) {
          await writeMemoryManifestData(archiveRoot, remainingEntries, mergedArtifacts)
        }
        if (liveMutated) {
          await reconcileIndex()
        }

        return { restored, skipped, preservedEditedFiles }
      },
      { checkDirs: [archiveRoot] },
    )
  } catch (err) {
    if (err instanceof MemoryBoundaryError) {
      return {
        restored: [],
        skipped: [
          {
            id: targetId ?? targetBatchId ?? 'unknown',
            file: '',
            reason: 'unsafe_directory_boundary',
          },
        ],
        preservedEditedFiles: [],
      }
    }
    throw err
  }
}

/**
 * Fallback lexical search over archived Core memories (manifest + unregistered
 * orphan batch carriers + legacy loose files).
 * B10: Reads & scans the COMPLETE file body + displayed metadata with
 * `scanMemoryContent` (no 4096-byte truncation); unreadable or unsafe entries
 * are skipped completely (never degraded to metadata-only).
 */
export async function searchArchivedMemories(
  agentDir: string,
  query: string,
  limit = 3,
  options?: {
    signal?: AbortSignal
    /** Normalized, case-folded terms. Require evidence from the same safe
     * document before top-k, not just from its filename or archive reason. */
    requiredTerms?: readonly string[]
    requireNamedTerm?: boolean
  },
): Promise<ArchivedSearchHit[]> {
  const { normalizedQuery, terms } = extractSearchTerms(query)
  if (!normalizedQuery) return []
  const maxHits = Math.max(1, Math.min(20, Math.floor(limit)))
  const archiveRoot = memoryArchiveRoot(agentDir)
  const entries = await listArchivedMemories(agentDir, options?.signal).catch(() => [])
  const hits = await verifiedArchiveRows<ArchivedSearchHit>(entries, options?.signal, async entry => {
    const safeAbs = await resolveArchivedSourcePath(
      archiveRoot,
      'memory-archive',
      entry.archivedRelPath,
      'file',
    )
    if (!safeAbs) return
    let raw: string
    try {
      raw = await readFile(safeAbs, { encoding: 'utf8', signal: options?.signal })
    } catch {
      // B10: Unverifiable content must NEVER degrade to metadata-only return
      return
    }
    const { fm, body } = parseMemoryFrontmatter(raw)
    const description = fm.description || ''
    const title = entry.title || fm.name || entry.slug
    const displayMeta = [title, entry.slug, entry.file, description, entry.reason].join('\n')
    if (!scanMemoryContent(raw).ok || !scanMemoryContent(displayMeta).ok) return

    const metaText = [entry.slug, entry.file, title, description, entry.reason].join(' ')
    const scored = scoreArchivedCandidate(normalizedQuery, terms, { metaText, bodyText: body })
    if (scored.score <= 0) return
    if (options?.requiredTerms?.length) {
      // Do not trust a stale manifest title. Use the scanned file itself,
      // including evidence beyond the bounded snippet. Do not split compound IDs.
      const source = [fm.name, description, body].join('\n').normalize('NFKC')
      const text = source.toLowerCase()
      const tokens = source.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/gi) ?? []
      const words = new Set(tokens.map(word => word.toLowerCase()))
      if (!options.requiredTerms.every(t => /\p{Script=Han}/u.test(t) ? text.includes(t) : words.has(t))) return
      if (options.requireNamedTerm && !tokens.some(
        word => /[a-z][A-Z]/.test(word) && options.requiredTerms!.includes(word.toLowerCase()),
      )) return
    }

    return {
      id: entry.id,
      batchId: entry.batchId,
      kind: 'memory',
      target: entry.file,
      title,
      description,
      reason: entry.reason,
      archivedAt: entry.archivedAt,
      score: scored.score,
      snippet: scored.snippet || description,
    }
  })

  return hits
    .sort((a, b) => b.score - a.score || b.archivedAt.localeCompare(a.archivedAt))
    .slice(0, maxHits)
}
