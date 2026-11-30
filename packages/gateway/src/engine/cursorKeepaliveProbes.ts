import type { Dirent, Stats } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { CursorTranscriptFileStamp, CursorTranscriptFingerprint } from './cursorResumeId.js'

export const CURSOR_EPHEMERAL_HOME_PREFIX = 'openclaude-cursor.'

export type ProcStatEntry = { pid: number; ppid: number; ticks: number }

/** Parse /proc/<pid>/stat. Fields 14-17 are utime+stime+cutime+cstime (clock ticks). */
export function parseProcStat(raw: string, fallbackPid: number): ProcStatEntry | null {
  const close = raw.lastIndexOf(')')
  if (close < 0) return null
  const pid = Number(raw.slice(0, raw.indexOf(' ')).trim())
  const rest = raw.slice(close + 2).trim().split(/\s+/)
  const ppid = Number(rest[1])
  const utime = Number(rest[11])
  const stime = Number(rest[12])
  const cutime = Number(rest[13])
  const cstime = Number(rest[14])
  if (![pid, ppid, utime, stime, cutime, cstime].every(Number.isFinite)) return null
  return {
    pid: pid > 0 ? pid : fallbackPid,
    ppid,
    ticks: utime + stime + cutime + cstime,
  }
}

export function isSafeEphemeralCursorPath(resolved: string): boolean {
  const parts = resolved.split('/')
  // Wrapper hardcodes /tmp/openclaude-cursor.XXXXXXXX
  return (
    parts.length >= 3 &&
    parts[1] === 'tmp' &&
    parts[2]!.startsWith(CURSOR_EPHEMERAL_HOME_PREFIX)
  )
}

export function findGrownTranscriptFiles(
  prev: CursorTranscriptFingerprint | null,
  next: CursorTranscriptFingerprint | null,
): Array<{ rel: string; size: number; mtimeMs: number }> {
  if (!next) return []
  const grown: Array<{ rel: string; size: number; mtimeMs: number }> = []
  for (const [rel, stamp] of Object.entries(next.files)) {
    const old = prev?.files[rel]
    if (!old || stamp.size > old.size || stamp.mtimeMs > old.mtimeMs) {
      grown.push({ rel, size: stamp.size, mtimeMs: stamp.mtimeMs })
    }
  }
  grown.sort((a, b) => b.size - a.size || b.mtimeMs - a.mtimeMs)
  return grown
}

async function readProcStatEntryAsync(pid: number): Promise<ProcStatEntry | null> {
  try {
    return parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'), pid)
  } catch (err) {
    void err
    return null
  }
}

async function readAllProcStatsAsync(): Promise<Map<number, ProcStatEntry>> {
  const out = new Map<number, ProcStatEntry>()
  let names: string[]
  try {
    names = await readdir('/proc')
  } catch (err) {
    void err
    return out
  }
  const numericPids = names.filter((n) => /^[0-9]+$/.test(n)).map(Number)
  const entries = await Promise.all(numericPids.map((pid) => readProcStatEntryAsync(pid)))
  for (const entry of entries) {
    if (entry) out.set(entry.pid, entry)
  }
  return out
}

function collectDescendantPidsFromStats(
  rootPid: number,
  stats: Map<number, ProcStatEntry>,
): number[] {
  const children = new Map<number, number[]>()
  for (const entry of stats.values()) {
    const list = children.get(entry.ppid)
    if (list) list.push(entry.pid)
    else children.set(entry.ppid, [entry.pid])
  }
  const out: number[] = []
  const stack = [rootPid]
  const seen = new Set<number>()
  while (stack.length > 0) {
    const pid = stack.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    out.push(pid)
    const kids = children.get(pid)
    if (kids) {
      for (const child of kids) stack.push(child)
    }
  }
  return out
}

/**
 * Sum CPU ticks for `rootPid` and every descendant via ppid (not pgid).
 * oc-cursor `setsid` puts the CLI in a different process group, so a pgid
 * sum would miss the actual agent tree.
 */
