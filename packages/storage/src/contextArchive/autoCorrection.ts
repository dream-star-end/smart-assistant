import { basename, join } from 'node:path'
import { isForbiddenAutoMemoryTarget } from '../autoMemoryWrite.js'
import { createMemoryDirForAgentDir } from '../memoryDir.js'
import { archiveMemoryFilesLocked, readMemoryManifestData, writeMemoryManifestData } from './memoryArchive.js'
import { BATCHES_DIR, memoryArchiveRoot, normalizeBatchId, sha256Hex, verifySafeSubdirWithinRoot } from './shared.js'

type ExistingNote = { file: string; sha256: string }

/**
 * Enhanced consolidation only. Neither a write API for extractor proposals
 * nor a title-based delete: both original documents must still be present.
 * Reuse ordinary archive carriers (including crash recovery and undo).
 */
export async function archiveCorrectedAutoNote(input: {
  agentDir: string
  batchId: string
  topic: string
  previous: ExistingNote
  current: ExistingNote
  verifyEvidenceAndConsent: () => Promise<boolean>
}): Promise<{ file: string; bytes: number } | undefined> {
  const { agentDir, topic, previous, current } = input
  const pair = [previous, current]
  if (!topic || previous.file === current.file || previous.sha256 === current.sha256) return
  if (pair.some(n => isForbiddenAutoMemoryTarget(n.file, basename(agentDir)))) return

  const dir = createMemoryDirForAgentDir(agentDir)
  const unchanged = async () => {
    for (const note of pair) {
      const hit = await dir.readReadonly(note.file)
      if (!hit || sha256Hex(hit.content) !== note.sha256) return false
    }
    return true
  }
  const root = memoryArchiveRoot(agentDir)
  const batchId = normalizeBatchId(input.batchId)
  return dir.withExclusiveMemoryLock(async ({ dirPath, reconcileIndex }) => {
    const live = await verifySafeSubdirWithinRoot(agentDir, dirPath)
    if (!live.ok) return
    if (!(await unchanged())) return
    const batch = await verifySafeSubdirWithinRoot(agentDir, join(root, BATCHES_DIR, batchId), { create: true })
    if (!batch.ok) return
    const manifest = await readMemoryManifestData(root)
    if (!(await input.verifyEvidenceAndConsent())) return
    // A fresh policy read may yield to an external editor. Re-check the
    // complete topic and both content digests *after* that await.
    const sameTopic = (await dir.listReadonly()).filter(row => row.name === topic)
    const type = sameTopic[0]?.type
    if (sameTopic.length !== 2 || (type !== 'feedback' && type !== 'user')) return
    if (!pair.every(n => sameTopic.some(row =>
      row.file === n.file && row.source === 'auto' && row.type === type))) return
    if (!(await unchanged())) return
    const moved = await archiveMemoryFilesLocked(live.realDir, batch.realDir, manifest.entries,
      [previous.file], { batchId, reason: 'semantic_superseded', actor: 'auto-dream:correction' })
    if (!moved.archived.length) return
    await writeMemoryManifestData(root, manifest.entries, manifest.mergedArtifacts)
    await reconcileIndex()
    return { file: previous.file, bytes: moved.bytesSaved }
  }, { checkDirs: [root], skipMigrate: true })
}
