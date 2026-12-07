/**
 * Async file-lock, symlink-safe IO, and fail-closed roster persistence helpers
 * for `RemoteSwarmRuntime` (OCV5-835 / OCV5-945).
 */
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { join, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  SWARM_FILE_LOCK_DEFAULT_WAIT_MS,
  SWARM_FILE_LOCK_STALE_MS,
  withVerifiedSwarmFileMutex,
} from './swarmFileMutex.js'

export interface RemoteSwarmLocation {
  readonly brainDir: string
  readonly swarmId: string
  readonly swarmDir: string
}

export interface RosterMemberRecord {
  conversation_id: string
  role: 'coordinator' | 'worker' | 'verifier' | 'narrator' | 'monitor'
  model: string
  phase: 'RUNNING' | 'WAITING' | 'STOPPED' | 'KILLED'
  wake_mode: 'mentions' | 'all'
  wait_since: number
  last_read_seq: number
  last_completed_seq?: number
  killed: boolean
  channels: string[]
  read_only?: boolean
  brief_seq?: number
  brief_byte_offset?: number
  workspace?: {
    mode: 'inherit' | 'share' | 'branch'
    path?: string
    branch?: string
  }
  added_by?: string
}

export interface RosterChannelRecord {
  topic?: string
  creator?: string
  archived?: boolean
}

export interface RosterPendingAddRecord {
  op_id: string
  created_at: number
}

export interface RosterPlaybookPolicyRecord {
  id: string
  coordinator_read_only?: boolean
  all_workers_read_only?: boolean
  read_only_roles?: string[]
}

export interface RosterFile {
  runtime?: 'remote'
  title: string
  session_key?: string
  workspace_cwd?: string
  playbook_policy?: RosterPlaybookPolicyRecord
  members: Record<string, RosterMemberRecord>
  channels: Record<string, RosterChannelRecord>
  pending_adds?: Record<string, RosterPendingAddRecord>
}

export interface BoardPostRecord {
  seq: number
  agent: string
  channel: string
  text: string
  time: string
  kind?: string
  request_id?: string
  control?: Record<string, unknown>
}

export const BOARD_LOCK_MAX_WAIT_MS = SWARM_FILE_LOCK_DEFAULT_WAIT_MS
export const BOARD_LOCK_STALE_MS = SWARM_FILE_LOCK_STALE_MS
export const ROSTER_LOCK_MAX_WAIT_MS = SWARM_FILE_LOCK_DEFAULT_WAIT_MS
export const ROSTER_LOCK_STALE_MS = SWARM_FILE_LOCK_STALE_MS

export function formatBoardTimestamp(now = new Date()): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  const payload = JSON.stringify(data, null, 2)
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      /* ignore cleanup failure */
    }
    throw err
  }
}

export function assertSafeSwarmDir(location: RemoteSwarmLocation): { dev: number; ino: number } {
  const rootStat = lstatSync(location.brainDir)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
  }
  const realRoot = realpathSync(location.brainDir)
  let cur = location.brainDir
  let lastStat = rootStat
  for (const seg of [location.swarmId, '.system_generated', 'swarm']) {
    cur = join(cur, seg)
    const st = lstatSync(cur)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
    }
    lastStat = st
  }
  const realSwarm = realpathSync(cur)
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
  if (!realSwarm.startsWith(prefix)) {
    throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
  }
  return { dev: lastStat.dev, ino: lastStat.ino }
}

export interface SwarmFileStat {
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

function getErrCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const c = (err as { code?: unknown }).code
    return typeof c === 'string' ? c : undefined
  }
  return undefined
}

export function safeCloseFd(fd: number | null): void {
  if (fd === null) return
  try {
    closeSync(fd)
  } catch (err) {
    void err
  }
}

export function statRegularFileOrNull(filePath: string, symlinkErr: string): SwarmFileStat | null {
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(symlinkErr)
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs }
  } catch (err: unknown) {
    const code = getErrCode(err)
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') throw new Error(symlinkErr)
    throw err
  }
}

