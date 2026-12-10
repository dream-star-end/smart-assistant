import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'

import { isForbiddenAutoMemoryTarget } from '../autoMemoryWrite.js'
import { createMemoryDirForAgentDir, MemoryBoundaryError } from '../memoryDir.js'
import { MEMORY_FILE_RE, parseMemoryFrontmatter } from '../memoryFrontmatter.js'
import { scanMemoryContent } from '../memoryShared.js'
import { parseMemoryExpires } from '../memoryTtl.js'
import {
  archiveMemoryFilesLocked,
  readMemoryManifestData,
  writeMemoryManifestData,
} from './memoryArchive.js'
import {
  type ArchivedMemoryEntry,
  BATCHES_DIR,
  memoryArchiveRoot,
  normalizeBatchId,
  sha256Hex,
  verifySafeSubdirWithinRoot,
} from './shared.js'

const VALID_SEMANTIC_MEMORY_TYPES = new Set(['user', 'feedback', 'project', 'reference'])
const MAX_SEMANTIC_MERGED_BYTES = 8 * 1024

export interface SemanticMemoryMergeGroup {
  targetSlug: string
  sourceSlugs: string[]
  mergedTitle: string
  mergedDescription: string
  mergedType: 'user' | 'feedback' | 'project' | 'reference'
  mergedContent: string
  reason: string
  /** Optional sha256 map keyed by source filename (`foo.md`) or slug (`foo`) for CAS verification. */
  expectedSourceShas?: Record<string, string>
}

export interface SemanticArchiveSuperseded {
  slug: string
  reason: string
  expectedSha?: string
}

export interface ApplySemanticMemoryMergeInput {
  agentDir: string
  mergeGroups: readonly SemanticMemoryMergeGroup[]
  archiveSuperseded?: readonly SemanticArchiveSuperseded[]
  batchId?: string
  actor?: string
}

export interface ApplySemanticMemoryMergeResult {
  batchId: string
  mergedGroups: Array<{
    targetFile: string
    targetSha256: string
    sourceFiles: string[]
    reason: string
    expires?: string
  }>
  archivedEntries: ArchivedMemoryEntry[]
  skippedGroups: Array<{ targetSlug: string; reason: string }>
  skippedSuperseded: Array<{ slug: string; reason: string }>
  bytesSaved: number
}

