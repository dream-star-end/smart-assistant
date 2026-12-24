/**
 * Cold generated/ <-> uploads/ same-filesystem hardlink deduplicator (OCV5-1587).
 *
 * Why deferred cold hardlink instead of unconditional write-time hardlink:
 * On ext4 (no kernel CoW reflink / FICLONE), hardlinking an active generated/
 * file directly to uploads/<sha256>.<ext> shares one writable inode; any
 * subsequent in-place O_TRUNC overwrite (`writeFile`, `>`) would silently
 * mutate the historical CAS blob and break SHA-256 immutability (OCV5-725).
 *
 * Instead, this module runs non-blockingly on startup and periodically (throttled)
 * to atomically hardlink cold (>=24h unmodified), >=64 KiB immutable binary/media/
 * deliverable outputs in generated/ onto their verified identical uploads/<sha>.<ext>
 * CAS blob on the same st_dev. Steady-state already-hardlinked disks perform
 * zero file reads / zero SHA-256 hashes (O(N stat)).
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import type { Stats } from 'node:fs'
import { link, lstat, open, readdir, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'

const CAS_FILE_RE = /^([a-f0-9]{64})\.([a-z0-9]{1,32})$/
const HASH_CHUNK_BYTES = 1024 * 1024
const YIELD_EVERY_ENTRIES = 64
const STALE_TMP_DEDUP_AGE_MS = 60 * 60 * 1000

/**
 * Immutable binary/archive/media/finished-document suffixes eligible for cold
 * same-device hardlink deduplication. Mutable text/code/generic-bin suffixes
 * (.md, .json, .txt, .csv, .html, .bin, etc.) are intentionally excluded so
 * in-place O_TRUNC edits never mutate CAS history blobs.
 */
export const COLD_DEDUP_IMMUTABLE_EXTS: ReadonlySet<string> = new Set([
  'exe',
  'dmg',
  'apk',
  'msi',
  'deb',
  'rpm',
  'pkg',
  'appimage',
  'zip',
  'tar',
  'gz',
  'tgz',
  '7z',
  'rar',
  'xz',
  'bz2',
  'mp4',
  'mov',
  'webm',
  'mkv',
  'avi',
  'mp3',
  'wav',
  'flac',
  'm4a',
  'ogg',
  'opus',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'tiff',
  'avif',
  'heic',
  'pdf',
  'docx',
  'pptx',
  'xlsx',
  'woff',
  'woff2',
])

export const COLD_DEDUP_DEFAULT_MIN_AGE_MS = 24 * 60 * 60 * 1000 // 24h
export const COLD_DEDUP_DEFAULT_MIN_BYTES = 64 * 1024 // 64 KiB
export const COLD_DEDUP_DEFAULT_MAX_FILES = 2000 // limit-registered: gateway.cold_cas_dedup.max_files
export const COLD_DEDUP_DEFAULT_MAX_HASH_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB
export const COLD_DEDUP_DEFAULT_MAX_DEPTH = 6 // limit-registered: gateway.cold_cas_dedup.max_depth

export interface ColdGeneratedCasDedupOpts {
  generatedDir: string
  casDir: string
  minAgeMs?: number
  minBytes?: number
  maxFiles?: number
  maxHashBytes?: number
  maxDepth?: number
  allowedExts?: ReadonlySet<string>
  nowMs?: number
  shouldAbort?: () => boolean
}

export interface ColdGeneratedCasDedupResult {
  scannedFiles: number
  candidatesHashed: number
  deduplicatedFiles: number
  bytesFreed: number
  staleTmpCleaned: number
  skippedChanged: number
  skippedErrors: number
}

interface CasEntry {
  path: string
  digest: string
  ext: string
  dev: number
  ino: number
  size: number
}

function extOfFilename(name: string): string | null {
  const m = name.match(/\.([A-Za-z0-9]{1,32})$/)
  return m ? m[1]!.toLowerCase() : null
}

function sameFileIdentity(a: Stats, b: Stats): boolean {
  return (
    a.isFile() &&
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  )
}