export function openVerifiedRegularRdonly(
  filePath: string,
  symlinkErr: string,
): { fd: number; stat: SwarmFileStat } | null {
  const lst = statRegularFileOrNull(filePath, symlinkErr)
  if (!lst) return null
  const flags =
    fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  let fd: number | null = null
  try {
    fd = openSync(filePath, flags)
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      safeCloseFd(fd)
      throw new Error(symlinkErr)
    }
    return {
      fd,
      stat: { dev: fst.dev, ino: fst.ino, size: fst.size, mtimeMs: fst.mtimeMs, ctimeMs: fst.ctimeMs },
    }
  } catch (err: unknown) {
    safeCloseFd(fd)
    if (getErrCode(err) === 'ENOENT') return null
    if (getErrCode(err) === 'ELOOP') throw new Error(symlinkErr)
    throw err
  }
}

export function probeSwarmRosterStat(location: RemoteSwarmLocation): SwarmFileStat | null {
  try {
    assertSafeSwarmDir(location)
    return statRegularFileOrNull(join(location.swarmDir, 'members.json'), 'SWARM_ROSTER_SYMLINK_REJECTED')
  } catch (err: unknown) {
    const code = getErrCode(err)
    if (code === 'ENOENT') return null
    if (err instanceof Error && err.message.startsWith('SWARM_')) throw err
    throw new Error(`SWARM_ROSTER_IO_ERROR:${code ?? 'UNKNOWN'}:${err instanceof Error ? err.message : String(err)}`)
  }
}

export function assertSafeBoardDir(swarmDir: string): void {
  const dirStat = lstatSync(swarmDir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('SWARM_DIR_SYMLINK_REJECTED')
  }
}

export function probeSwarmBoardStat(swarmDir: string): { boardPath: string; stat: SwarmFileStat | null } {
  assertSafeBoardDir(swarmDir)
  const boardPath = join(swarmDir, 'board.jsonl')
  return { boardPath, stat: statRegularFileOrNull(boardPath, 'SWARM_BOARD_SYMLINK_REJECTED') }
}

export function appendBoardLineNoSymlink(
  swarmDir: string,
  line: string,
  opts?: { onRecordOffset?: (offset: number) => void },
): number {
  const boardPath = join(swarmDir, 'board.jsonl')
  let fd: number | null = null
  try {
    const flags =
      fsConstants.O_RDWR |
      fsConstants.O_APPEND |
      fsConstants.O_CREAT |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    fd = openSync(boardPath, flags, 0o600)
    const fst = fstatSync(fd)
    if (!fst.isFile()) throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
    let payload = line
    let recordOffset = fst.size
    if (fst.size > 0) {
      const tailByte = readFdSlice(fd, fst.size - 1, 1)
      if (tailByte.length === 1 && tailByte[0] !== 0x0a) {
        payload = `\n${line}`
        recordOffset = fst.size + 1
      }
    }
    const expectedBytes = Buffer.byteLength(payload, 'utf8')
    const written = writeSync(fd, payload, null, 'utf8')
    if (written !== expectedBytes) {
      throw new Error(`SWARM_BOARD_SHORT_WRITE:${written}/${expectedBytes}`)
    }
    opts?.onRecordOffset?.(recordOffset)
    return written
  } catch (err: unknown) {
    if (getErrCode(err) === 'ELOOP') throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
    throw err
  } finally {
    safeCloseFd(fd)
  }
}

export const DEFAULT_MAX_REMOTE_BOARD_READ_BYTES = 2 * 1024 * 1024

