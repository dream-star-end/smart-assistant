/**
 * Async indexed `read_board({ seqs })` lookup, evicted-span streaming disk fallback (B10),
 * and exact final-serialized-JSON byte budget clamping (NIT-1) for `RemoteSwarmRuntime`.
 *
 * Strictly zero sync I/O, zero empty catches, and zero type escapes.
 */
import { constants as fsConstants } from 'node:fs'
import { type FileHandle, lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { truncateUtf8Safe } from './payloadOffloadGate.js'
import { type BoardPostRecord, parseSingleBoardLine } from './remoteSwarmLocks.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'gateway.remote_swarm_seq_index', tier, unit, rationale, onHit, owner: 'gateway', value }); return _lim.resolve(id) }
export const MAX_READ_BOARD_SEQS = reg('gateway.remote_swarm_seq_index.max_read_board_seqs', 50, 'seqs', 'Maximum board sequence IDs requested in one read_board call', 'L1_protocol', 'truncate_with_ref')
export const DEFAULT_READ_BOARD_MAX_BYTES = 32 * 1024
export const MAX_READ_BOARD_MAX_BYTES = reg('gateway.remote_swarm_seq_index.max_read_board_max_bytes', 128 * 1024, 'bytes', 'Maximum serialized JSON byte budget for read_board responses', 'L1_protocol', 'truncate_with_ref')
const MAX_INDEXED_BOARD_POSTS = reg('gateway.remote_swarm_seq_index.max_indexed_board_posts', 20_000, 'posts', 'In-memory board seq-to-offset index capacity before evicting oldest entries', 'L0_physical', 'truncate_with_ref')
const SCAN_CHUNK_BYTES = 256 * 1024
const MAX_SINGLE_LINE_BYTES = reg('gateway.remote_swarm_seq_index.max_single_line_bytes', 4 * 1024 * 1024, 'bytes', 'Maximum single JSONL board line size read into memory', 'L0_physical')

interface BoardSeqIndexCache {
  dev: number
  ino: number
  indexedBytes: number
  lineCount: number
  headSeq: number
  evictedAny: boolean
  bySeq: Map<number, { offset: number; length: number }>
}

const boardSeqIndexes = new Map<string, BoardSeqIndexCache>()
const boardSeqIndexLocks = new Map<string, Promise<void>>()

async function withSwarmSeqIndexMutex<T>(swarmDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = boardSeqIndexLocks.get(swarmDir) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const tail = prev.catch(() => undefined).then(() => gate)
  boardSeqIndexLocks.set(swarmDir, tail)
  await prev.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (boardSeqIndexLocks.get(swarmDir) === tail) {
      boardSeqIndexLocks.delete(swarmDir)
    }
  }
}

function parseIndexedBoardRecord(rawLine: string, fallbackSeq: number): BoardPostRecord | null {
  return parseSingleBoardLine(rawLine.trim(), fallbackSeq)?.post ?? null
}

export function normalizeRequestedSeqsList(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw new Error('SWARM_READ_BOARD_SEQS_INVALID')
  }
  const seen = new Set<number>()
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isFinite(item)) continue
    const intSeq = Math.floor(item)
    if (intSeq === item && intSeq >= 1) seen.add(intSeq)
  }
  return [...seen].sort((a, b) => a - b).slice(0, MAX_READ_BOARD_SEQS)
}

function getOrResetBoardSeqCache(
  swarmDir: string,
  dev: number,
  ino: number,
  size: number,
): BoardSeqIndexCache {
  let cache = boardSeqIndexes.get(swarmDir)
  if (!cache || cache.dev !== dev || cache.ino !== ino || size < cache.indexedBytes) {
    cache = { dev, ino, indexedBytes: 0, lineCount: 0, headSeq: 0, evictedAny: false, bySeq: new Map() }
    if (boardSeqIndexes.size >= 128) {
      const oldestKey = boardSeqIndexes.keys().next().value
      if (oldestKey !== undefined) boardSeqIndexes.delete(oldestKey)
    }
    boardSeqIndexes.set(swarmDir, cache)
  }
  return cache
}

async function readPostAtSpan(
  fh: FileHandle,
  offset: number,
  length: number,
  fallbackSeq: number,
): Promise<BoardPostRecord | null> {
  if (length <= 0 || length > MAX_SINGLE_LINE_BYTES) return null
  const buf = Buffer.allocUnsafe(length)
  const { bytesRead } = await fh.read(buf, 0, length, offset)
  return parseIndexedBoardRecord(buf.subarray(0, bytesRead).toString('utf8'), fallbackSeq)
}