async function hashVerifiedRegularFile(
  filePath: string,
  expectedRootReal: string,
  expectedSize: number,
): Promise<string | null> {
  const fh = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  try {
    const openedReal = await realpath(`/proc/self/fd/${fh.fd}`).catch(() => filePath)
    if (!openedReal.startsWith(expectedRootReal + sep)) return null
    const st = await fh.stat()
    if (!st.isFile() || st.size !== expectedSize) return null
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    let offset = 0
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, offset)
      if (bytesRead === 0) break
      offset += bytesRead
      if (offset > expectedSize) return null
      hash.update(buf.subarray(0, bytesRead))
    }
    if (offset !== expectedSize) return null
    return hash.digest('hex')
  } finally {
    await fh.close()
  }
}

async function indexCasBySize(
  casReal: string,
  minBytes: number,
  allowedExts: ReadonlySet<string>,
  shouldAbort?: () => boolean,
): Promise<Map<number, CasEntry[]>> {
  const bySize = new Map<number, CasEntry[]>()
  let entries: string[]
  try {
    entries = await readdir(casReal)
  } catch {
    return bySize
  }
  let seen = 0
  for (const name of entries) {
    if (shouldAbort?.()) break
    seen += 1
    if (seen % YIELD_EVERY_ENTRIES === 0) await yieldToEventLoop()
    const match = CAS_FILE_RE.exec(name)
    if (!match) continue
    const digest = match[1]!
    const ext = match[2]!
    if (!allowedExts.has(ext)) continue
    const fullPath = join(casReal, name)
    let st: Stats
    try {
      st = await lstat(fullPath)
    } catch {
      continue
    }
    if (!st.isFile() || st.size < minBytes) continue
    const list = bySize.get(st.size)
    const entry: CasEntry = {
      path: fullPath,
      digest,
      ext,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
    }
    if (list) list.push(entry)
    else bySize.set(st.size, [entry])
  }
  return bySize
}