export function readBoardPostsFromDisk(
  swarmDir: string,
  maxBytes: number = DEFAULT_MAX_REMOTE_BOARD_READ_BYTES,
): BoardPostRecord[] {
  const boardPath = join(swarmDir, 'board.jsonl')
  const opened = openVerifiedRegularRdonly(boardPath, 'SWARM_BOARD_SYMLINK_REJECTED')
  if (!opened) return []
  let raw = ''
  try {
    if (opened.stat.size <= 0) return []
    const cap = Math.max(4096, maxBytes)
    if (opened.stat.size <= cap) {
      raw = readFileSync(opened.fd, 'utf8')
    } else {
      const startOffset = opened.stat.size - cap
      const buf = Buffer.allocUnsafe(cap)
      let offset = 0
      while (offset < cap) {
        const n = readSync(opened.fd, buf, offset, cap - offset, startOffset + offset)
        if (n <= 0) break
        offset += n
      }
      const chunk = buf.subarray(0, offset).toString('utf8')
      const nl = chunk.indexOf('\n')
      raw = nl >= 0 ? chunk.slice(nl + 1) : ''
    }
  } finally {
    safeCloseFd(opened.fd)
  }
  const posts: BoardPostRecord[] = []
  for (const line of raw.split('\n')) {
    const parsed = parseSingleBoardLine(line.trim(), posts.length + 1)
    if (parsed) posts.push(parsed.post)
  }
  return posts
}

export function parseSingleBoardLine(
  trimmed: string,
  fallbackSeq: number,
): { post: BoardPostRecord; hasExplicitSeq: boolean } | null {
  if (!trimmed) return null
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>
    if (!obj || typeof obj !== 'object') return null
    const hasExplicitSeq = typeof obj.seq === 'number' && Number.isFinite(obj.seq)
    const seq = hasExplicitSeq ? Math.floor(obj.seq as number) : fallbackSeq
    return {
      hasExplicitSeq,
      post: {
        seq,
        agent: typeof obj.agent === 'string' && obj.agent.trim() ? obj.agent.trim() : 'unknown',
        channel: typeof obj.channel === 'string' && obj.channel.trim() ? obj.channel.trim() : 'main',
        text: typeof obj.text === 'string' ? obj.text : '',
        time: typeof obj.time === 'string' ? obj.time : formatBoardTimestamp(),
        ...(typeof obj.kind === 'string' ? { kind: obj.kind } : {}),
        ...(typeof obj.request_id === 'string' ? { request_id: obj.request_id } : {}),
        ...(obj.control && typeof obj.control === 'object' && !Array.isArray(obj.control)
          ? { control: obj.control as Record<string, unknown> }
          : {}),
      },
    }
  } catch {
    return null
  }
}

export function parseUnterminatedTrailingBoardSlice(
  rawSlice: Buffer,
  fallbackSeq: number,
): BoardPostRecord | null {
  if (rawSlice.length === 0 || rawSlice.length > 4 * 1024 * 1024) return null
  const trimmed = rawSlice.toString('utf8').trim()
  if (!trimmed) return null
  return parseSingleBoardLine(trimmed, fallbackSeq)?.post ?? null
}

export function readFdSliceInto(fd: number, target: Buffer, start: number, len: number): Buffer {
  let off = 0
  while (off < len) {
    const n = readSync(fd, target, off, len - off, start + off)
    if (n <= 0) break
    off += n
  }
  return target.subarray(0, off)
}

function readFdSlice(fd: number, start: number, len: number): Buffer {
  return readFdSliceInto(fd, Buffer.allocUnsafe(len), start, len)
}

