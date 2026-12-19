import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { readFile } from 'node:fs/promises'

export {
  getFileLockPath,
  resolveCanonicalLockTarget,
  shutdownFlockHelperForTesting,
  withFileWriteLock,
} from './fileWriteLock.js'

// =============================================================================
// Shared Hash-Anchored Edit Protocol (100% aligned with Pi engine extension)
// =============================================================================

export interface AnchoredEditInput {
  start_line: number
  start_hash: string
  end_line?: number
  end_hash?: string
  new_string: string
}

export interface RelocatedEditInfo {
  index: number
  originalStartLine: number
  originalEndLine: number
  resolvedStartLine: number
  resolvedEndLine: number
  lineDelta: number
}

export interface ParsedFileLines {
  lines: string[]
  eol: '\r\n' | '\n'
  hasTrailingNewline: boolean
}

export type AnchoredEditPlanResult =
  | {
      ok: true
      updatedContent: string
      originalSnapshotHash: string
      newSnapshotHash: string
      relocatedEdits: RelocatedEditInfo[]
      replacedSnippet: string
      replacementSnippet: string
    }
  | {
      ok: false
      reason:
        | 'invalid_input'
        | 'snapshot_mismatch'
        | 'stale_anchor'
        | 'ambiguous_anchor'
        | 'overlapping_edits'
      errorCode: number
      errorMessage: string
      currentSnapshotHash: string
    }

const LINE_HASH_LEN = 4
const SNAPSHOT_HASH_LEN = 8
const LINE_HASH_REGEX = /^[0-9a-f]{4,8}$/
const SNAPSHOT_HASH_REGEX = /^[0-9a-f]{8,64}$/
const DEFAULT_CONTEXT_RADIUS = 5
const STREAM_HASH_THRESHOLD_BYTES = 10 * 1024 * 1024

// =============================================================================
// Line & Snapshot Hashing
// =============================================================================

export function computeLineFullHash(line: string): string {
  const normalized = line.replace(/\r$/, '')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function computeLineHash(line: string): string {
  return computeLineFullHash(line).slice(0, LINE_HASH_LEN)
}

export function computeSnapshotFullHash(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function computeSnapshotHash(content: string): string {
  return computeSnapshotFullHash(content).slice(0, SNAPSHOT_HASH_LEN)
}

export async function computeFileSnapshotHash(
  filePath: string,
): Promise<string> {
  const stat = await fs.promises.stat(filePath)
  if (stat.size <= STREAM_HASH_THRESHOLD_BYTES) {
    const buf = await readFile(filePath)
    const encoding: BufferEncoding =
      buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? 'utf16le' : 'utf8'
    return computeSnapshotHash(buf.toString(encoding))
  }

  return await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
    let pendingCr = false

    stream.on('data', (chunk: string | Buffer) => {
      let text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (pendingCr) {
        pendingCr = false
        if (text.startsWith('\n')) {
          // Carry-over \r followed by \n -> drop \r
        } else {
          hash.update('\r', 'utf8')
        }
      }
      if (text.endsWith('\r')) {
        pendingCr = true
        text = text.slice(0, -1)
      }
      if (text.length > 0) {
        hash.update(text.replace(/\r\n/g, '\n'), 'utf8')
      }
    })
    stream.once('end', () => {
      if (pendingCr) {
        hash.update('\r', 'utf8')
      }
      resolve(hash.digest('hex').slice(0, SNAPSHOT_HASH_LEN))
    })
    stream.once('error', reject)
  })
}

export function normalizeLineAnchorHash(raw: string): string | null {
  const normalized = raw.trim().toLowerCase()
  return LINE_HASH_REGEX.test(normalized) ? normalized : null
}

export function normalizeSnapshotHash(raw: string): string | null {
  const normalized = raw.trim().toLowerCase()
  return SNAPSHOT_HASH_REGEX.test(normalized) ? normalized : null
}