function normalizeMemorySlugToFile(raw: string): string | null {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  const file = trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`
  if (!MEMORY_FILE_RE.test(file) || basename(file) !== file) return null
  if (isForbiddenAutoMemoryTarget(file)) return null
  if (/^claude\.md$/i.test(file) || /^soul\.md$/i.test(file) || /^memory\.md$/i.test(file)) {
    return null
  }
  return file
}

function sanitizeSingleLineHeader(raw: string, maxChars: number): string {
  return String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
}

async function atomicWriteMemoryFile(fullPath: string, content: string): Promise<void> {
  await mkdir(dirname(fullPath), { recursive: true })
  const tmp = `${fullPath}.tmp-${randomUUID()}`
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {
      /* best-effort */
    })
    await rename(tmp, fullPath)
    await chmod(fullPath, 0o600).catch(() => {
      /* best-effort */
    })
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {
      /* best-effort */
    })
    throw err
  }
}

/**
 * First-class reversible semantic merge primitive for Core memories.
 *
 * Safety invariants:
 * - B11: Validates both `memory/` and `memory-archive/batches/<batchId>` strictly
 *   within `agentDir` with zero symlink components BEFORE any mutation.
 * - B8: Under `withExclusiveMemoryLock`, verifies `expectedSourceShas` (if given)
 *   and refuses to archive or overwrite an unrelated live file at `targetSlug`.
 * - B9: Propagates `expires` TTL without ever extending retention (`min(expires)`
 *   when all sources carry valid `expires`; rejects mixed TTL policies).
 * - B1: Archives all sources first, records `{ targetFile, targetSha256 }` in
 *   `archive-manifest.json`, then atomically writes the merged file (`0600`)
 *   and reconciles `MEMORY.md`.
 */
export async function applySemanticMemoryMerge(
  input: ApplySemanticMemoryMergeInput,
): Promise<ApplySemanticMemoryMergeResult> {
  const batchId = normalizeBatchId(input.batchId)
  const actor = (input.actor ?? 'auto-dream:semantic-merge').trim() || 'auto-dream:semantic-merge'
  const groups = Array.isArray(input.mergeGroups) ? input.mergeGroups : []
  const superseded = Array.isArray(input.archiveSuperseded) ? input.archiveSuperseded : []

  if (groups.length === 0 && superseded.length === 0) {
    return {
      batchId,
      mergedGroups: [],
      archivedEntries: [],
      skippedGroups: [],
      skippedSuperseded: [],
      bytesSaved: 0,
    }
  }

  const memdir = createMemoryDirForAgentDir(input.agentDir)
  const archiveRoot = memoryArchiveRoot(input.agentDir)

  try {
    return await memdir.withExclusiveMemoryLock(
      async ({ dirPath, reconcileIndex }) => {
        // B11: Validate trusted boundaries BEFORE first mutation
        const memDirCheck = await verifySafeSubdirWithinRoot(input.agentDir, dirPath)
        if (!memDirCheck.ok) {
          return {
            batchId,
            mergedGroups: [],
            archivedEntries: [],
            skippedGroups: groups.map((g) => ({
              targetSlug: String(g.targetSlug ?? ''),
              reason:
                memDirCheck.reason === 'missing_dir'
                  ? 'source_not_found'
                  : 'unsafe_directory_boundary',
            })),
            skippedSuperseded: superseded.map((s) => ({
              slug: String(s.slug ?? ''),
              reason:
                memDirCheck.reason === 'missing_dir' ? 'not_found' : 'unsafe_directory_boundary',
            })),
            bytesSaved: 0,
          }
        }
        const batchDirCheck = await verifySafeSubdirWithinRoot(
          input.agentDir,
          join(archiveRoot, BATCHES_DIR, batchId),
          { create: true },
        )
        if (!batchDirCheck.ok) {
          return {
            batchId,
            mergedGroups: [],
            archivedEntries: [],
            skippedGroups: groups.map((g) => ({
              targetSlug: String(g.targetSlug ?? ''),
              reason: 'unsafe_directory_boundary',
            })),
            skippedSuperseded: superseded.map((s) => ({
              slug: String(s.slug ?? ''),
              reason: 'unsafe_directory_boundary',
            })),
            bytesSaved: 0,
          }
        }

        const realMemDir = memDirCheck.realDir
        const realBatchDir = batchDirCheck.realDir
        const manifestData = await readMemoryManifestData(archiveRoot)
        const manifestEntries = manifestData.entries
        const mergedArtifacts = manifestData.mergedArtifacts

        const mergedGroups: ApplySemanticMemoryMergeResult['mergedGroups'] = []
        const archivedEntries: ArchivedMemoryEntry[] = []
        const skippedGroups: Array<{ targetSlug: string; reason: string }> = []
        const skippedSuperseded: Array<{ slug: string; reason: string }> = []
        let archivedBytesTotal = 0
        let writtenBytesTotal = 0
        const nowIso = new Date().toISOString()

        const readRegularMemoryFile = async (
          file: string,
        ): Promise<{ content: string; sha256: string } | null> => {
          const full = join(realMemDir, file)
          if (!existsSync(full)) return null
          try {
            const st = await lstat(full)
            if (st.isSymbolicLink() || !st.isFile()) return null
            const realFull = await realpath(full)
            if (!realFull.startsWith(realMemDir + sep)) return null
            const content = await readFile(realFull, 'utf8')
            return { content, sha256: sha256Hex(content) }
          } catch {
            return null
          }
        }

        const consumedSources = new Set<string>()
        const createdTargets = new Set<string>()

        for (const group of groups) {
          const targetFile = normalizeMemorySlugToFile(group.targetSlug)
          if (!targetFile) {
            skippedGroups.push({
              targetSlug: String(group.targetSlug ?? ''),
              reason: 'invalid_target',
            })
            continue
          }
          if (createdTargets.has(targetFile)) {
            skippedGroups.push({
              targetSlug: group.targetSlug,
              reason: 'duplicate_target_in_batch',
            })
            continue
          }
          if (!Array.isArray(group.sourceSlugs) || group.sourceSlugs.length < 2) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'insufficient_sources' })
            continue
          }
          const normalizedSources: string[] = []
          let hasInvalidSource = false
          for (const rawSlug of group.sourceSlugs) {
            const f = normalizeMemorySlugToFile(rawSlug)
            if (!f) {
              hasInvalidSource = true
              break
            }
            if (!normalizedSources.includes(f)) normalizedSources.push(f)
          }
          if (hasInvalidSource || normalizedSources.length < 2) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'invalid_source_slug' })
            continue
          }
          if (normalizedSources.some((f) => consumedSources.has(f) || createdTargets.has(f))) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'overlapping_source' })
            continue
          }
          if (!VALID_SEMANTIC_MEMORY_TYPES.has(group.mergedType)) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'invalid_type' })
            continue
          }
          const title = sanitizeSingleLineHeader(group.mergedTitle, 120)
          const description = sanitizeSingleLineHeader(group.mergedDescription, 240)
          const body = String(group.mergedContent ?? '')
            .replace(/\r\n/g, '\n')
            .trim()
          if (!title || !description || !body) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'empty_merged_fields' })
            continue
          }
          if (Buffer.byteLength(body, 'utf8') > MAX_SEMANTIC_MERGED_BYTES) {
            skippedGroups.push({
              targetSlug: group.targetSlug,
              reason: 'merged_content_too_large',
            })
            continue
          }

          // B8: Target ownership guard — refuse to archive or overwrite an unrelated live file
          if (!normalizedSources.includes(targetFile)) {
            const existingTarget = await readRegularMemoryFile(targetFile)
            if (existingTarget !== null || existsSync(join(realMemDir, targetFile))) {
              skippedGroups.push({
                targetSlug: group.targetSlug,
                reason: 'target_owned_by_unrelated_file',
              })
              continue
            }
          }

          // Verify ALL source files exist, check expectedSourceShas (B8), and inspect expires TTL (B9)
          let missingSource = false
          let versionMismatch = false
          let incompatibleTtl = false
          const sourceExpires: Array<string | null> = []

          for (const srcFile of normalizedSources) {
            const loaded = await readRegularMemoryFile(srcFile)
            if (!loaded) {
              missingSource = true
              break
            }
            if (group.expectedSourceShas !== undefined) {
              const slugKey = srcFile.replace(/\.md$/i, '')
              const expectedSha =
                group.expectedSourceShas[srcFile] ?? group.expectedSourceShas[slugKey]
              if (
                typeof expectedSha !== 'string' ||
                expectedSha.trim().toLowerCase() !== loaded.sha256
              ) {
                versionMismatch = true
                break
              }
            }
            const { fm } = parseMemoryFrontmatter(loaded.content)
            const rawExp = fm.expires?.trim()
            if (rawExp) {
              const parsedExp = parseMemoryExpires(rawExp)
              if (!parsedExp) {
                incompatibleTtl = true
                break
              }
              sourceExpires.push(parsedExp)
            } else {
              sourceExpires.push(null)
            }
          }

          if (missingSource) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'source_not_found' })
            continue
          }
          if (versionMismatch) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'source_version_mismatch' })
            continue
          }
          if (incompatibleTtl) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'incompatible_ttl_policy' })
            continue
          }

          // B9: Propagate earliest expires when all sources carry expires; reject mixed policies
          const withExpires = sourceExpires.filter((e): e is string => e !== null)
          if (withExpires.length > 0 && withExpires.length !== normalizedSources.length) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'incompatible_ttl_policy' })
            continue
          }
          const mergedExpires =
            withExpires.length === normalizedSources.length ? [...withExpires].sort()[0] : undefined

          const headerLines = [
            '---',
            `name: ${title}`,
            `description: ${description}`,
            `type: ${group.mergedType}`,
            'source: auto-merge',
            ...(mergedExpires ? [`expires: ${mergedExpires}`] : []),
            `merge_batch: ${batchId}`,
            `merged_from: [${normalizedSources.join(', ')}]`,
            '---',
          ]
          const rendered = `${headerLines.join('\n')}\n${body}\n`
          if (Buffer.byteLength(rendered, 'utf8') > MAX_SEMANTIC_MERGED_BYTES + 1024) {
            skippedGroups.push({
              targetSlug: group.targetSlug,
              reason: 'merged_content_too_large',
            })
            continue
          }
          if (!scanMemoryContent(rendered).ok) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'unsafe_content' })
            continue
          }

          // Archive-first: move ONLY the verified source files
          const archRes = await archiveMemoryFilesLocked(
            realMemDir,
            realBatchDir,
            manifestEntries,
            normalizedSources,
            {
              reason:
                sanitizeSingleLineHeader(group.reason || 'semantic_auto_merge', 200) ||
                'semantic_auto_merge',
              actor,
              batchId,
            },
          )
          if (archRes.archived.length < normalizedSources.length) {
            skippedGroups.push({ targetSlug: group.targetSlug, reason: 'archive_incomplete' })
            continue
          }
          archivedEntries.push(...archRes.archived)
          archivedBytesTotal += archRes.bytesSaved

          const targetSha256 = sha256Hex(rendered)
          mergedArtifacts.push({
            batchId,
            targetFile,
            targetSha256,
            sourceFiles: normalizedSources,
            createdAt: nowIso,
          })

          // Commit manifest (with recorded targetSha256) BEFORE writing merged file
          await writeMemoryManifestData(archiveRoot, manifestEntries, mergedArtifacts)

          // Write merged target atomically (0600)
          await atomicWriteMemoryFile(join(realMemDir, targetFile), rendered)
          writtenBytesTotal += Buffer.byteLength(rendered, 'utf8')

          for (const f of normalizedSources) consumedSources.add(f)
          createdTargets.add(targetFile)
          mergedGroups.push({
            targetFile,
            targetSha256,
            sourceFiles: normalizedSources,
            reason: group.reason || 'semantic_auto_merge',
            ...(mergedExpires ? { expires: mergedExpires } : {}),
          })
        }

        for (const item of superseded) {
          const file = normalizeMemorySlugToFile(item.slug)
          if (!file) {
            skippedSuperseded.push({ slug: String(item.slug ?? ''), reason: 'invalid_slug' })
            continue
          }
          if (createdTargets.has(file) || consumedSources.has(file)) {
            skippedSuperseded.push({ slug: item.slug, reason: 'already_handled' })
            continue
          }
          const loaded = await readRegularMemoryFile(file)
          if (!loaded) {
            skippedSuperseded.push({ slug: item.slug, reason: 'not_found' })
            continue
          }
          if (
            item.expectedSha !== undefined &&
            item.expectedSha.trim().toLowerCase() !== loaded.sha256
          ) {
            skippedSuperseded.push({ slug: item.slug, reason: 'source_version_mismatch' })
            continue
          }
          const archRes = await archiveMemoryFilesLocked(
            realMemDir,
            realBatchDir,
            manifestEntries,
            [file],
            {
              reason:
                sanitizeSingleLineHeader(item.reason || 'semantic_superseded', 200) ||
                'semantic_superseded',
              actor,
              batchId,
            },
          )
          if (archRes.archived.length > 0) {
            archivedEntries.push(...archRes.archived)
            archivedBytesTotal += archRes.bytesSaved
            consumedSources.add(file)
          } else {
            skippedSuperseded.push({
              slug: item.slug,
              reason: archRes.skipped[0]?.reason ?? 'skipped',
            })
          }
        }

        if (archivedEntries.length > 0 || mergedGroups.length > 0) {
          await writeMemoryManifestData(archiveRoot, manifestEntries, mergedArtifacts)
          await reconcileIndex()
        }

        return {
          batchId,
          mergedGroups,
          archivedEntries,
          skippedGroups,
          skippedSuperseded,
          bytesSaved: Math.max(0, archivedBytesTotal - writtenBytesTotal),
        }
      },
      { checkDirs: [archiveRoot] },
    )
  } catch (err) {
    if (err instanceof MemoryBoundaryError) {
      return {
        batchId,
        mergedGroups: [],
        archivedEntries: [],
        skippedGroups: groups.map((g) => ({
          targetSlug: String(g.targetSlug ?? ''),
          reason: 'unsafe_directory_boundary',
        })),
        skippedSuperseded: superseded.map((s) => ({
          slug: String(s.slug ?? ''),
          reason: 'unsafe_directory_boundary',
        })),
        bytesSaved: 0,
      }
    }
    throw err
  }
}