export function readBoardHeadSeqFromDisk(swarmDir: string): number {
  assertSafeBoardDir(swarmDir)
  const opened = openVerifiedRegularRdonly(join(swarmDir, 'board.jsonl'), 'SWARM_BOARD_SYMLINK_REJECTED')
  if (!opened) return 0
  const { fd, stat: fst } = opened
  try {
    if (fst.size <= 0) return 0
    const headProbeRaw = readFdSlice(fd, 0, Math.min(fst.size, 64 * 1024)).toString('utf8')
    const firstNonEmptyLine = headProbeRaw.split('\n').map((l) => l.trim()).find((l) => l.length > 0)
    const firstLineExplicit =
      firstNonEmptyLine !== undefined && parseSingleBoardLine(firstNonEmptyLine, 1)?.hasExplicitSeq === true

    const tailLen = Math.min(fst.size, 64 * 1024)
    const tailStart = fst.size - tailLen
    const tailRaw = readFdSlice(fd, tailStart, tailLen).toString('utf8')
    const tailBody =
      tailStart > 0 ? (tailRaw.indexOf('\n') >= 0 ? tailRaw.slice(tailRaw.indexOf('\n') + 1) : '') : tailRaw
    let tailMaxSeq = 0
    let tailParsedCount = 0
    let allTailExplicit = true
    let tailLineIdx = 0
    for (const line of tailBody.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      tailLineIdx += 1
      const parsed = parseSingleBoardLine(trimmed, tailLineIdx)
      if (!parsed) continue
      tailParsedCount += 1
      if (!parsed.hasExplicitSeq) allTailExplicit = false
      if (parsed.post.seq > tailMaxSeq) tailMaxSeq = parsed.post.seq
    }
    if (tailStart === 0 || (firstLineExplicit && tailParsedCount > 0 && allTailExplicit)) return tailMaxSeq

    const CHUNK = 256 * 1024
    const maxLineBytes = 4 * 1024 * 1024
    const decoder = new StringDecoder('utf8')
    let carry = ''
    let skippingOversizedLine = false
    let pos = 0
    let approxLine = 0
    let highestSeq = tailMaxSeq
    while (pos < fst.size) {
      const chunk = readFdSlice(fd, pos, Math.min(CHUNK, fst.size - pos))
      if (chunk.length === 0) break
      pos += chunk.length
      let incoming = decoder.write(chunk) + (pos >= fst.size ? decoder.end() : '')
      if (skippingOversizedLine) {
        const nlIdx = incoming.indexOf('\n')
        if (nlIdx < 0) continue
        skippingOversizedLine = false
        approxLine += 1
        incoming = incoming.slice(nlIdx + 1)
      }
      const lines = (carry + incoming).split('\n')
      carry = pos < fst.size ? (lines.pop() ?? '') : ''
      if (carry.length * 3 > maxLineBytes && Buffer.byteLength(carry, 'utf8') > maxLineBytes) {
        carry = ''
        skippingOversizedLine = true
      }
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        approxLine += 1
        if (Buffer.byteLength(trimmed, 'utf8') > maxLineBytes) continue
        const parsed = parseSingleBoardLine(trimmed, approxLine)
        if (parsed && parsed.post.seq > highestSeq) highestSeq = parsed.post.seq
      }
    }
    return highestSeq
  } finally {
    safeCloseFd(fd)
  }
}

