/**
 * Streaming initial-brief lookup and O(1) byte-offset brief reader for `RemoteSwarmRuntime`
 * (OCV5-945 R2-07 & R2-08).
 *
 * Extracted from `remoteSwarmLocks.ts` so `remoteSwarmLocks.ts` stays well below its orange-zone
 * file-size baseline while reusing its symlink-verified fd helpers with zero new syncIo calls.
 */
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { extractSwarmMentions } from '@openclaude/protocol'
import {
  type BoardPostRecord,
  assertSafeBoardDir,
  openVerifiedRegularRdonly,
  parseSingleBoardLine,
  parseUnterminatedTrailingBoardSlice,
  readFdSliceInto,
  safeCloseFd,
} from './remoteSwarmLocks.js'

function firstMentionExactWorker(text: string, workerLower: string): boolean {
  const first = extractSwarmMentions(text)[0]?.toLowerCase() ?? ''
  return (
    Boolean(first) &&
    first !== 'all' &&
    !first.startsWith('#') &&
    first !== 'coordinator' &&
    first === workerLower
  )
}

export function firstMentionTargetsLegacyWorker(text: string, workerLower: string): boolean {
  const first = extractSwarmMentions(text)[0]?.toLowerCase() ?? ''
  if (!first || first === 'all' || first.startsWith('#') || first === 'coordinator') return false
  return (
    first === workerLower ||
    (workerLower.startsWith(`${first}-`) && /^\d+$/.test(workerLower.slice(first.length + 1)))
  )
}

function classifyBriefCandidateForWorker(
  parsed: BoardPostRecord,
  workerLower: string,
  knownMember: boolean,
  validPostsSeen: number,
  allowedLegacySenders: ReadonlySet<string>,
): 'authoritative' | 'legacy' | null {
  if (parsed.kind?.trim().toLowerCase() === 'brief') {
    return firstMentionExactWorker(parsed.text, workerLower) ? 'authoritative' : null
  }
  if (!knownMember || validPostsSeen > 128 || parsed.kind !== undefined) return null
  if (!allowedLegacySenders.has(parsed.agent.toLowerCase())) return null
  return firstMentionTargetsLegacyWorker(parsed.text, workerLower) ? 'legacy' : null
}

function readSingleBriefAtOffset(
  fd: number,
  fileSize: number,
  offset: number,
  workerLower: string,
  expectedSeq: number | undefined,
  chunkBuf: Buffer,
): BoardPostRecord | null {
  if (offset < 0 || offset >= fileSize) return null
  const decoder = new StringDecoder('utf8')
  let acc = ''
  let pos = offset
  const maxEnd = Math.min(fileSize, offset + 4 * 1024 * 1024)
  while (pos < maxEnd) {
    const slice = readFdSliceInto(fd, chunkBuf, pos, Math.min(chunkBuf.length, maxEnd - pos))
    if (slice.length === 0) break
    pos += slice.length
    const text = decoder.write(slice) + (pos >= maxEnd ? decoder.end() : '')
    const nl = text.indexOf('\n')
    if (nl >= 0) {
      acc += text.slice(0, nl)
      break
    }
    acc += text
  }
  const parsed = parseSingleBoardLine(acc.trim(), expectedSeq ?? 1)?.post
  if (!parsed || parsed.kind?.trim().toLowerCase() !== 'brief') return null
  if (expectedSeq !== undefined && parsed.seq !== expectedSeq) return null
  return firstMentionExactWorker(parsed.text, workerLower) ? parsed : null
}

function streamBriefFromFd(
  fd: number,
  scanLimit: number,
  workerLower: string,
  knownMember: boolean,
  allowedLegacySenders: ReadonlySet<string>,
  chunkBuf: Buffer,
): BoardPostRecord | null {
  const decoder = new StringDecoder('utf8')
  let carry = ''
  let pos = 0
  let approxLine = 0
  let validPostsSeen = 0
  let legacyCandidate: BoardPostRecord | null = null
  while (pos < scanLimit) {
    const chunk = readFdSliceInto(fd, chunkBuf, pos, Math.min(chunkBuf.length, scanLimit - pos))
    if (chunk.length === 0) break
    pos += chunk.length
    const lines = (carry + decoder.write(chunk) + (pos >= scanLimit ? decoder.end() : '')).split('\n')
    carry = pos < scanLimit ? (lines.pop() ?? '') : ''
    if (carry.length > 4 * 1024 * 1024) carry = ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.length > 4 * 1024 * 1024) {
        if (trimmed) approxLine += 1
        continue
      }
      approxLine += 1
      const parsed = parseSingleBoardLine(trimmed, approxLine)?.post
      if (!parsed) continue
      validPostsSeen += 1
      const match = classifyBriefCandidateForWorker(
        parsed,
        workerLower,
        knownMember,
        validPostsSeen,
        allowedLegacySenders,
      )
      if (match === 'authoritative') return parsed
      if (match === 'legacy' && legacyCandidate === null) legacyCandidate = parsed
    }
  }
  return legacyCandidate
}

