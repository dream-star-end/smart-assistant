/** Read-only Linux host discovery. A result is a snapshot, never permission to unlink. */
import { constants, type Dirent } from 'node:fs'
import { type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'

export interface GeneratedCandidate {
  relPath: string
  size: number
  mtimeMs: number
  ctimeMs: number
  atimeMs: number
  ino: number
  dev: number
}

const media =
  /\.(?:avif|gif|jpe?g|png|webp|bmp|tiff?|mp4|mov|m4v|webm|mkv|mp3|wav|flac|ogg|m4a|aac|opus)$/i
const documents = /\.(?:pdf|docx|pptx|xlsx|odt|odp|ods|zip|csv|json)$/i
const DEFAULT_MIN_AGE_DAYS = 7
const temporary =
  /(?:^|[._-])(?:tmp|temp|part|partial|crdownload|download|swp|bak|lock|pending|staging)(?:$|[._-])/i

function visibleName(name: string): boolean {
  return (
    !!name &&
    name === name.trim() &&
    !name.startsWith('.') &&
    !name.startsWith('~') &&
    !name.endsWith('~') &&
    !/[\p{Cc}\p{Cf}\\/\uFFFD]/u.test(name) &&
    !temporary.test(name) &&
    !['node_modules', '__pycache__'].includes(name)
  )
}

/** Only canonical, volume-relative paths that can also round-trip through the cold reader. */
export function isSafeGeneratedCandidatePath(relPath: string): boolean {
  if (!relPath.startsWith('generated/') || relPath.length > 1024) return false
  // Match oc-archive's single printable literal path contract.
  if (/[\p{C}\p{Z}*?[\]]/u.test(relPath.replaceAll(' ', ''))) return false
  const parts = relPath.split('/')
  if (parts.length > 32 || !parts.every(visibleName)) return false
  const name = parts[parts.length - 1]
  return media.test(name) || documents.test(name)
}

// DFS positions are numbers, never paths. Re-open directories one segment at a time, and
// replay only directory entries, not stats or file contents. A changed tree is best-effort:
// the next sweep starts from zero. Bound even a forged cursor's total replay cost.
interface Cursor {
  offsets: number[]
  after?: [number, number] // last use (ms), inode within the one permitted device
}

function parseCursor(raw?: string): Cursor {
  if (raw === undefined) return { offsets: [0] }
  if (raw.length <= 1024) {
    const value = JSON.parse(raw) as Cursor
    const offsets = value?.offsets
    const after = value?.after
    if (
      Array.isArray(offsets) &&
      offsets.length >= 1 &&
      offsets.length < 32 &&
      offsets.every((n) => Number.isSafeInteger(n) && n >= 0) &&
      offsets.reduce((sum, n) => sum + n, 0) <= 65_536 &&
      (after === undefined ||
        (Array.isArray(after) &&
          after.length === 2 &&
          Number.isFinite(after[0]) &&
          Number.isSafeInteger(after[1])))
    ) {
      return { offsets, after }
    }
  }
  throw new Error('Invalid generated scan cursor')
}

function fdPath(dir: FileHandle): string {
  return '/proc/self/fd/' + dir.fd
}

function absent(error: NodeJS.ErrnoException): null {
  if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code ?? '')) return null
  throw error
}

const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

async function openVolume(base: string): Promise<FileHandle | null> {
  if (base === '/' || resolve(base) !== base || base.includes('\0')) {
    throw new Error('Expected a canonical absolute volume data directory')
  }
  let dir = await open('/', dirFlags)
  for (const name of base.slice(1).split('/')) {
    const parent = dir
    try {
      const next = await open(fdPath(parent) + '/' + name, dirFlags).catch(absent)
      if (!next) return null
      dir = next
    } finally {
      await parent.close()
    }
  }
  return dir
}

function lastUse(file: GeneratedCandidate): number {
  return file.mtimeMs
}