export function readBoardPostsSinceSeq(
  swarmDir: string,
  sinceSeq: number,
  opts?: { maxPosts?: number; maxBytes?: number; filter?: (post: BoardPostRecord) => boolean },
): { posts: BoardPostRecord[]; hasMore: boolean; headSeq: number; lastScannedSeq: number } {
  assertSafeBoardDir(swarmDir)
  const maxPosts = Math.max(1, opts?.maxPosts ?? 256)
  const maxBytes = Math.max(16 * 1024, opts?.maxBytes ?? 2 * 1024 * 1024)
  const matchesFilter = opts?.filter ?? (() => true)
  const opened = openVerifiedRegularRdonly(join(swarmDir, 'board.jsonl'), 'SWARM_BOARD_SYMLINK_REJECTED')
  if (!opened) return { posts: [], hasMore: false, headSeq: 0, lastScannedSeq: sinceSeq }
  const { fd, stat: fst } = opened
  try {
    if (fst.size <= 0) return { posts: [], hasMore: false, headSeq: 0, lastScannedSeq: sinceSeq }
    const tailLen = Math.min(fst.size, Math.min(maxBytes, 512 * 1024))
    const tailStart = fst.size - tailLen
    const tailRaw = readFdSlice(fd, tailStart, tailLen).toString('utf8')
    const tailBody = tailStart > 0 ? (tailRaw.indexOf('\n') >= 0 ? tailRaw.slice(tailRaw.indexOf('\n') + 1) : '') : tailRaw
    const tailPosts: BoardPostRecord[] = []
    let firstTailHasExplicitSeq = false
    let allTailHaveExplicitSeq = true
    let lineIdx = 0
    for (const line of tailBody.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      lineIdx += 1
      const parsed = parseSingleBoardLine(trimmed, lineIdx)
      if (parsed) {
        if (tailPosts.length === 0) {
          firstTailHasExplicitSeq = parsed.hasExplicitSeq
        }
        if (!parsed.hasExplicitSeq) {
          allTailHaveExplicitSeq = false
        }
        tailPosts.push(parsed.post)
      }
    }
    const headSeq = tailPosts.reduce((m, p) => Math.max(m, p.seq), 0)
    // P2-08: Disable tail fast path whenever the tail slice lacks explicit `seq` (avoiding bogus
    // tail-relative fallback line numbers like `1` making `sinceSeq >= tailPosts[0].seq - 1` always true).
    if (
      tailStart === 0 ||
      (tailPosts.length > 0 &&
        firstTailHasExplicitSeq &&
        allTailHaveExplicitSeq &&
        sinceSeq >= tailPosts[0]!.seq - 1)
    ) {
      const collected: BoardPostRecord[] = []
      let hasMore = false
      let lastScannedSeq = sinceSeq
      for (const p of tailPosts) {
        if (p.seq <= sinceSeq) continue
        if (!matchesFilter(p)) {
          if (p.seq > lastScannedSeq) lastScannedSeq = p.seq
          continue
        }
        if (collected.length >= maxPosts) {
          hasMore = true
          break
        }
        collected.push(p)
        if (p.seq > lastScannedSeq) lastScannedSeq = p.seq
      }
      return { posts: collected, hasMore, headSeq, lastScannedSeq }
    }

    // Slow/early cursor precedes the tail window: stream forward in 256 KiB chunks from byte 0.
    const CHUNK = 256 * 1024
    const maxLineBytes = Math.max(maxBytes * 2, 4 * 1024 * 1024)
    const decoder = new StringDecoder('utf8')
    let carry = ''
    let skippingOversizedLine = false
    let pos = 0
    let approxLine = 0
    let collectedBytes = 0
    const collected: BoardPostRecord[] = []
    let hasMore = false
    let highestSeenSeq = headSeq
    let lastScannedSeq = sinceSeq

    outer: while (pos < fst.size) {
      const len = Math.min(CHUNK, fst.size - pos)
      const chunk = readFdSlice(fd, pos, len)
      if (chunk.length === 0) break
      pos += chunk.length
      let incoming = decoder.write(chunk) + (pos >= fst.size ? decoder.end() : '')
      if (skippingOversizedLine) {
        const nlIdx = incoming.indexOf('\n')
        if (nlIdx < 0) continue
        skippingOversizedLine = false
        approxLine += 1
        incoming = incoming.slice(nlIdx + 1)
      }
      const text = carry + incoming
      const lines = text.split('\n')
      carry = pos < fst.size ? (lines.pop() ?? '') : ''
      if (carry.length * 3 > maxLineBytes && Buffer.byteLength(carry, 'utf8') > maxLineBytes) {
        carry = ''
        skippingOversizedLine = true
      }
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        approxLine += 1
        const lineBytes = Buffer.byteLength(trimmed, 'utf8')
        if (lineBytes > maxLineBytes) continue
        const parsedRes = parseSingleBoardLine(trimmed, approxLine)
        if (!parsedRes) continue
        const parsed = parsedRes.post
        if (parsed.seq > highestSeenSeq) highestSeenSeq = parsed.seq
        if (parsed.seq <= sinceSeq) continue
        if (!matchesFilter(parsed)) {
          if (parsed.seq > lastScannedSeq) lastScannedSeq = parsed.seq
          continue
        }
        if (collected.length >= maxPosts || (collected.length > 0 && collectedBytes + lineBytes > maxBytes)) {
          hasMore = true
          break outer
        }
        collected.push(parsed)
        collectedBytes += lineBytes
        if (parsed.seq > lastScannedSeq) lastScannedSeq = parsed.seq
      }
    }
    return { posts: collected, hasMore, headSeq: highestSeenSeq, lastScannedSeq }
  } finally {
    safeCloseFd(fd)
  }
}