/** B08 / R2-07: O(1) offset lookup + constant-64KiB-buffer streaming forward scan to EOF (no 16MiB truncation). */
export function scanInitialBriefForWorkerFromDisk(
  swarmDir: string,
  workerName: string,
  opts?: {
    knownMember?: boolean
    addedBy?: string
    briefSeq?: number
    briefByteOffset?: number
    maxScanBytes?: number
  },
): BoardPostRecord | null {
  assertSafeBoardDir(swarmDir)
  const workerLower = workerName.trim().toLowerCase()
  if (!workerLower) return null
  const opened = openVerifiedRegularRdonly(
    join(swarmDir, 'board.jsonl'),
    'SWARM_BOARD_SYMLINK_REJECTED',
  )
  if (!opened) return null
  const { fd, stat: fst } = opened
  const chunkBuf = Buffer.allocUnsafe(64 * 1024)
  try {
    if (typeof opts?.briefByteOffset === 'number' && Number.isFinite(opts.briefByteOffset)) {
      const direct = readSingleBriefAtOffset(
        fd,
        fst.size,
        Math.floor(opts.briefByteOffset),
        workerLower,
        opts.briefSeq,
        chunkBuf,
      )
      if (direct) return direct
    }
    const scanLimit =
      opts?.maxScanBytes !== undefined
        ? Math.min(fst.size, Math.max(64 * 1024, opts.maxScanBytes))
        : fst.size
    const allowedLegacySenders = new Set([
      'coordinator',
      ...(opts?.addedBy ? [opts.addedBy.trim().toLowerCase()] : []),
    ])
    return streamBriefFromFd(
      fd,
      scanLimit,
      workerLower,
      opts?.knownMember === true,
      allowedLegacySenders,
      chunkBuf,
    )
  } finally {
    safeCloseFd(fd)
  }
}

export function indexBriefPostIntoMap(
  briefMap: Map<string, BoardPostRecord>,
  post: BoardPostRecord,
  maxBriefs: number,
): void {
  if (post.kind?.trim().toLowerCase() !== 'brief') return
  const first = extractSwarmMentions(post.text)[0]?.toLowerCase() ?? ''
  if (!first || first === 'all' || first === 'coordinator' || first.startsWith('#')) return
  if (briefMap.has(first) || briefMap.size >= maxBriefs) return
  briefMap.set(first, post)
}

function pushScannedPost(
  parsed: BoardPostRecord,
  ring: BoardPostRecord[],
  briefs: Map<string, BoardPostRecord>,
  maxTailPosts: number,
  maxBriefs: number,
): boolean {
  indexBriefPostIntoMap(briefs, parsed, maxBriefs)
  ring.push(parsed)
  if (ring.length > maxTailPosts * 2) {
    ring.splice(0, ring.length - maxTailPosts)
    return true
  }
  return false
}

export interface StreamedBoardRangeResult {
  readonly posts: BoardPostRecord[]
  readonly headSeq: number
  readonly approxLineCount: number
  readonly briefs: Map<string, BoardPostRecord>
  readonly byteOffset: number
  readonly observedSize: number
  readonly mtimeMs: number
  readonly trailingPost: BoardPostRecord | null
  readonly evictedInScan: boolean
}