export function matchesLineHash(line: string, expectedHash: string): boolean {
  const norm = normalizeLineAnchorHash(expectedHash)
  if (norm === null) return false
  return computeLineFullHash(line).startsWith(norm)
}

export function verifySnapshotHash(
  content: string,
  expectedSnapshotHash: string,
):
  | { ok: true; actualHash: string }
  | { ok: false; actualHash: string; reason: 'invalid_format' | 'mismatch' } {
  const fullActual = computeSnapshotFullHash(content)
  const actualHash = fullActual.slice(0, SNAPSHOT_HASH_LEN)
  const norm = normalizeSnapshotHash(expectedSnapshotHash)
  if (norm === null) {
    return { ok: false, actualHash, reason: 'invalid_format' }
  }
  if (!fullActual.startsWith(norm)) {
    return { ok: false, actualHash, reason: 'mismatch' }
  }
  return { ok: true, actualHash }
}

// =============================================================================
// Line Splitting, EOL Preservation, & Anchor Formatting
// =============================================================================

export function detectEol(content: string): '\r\n' | '\n' {
  let crlfCount = 0
  let lfCount = 0
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      if (i > 0 && content[i - 1] === '\r') {
        crlfCount++
      } else {
        lfCount++
      }
    }
  }
  return crlfCount > lfCount ? '\r\n' : '\n'
}

export function splitFileLines(content: string): ParsedFileLines {
  const eol = detectEol(content)
  if (content.length === 0) {
    return { lines: [], eol, hasTrailingNewline: false }
  }
  const normalized = content.replace(/\r\n/g, '\n')
  const hasTrailingNewline = normalized.endsWith('\n')
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized
  return {
    lines: body.split('\n'),
    eol,
    hasTrailingNewline,
  }
}

export function joinFileLines(
  lines: string[],
  eol: '\r\n' | '\n',
  hasTrailingNewline: boolean,
): string {
  if (lines.length === 0) return ''
  const joined = lines.join(eol)
  return hasTrailingNewline ? `${joined}${eol}` : joined
}

function splitReplacementLines(newString: string): string[] {
  if (newString === '') return []
  const normalized = newString.replace(/\r\n/g, '\n')
  const body = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return body.split('\n')
}

export function formatAnchoredLine(lineNumber: number, line: string): string {
  const cleanLine = line.replace(/\r$/, '')
  return `${lineNumber}#${computeLineHash(cleanLine)}\t${cleanLine}`
}

export function formatAnchoredContent(
  content: string,
  options?: {
    startLine?: number
    snapshotHash?: string
    reachedEof?: boolean
  },
): string {
  const startLine =
    options?.startLine !== undefined && options.startLine > 0
      ? options.startLine
      : 1
  const snapshotHash = options?.snapshotHash ?? computeSnapshotHash(content)
  const header = `[snapshot_hash: ${snapshotHash}]`

  if (content.length === 0) {
    return header
  }

  const normalized = content.replace(/\r\n/g, '\n')
  const stripTrailing = options?.reachedEof ?? true
  const body =
    stripTrailing && normalized.endsWith('\n')
      ? normalized.slice(0, -1)
      : normalized
  const lines = body.split('\n')
  const formatted = lines.map((line, idx) =>
    formatAnchoredLine(startLine + idx, line),
  )
  return `${header}\n${formatted.join('\n')}`
}

