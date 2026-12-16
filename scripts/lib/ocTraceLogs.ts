/** Read-only, bounded plain/gzip log scan; no shell, credentials or raw I/O errors in output. */
import { createReadStream } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
import {
  type Source,
  type TraceEvent,
  eventFromLogRecord,
  isRelatedLogRecord,
  toIso,
} from './ocTraceLib.ts'

export interface LogLocation {
  source: Source
  dir: string
  pattern: RegExp
}
export interface LogWindow {
  source: Source
  file: string
  first: string | null
  last: string | null
  complete: boolean
  pruned?: boolean
}
export interface LogTimeWindow {
  /** Inclusive ISO UTC lower bound for candidate file pruning. */
  from?: string
  /** Inclusive ISO UTC upper bound for candidate file pruning. */
  to?: string
}
export interface LogScanStats {
  linesRead: number
  linesParsed: number
  linesSkippedByPrefilter: number
  filesScanned: number
  filesPrunedByWindow: number
}
export interface LogReadOptions {
  /** Optional PG-derived time window used to prune disjoint candidate log files. */
  timeWindow?: LogTimeWindow
  /** Optional JSON parser override (primarily for unit tests verifying skipped JSON.parse counts). */
  parseJson?: (text: string) => unknown
  /** Bounded file-level read concurrency per location (default 4). */
  concurrency?: number
}
export interface LogReadResult {
  events: TraceEvent[]
  truncated: boolean
  errors: string[]
  windows: LogWindow[]
  stats?: LogScanStats
}

const DOCKER_TS_PREFIX_RE = /^\d{4}-\d\d-\d\dT\S+Z /
// Matches any JSON escape inside one of the structured correlation id fields so
// unicode/slash-escaped ids (e.g. "trace\u002d123" or "req\/123") never miss pre-filtering.
const ESCAPED_ID_FIELD_RE =
  /"(?:traceId|dispatchId|requestId|clientTraceId|parentTraceId|turnRequestId|billingRequestId|dispatchTraceId)"\s*:\s*"[^"\\]*\\/
const PLAIN_HEAD_BYTES = 32 * 1024
const PLAIN_TAIL_BYTES = 64 * 1024
const GZIP_PEEK_LINES = 64
const GZIP_MTIME_GRACE_MS = 60_000
const TAIL_RING_SIZE = 8
const DEFAULT_FILE_CONCURRENCY = 4
const REGEX_NEEDLE_THRESHOLD = 12

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractJsonSlice(line: string): string | null {
  if (line.length === 0) return null
  if (line.charCodeAt(0) === 123 /* '{' */) return line
  if (
    line.length > 21 &&
    line.charCodeAt(4) === 45 /* '-' */ &&
    line.charCodeAt(7) === 45 /* '-' */ &&
    line.charCodeAt(10) === 84 /* 'T' */
  ) {
    const stripped = line.replace(DOCKER_TS_PREFIX_RE, '')
    if (stripped.length > 0 && stripped.charCodeAt(0) === 123 /* '{' */) return stripped
  }
  return null
}

function parseJsonObject(
  json: string,
  parseJson: (text: string) => unknown,
): { record?: Record<string, unknown>; at?: string } {
  try {
    const decoded: unknown = parseJson(json)
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      const record = decoded as Record<string, unknown>
      const at = typeof record.ts === 'string' ? toIso(record.ts) : undefined
      return { record, at }
    }
  } catch {
    // Plain stack lines and non-JSON runtime output have no structured timestamp.
  }
  return {}
}

function buildNeedles(ids: Set<string>, clientInput?: string): string[] {
  const seen = new Set<string>()
  const add = (raw: string | undefined) => {
    if (!raw) return
    seen.add(raw)
    const escaped = JSON.stringify(raw).slice(1, -1)
    if (escaped && escaped !== raw) seen.add(escaped)
  }
  for (const id of ids) add(id)
  add(clientInput)
  return [...seen]
}

function createLinePrefilter(needles: string[]): ((line: string) => boolean) | null {
  if (needles.length === 0) return null
  if (needles.length <= REGEX_NEEDLE_THRESHOLD) {
    return (line: string): boolean => {
      for (let i = 0; i < needles.length; i++) {
        if (line.includes(needles[i]!)) return true
      }
      return line.includes('\\') && ESCAPED_ID_FIELD_RE.test(line)
    }
  }
  const combined = new RegExp(needles.map(escapeRegExp).join('|'))
  return (line: string): boolean =>
    combined.test(line) || (line.includes('\\') && ESCAPED_ID_FIELD_RE.test(line))
}