function scanBoardRangeFd(
  fd: number,
  fileSize: number,
  mtimeMs: number,
  opts: {
    startOffset: number
    startApproxLine: number
    maxTailPosts: number
    maxBriefs: number
    targetBriefs?: Map<string, BoardPostRecord>
  },
): StreamedBoardRangeResult {
  const chunkBuf = Buffer.allocUnsafe(64 * 1024)
  const ring: BoardPostRecord[] = []
  const briefs = opts.targetBriefs ?? new Map<string, BoardPostRecord>()
  let carryChunks: Buffer[] = []
  let carryBytes = 0
  let skippingOversized = false
  let evicted = false
  let pos = Math.max(0, opts.startOffset)
  let consumedBytes = pos
  let approxLine = opts.startApproxLine
  let headSeq = 0
  while (pos < fileSize) {
    const slice = readFdSliceInto(fd, chunkBuf, pos, Math.min(chunkBuf.length, fileSize - pos))
    if (slice.length === 0) break
    const chunkBaseOffset = pos
    pos += slice.length
    let start = 0
    for (;;) {
      const nl = slice.indexOf(0x0a, start)
      if (nl < 0) {
        const rem = slice.subarray(start)
        if (!skippingOversized && rem.length > 0) {
          if (carryBytes + rem.length > 4 * 1024 * 1024) {
            carryChunks = []
            carryBytes = 0
            skippingOversized = true
            evicted = true
          } else {
            carryChunks.push(Buffer.from(rem))
            carryBytes += rem.length
          }
        }
        break
      }
      const seg = slice.subarray(start, nl)
      start = nl + 1
      consumedBytes = chunkBaseOffset + start
      if (skippingOversized) {
        skippingOversized = false
        approxLine += 1
        continue
      }
      const lineStr =
        carryChunks.length === 0
          ? seg.toString('utf8').trim()
          : Buffer.concat([...carryChunks, seg], carryBytes + seg.length).toString('utf8').trim()
      carryChunks = []
      carryBytes = 0
      if (!lineStr) continue
      approxLine += 1
      if (lineStr.length > 4 * 1024 * 1024) {
        evicted = true
        continue
      }
      const parsed = parseSingleBoardLine(lineStr, approxLine)?.post
      if (!parsed) continue
      if (parsed.seq > headSeq) headSeq = parsed.seq
      if (pushScannedPost(parsed, ring, briefs, opts.maxTailPosts, opts.maxBriefs)) {
        evicted = true
      }
    }
  }
  const trailingPost =
    !skippingOversized && carryChunks.length > 0
      ? parseUnterminatedTrailingBoardSlice(Buffer.concat(carryChunks, carryBytes), approxLine + 1)
      : null
  if (ring.length > opts.maxTailPosts) evicted = true
  const posts = ring.length > opts.maxTailPosts ? ring.slice(ring.length - opts.maxTailPosts) : ring
  return {
    posts,
    headSeq,
    approxLineCount: approxLine,
    briefs,
    byteOffset: consumedBytes,
    observedSize: fileSize,
    mtimeMs,
    trailingPost,
    evictedInScan: evicted,
  }
}

/**
 * Stream `board.jsonl` from `startOffset` to EOF using a fixed 64 KiB read buffer (never
 * allocating `fileSize - startOffset` in memory), preserving cross-chunk lines, capping single
 * lines at 4 MiB, and anchoring `byteOffset` strictly at the last `\n`.
 */
export function streamBoardRangeFromDisk(
  swarmDir: string,
  opts: {
    expected?: { dev: number; ino: number }
    startOffset?: number
    startApproxLine?: number
    maxTailPosts: number
    maxBriefs: number
    targetBriefs?: Map<string, BoardPostRecord>
  },
): StreamedBoardRangeResult | null {
  assertSafeBoardDir(swarmDir)
  const opened = openVerifiedRegularRdonly(
    join(swarmDir, 'board.jsonl'),
    'SWARM_BOARD_SYMLINK_REJECTED',
  )
  if (!opened) return null
  const { fd, stat: fst } = opened
  try {
    if (opts.expected && (fst.dev !== opts.expected.dev || fst.ino !== opts.expected.ino)) {
      throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
    }
    const startOffset = Math.max(0, opts.startOffset ?? 0)
    if (fst.size <= startOffset) {
      return {
        posts: [],
        headSeq: 0,
        approxLineCount: opts.startApproxLine ?? 0,
        briefs: opts.targetBriefs ?? new Map(),
        byteOffset: Math.min(startOffset, fst.size),
        observedSize: fst.size,
        mtimeMs: fst.mtimeMs,
        trailingPost: null,
        evictedInScan: false,
      }
    }
    return scanBoardRangeFd(fd, fst.size, fst.mtimeMs, {
      startOffset,
      startApproxLine: opts.startApproxLine ?? 0,
      maxTailPosts: Math.max(1, opts.maxTailPosts),
      maxBriefs: Math.max(1, opts.maxBriefs),
      targetBriefs: opts.targetBriefs,
    })
  } finally {
    safeCloseFd(fd)
  }
}

/** Stream `board.jsonl` from byte 0 with O(maxTailPosts) memory and exact `\n`-bounded byteOffset. */
export function streamLargeBoardBootstrapFromDisk(
  swarmDir: string,
  maxTailPosts: number,
  maxBriefs: number,
): StreamedBoardRangeResult {
  return (
    streamBoardRangeFromDisk(swarmDir, { maxTailPosts, maxBriefs }) ?? {
      posts: [],
      headSeq: 0,
      approxLineCount: 0,
      briefs: new Map(),
      byteOffset: 0,
      observedSize: 0,
      mtimeMs: 0,
      trailingPost: null,
      evictedInScan: false,
    }
  )
}
