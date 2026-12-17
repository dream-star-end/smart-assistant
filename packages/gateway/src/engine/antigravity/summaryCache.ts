import { chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'

export const SUMMARY_CACHE_FILES = ['conversation_summaries.db', 'jetbox_summaries_proto.pb'] as const
const SUMMARY_CACHE_MAX_BYTES = 64 * 1024 * 1024
const SQLITE_HEADER_MAGIC = 'SQLite format 3\0'

export function readBoundedRegularFile(
  src: string,
  opts: { requireSqliteHeader: boolean; maxBytes?: number },
): Buffer | null {
  let fd: number | null = null
  const cap = opts.maxBytes ?? SUMMARY_CACHE_MAX_BYTES
  try {
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0) |
      (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0)
    fd = openSync(src, flags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size <= 0 || st.size > cap) return null
    if (opts.requireSqliteHeader && st.size < 16) return null
    const buf = Buffer.allocUnsafe(st.size)
    let offset = 0
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset)
      if (n <= 0) break
      offset += n
    }
    const data = offset === st.size ? buf : buf.subarray(0, offset)
    if (data.length <= 0) return null
    if (opts.requireSqliteHeader && (data.length < 16 || data.subarray(0, 16).toString('latin1') !== SQLITE_HEADER_MAGIC)) {
      return null
    }
    return data
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

export function writePrivateBytes(filePath: string, data: Buffer): void {
  writeFileSync(filePath, data, { mode: 0o600 })
  chmodSync(filePath, 0o600)
}

/** Copy-seed CLI summary caches into the private launch HOME to avoid cold scans and SQLite contention. */
export function seedAntigravitySummaryCache(stableCliDir: string, launchCliDir: string): void {
  for (const name of SUMMARY_CACHE_FILES) {
    const data = readBoundedRegularFile(join(stableCliDir, name), {
      requireSqliteHeader: name.endsWith('.db'),
    })
    if (!data) continue
    try {
      writePrivateBytes(join(launchCliDir, name), data)
    } catch {
      // Best-effort cache seed; CLI rebuilds summaries from conversations/ if absent.
    }
  }
}

export function checkpointSqliteWalIfPresent(dbPath: string): boolean {
  const walPath = `${dbPath}-wal`
  try {
    if (!existsSync(walPath)) return true
    const walStat = lstatSync(walPath)
    if (!walStat.isFile()) return false
    if (walStat.size === 0) return true
    const dbStat = lstatSync(dbPath)
    if (!dbStat.isFile() || dbStat.size <= 0 || dbStat.size > SUMMARY_CACHE_MAX_BYTES) return false
    const db = new Database(dbPath, { fileMustExist: true, timeout: 1000 })
    let rows: Array<{ busy?: unknown; log?: unknown; checkpointed?: unknown }>
    try {
      rows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: unknown; log?: unknown; checkpointed?: unknown }>
    } finally {
      db.close()
    }
    const row = Array.isArray(rows) ? rows[0] : undefined
    if (!row || row.busy !== 0) return false
    if (typeof row.log !== 'number' || typeof row.checkpointed !== 'number') return false
    if (row.log >= 0 && row.checkpointed !== row.log) return false
    if (existsSync(walPath)) {
      const afterWal = lstatSync(walPath)
      if (!afterWal.isFile() || afterWal.size !== 0) return false
    }
    return true
  } catch {
    return false
  }
}