export function formatAnchoredSnippet(
  lines: string[],
  snapshotHash: string,
  ranges: Array<{ startLine: number; endLine: number }>,
  contextRadius = DEFAULT_CONTEXT_RADIUS,
): string {
  const header = `[snapshot_hash: ${snapshotHash}]`
  if (lines.length === 0) {
    return `${header}\n(empty file)`
  }

  const windows: Array<{ start: number; end: number }> = []
  for (const r of ranges) {
    const rawStart = Math.max(1, Math.min(r.startLine, lines.length))
    const rawEnd = Math.max(rawStart, Math.min(r.endLine, lines.length))
    const start = Math.max(1, rawStart - contextRadius)
    const end = Math.min(lines.length, rawEnd + contextRadius)
    windows.push({ start, end })
  }

  if (windows.length === 0) {
    windows.push({ start: 1, end: Math.min(lines.length, 10) })
  }

  windows.sort((a, b) => a.start - b.start)
  const merged: Array<{ start: number; end: number }> = []
  for (const w of windows) {
    const last = merged[merged.length - 1]
    if (last && w.start <= last.end + 1) {
      if (w.end > last.end) {
        last.end = w.end
      }
    } else {
      merged.push({ start: w.start, end: w.end })
    }
  }

  const sections: string[] = []
  for (const w of merged) {
    const sectionLines: string[] = []
    for (let lineNum = w.start; lineNum <= w.end; lineNum++) {
      sectionLines.push(formatAnchoredLine(lineNum, lines[lineNum - 1] ?? ''))
    }
    sections.push(sectionLines.join('\n'))
  }

  return `${header}\n${sections.join('\n...\n')}`
}

function locateHintRanges(
  content: string,
  lines: string[],
  hintText?: string,
): Array<{ startLine: number; endLine: number }> {
  if (!hintText || lines.length === 0) {
    return [{ startLine: 1, endLine: Math.min(lines.length, 10) }]
  }
  const normalizedContent = content.replace(/\r\n/g, '\n')
  const normalizedHint = hintText.replace(/\r\n/g, '\n')
  const directPos = normalizedContent.indexOf(normalizedHint)
  if (directPos !== -1) {
    const prefix = normalizedContent.slice(0, directPos)
    const startLine = prefix.split('\n').length
    const hintLineCount = Math.max(1, normalizedHint.split('\n').length)
    return [{ startLine, endLine: startLine + hintLineCount - 1 }]
  }
  const firstHintLine = normalizedHint.split('\n')[0]?.trim()
  if (firstHintLine) {
    const idx = lines.findIndex(line => line.includes(firstHintLine))
    if (idx !== -1) {
      return [{ startLine: idx + 1, endLine: idx + 1 }]
    }
  }
  return [{ startLine: 1, endLine: Math.min(lines.length, 10) }]
}

export function formatSnapshotMismatchError(
  content: string,
  expectedSnapshotHash: string,
  options?: {
    hintText?: string
    targetRanges?: Array<{ startLine: number; endLine: number }>
    contextRadius?: number
  },
): string {
  const actualHash = computeSnapshotHash(content)
  const { lines } = splitFileLines(content)
  const normExpected = normalizeSnapshotHash(expectedSnapshotHash)
  const ranges =
    options?.targetRanges && options.targetRanges.length > 0
      ? options.targetRanges
      : locateHintRanges(content, lines, options?.hintText)
  const snippet = formatAnchoredSnippet(
    lines,
    actualHash,
    ranges,
    options?.contextRadius ?? DEFAULT_CONTEXT_RADIUS,
  )

  if (normExpected === null) {
    return `Invalid expected_snapshot_hash "${expectedSnapshotHash}": expected 8-64 lowercase hex characters. Current snapshot_hash is ${actualHash}.\n\nLatest file anchors:\n${snippet}`
  }

  return `Snapshot hash mismatch: expected ${normExpected}, but current file has ${actualHash}. File was modified concurrently; retry using the latest anchors below:\n\n${snippet}`
}

// =============================================================================
// Anchored Edit Validation, Drift Relocation & Atomic Planning
// =============================================================================

interface NormalizedEditSpec {
  index: number
  edit: AnchoredEditInput
  startLine: number
  endLine: number
  startHash: string
  endHash: string
}

interface ResolvedAnchoredEdit {
  index: number
  edit: AnchoredEditInput
  originalStartLine: number
  originalEndLine: number
  startIdx: number
  endIdx: number
  relocated: boolean
  lineDelta: number
}