async function recordIndexedLineSpan(
  fh: FileHandle,
  cache: BoardSeqIndexCache,
  lineStart: number,
  lineEnd: number,
): Promise<void> {
  const spanLen = lineEnd - lineStart
  if (spanLen <= 0) return
  if (spanLen > MAX_SINGLE_LINE_BYTES) {
    cache.lineCount += 1
    return
  }
  const buf = Buffer.allocUnsafe(spanLen)
  const { bytesRead } = await fh.read(buf, 0, spanLen, lineStart)
  const raw = buf.subarray(0, bytesRead).toString('utf8').trim()
  if (!raw) return
  const nextLineNum = cache.lineCount + 1
  cache.lineCount = nextLineNum
  const parsed = parseIndexedBoardRecord(raw, nextLineNum)
  if (!parsed) return
  if (parsed.seq > cache.headSeq) cache.headSeq = parsed.seq
  if (cache.bySeq.size >= MAX_INDEXED_BOARD_POSTS && !cache.bySeq.has(parsed.seq)) {
    const firstSeq = cache.bySeq.keys().next().value
    if (firstSeq !== undefined) {
      cache.bySeq.delete(firstSeq)
      cache.evictedAny = true
    }
  }
  cache.bySeq.set(parsed.seq, { offset: lineStart, length: spanLen })
}

async function probeTrailingUnterminatedRecord(
  fh: FileHandle,
  lineStart: number,
  size: number,
  fallbackSeq: number,
): Promise<{ seq: number; offset: number; length: number } | null> {
  const remLen = size - lineStart
  if (remLen <= 0 || remLen > MAX_SINGLE_LINE_BYTES) return null
  const buf = Buffer.allocUnsafe(remLen)
  const { bytesRead } = await fh.read(buf, 0, remLen, lineStart)
  if (bytesRead <= 0) return null
  const parsed = parseIndexedBoardRecord(buf.subarray(0, bytesRead).toString('utf8'), fallbackSeq)
  return parsed ? { seq: parsed.seq, offset: lineStart, length: bytesRead } : null
}

async function advanceBoardSeqIndex(
  fh: FileHandle,
  size: number,
  cache: BoardSeqIndexCache,
): Promise<{ seq: number; offset: number; length: number } | null> {
  let pos = cache.indexedBytes
  let lineStart = pos
  while (pos < size) {
    const len = Math.min(SCAN_CHUNK_BYTES, size - pos)
    const buf = Buffer.allocUnsafe(len)
    const { bytesRead } = await fh.read(buf, 0, len, pos)
    if (bytesRead <= 0) break
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] !== 0x0a) continue
      await recordIndexedLineSpan(fh, cache, lineStart, pos + i)
      lineStart = pos + i + 1
    }
    pos += bytesRead
  }
  // Keep `cache.indexedBytes` anchored at `lineStart` so partial half-lines OR complete lines
  // lacking `\n` are cleanly re-scanned once `\n` / subsequent posts arrive.
  cache.indexedBytes = lineStart
  if (lineStart >= size) return null
  return probeTrailingUnterminatedRecord(fh, lineStart, size, cache.lineCount + 1)
}

async function scanEvictedSeqsFromDisk(
  fh: FileHandle,
  maxOffset: number,
  missingSeqs: ReadonlySet<number>,
): Promise<Map<number, BoardPostRecord>> {
  const found = new Map<number, BoardPostRecord>()
  if (missingSeqs.size === 0 || maxOffset <= 0) return found
  const decoder = new StringDecoder('utf8')
  let carry = ''
  let skippingOversized = false
  let pos = 0
  let approxLine = 0

  while (pos < maxOffset && found.size < missingSeqs.size) {
    const len = Math.min(SCAN_CHUNK_BYTES, maxOffset - pos)
    const buf = Buffer.allocUnsafe(len)
    const { bytesRead } = await fh.read(buf, 0, len, pos)
    if (bytesRead <= 0) break
    pos += bytesRead
    let incoming = decoder.write(buf.subarray(0, bytesRead)) + (pos >= maxOffset ? decoder.end() : '')
    if (skippingOversized) {
      const nl = incoming.indexOf('\n')
      if (nl < 0) continue
      skippingOversized = false
      approxLine += 1
      incoming = incoming.slice(nl + 1)
    }
    const lines = (carry + incoming).split('\n')
    carry = pos < maxOffset ? (lines.pop() ?? '') : ''
    if (carry.length * 3 > MAX_SINGLE_LINE_BYTES && Buffer.byteLength(carry, 'utf8') > MAX_SINGLE_LINE_BYTES) {
      carry = ''
      skippingOversized = true
    }
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      approxLine += 1
      if (Buffer.byteLength(trimmed, 'utf8') > MAX_SINGLE_LINE_BYTES) continue
      const parsed = parseIndexedBoardRecord(trimmed, approxLine)
      if (parsed && missingSeqs.has(parsed.seq) && !found.has(parsed.seq)) {
        found.set(parsed.seq, parsed)
        if (found.size >= missingSeqs.size) break
      }
    }
  }
  return found
}

