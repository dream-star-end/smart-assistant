/**
 * Upload retention.
 *
 * Automatic sweeps are disabled unless OC_UPLOAD_RETENTION_ENABLED=1.
 * Enabled sweeps remove leftover chunk parts and session metas older than 24h.
 * Published files older than 30 days are removed only when a complete scan
 * shows no recent session still references them. A failed, truncated, or
 * partial scan does not delete published files. Archive chunks count.
 * The personal directory is shared, so the scan is not limited to user
 * id `default`.
 */
import { opendir, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  UPLOAD_RETENTION_MS,
  isStaleUploadPartName,
  shouldDeleteAgedUpload,
} from '@openclaude/protocol'
import { paths, scanRecentClientSessionMessages } from '@openclaude/storage'
import { PUBLISHED_NAME, safeLstat, bindUploadReferenceScan } from './files/uploadReferences.js'
export {
  type RefScan,
  collectMediaNames,
  readReachedSize,
  scanJsonlTree,
} from './files/uploadReferences.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'

export const scanRefsForUploads = bindUploadReferenceScan(scanRecentClientSessionMessages)

const VOLUME_DIR = /^oc-(v3|v5)-data-u([1-9][0-9]{0,18})$/
export interface AgedFile {
  name: string
  ageMs: number
}

let retentionStop: (() => void) | null = null

export function planAgedDeletes(files: AgedFile[], refs: Set<string>, complete: boolean): string[] {
  if (!complete) return []
  const doomed: string[] = []
  for (const file of files) {
    if (!PUBLISHED_NAME.test(file.name)) continue
    if (shouldDeleteAgedUpload(file.ageMs, refs.has(file.name))) doomed.push(file.name)
  }
  return doomed
}

export async function sweepStalePartsInDir(dir: string, now = Date.now()): Promise<number> {
  let removed = 0
  try {
    for await (const entry of await opendir(dir)) {
      const path = join(dir, entry.name)
      const st = await safeLstat(path)
      if (!st?.isFile() || !isStaleUploadPartName(entry.name, now - st.mtimeMs)) continue
      try {
        await unlink(path)
        removed++
      } catch {
        /* raced with a writer */
      }
    }
  } catch {
    /* missing or unreadable directory */
  }
  return removed
}

async function publishedAged(dir: string, now: number): Promise<AgedFile[]> {
  const out: AgedFile[] = []
  try {
    for await (const entry of await opendir(dir)) {
      if (!PUBLISHED_NAME.test(entry.name)) continue
      const st = await safeLstat(join(dir, entry.name))
      if (st?.isFile()) out.push({ name: entry.name, ageMs: now - st.mtimeMs })
    }
  } catch {
    /* missing or unreadable directory */
  }
  return out
}

function userIdForVolume(entry: string): string | null {
  const match = entry.match(VOLUME_DIR)
  if (!match) return null
  return `c:${match[2]}`
}

export async function sweepUploadDir(opts: {
  uploadsDir: string
  sessionDirs: string[]
  userId: string | null
  sessionsDb: string
  jsonlRoots: string[]
  now?: number
}): Promise<{ parts: number; published: number; skippedAged: boolean }> {
  const now = opts.now ?? Date.now()
  let parts = 0
  for (const dir of opts.sessionDirs) parts += await sweepStalePartsInDir(dir, now)
  const aged = await publishedAged(opts.uploadsDir, now)
  const oldEnough = aged.filter((file) => file.ageMs >= UPLOAD_RETENTION_MS)
  if (oldEnough.length === 0) return { parts, published: 0, skippedAged: false }
  const refs = await scanRefsForUploads({
    userId: opts.userId,
    sessionsDb: opts.sessionsDb,
    sinceMs: now - UPLOAD_RETENTION_MS,
    jsonlRoots: opts.jsonlRoots,
  })
  if (!refs.complete) return { parts, published: 0, skippedAged: true }
  let published = 0
  for (const name of planAgedDeletes(oldEnough, refs.names, true)) {
    try {
      await unlink(join(opts.uploadsDir, name))
      published++
    } catch {
      /* raced */
    }
  }
  return { parts, published, skippedAged: false }
}

function personalJsonlRoots(): string[] {
  return [join(paths.home, 'agents')]
}

function volumeJsonlRoots(volumeData: string): string[] {
  return [volumeData, join(paths.home, 'agents')]
}

export function isUploadRetentionEnabled(): boolean {
  return runtimeConfigClient.getRuntimeBoolean('OC_UPLOAD_RETENTION_ENABLED', false)
}

let retentionRunning = false

export async function runUploadRetentionSweep(log?: { info?: (msg: string, ctx?: unknown) => void; warn?: (msg: string, ctx?: unknown, err?: unknown) => void }): Promise<void> {
  if (!isUploadRetentionEnabled() || retentionRunning) return
  retentionRunning = true
  try {
    await runEnabledSweep(log)
  } finally {
    retentionRunning = false
  }
}

async function runEnabledSweep(log?: { info?: (msg: string, ctx?: unknown) => void; warn?: (msg: string, ctx?: unknown, err?: unknown) => void }): Promise<void> {
  const personalSessions = localSessions(paths.uploadsDir)
  try {
    const result = await sweepUploadDir({
      uploadsDir: paths.uploadsDir,
      sessionDirs: personalSessions,
      userId: null,
      sessionsDb: paths.sessionsDb,
      jsonlRoots: personalJsonlRoots(),
    })
    if (result.parts > 0 || result.published > 0) {
      log?.info?.('upload retention sweep', { scope: 'personal', ...result })
    }
  } catch (err) {
    log?.warn?.('upload retention sweep failed', { scope: 'personal' }, err)
  }
  let entries: string[] = []
  try {
    entries = await readdir('/var/lib/docker/volumes')
  } catch {
    return
  }
  for (const entry of entries) {
    const userId = userIdForVolume(entry)
    if (!userId) continue
    const data = join('/var/lib/docker/volumes', entry, '_data')
    const uploadsDir = join(data, 'uploads')
    try {
      const result = await sweepUploadDir({
        uploadsDir,
        sessionDirs: [join(data, '.upload-sessions'), join(data, '.upload-sessions-remote')],
        userId,
        sessionsDb: paths.sessionsDb,
        jsonlRoots: volumeJsonlRoots(data),
      })
      if (result.parts > 0 || result.published > 0) {
        log?.info?.('upload retention sweep', { scope: entry, ...result })
      }
    } catch (err) {
      log?.warn?.('upload retention sweep failed', { scope: entry }, err)
    }
  }
}

function localSessions(uploadsDir: string): string[] {
  const parent = join(uploadsDir, '..')
  return [join(parent, '.upload-sessions'), join(parent, '.upload-sessions-remote')]
}

export function startUploadRetention(log?: { info?: (msg: string, ctx?: unknown) => void; warn?: (msg: string, ctx?: unknown, err?: unknown) => void }): void {
  stopUploadRetention()
  if (!isUploadRetentionEnabled()) {
    log?.info?.('upload retention disabled', { enableWith: 'OC_UPLOAD_RETENTION_ENABLED=1' })
    return
  }
  const tick = () => {
    void runUploadRetentionSweep(log)
  }
  const timer = setInterval(tick, 60 * 60 * 1000)
  timer.unref?.()
  retentionStop = () => clearInterval(timer)
}

export function stopUploadRetention(): void {
  retentionStop?.()
  retentionStop = null
}