export function validateAnchoredEditShape(
  edits: AnchoredEditInput[],
  expectedSnapshotHash?: string,
): { ok: true; specs: NormalizedEditSpec[] } | { ok: false; message: string } {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, message: 'anchored_edits must be a non-empty array.' }
  }

  if (
    expectedSnapshotHash !== undefined &&
    normalizeSnapshotHash(expectedSnapshotHash) === null
  ) {
    return {
      ok: false,
      message: `Invalid expected_snapshot_hash "${expectedSnapshotHash}": expected 8-64 hex characters.`,
    }
  }

  const specs: NormalizedEditSpec[] = []
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]
    if (!edit || typeof edit !== 'object') {
      return { ok: false, message: `anchored_edits[${i}] must be an object.` }
    }
    if (!Number.isInteger(edit.start_line) || edit.start_line < 1) {
      return {
        ok: false,
        message: `anchored_edits[${i}]: start_line must be an integer >= 1 (got ${String(edit.start_line)}).`,
      }
    }
    const endLine = edit.end_line ?? edit.start_line
    if (!Number.isInteger(endLine) || endLine < edit.start_line) {
      return {
        ok: false,
        message: `anchored_edits[${i}]: end_line (${String(edit.end_line)}) must be an integer >= start_line (${edit.start_line}).`,
      }
    }
    if (typeof edit.start_hash !== 'string') {
      return {
        ok: false,
        message: `anchored_edits[${i}]: start_hash must be a 4-8 character hex string.`,
      }
    }
    const normStartHash = normalizeLineAnchorHash(edit.start_hash)
    if (normStartHash === null) {
      return {
        ok: false,
        message: `anchored_edits[${i}]: invalid start_hash "${edit.start_hash}" (expected 4-8 hex characters).`,
      }
    }

    let normEndHash: string
    if (endLine > edit.start_line) {
      if (typeof edit.end_hash !== 'string' || edit.end_hash.trim() === '') {
        return {
          ok: false,
          message: `anchored_edits[${i}]: end_hash is required when end_line (${endLine}) > start_line (${edit.start_line}).`,
        }
      }
      const parsedEndHash = normalizeLineAnchorHash(edit.end_hash)
      if (parsedEndHash === null) {
        return {
          ok: false,
          message: `anchored_edits[${i}]: invalid end_hash "${edit.end_hash}" (expected 4-8 hex characters).`,
        }
      }
      normEndHash = parsedEndHash
    } else if (edit.end_hash !== undefined) {
      const parsedEndHash = normalizeLineAnchorHash(edit.end_hash)
      if (parsedEndHash === null) {
        return {
          ok: false,
          message: `anchored_edits[${i}]: invalid end_hash "${edit.end_hash}" (expected 4-8 hex characters).`,
        }
      }
      if (
        !parsedEndHash.startsWith(normStartHash) &&
        !normStartHash.startsWith(parsedEndHash)
      ) {
        return {
          ok: false,
          message: `anchored_edits[${i}]: single-line edit at line ${edit.start_line} has conflicting start_hash (${normStartHash}) and end_hash (${parsedEndHash}).`,
        }
      }
      normEndHash =
        parsedEndHash.length > normStartHash.length
          ? parsedEndHash
          : normStartHash
    } else {
      normEndHash = normStartHash
    }

    if (typeof edit.new_string !== 'string') {
      return {
        ok: false,
        message: `anchored_edits[${i}]: new_string must be a string.`,
      }
    }

    specs.push({
      index: i,
      edit,
      startLine: edit.start_line,
      endLine,
      startHash: normStartHash,
      endHash: normEndHash,
    })
  }

  return { ok: true, specs }
}

function formatLineRangeLabel(startLine: number, endLine: number): string {
  return startLine === endLine
    ? `line ${startLine}`
    : `lines ${startLine}-${endLine}`
}