async function openBoardHandleNoSymlink(
  swarmDir: string,
): Promise<{ fh: FileHandle; dev: number; ino: number; size: number }> {
  const dirStat = await lstat(swarmDir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('SWARM_DIR_SYMLINK_REJECTED')
  const boardPath = join(swarmDir, 'board.jsonl')
  const lst = await lstat(boardPath)
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
  const flags =
    fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  const fh = await open(boardPath, flags)
  const fst = await fh.stat()
  if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
    await fh.close().catch((err) => { void err })
    throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
  }
  return { fh, dev: fst.dev, ino: fst.ino, size: fst.size }
}

async function readBoardPostsBySeqsFromDisk(
  swarmDir: string,
  seqs: readonly number[],
  filter: (post: BoardPostRecord) => boolean,
): Promise<{ headSeq: number; posts: BoardPostRecord[] }> {
  let fh: FileHandle | null = null
  try {
    const opened = await openBoardHandleNoSymlink(swarmDir)
    fh = opened.fh
    if (opened.size <= 0) return { headSeq: 0, posts: [] }
    const activeFh = fh
    const snapshot = await withSwarmSeqIndexMutex(swarmDir, async () => {
      const cache = getOrResetBoardSeqCache(swarmDir, opened.dev, opened.ino, opened.size)
      const trailing = await advanceBoardSeqIndex(activeFh, opened.size, cache)
      const effectiveHeadSeq = trailing ? Math.max(cache.headSeq, trailing.seq) : cache.headSeq
      const spans = new Map<number, { offset: number; length: number }>()
      for (const seq of seqs) {
        const span =
          cache.bySeq.get(seq) ??
          (trailing && trailing.seq === seq
            ? { offset: trailing.offset, length: trailing.length }
            : undefined)
        if (span) spans.set(seq, { offset: span.offset, length: span.length })
      }
      return {
        headSeq: effectiveHeadSeq,
        indexedBytes: cache.indexedBytes,
        evictedAny: cache.evictedAny,
        spans,
      }
    })
    if (seqs.length === 0) return { headSeq: snapshot.headSeq, posts: [] }

    const missingEvicted = new Set<number>()
    if (snapshot.evictedAny) {
      for (const seq of seqs) {
        if (seq <= snapshot.headSeq && !snapshot.spans.has(seq)) missingEvicted.add(seq)
      }
    }
    const recovered =
      missingEvicted.size > 0
        ? await scanEvictedSeqsFromDisk(fh, snapshot.indexedBytes, missingEvicted)
        : null

    const posts: BoardPostRecord[] = []
    for (const seq of seqs) {
      const span = snapshot.spans.get(seq)
      const record = span
        ? await readPostAtSpan(fh, span.offset, span.length, seq)
        : (recovered?.get(seq) ?? null)
      if (record && filter(record)) posts.push(record)
    }
    return { headSeq: snapshot.headSeq, posts }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return { headSeq: 0, posts: [] }
    if (code === 'ELOOP') throw new Error('SWARM_BOARD_SYMLINK_REJECTED')
    throw err
  } finally {
    if (fh !== null) await fh.close().catch((err) => { void err })
  }
}

function buildCompactControlSummary(control: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { truncated: true }
  for (const key of ['kind', 'action', 'status', 'state', 'target'] as const) {
    const val = control[key]
    if (typeof val === 'string' && val) out[key] = truncateUtf8Safe(val, 32).text
  }
  if (typeof control.reason === 'string' && control.reason) {
    const clipped = truncateUtf8Safe(control.reason, 48)
    out.reason = clipped.truncated ? `${clipped.text}…` : clipped.text
  }
  return out
}

function binarySearchPostTextWithinBudget(
  basePost: BoardPostRecord,
  budgetBytes: number,
  suffix: string,
  measureEnvelopeBytes: (posts: readonly BoardPostRecord[], budgetHit: boolean) => number,
): BoardPostRecord | null {
  let lo = 0
  let hi = Buffer.byteLength(basePost.text, 'utf8')
  let best: BoardPostRecord | null = null
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const clipped = truncateUtf8Safe(basePost.text, mid)
    const candidate: BoardPostRecord = { ...basePost, text: `${clipped.text}${suffix}` }
    if (measureEnvelopeBytes([candidate], true) <= budgetBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best) return best
  const bareCandidate: BoardPostRecord = { ...basePost, text: '…' }
  return measureEnvelopeBytes([bareCandidate], true) <= budgetBytes ? bareCandidate : null
}