export async function readProcTreeCpuTicksAsync(rootPid: number): Promise<number | null> {
  try {
    if (!Number.isFinite(rootPid) || rootPid <= 0) return null
    const stats = await readAllProcStatsAsync()
    if (!stats.has(rootPid)) return null
    let sum = 0
    for (const pid of collectDescendantPidsFromStats(rootPid, stats)) {
      const entry = stats.get(pid)
      if (entry) sum += entry.ticks
    }
    return sum
  } catch (err) {
    void err
    return null
  }
}

async function readProcEnvironValueAsync(pid: number, key: string): Promise<string | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/environ`)
    const prefix = `${key}=`
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
    for (const part of text.split('\0')) {
      if (part.startsWith(prefix)) return part.slice(prefix.length)
    }
  } catch (err) {
    void err
  }
  return undefined
}

async function isUsableTranscriptsDirAsync(dir: string): Promise<boolean> {
  if (!isAbsolute(dir)) return false
  try {
    const info = await lstat(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) return false
    const resolved = await realpath(dir)
    return isSafeEphemeralCursorPath(resolved) && resolved.split('/').includes('agent-transcripts')
  } catch (err) {
    void err
    return false
  }
}

async function findTranscriptsDirUnderHomeAsync(home: string): Promise<string | null> {
  if (!isAbsolute(home)) return null
  try {
    const homeInfo = await lstat(home)
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) return null
    const resolvedHome = await realpath(home)
    if (!isSafeEphemeralCursorPath(resolvedHome)) return null
    const projects = join(resolvedHome, '.cursor', 'projects')
    const names = await readdir(projects)
    for (const name of names) {
      const candidate = join(projects, name, 'agent-transcripts')
      if (await isUsableTranscriptsDirAsync(candidate)) return candidate
    }
  } catch (err) {
    void err
    return null
  }
  return null
}

async function resolveCursorTranscriptsDirAsync(rootPid: number): Promise<string | null> {
  try {
    const pids = collectDescendantPidsFromStats(rootPid, await readAllProcStatsAsync())
    for (const pid of pids) {
      const direct = await readProcEnvironValueAsync(pid, 'AGENT_TRANSCRIPTS')
      if (direct && (await isUsableTranscriptsDirAsync(direct))) return await realpath(direct)
    }
    for (const pid of pids) {
      const home = await readProcEnvironValueAsync(pid, 'HOME')
      if (!home) continue
      const found = await findTranscriptsDirUnderHomeAsync(home)
      if (found) return found
    }
  } catch (err) {
    void err
    return null
  }
  return null
}

async function walkTranscriptDirAsync(
  current: string,
  rel: string,
  files: Record<string, CursorTranscriptFileStamp>,
): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(current, { withFileTypes: true })
  } catch (err) {
    void err
    return
  }
  for (const entry of entries) {
    if (entry.name === '.' || entry.name === '..') continue
    const full = join(current, entry.name)
    const key = rel ? `${rel}/${entry.name}` : entry.name
    let st: Stats
    try {
      st = await lstat(full)
    } catch (err) {
      void err
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) await walkTranscriptDirAsync(full, key, files)
    else if (st.isFile()) files[key] = { size: st.size, mtimeMs: st.mtimeMs }
  }
}

export async function readKeepaliveTranscriptFingerprintAsync(
  rootPid: number,
  cachedDir: { value: string | null },
): Promise<CursorTranscriptFingerprint | null> {
  try {
    let dir = cachedDir.value
    if (!dir || !(await isUsableTranscriptsDirAsync(dir))) {
      dir = await resolveCursorTranscriptsDirAsync(rootPid)
      cachedDir.value = dir
    }
    if (!dir) return null
    const files: Record<string, CursorTranscriptFileStamp> = {}
    await walkTranscriptDirAsync(dir, '', files)
    return { files }
  } catch (err) {
    void err
    return null
  }
}