function lockErrorCodes(lockFileName: '.board.lock' | '.roster.lock') {
  return lockFileName === '.roster.lock'
    ? {
        symlink: 'SWARM_ROSTER_SYMLINK_REJECTED',
        timeout: 'SWARM_ROSTER_LOCK_TIMEOUT',
        defaultMaxWaitMs: ROSTER_LOCK_MAX_WAIT_MS,
        defaultStaleMs: ROSTER_LOCK_STALE_MS,
      }
    : {
        symlink: 'SWARM_BOARD_SYMLINK_REJECTED',
        timeout: 'SWARM_BOARD_LOCK_TIMEOUT',
        defaultMaxWaitMs: BOARD_LOCK_MAX_WAIT_MS,
        defaultStaleMs: BOARD_LOCK_STALE_MS,
      }
}

/**
 * In-process per-lock-file Promise queue + kernel `flock`-backed exclusive file mutex.
 * Never blocks the Node.js event loop (zero synchronous busy-wait).
 */
export function withAsyncSwarmFileLock<T>(
  location: RemoteSwarmLocation,
  lockFileName: '.board.lock' | '.roster.lock',
  fn: () => T | Promise<T>,
  opts?: { maxWaitMs?: number; staleMs?: number },
): Promise<T> {
  const codes = lockErrorCodes(lockFileName)
  let dirId = { dev: 0, ino: 0 }
  return withVerifiedSwarmFileMutex(
    {
      swarmDir: location.swarmDir,
      lockFileName,
      symlinkErrorCode: codes.symlink,
      timeoutErrorCode: codes.timeout,
      maxWaitMs: opts?.maxWaitMs ?? codes.defaultMaxWaitMs,
      staleMs: opts?.staleMs ?? codes.defaultStaleMs,
      beforeAcquire: () => {
        ensurePrivateDir(location.swarmDir)
        dirId = assertSafeSwarmDir(location)
      },
      afterAcquire: () => {
        const afterId = assertSafeSwarmDir(location)
        if (afterId.dev !== dirId.dev || afterId.ino !== dirId.ino) {
          throw new Error(codes.symlink)
        }
      },
    },
    fn,
  )
}

function makeDefaultCoordinatorRecord(swarmId: string, model: string): RosterMemberRecord {
  return {
    conversation_id: swarmId, role: 'coordinator', model, phase: 'RUNNING',
    wake_mode: 'mentions', wait_since: 0, last_read_seq: 0, last_completed_seq: 0, killed: false, channels: ['main'],
  }
}

function parseRosterPlaybookPolicy(raw: unknown): RosterPlaybookPolicyRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return undefined
  const roles = Array.isArray(rec.read_only_roles)
    ? rec.read_only_roles.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim().toLowerCase())
    : undefined
  return {
    id,
    ...(rec.coordinator_read_only === true ? { coordinator_read_only: true } : {}),
    ...(rec.all_workers_read_only === true ? { all_workers_read_only: true } : {}),
    ...(roles ? { read_only_roles: roles } : {}),
  }
}

/**
 * Strictly read `members.json` with `O_NOFOLLOW` and dev/ino verification.
 * Returns `null` ONLY on `ENOENT`. Any symlink, corrupt JSON, or IO error throws fail-closed.
 */