export async function scanGeneratedCandidates(args: {
  volumeDataDir: string
  nowMs: number
  maxEntries: number
  maxFiles: number
  minAgeDays?: number
  requireUnused?: boolean
  cursor?: string
  shouldStop?: () => Promise<boolean>
}): Promise<{
  candidates: GeneratedCandidate[]
  visited: number
  stopped: boolean
  nextCursor?: string
}> {
  const { volumeDataDir, maxEntries, maxFiles, nowMs, minAgeDays = DEFAULT_MIN_AGE_DAYS } = args
  if (
    !Number.isFinite(nowMs) ||
    nowMs <= 0 ||
    !Number.isFinite(minAgeDays) ||
    minAgeDays < 0 ||
    ![maxEntries, maxFiles].every((n) => Number.isSafeInteger(n) && n > 0)
  ) {
    throw new Error('Invalid generated scan bounds')
  }
  const start = parseCursor(args.cursor)
  const offsets = [...start.offsets]
  const cutoff = nowMs - minAgeDays * 86_400_000
  const candidates: GeneratedCandidate[] = []
  let visited = 0
  let reads = 0
  let stopped = false
  if (await args.shouldStop?.())
    return { candidates, visited, stopped: true, nextCursor: args.cursor }
  const volume = await openVolume(volumeDataDir)
  if (!volume) return { candidates, visited, stopped }
  try {
    const device = (await volume.stat()).dev

    async function inspect(dir: FileHandle, relPath: string, entry: Dirent): Promise<void> {
      if (!entry.isFile() || !isSafeGeneratedCandidatePath(relPath)) return
      const st = await lstat(fdPath(dir) + '/' + entry.name).catch(absent)
      if (
        !st?.isFile() ||
        st.dev !== device ||
        st.nlink !== 1 ||
        (st.mode & 0o7111) !== 0 ||
        !Number.isSafeInteger(st.ino) ||
        st.size < 64 * 1024 ||
        !(st.mtimeMs <= cutoff) ||
        (args.requireUnused && !(st.atimeMs <= cutoff))
      )
        return
      const { size, mtimeMs, ctimeMs, atimeMs, ino, dev } = st
      const file = { relPath, size, mtimeMs, ctimeMs, atimeMs, ino, dev }
      const after = start.after
      if (after && (lastUse(file) < after[0] || (lastUse(file) === after[0] && ino <= after[1])))
        return
      candidates.push(file)
    }

    async function walk(
      parent: FileHandle,
      name: string,
      rel: string,
      depth: number,
    ): Promise<void> {
      const dir = await open(fdPath(parent) + '/' + name, dirFlags).catch(absent)
      if (!dir) return
      try {
        if (
          (await dir.stat()).dev !== device ||
          (await realpath(fdPath(dir)).catch(absent)) !== volumeDataDir + '/' + rel
        )
          return
        const stream = await opendir(fdPath(dir), { bufferSize: 16 })
        try {
          const resume = offsets[depth] ?? 0
          for (let index = 1; visited < maxEntries && !stopped; index++) {
            if (++reads % 32 === 0 && (await args.shouldStop?.())) {
              stopped = true
              return
            }
            const entry = await stream.read()
            if (!entry) return
            // Resume the child under the last consumed parent entry, if any.
            if (index < resume || (index === resume && offsets.length === depth + 1)) continue
            if (index > resume) {
              visited++
              offsets.length = depth + 1
              offsets[depth] = index
            }
            if (!visibleName(entry.name)) continue
            const child = rel + '/' + entry.name
            if (entry.isDirectory() && depth < 30 && child.length < 1024) {
              offsets[depth + 1] ??= 0
              if (visited < maxEntries) await walk(dir, entry.name, child, depth + 1)
            } else if (index > resume) {
              await inspect(dir, child, entry)
            }
          }
        } finally {
          await stream.close()
        }
      } finally {
        await dir.close()
      }
    }

    await walk(volume, 'generated', 'generated', 0)
  } finally {
    await volume.close()
  }
  if (stopped) return { candidates: [], visited, stopped, nextCursor: args.cursor }
  candidates.sort((a, b) => lastUse(a) - lastUse(b) || a.ino - b.ino)
  if (candidates.length > maxFiles) {
    // Page *within* this window before advancing, even if earlier files stay on disk.
    candidates.length = maxFiles
    const last = candidates[maxFiles - 1]
    const nextCursor = JSON.stringify({ offsets: start.offsets, after: [lastUse(last), last.ino] })
    return { candidates, visited, stopped, nextCursor }
  }
  const nextCursor = visited === maxEntries ? JSON.stringify({ offsets }) : undefined
  return { candidates, visited, stopped, nextCursor }
}