function updateWindowBounds(window: LogWindow, at: string | undefined): void {
  if (!at) return
  if (window.first === null || at < window.first) window.first = at
  if (window.last === null || at > window.last) window.last = at
}

async function readPlainFileTimeBounds(
  filePath: string,
  parseJson: (text: string) => unknown,
  stats: LogScanStats,
): Promise<{ first: string | null; last: string | null; empty: boolean } | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined
  try {
    fh = await open(filePath, 'r')
    const st = await fh.stat()
    if (st.size === 0) return { first: null, last: null, empty: true }

    const headLen = Math.min(st.size, PLAIN_HEAD_BYTES)
    const headBuf = Buffer.allocUnsafe(headLen)
    const { bytesRead: headRead } = await fh.read(headBuf, 0, headLen, 0)
    const headLines = headBuf.subarray(0, headRead).toString('utf8').split(/\r?\n/)
    if (headLen < st.size && headLines.length > 0) headLines.pop()

    let first: string | null = null
    for (const line of headLines) {
      const json = extractJsonSlice(line)
      if (!json) continue
      stats.linesParsed += 1
      const { at } = parseJsonObject(json, parseJson)
      if (at) {
        first = at
        break
      }
    }

    let tailLines = headLines
    if (st.size > PLAIN_HEAD_BYTES) {
      const tailLen = Math.min(st.size, PLAIN_TAIL_BYTES)
      const tailBuf = Buffer.allocUnsafe(tailLen)
      const { bytesRead: tailRead } = await fh.read(tailBuf, 0, tailLen, st.size - tailLen)
      tailLines = tailBuf.subarray(0, tailRead).toString('utf8').split(/\r?\n/)
      if (tailLines.length > 0) tailLines.shift()
    }

    let last: string | null = null
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const json = extractJsonSlice(tailLines[i]!)
      if (!json) continue
      stats.linesParsed += 1
      const { at } = parseJsonObject(json, parseJson)
      if (at) {
        last = at
        break
      }
    }
    return { first, last, empty: false }
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}

async function peekGzipFirstTimestamp(
  filePath: string,
  deadline: number,
  parseJson: (text: string) => unknown,
  stats: LogScanStats,
): Promise<string | null> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return null
  const raw = createReadStream(filePath, { encoding: undefined })
  const input = raw.pipe(createGunzip())
  raw.on('error', (error) => input.destroy(error))
  const lines = createInterface({
    input,
    crlfDelay: Number.POSITIVE_INFINITY,
  })
  const timer = setTimeout(() => input.destroy(new Error('scan-deadline')), remaining)
  try {
    let seen = 0
    for await (const line of lines) {
      seen += 1
      if (seen > GZIP_PEEK_LINES || Date.now() >= deadline) break
      const json = extractJsonSlice(line)
      if (!json) continue
      stats.linesParsed += 1
      const { at } = parseJsonObject(json, parseJson)
      if (at) return at
    }
    return null
  } catch {
    // Fail-open on peek errors so the full scan reports any corrupt gzip stream.
    return null
  } finally {
    clearTimeout(timer)
    lines.close()
    input.destroy()
    raw.destroy()
  }
}

async function tryPruneFileByTimeWindow(
  filePath: string,
  file: string,
  timeWindow: LogTimeWindow,
  deadline: number,
  parseJson: (text: string) => unknown,
  stats: LogScanStats,
): Promise<{ pruned: boolean; first: string | null; last: string | null }> {
  const hasFrom = typeof timeWindow.from === 'string' && timeWindow.from.length > 0
  const hasTo = typeof timeWindow.to === 'string' && timeWindow.to.length > 0
  if (!hasFrom && !hasTo) return { pruned: false, first: null, last: null }

  if (!file.endsWith('.gz')) {
    const bounds = await readPlainFileTimeBounds(filePath, parseJson, stats)
    if (!bounds) return { pruned: false, first: null, last: null }
    if (bounds.empty) return { pruned: true, first: null, last: null }
    if (bounds.first && bounds.last && bounds.first <= bounds.last) {
      if (hasFrom && bounds.last < timeWindow.from!) {
        return { pruned: true, first: bounds.first, last: bounds.last }
      }
      if (hasTo && bounds.first > timeWindow.to!) {
        return { pruned: true, first: bounds.first, last: bounds.last }
      }
    }
    return { pruned: false, first: null, last: null }
  }

  try {
    const st = await stat(filePath)
    if (st.size === 0) return { pruned: true, first: null, last: null }
    if (hasFrom) {
      const fromMs = Date.parse(timeWindow.from!)
      if (Number.isFinite(fromMs) && st.mtimeMs + GZIP_MTIME_GRACE_MS < fromMs) {
        return { pruned: true, first: null, last: null }
      }
    }
  } catch {
    return { pruned: false, first: null, last: null }
  }

  if (hasTo) {
    const first = await peekGzipFirstTimestamp(filePath, deadline, parseJson, stats)
    if (first && first > timeWindow.to!) {
      return { pruned: true, first, last: null }
    }
  }
  return { pruned: false, first: null, last: null }
}

