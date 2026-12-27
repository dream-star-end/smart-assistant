import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseMemoryFrontmatter } from './memoryFrontmatter.js'
import { scanMemoryContent } from './memoryShared.js'
import { isMemoryExpired, memoryCalendarDate } from './memoryTtl.js'

export type MemoryStateAction = 'pause' | 'resume' | 'forget-paused'
export type MemoryStateResult =
  | { ok: true; paused: boolean; version: string; removed?: true }
  | { ok: false; status: 400 | 404 | 409; error: string }

/** A dangling symlink is occupied too. Only ENOENT means the path is free. */
export async function memoryPathStat(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

class UnsafeMemoryEntry extends Error {}

/** Caller validates the directory boundary. Never follow a link, or open a FIFO
 * for a blocking read. Check the opened inode, not just the name seen by readdir. */
export async function readMemoryOriginal(path: string) {
  const entry = await memoryPathStat(path)
  if (!entry) return null
  if (!entry.isFile() || entry.nlink !== 1) throw new UnsafeMemoryEntry()
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.nlink !== 1 || st.dev !== entry.dev || st.ino !== entry.ino) {
      throw new UnsafeMemoryEntry()
    }
    return { content: await handle.readFile('utf8'), st }
  } finally {
    await handle.close()
  }
}

/** Called only under the exclusive turn barrier + per-agent file lock. A single
 * same-volume rename commits the change without a duplicate copy or partial
 * writes. The index is derived; repeat requests repair it after interruptions. */
export async function changeMemoryStateLocked(input: {
  action: MemoryStateAction
  active: string
  paused: string
  version: string
  fingerprint: (text: string) => string
  reconcileIndex: () => Promise<string>
}): Promise<MemoryStateResult> {
  const { action, active, paused, version, fingerprint, reconcileIndex } = input
  const source = action === 'pause' ? active : paused
  const destination = action === 'pause' ? paused : active
  const conflict = { ok: false, status: 409, error: 'memory state conflict' } as const
  const missing = { ok: false, status: 404, error: 'memory file not found' } as const
  try {
    const original = await readMemoryOriginal(source)
    if (!original) {
      if (action === 'forget-paused') return missing
      // Idempotent retry is safe only if the other side is the same version.
      const existing = await readMemoryOriginal(destination)
      if (!existing) return missing
      if (fingerprint(existing.content) !== version) return conflict
      await reconcileIndex()
      return { ok: true, paused: action === 'pause', version }
    }
    if (fingerprint(original.content) !== version) return conflict
    if (action === 'forget-paused') {
      // An out-of-band writer may have recreated an active copy. Silently
      // removing its suppression here would make that copy visible again.
      if (await memoryPathStat(active)) return conflict
      // Purge any stale index link *before* removing the suppression marker.
      await reconcileIndex()
      if (await memoryPathStat(active)) return conflict
      await unlink(paused)
      return { ok: true, paused: false, version, removed: true }
    }
    if (action === 'resume') {
      const { fm } = parseMemoryFrontmatter(original.content)
      if (isMemoryExpired(fm.expires, memoryCalendarDate())) {
        return { ok: false, status: 400, error: 'expired memory cannot be resumed' }
      }
      if (!scanMemoryContent(original.content).ok) {
        return { ok: false, status: 400, error: 'unsafe memory cannot be resumed' }
      }
    }
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
    if (await memoryPathStat(destination)) return conflict
    await rename(source, destination)
    await reconcileIndex()
    return { ok: true, paused: action === 'pause', version }
  } catch (error) {
    if (error instanceof UnsafeMemoryEntry) {
      return { ok: false, status: 400, error: 'unsafe memory file' }
    }
    throw error
  }
}