export function planAnchoredEdits(
  content: string,
  edits: AnchoredEditInput[],
  options?: {
    expectedSnapshotHash?: string
    contextRadius?: number
  },
): AnchoredEditPlanResult {
  const currentSnapshotHash = computeSnapshotHash(content)
  const contextRadius = options?.contextRadius ?? DEFAULT_CONTEXT_RADIUS

  const shape = validateAnchoredEditShape(edits, options?.expectedSnapshotHash)
  if (!shape.ok) {
    return {
      ok: false,
      reason: 'invalid_input',
      errorCode: 10,
      errorMessage: shape.message,
      currentSnapshotHash,
    }
  }

  const parsed = splitFileLines(content)
  const { lines, eol, hasTrailingNewline } = parsed

  if (options?.expectedSnapshotHash !== undefined) {
    const check = verifySnapshotHash(content, options.expectedSnapshotHash)
    if (!check.ok) {
      return {
        ok: false,
        reason: 'snapshot_mismatch',
        errorCode: 7,
        errorMessage: formatSnapshotMismatchError(
          content,
          options.expectedSnapshotHash,
          {
            targetRanges: shape.specs.map(s => ({
              startLine: s.startLine,
              endLine: s.endLine,
            })),
            contextRadius,
          },
        ),
        currentSnapshotHash,
      }
    }
  }

  const fullHashes = lines.map(line => computeLineFullHash(line))
  const resolved: ResolvedAnchoredEdit[] = []

  for (const spec of shape.specs) {
    const startIdx = spec.startLine - 1
    const endIdx = spec.endLine - 1
    const span = spec.endLine - spec.startLine

    const exactHit =
      startIdx >= 0 &&
      endIdx < lines.length &&
      Boolean(fullHashes[startIdx]?.startsWith(spec.startHash)) &&
      Boolean(fullHashes[endIdx]?.startsWith(spec.endHash))

    if (exactHit) {
      resolved.push({
        index: spec.index,
        edit: spec.edit,
        originalStartLine: spec.startLine,
        originalEndLine: spec.endLine,
        startIdx,
        endIdx,
        relocated: false,
        lineDelta: 0,
      })
      continue
    }

    // Line number drifted or content changed: scan entire file for identical span + start/end hashes
    const candidates: number[] = []
    for (let i = 0; i <= lines.length - 1 - span; i++) {
      if (
        fullHashes[i]?.startsWith(spec.startHash) &&
        fullHashes[i + span]?.startsWith(spec.endHash)
      ) {
        candidates.push(i)
      }
    }

    if (candidates.length === 1) {
      const targetStartIdx = candidates[0]!
      const targetEndIdx = targetStartIdx + span
      const lineDelta = targetStartIdx - startIdx
      resolved.push({
        index: spec.index,
        edit: spec.edit,
        originalStartLine: spec.startLine,
        originalEndLine: spec.endLine,
        startIdx: targetStartIdx,
        endIdx: targetEndIdx,
        relocated: true,
        lineDelta,
      })
      continue
    }

    if (candidates.length > 1) {
      const candidateLabels = candidates
        .slice(0, 6)
        .map(c => formatLineRangeLabel(c + 1, c + span + 1))
        .join(', ')
      const moreSuffix =
        candidates.length > 6 ? ` (+${candidates.length - 6} more)` : ''
      const snippetRanges: Array<{ startLine: number; endLine: number }> = [
        { startLine: spec.startLine, endLine: spec.endLine },
        ...candidates.slice(0, 3).map(c => ({
          startLine: c + 1,
          endLine: c + span + 1,
        })),
      ]
      const snippet = formatAnchoredSnippet(
        lines,
        currentSnapshotHash,
        snippetRanges,
        contextRadius,
      )
      return {
        ok: false,
        reason: 'ambiguous_anchor',
        errorCode: 7,
        errorMessage: `Ambiguous anchor for anchored_edits[${spec.index}] at ${formatLineRangeLabel(spec.startLine, spec.endLine)} (${spec.startHash}${span > 0 ? `..${spec.endHash}` : ''}): matched ${candidates.length} candidate locations (${candidateLabels}${moreSuffix}). File was NOT modified. Expand the anchored range or use the latest anchors below:\n\n${snippet}`,
        currentSnapshotHash,
      }
    }

    // candidates.length === 0 -> stale anchor conflict
    const actualStartDesc =
      startIdx >= 0 && startIdx < lines.length
        ? `actual line ${spec.startLine} hash is ${fullHashes[startIdx]!.slice(0, LINE_HASH_LEN)}`
        : `file currently has ${lines.length} line(s)`
    const snippet = formatAnchoredSnippet(
      lines,
      currentSnapshotHash,
      [{ startLine: spec.startLine, endLine: spec.endLine }],
      contextRadius,
    )
    return {
      ok: false,
      reason: 'stale_anchor',
      errorCode: 7,
      errorMessage: `Stale anchor for anchored_edits[${spec.index}] at ${formatLineRangeLabel(spec.startLine, spec.endLine)}: expected hash ${spec.startHash}${span > 0 ? `..${spec.endHash}` : ''} (${actualStartDesc}), and no unique relocated match exists. File was NOT modified. Retry using the latest anchors below:\n\n${snippet}`,
      currentSnapshotHash,
    }
  }

  // Validate non-overlapping resolved ranges
  const ascending = [...resolved].sort((a, b) => a.startIdx - b.startIdx)
  for (let i = 1; i < ascending.length; i++) {
    const prev = ascending[i - 1]!
    const curr = ascending[i]!
    if (curr.startIdx <= prev.endIdx) {
      const snippet = formatAnchoredSnippet(
        lines,
        currentSnapshotHash,
        [
          { startLine: prev.startIdx + 1, endLine: prev.endIdx + 1 },
          { startLine: curr.startIdx + 1, endLine: curr.endIdx + 1 },
        ],
        contextRadius,
      )
      return {
        ok: false,
        reason: 'overlapping_edits',
        errorCode: 10,
        errorMessage: `Overlapping anchored_edits detected: edit[${prev.index}] (${formatLineRangeLabel(prev.startIdx + 1, prev.endIdx + 1)}) overlaps edit[${curr.index}] (${formatLineRangeLabel(curr.startIdx + 1, curr.endIdx + 1)}). File was NOT modified.\n\n${snippet}`,
        currentSnapshotHash,
      }
    }
  }

  // Capture representative replaced/replacement snippets in ascending order
  const replacedParts: string[] = []
  const replacementParts: string[] = []
  for (const item of ascending) {
    replacedParts.push(lines.slice(item.startIdx, item.endIdx + 1).join('\n'))
    replacementParts.push(item.edit.new_string)
  }

  // Apply bottom-up atomically
  const nextLines = lines.slice()
  const descending = [...resolved].sort((a, b) => b.startIdx - a.startIdx)
  for (const item of descending) {
    const replacement = splitReplacementLines(item.edit.new_string)
    const deleteCount = item.endIdx - item.startIdx + 1
    nextLines.splice(item.startIdx, deleteCount, ...replacement)
  }

  const updatedContent = joinFileLines(nextLines, eol, hasTrailingNewline)
  const newSnapshotHash = computeSnapshotHash(updatedContent)
  const relocatedEdits: RelocatedEditInfo[] = resolved
    .filter(r => r.relocated)
    .map(r => ({
      index: r.index,
      originalStartLine: r.originalStartLine,
      originalEndLine: r.originalEndLine,
      resolvedStartLine: r.startIdx + 1,
      resolvedEndLine: r.endIdx + 1,
      lineDelta: r.lineDelta,
    }))

  return {
    ok: true,
    updatedContent,
    originalSnapshotHash: currentSnapshotHash,
    newSnapshotHash,
    relocatedEdits,
    replacedSnippet: replacedParts.join('\n---\n'),
    replacementSnippet: replacementParts.join('\n---\n'),
  }
}