interface SingleFileScanOutcome {
  window: LogWindow
  events: TraceEvent[]
  truncated: boolean
  errors: string[]
  deadlineHit: boolean
  stats: LogScanStats
}

async function scanSingleFile(params: {
  source: Source
  dir: string
  file: string
  ids: Set<string>
  clientInput: string | undefined
  prefilter: ((line: string) => boolean) | null
  timeWindow: LogTimeWindow | undefined
  deadline: number
  lineCap: number
  parseJson: (text: string) => unknown
}): Promise<SingleFileScanOutcome> {
  const { source, dir, file, ids, clientInput, prefilter, timeWindow, deadline, lineCap, parseJson } =
    params
  const stats: LogScanStats = {
    linesRead: 0,
    linesParsed: 0,
    linesSkippedByPrefilter: 0,
    filesScanned: 0,
    filesPrunedByWindow: 0,
  }
  const window: LogWindow = {
    source,
    file,
    first: null,
    last: null,
    complete: false,
  }
  const events: TraceEvent[] = []
  const errors: string[] = []
  let truncated = false

  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    errors.push(`${source}:scan-deadline`)
    return { window, events, truncated, errors, deadlineHit: true, stats }
  }

  const filePath = path.join(dir, file)
  if (timeWindow) {
    const pruneCheck = await tryPruneFileByTimeWindow(
      filePath,
      file,
      timeWindow,
      deadline,
      parseJson,
      stats,
    )
    if (pruneCheck.pruned) {
      window.first = pruneCheck.first
      window.last = pruneCheck.last
      window.complete = true
      window.pruned = true
      stats.filesPrunedByWindow = 1
      return { window, events, truncated, errors, deadlineHit: false, stats }
    }
  }

  const scanRemaining = deadline - Date.now()
  if (scanRemaining <= 0) {
    errors.push(`${source}:scan-deadline`)
    return { window, events, truncated, errors, deadlineHit: true, stats }
  }

  stats.filesScanned = 1
  const raw = createReadStream(filePath, {
    encoding: undefined,
  })
  const input = file.endsWith('.gz') ? raw.pipe(createGunzip()) : raw
  if (input !== raw) raw.on('error', (error) => input.destroy(error))
  const lines = createInterface({
    input,
    crlfDelay: Number.POSITIVE_INFINITY,
  })
  const timer = setTimeout(() => input.destroy(new Error('scan-deadline')), scanRemaining)

  const tailRing: Array<{ lineNo: number; json: string } | undefined> = new Array(TAIL_RING_SIZE)
  let tailCursor = 0
  let lastParsedLineNo = 0
  let lineNo = 0

  try {
    for await (const line of lines) {
      if ((lineNo & 1023) === 0 && Date.now() >= deadline) {
        errors.push(`${source}:scan-deadline`)
        return { window, events, truncated, errors, deadlineHit: true, stats }
      }
      lineNo += 1
      stats.linesRead += 1

      const json = extractJsonSlice(line)
      if (json === null) {
        if (prefilter !== null) stats.linesSkippedByPrefilter += 1
        continue
      }

      tailRing[tailCursor % TAIL_RING_SIZE] = { lineNo, json }
      tailCursor += 1

      const needFirstTimestamp = window.first === null
      if (prefilter !== null && !needFirstTimestamp && !prefilter(line)) {
        stats.linesSkippedByPrefilter += 1
        continue
      }

      stats.linesParsed += 1
      lastParsedLineNo = lineNo
      const { record, at } = parseJsonObject(json, parseJson)
      updateWindowBounds(window, at)

      if (!record || !isRelatedLogRecord(record, ids, clientInput)) continue
      const event = eventFromLogRecord(source, record)
      // An id mentioned only in free text or a session key is not an association.
      if (!event) continue
      if (events.length >= lineCap) truncated = true
      else events.push(event)
    }

    // Resolve the file's trailing timestamp from the small tail ring without parsing skipped lines.
    const available = Math.min(tailCursor, TAIL_RING_SIZE)
    for (let offset = 1; offset <= available; offset++) {
      const entry = tailRing[(tailCursor - offset) % TAIL_RING_SIZE]
      if (!entry) continue
      if (entry.lineNo === lastParsedLineNo) break
      stats.linesParsed += 1
      const { at } = parseJsonObject(entry.json, parseJson)
      if (at) {
        updateWindowBounds(window, at)
        break
      }
    }

    window.complete = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    errors.push(`${source}:${file}:${code || 'read-failed'}`)
  } finally {
    clearTimeout(timer)
    lines.close()
    input.destroy()
    raw.destroy()
  }

  return { window, events, truncated, errors, deadlineHit: false, stats }
}