function clampSinglePostToSerializedBudget(
  post: BoardPostRecord,
  budgetBytes: number,
  suffix: string,
  measureEnvelopeBytes: (posts: readonly BoardPostRecord[], budgetHit: boolean) => number,
): { post: BoardPostRecord | null; truncated: boolean } {
  if (measureEnvelopeBytes([post], false) <= budgetBytes) {
    return { post, truncated: false }
  }
  const effectiveSuffix = budgetBytes < 4_096 ? '…[truncated]' : suffix
  const fullAttempt = binarySearchPostTextWithinBudget(post, budgetBytes, effectiveSuffix, measureEnvelopeBytes)
  if (fullAttempt) return { post: fullAttempt, truncated: true }

  if (post.control || post.request_id) {
    const slimControlPost: BoardPostRecord = {
      seq: post.seq,
      agent: post.agent,
      channel: post.channel,
      text: post.text,
      time: post.time,
      ...(post.kind ? { kind: post.kind } : {}),
      ...(post.control ? { control: buildCompactControlSummary(post.control) } : {}),
    }
    const slimAttempt = binarySearchPostTextWithinBudget(slimControlPost, budgetBytes, '…', measureEnvelopeBytes)
    if (slimAttempt) return { post: slimAttempt, truncated: true }
  }

  const minimalPost: BoardPostRecord = {
    seq: post.seq,
    agent: truncateUtf8Safe(post.agent, 24).text,
    channel: truncateUtf8Safe(post.channel, 24).text,
    text: post.text,
    time: post.time,
  }
  return {
    post: binarySearchPostTextWithinBudget(minimalPost, budgetBytes, '…', measureEnvelopeBytes),
    truncated: true,
  }
}

/**
 * NIT-1 / R2 NIT-2: Fit `posts` so the FINAL JSON-serialized response object strictly respects
 * `budgetBytes` (even for tiny caller budgets like `1024` with oversized `control` metadata).
 */
export function fitPostsToSerializedEnvelopeBudget(
  candidates: readonly BoardPostRecord[],
  budgetBytes: number,
  suffix: string,
  buildEnvelope: (posts: BoardPostRecord[], byteBudgetHit: boolean) => Record<string, unknown>,
): { posts: BoardPostRecord[]; byteBudgetHit: boolean } {
  const measure = (posts: readonly BoardPostRecord[], hit: boolean): number =>
    Buffer.byteLength(JSON.stringify(buildEnvelope([...posts], hit)), 'utf8')

  const bounded: BoardPostRecord[] = []
  let byteBudgetHit = false
  for (const post of candidates) {
    if (bounded.length === 0) {
      const fitted = clampSinglePostToSerializedBudget(post, budgetBytes, suffix, measure)
      if (!fitted.post) return { posts: [], byteBudgetHit: true }
      bounded.push(fitted.post)
      if (fitted.truncated) {
        byteBudgetHit = true
        break
      }
      continue
    }
    const nextPosts = [...bounded, post]
    if (measure(nextPosts, false) > budgetBytes) {
      byteBudgetHit = true
      break
    }
    bounded.push(post)
  }
  while (bounded.length > 0 && measure(bounded, byteBudgetHit) > budgetBytes) {
    bounded.pop()
    byteBudgetHit = true
  }
  return { posts: bounded, byteBudgetHit }
}

export async function executeReadBoardBySeqs(opts: {
  swarmDir: string
  rawSeqs: unknown
  rawMaxBytes: number
  postFilter: (post: BoardPostRecord) => boolean
}): Promise<Record<string, unknown>> {
  const requestedSeqs = normalizeRequestedSeqsList(opts.rawSeqs)
  const rawSeqsCount = Array.isArray(opts.rawSeqs) ? opts.rawSeqs.length : 0
  const seqMaxBytes = Math.max(1_024, Math.min(DEFAULT_READ_BOARD_MAX_BYTES, opts.rawMaxBytes))
  const fetched = await readBoardPostsBySeqsFromDisk(opts.swarmDir, requestedSeqs, opts.postFilter)
  const countTruncated = rawSeqsCount > MAX_READ_BOARD_SEQS
  const buildEnvelope = (posts: BoardPostRecord[], byteBudgetHit: boolean): Record<string, unknown> => ({
    ok: true,
    head_seq: fetched.headSeq,
    seqs: requestedSeqs,
    truncated: byteBudgetHit || countTruncated,
    byte_budget_hit: byteBudgetHit,
    max_bytes: seqMaxBytes,
    total_matching: posts.length,
    posts,
  })
  const fitted = fitPostsToSerializedEnvelopeBudget(
    fetched.posts,
    seqMaxBytes,
    '… [truncated to fit read_board 32KB budget]',
    buildEnvelope,
  )
  return buildEnvelope(fitted.posts, fitted.byteBudgetHit)
}