export function readRosterStrict(
  location: RemoteSwarmLocation,
  opts?: { defaultModel?: string; sessionKey?: string; workspaceCwd?: string },
): RosterFile | null {
  const membersPath = join(location.swarmDir, 'members.json')
  let raw = ''
  let fd: number | null = null
  try {
    const opened = openVerifiedRegularRdonly(membersPath, 'SWARM_ROSTER_SYMLINK_REJECTED')
    if (!opened) return null
    fd = opened.fd
    raw = readFileSync(fd, 'utf8')
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'SWARM_ROSTER_SYMLINK_REJECTED') throw err
    const code = getErrCode(err) ?? 'UNKNOWN'
    throw new Error(`SWARM_ROSTER_IO_ERROR:${code}:${err instanceof Error ? err.message : String(err)}`)
  } finally {
    safeCloseFd(fd)
  }

  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (err) {
    throw new Error(`SWARM_ROSTER_CORRUPT:${err instanceof Error ? err.message : String(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SWARM_ROSTER_CORRUPT:root_not_object')
  }
  const obj = parsed as Record<string, unknown>
  if (!obj.members || typeof obj.members !== 'object' || Array.isArray(obj.members)) {
    throw new Error('SWARM_ROSTER_CORRUPT:members_not_object')
  }
  if (obj.channels !== undefined && (!obj.channels || typeof obj.channels !== 'object' || Array.isArray(obj.channels))) {
    throw new Error('SWARM_ROSTER_CORRUPT:channels_not_object')
  }
  if (obj.pending_adds !== undefined && (!obj.pending_adds || typeof obj.pending_adds !== 'object' || Array.isArray(obj.pending_adds))) {
    throw new Error('SWARM_ROSTER_CORRUPT:pending_adds_not_object')
  }

  const members: Record<string, RosterMemberRecord> = { ...(obj.members as Record<string, RosterMemberRecord>) }
  const channels: Record<string, RosterChannelRecord> = obj.channels
    ? { ...(obj.channels as Record<string, RosterChannelRecord>) }
    : { main: { topic: '主频道' } }
  if (!channels.main) channels.main = { topic: '主频道' }
  if (!members.coordinator) members.coordinator = makeDefaultCoordinatorRecord(location.swarmId, opts?.defaultModel ?? '')
  const pendingAdds = obj.pending_adds ? { ...(obj.pending_adds as Record<string, RosterPendingAddRecord>) } : undefined
  const sessionKey = typeof obj.session_key === 'string' && obj.session_key.trim() ? obj.session_key.trim() : opts?.sessionKey
  const workspaceCwd = typeof obj.workspace_cwd === 'string' && obj.workspace_cwd.trim() ? obj.workspace_cwd.trim() : opts?.workspaceCwd
  const playbookPolicy = parseRosterPlaybookPolicy(obj.playbook_policy)

  return {
    runtime: 'remote',
    title: typeof obj.title === 'string' && obj.title.trim() ? obj.title : '蜂群协作',
    ...(sessionKey ? { session_key: sessionKey } : {}),
    ...(workspaceCwd ? { workspace_cwd: workspaceCwd } : {}),
    ...(playbookPolicy ? { playbook_policy: playbookPolicy } : {}),
    members,
    channels,
    ...(pendingAdds && Object.keys(pendingAdds).length > 0 ? { pending_adds: pendingAdds } : {}),
  }
}

/** Read an existing `members.json` strictly or initialize a brand-new roster ONLY on `ENOENT`. */
export function readOrInitRosterStrict(
  location: RemoteSwarmLocation,
  init: { model: string; sessionKey?: string; workspaceCwd?: string },
): { roster: RosterFile; initialized: boolean } {
  ensurePrivateDir(location.swarmDir)
  assertSafeSwarmDir(location)
  const existing = readRosterStrict(location, {
    defaultModel: init.model, sessionKey: init.sessionKey, workspaceCwd: init.workspaceCwd,
  })
  if (existing) return { roster: existing, initialized: false }
  const fresh: RosterFile = {
    runtime: 'remote',
    title: '蜂群协作',
    ...(init.sessionKey ? { session_key: init.sessionKey } : {}),
    ...(init.workspaceCwd ? { workspace_cwd: init.workspaceCwd } : {}),
    members: { coordinator: makeDefaultCoordinatorRecord(location.swarmId, init.model) },
    channels: { main: { topic: '主频道' } },
  }
  atomicWriteJson(join(location.swarmDir, 'members.json'), fresh)
  return { roster: fresh, initialized: true }
}