export async function readLogEvents(
  ids: Set<string>,
  locations: LogLocation[],
  deadline: number,
  lineCap = 5000,
  clientInput?: string,
  options?: LogReadOptions,
): Promise<LogReadResult> {
  const stats: LogScanStats = {
    linesRead: 0,
    linesParsed: 0,
    linesSkippedByPrefilter: 0,
    filesScanned: 0,
    filesPrunedByWindow: 0,
  }
  const result: LogReadResult = {
    events: [],
    truncated: false,
    errors: [],
    windows: [],
    stats,
  }
  const parseJson = options?.parseJson ?? JSON.parse
  const timeWindow = options?.timeWindow
  const needles = buildNeedles(ids, clientInput)
  const prefilter = createLinePrefilter(needles)
  const concurrency = Math.max(
    1,
    Math.min(16, Math.floor(options?.concurrency ?? DEFAULT_FILE_CONCURRENCY)),
  )

  for (const { source, dir, pattern } of locations) {
    let files: string[]
    try {
      files = (await readdir(dir)).filter((name) => pattern.test(name)).sort()
    } catch {
      result.errors.push(`${source}:directory-unreadable`)
      continue
    }
    if (files.length === 0) continue

    if (deadline - Date.now() <= 0) {
      result.windows.push({
        source,
        file: files[0]!,
        first: null,
        last: null,
        complete: false,
      })
      result.errors.push(`${source}:scan-deadline`)
      return result
    }

    const outcomes: Array<SingleFileScanOutcome | undefined> = new Array(files.length)
    let nextIndex = 0
    let stopDeadline = false

    const workerCount = Math.min(concurrency, files.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (!stopDeadline) {
        const idx = nextIndex
        if (idx >= files.length) break
        nextIndex += 1
        if (Date.now() >= deadline) {
          stopDeadline = true
          outcomes[idx] = {
            window: { source, file: files[idx]!, first: null, last: null, complete: false },
            events: [],
            truncated: false,
            errors: [`${source}:scan-deadline`],
            deadlineHit: true,
            stats: {
              linesRead: 0,
              linesParsed: 0,
              linesSkippedByPrefilter: 0,
              filesScanned: 0,
              filesPrunedByWindow: 0,
            },
          }
          break
        }
        const outcome = await scanSingleFile({
          source,
          dir,
          file: files[idx]!,
          ids,
          clientInput,
          prefilter,
          timeWindow,
          deadline,
          lineCap,
          parseJson,
        })
        outcomes[idx] = outcome
        if (outcome.deadlineHit) stopDeadline = true
      }
    })
    await Promise.all(workers)

    for (const outcome of outcomes) {
      if (!outcome) continue
      result.windows.push(outcome.window)
      stats.linesRead += outcome.stats.linesRead
      stats.linesParsed += outcome.stats.linesParsed
      stats.linesSkippedByPrefilter += outcome.stats.linesSkippedByPrefilter
      stats.filesScanned += outcome.stats.filesScanned
      stats.filesPrunedByWindow += outcome.stats.filesPrunedByWindow
      if (outcome.truncated) result.truncated = true
      for (const err of outcome.errors) result.errors.push(err)
      for (const ev of outcome.events) {
        if (result.events.length >= lineCap) result.truncated = true
        else result.events.push(ev)
      }
      if (outcome.deadlineHit) return result
    }
  }
  return result
}