export async function deduplicateColdGeneratedCasFiles(
  opts: ColdGeneratedCasDedupOpts,
): Promise<ColdGeneratedCasDedupResult> {
  const result: ColdGeneratedCasDedupResult = {
    scannedFiles: 0,
    candidatesHashed: 0,
    deduplicatedFiles: 0,
    bytesFreed: 0,
    staleTmpCleaned: 0,
    skippedChanged: 0,
    skippedErrors: 0,
  }
  if (opts.shouldAbort?.()) return result

  let generatedReal: string
  let casReal: string
  try {
    generatedReal = await realpath(opts.generatedDir)
    casReal = await realpath(opts.casDir)
  } catch {
    return result
  }
  if (generatedReal === casReal) return result

  const minAgeMs = opts.minAgeMs ?? COLD_DEDUP_DEFAULT_MIN_AGE_MS
  const minBytes = opts.minBytes ?? COLD_DEDUP_DEFAULT_MIN_BYTES
  const maxFiles = opts.maxFiles ?? COLD_DEDUP_DEFAULT_MAX_FILES
  const maxHashBytes = opts.maxHashBytes ?? COLD_DEDUP_DEFAULT_MAX_HASH_BYTES
  const maxDepth = opts.maxDepth ?? COLD_DEDUP_DEFAULT_MAX_DEPTH
  const allowedExts = opts.allowedExts ?? COLD_DEDUP_IMMUTABLE_EXTS
  const nowMs = opts.nowMs ?? Date.now()

  const casBySize = await indexCasBySize(casReal, minBytes, allowedExts, opts.shouldAbort)
  if (casBySize.size === 0 || opts.shouldAbort?.()) return result

  const verifiedCasDigests = new Set<string>()
  let hashedBytes = 0
  let entriesVisited = 0

  const stack: Array<{ dir: string; depth: number }> = [{ dir: generatedReal, depth: 0 }]
  while (stack.length > 0) {
    if (opts.shouldAbort?.()) break
    if (result.scannedFiles >= maxFiles) break
    const frame = stack.pop()!
    let names: string[]
    try {
      names = await readdir(frame.dir)
    } catch {
      result.skippedErrors += 1
      continue
    }

    for (const name of names) {
      if (opts.shouldAbort?.()) break
      if (result.scannedFiles >= maxFiles) break
      entriesVisited += 1
      if (entriesVisited % YIELD_EVERY_ENTRIES === 0) await yieldToEventLoop()

      const fullPath = join(frame.dir, name)
      let st1: Stats
      try {
        st1 = await lstat(fullPath)
      } catch {
        continue
      }

      if (name.startsWith('.tmp-dedup-')) {
        if (st1.isFile() && nowMs - st1.mtimeMs >= STALE_TMP_DEDUP_AGE_MS) {
          await rm(fullPath, { force: true }).catch(() => {})
          result.staleTmpCleaned += 1
        }
        continue
      }
      if (name.startsWith('.')) continue
      if (st1.isSymbolicLink()) continue

      if (st1.isDirectory()) {
        if (frame.depth < maxDepth) {
          stack.push({ dir: fullPath, depth: frame.depth + 1 })
        }
        continue
      }
      if (!st1.isFile()) continue

      result.scannedFiles += 1
      if (st1.size < minBytes) continue
      if (nowMs - st1.mtimeMs < minAgeMs) continue
      const ext = extOfFilename(name)
      if (!ext || !allowedExts.has(ext)) continue

      const sizeMatches = casBySize.get(st1.size)
      if (!sizeMatches) continue
      const eligible = sizeMatches.filter((c) => c.ext === ext && c.dev === st1.dev && c.ino !== st1.ino)
      if (eligible.length === 0) continue

      if (hashedBytes + st1.size > maxHashBytes) continue

      let genReal: string
      try {
        genReal = await realpath(fullPath)
      } catch {
        result.skippedErrors += 1
        continue
      }
      if (!genReal.startsWith(generatedReal + sep)) continue

      let genDigest: string | null
      try {
        result.candidatesHashed += 1
        hashedBytes += st1.size
        genDigest = await hashVerifiedRegularFile(genReal, generatedReal, st1.size)
      } catch {
        result.skippedErrors += 1
        continue
      }
      if (!genDigest) {
        result.skippedChanged += 1
        continue
      }

      const matchedCas = eligible.find((c) => c.digest === genDigest)
      if (!matchedCas) continue

      // Verify the CAS file's own content matches its SHA-256 filename so we
      // never link a corrupted/tampered CAS blob over a healthy generated file.
      if (!verifiedCasDigests.has(matchedCas.path)) {
        let casDigest: string | null
        try {
          casDigest = await hashVerifiedRegularFile(matchedCas.path, casReal, matchedCas.size)
        } catch {
          result.skippedErrors += 1
          continue
        }
        if (casDigest !== matchedCas.digest) {
          result.skippedErrors += 1
          continue
        }
        verifiedCasDigests.add(matchedCas.path)
      }

      // Re-verify target file has not been modified while hashing.
      let stBeforeLink: Stats
      try {
        stBeforeLink = await lstat(genReal)
      } catch {
        result.skippedChanged += 1
        continue
      }
      if (!sameFileIdentity(st1, stBeforeLink)) {
        result.skippedChanged += 1
        continue
      }

      const tmpLink = join(dirname(genReal), `.tmp-dedup-${process.pid}-${randomUUID().slice(0, 8)}`)
      try {
        await link(matchedCas.path, tmpLink)
        const stBeforeRename = await lstat(genReal)
        if (!sameFileIdentity(st1, stBeforeRename)) {
          result.skippedChanged += 1
          continue
        }
        await rename(tmpLink, genReal)
        result.deduplicatedFiles += 1
        result.bytesFreed += st1.size
      } catch {
        result.skippedErrors += 1
      } finally {
        await rm(tmpLink, { force: true }).catch(() => {})
      }
    }
  }

  return result
}
