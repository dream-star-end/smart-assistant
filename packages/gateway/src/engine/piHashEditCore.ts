/**
 * Pure hash-anchored file read & edit algorithms (OCV5-1402).
 *
 * Shared protocol contract with CCB (`FileEditTool` / `FileReadTool`):
 *   - Line hash: `sha256(line.replace(/\r$/, ''))` UTF-8 -> first 4 lowercase hex chars
 *     (expected input accepts 4–8 hex chars, case-insensitive, trimmed).
 *   - Snapshot hash: `sha256(content.replace(/\r\n/g, '\n'))` UTF-8 -> first 8 lowercase hex chars.
 *   - Anchored format: `[snapshot_hash: <8hex>]\n` + `LINE#HASH\t<content>` (1-based).
 *   - Drift relocation: exact `[start_line, end_line]` match first; otherwise full-file same-span
 *     hash scan. Unique match auto-relocates; 0 (stale) or >1 (ambiguous) rejects without writing
 *     and returns latest `snapshot_hash` + `±5` anchored lines.
 */
import { createHash } from 'node:crypto'

export const HASH_EDIT_CONTEXT_RADIUS_LINES = 5
export const HASH_EDIT_READ_PAGE_LINES = 2000

const LINE_HASH_HEX_RE = /^[0-9a-f]{4,8}$/
const SNAPSHOT_HASH_HEX_RE = /^[0-9a-f]{8,64}$/

export interface AnchoredEditInput {
  start_line: number
  start_hash: string
  end_line?: number
  end_hash?: string
  new_string: string
}

export interface ResolvedAnchoredEdit {
  index: number
  requestedStartLine: number
  requestedEndLine: number
  resolvedStartLine: number
  resolvedEndLine: number
  relocated: boolean
  lineOffset: number
  newString: string
}

export interface AnchoredEditConflict {
  index: number
  kind: 'invalid' | 'stale' | 'ambiguous' | 'overlap' | 'snapshot_mismatch'
  message: string
  requestedStartLine?: number
  requestedEndLine?: number
  candidateStartLines?: number[]
}

export type ApplyAnchoredEditsResult =
  | {
      ok: true
      nextContent: string
      previousSnapshotHash: string
      snapshotHash: string
      totalLines: number
      applied: ResolvedAnchoredEdit[]
      relocatedCount: number
    }
  | {
      ok: false
      reason: 'invalid' | 'snapshot_mismatch' | 'conflict' | 'overlap'
      snapshotHash: string
      error: string
      contextSnippet: string
      conflicts: AnchoredEditConflict[]
    }

export interface ReadAnchoredOptions {
  offset?: number
  limit?: number
}

export interface ReadAnchoredResult {
  path: string
  snapshotHash: string
  totalLines: number
  startLine: number
  endLine: number
  truncated: boolean
  text: string
}

interface NormalizedEdit {
  index: number
  startLine: number
  endLine: number
  startHash: string
  endHash: string
  newString: string
}

function computeLineHash8(line: string): string {
  return createHash('sha256').update(line.replace(/\r$/, ''), 'utf8').digest('hex').slice(0, 8)
}

export function computeLineHash(line: string): string {
  return computeLineHash8(line).slice(0, 4)
}

function computeSnapshotHashFull(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n'), 'utf8').digest('hex')
}

export function computeSnapshotHash(content: string): string {
  return computeSnapshotHashFull(content).slice(0, 8)
}

export function splitFileLines(content: string): {
  lines: string[]
  eol: '\n' | '\r\n'
  hasTrailingNewline: boolean
} {
  const eol: '\n' | '\r\n' = content.includes('\r\n') ? '\r\n' : '\n'
  const normalized = content.replace(/\r\n/g, '\n')
  if (normalized.length === 0) return { lines: [], eol, hasTrailingNewline: false }
  const hasTrailingNewline = normalized.endsWith('\n')
  return {
    lines: (hasTrailingNewline ? normalized.slice(0, -1) : normalized).split('\n'),
    eol,
    hasTrailingNewline,
  }
}

export function joinFileLines(
  lines: readonly string[],
  eol: '\n' | '\r\n',
  hasTrailingNewline: boolean,
): string {
  return lines.length === 0 ? '' : lines.join(eol) + (hasTrailingNewline ? eol : '')
}

function splitReplacementLines(newString: string): string[] {
  const normalized = newString.replace(/\r\n/g, '\n')
  if (normalized.length === 0) return []
  return (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n')
}

export function formatAnchoredLines(
  lines: readonly string[],
  startLine = 1,
  endLine = lines.length,
): string {
  if (lines.length === 0) return '(empty file)'
  const s = Math.max(1, Math.min(startLine, lines.length))
  const e = Math.max(s, Math.min(endLine, lines.length))
  const out: string[] = []
  for (let ln = s; ln <= e; ln++) {
    const text = lines[ln - 1] ?? ''
    out.push(`${ln}#${computeLineHash(text)}\t${text}`)
  }
  return out.join('\n')
}

export function formatAnchoredContent(
  content: string,
  opts?: ReadAnchoredOptions,
): Omit<ReadAnchoredResult, 'path'> {
  const snapshotHash = computeSnapshotHash(content)
  const { lines } = splitFileLines(content)
  const header = `[snapshot_hash: ${snapshotHash}]`
  if (lines.length === 0) {
    return {
      snapshotHash,
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      truncated: false,
      text: `${header}\n(empty file)`,
    }
  }
  const startLine = opts?.offset ?? 1
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new Error(`Invalid offset: ${String(opts?.offset)}. Expected a 1-based positive integer.`)
  }
  const limit = opts?.limit ?? HASH_EDIT_READ_PAGE_LINES
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`Invalid limit: ${String(opts?.limit)}. Expected a positive integer.`)
  }
  if (startLine > lines.length) {
    throw new Error(`${header}\nOffset ${startLine} exceeds total lines (${lines.length}).`)
  }
  const endLine = Math.min(lines.length, startLine + limit - 1)
  const truncated = endLine < lines.length
  const body = formatAnchoredLines(lines, startLine, endLine)
  const footer = truncated
    ? `\n[showing lines ${startLine}-${endLine} of ${lines.length}; pass offset=${endLine + 1} to continue]`
    : ''
  return {
    snapshotHash,
    totalLines: lines.length,
    startLine,
    endLine,
    truncated,
    text: `${header}\n${body}${footer}`,
  }
}

export function formatAnchoredContextSnippet(
  lines: readonly string[],
  focusRanges: ReadonlyArray<{ startLine: number; endLine: number }>,
  radius = HASH_EDIT_CONTEXT_RADIUS_LINES,
): string {
  if (lines.length === 0) return '(empty file)'
  const rawWindows: Array<{ start: number; end: number }> = []
  for (const range of focusRanges) {
    const s = Number.isInteger(range.startLine) && range.startLine >= 1 ? range.startLine : 1
    const e = Number.isInteger(range.endLine) && range.endLine >= s ? range.endLine : s
    rawWindows.push(
      s > lines.length
        ? { start: Math.max(1, lines.length - radius * 2), end: lines.length }
        : { start: Math.max(1, s - radius), end: Math.min(lines.length, e + radius) },
    )
  }
  if (rawWindows.length === 0) {
    rawWindows.push({ start: 1, end: Math.min(lines.length, radius * 2 + 1) })
  }
  rawWindows.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const win of rawWindows) {
    const prev = merged[merged.length - 1]
    if (prev && win.start <= prev.end + 1) prev.end = Math.max(prev.end, win.end)
    else merged.push({ ...win })
  }
  return merged.map((w) => formatAnchoredLines(lines, w.start, w.end)).join('\n...\n')
}

function normalizeExpectedLineHash(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return LINE_HASH_HEX_RE.test(normalized) ? normalized : null
}

function normalizeAnchoredEdit(
  raw: AnchoredEditInput | undefined,
  index: number,
): { ok: true; edit: NormalizedEdit } | { ok: false; conflict: AnchoredEditConflict } {
  const fail = (
    message: string,
    requestedStartLine?: number,
    requestedEndLine?: number,
  ): { ok: false; conflict: AnchoredEditConflict } => ({
    ok: false,
    conflict: { index, kind: 'invalid', message, requestedStartLine, requestedEndLine },
  })
  if (!raw || typeof raw !== 'object') return fail(`Edit #${index + 1}: expected an object.`)
  if (!Number.isInteger(raw.start_line) || raw.start_line < 1) {
    return fail(`Edit #${index + 1}: start_line must be an integer >= 1.`)
  }
  const startHash = normalizeExpectedLineHash(raw.start_hash)
  if (!startHash) {
    return fail(`Edit #${index + 1}: start_hash must be 4–8 hex characters.`, raw.start_line)
  }
  const endLine = raw.end_line === undefined ? raw.start_line : raw.end_line
  if (!Number.isInteger(endLine) || endLine < raw.start_line) {
    return fail(
      `Edit #${index + 1}: end_line must be an integer >= start_line (${raw.start_line}).`,
      raw.start_line,
    )
  }
  let endHash: string | null
  if (endLine === raw.start_line) {
    if (raw.end_hash === undefined || raw.end_hash.trim() === '') {
      endHash = startHash
    } else {
      endHash = normalizeExpectedLineHash(raw.end_hash)
      if (!endHash) {
        return fail(`Edit #${index + 1}: end_hash must be 4–8 hex characters.`, raw.start_line, endLine)
      }
      if (!startHash.startsWith(endHash) && !endHash.startsWith(startHash)) {
        return fail(
          `Edit #${index + 1}: start_hash (${startHash}) and end_hash (${endHash}) conflict on single-line edit.`,
          raw.start_line,
          endLine,
        )
      }
    }
  } else {
    if (raw.end_hash === undefined || raw.end_hash.trim() === '') {
      return fail(
        `Edit #${index + 1}: end_hash is required when end_line (${endLine}) > start_line (${raw.start_line}).`,
        raw.start_line,
        endLine,
      )
    }
    endHash = normalizeExpectedLineHash(raw.end_hash)
    if (!endHash) {
      return fail(`Edit #${index + 1}: end_hash must be 4–8 hex characters.`, raw.start_line, endLine)
    }
  }
  if (typeof raw.new_string !== 'string') {
    return fail(`Edit #${index + 1}: new_string must be a string.`, raw.start_line, endLine)
  }
  return {
    ok: true,
    edit: { index, startLine: raw.start_line, endLine, startHash, endHash, newString: raw.new_string },
  }
}

export function applyAnchoredEdits(
  content: string,
  anchoredEdits: readonly AnchoredEditInput[],
  opts?: { expectedSnapshotHash?: string },
): ApplyAnchoredEditsResult {
  const fullSnapshotHash = computeSnapshotHashFull(content)
  const snapshotHash = fullSnapshotHash.slice(0, 8)
  const { lines, eol, hasTrailingNewline } = splitFileLines(content)

  const focusFrom = (
    edits: ReadonlyArray<Partial<AnchoredEditInput>>,
    extras: ReadonlyArray<{ startLine: number; endLine: number }> = [],
  ) => {
    const ranges: Array<{ startLine: number; endLine: number }> = []
    for (const edit of edits) {
      if (typeof edit.start_line === 'number' && Number.isInteger(edit.start_line)) {
        const end =
          typeof edit.end_line === 'number' && Number.isInteger(edit.end_line)
            ? edit.end_line
            : edit.start_line
        ranges.push({ startLine: edit.start_line, endLine: Math.max(edit.start_line, end) })
      }
    }
    for (const extra of extras) ranges.push(extra)
    return ranges
  }

  if (!Array.isArray(anchoredEdits) || anchoredEdits.length === 0) {
    const msg = 'anchored_edits must be a non-empty array.'
    return {
      ok: false,
      reason: 'invalid',
      snapshotHash,
      error: msg,
      contextSnippet: formatAnchoredContextSnippet(lines, []),
      conflicts: [{ index: 0, kind: 'invalid', message: msg }],
    }
  }

  if (opts?.expectedSnapshotHash !== undefined && opts.expectedSnapshotHash.trim() !== '') {
    const normExp = opts.expectedSnapshotHash.trim().toLowerCase()
    if (!SNAPSHOT_HASH_HEX_RE.test(normExp) || !fullSnapshotHash.startsWith(normExp)) {
      const msg = `Snapshot hash mismatch: expected ${normExp}, actual ${snapshotHash}.`
      return {
        ok: false,
        reason: 'snapshot_mismatch',
        snapshotHash,
        error: msg,
        contextSnippet: formatAnchoredContextSnippet(lines, focusFrom(anchoredEdits)),
        conflicts: [{ index: 0, kind: 'snapshot_mismatch', message: msg }],
      }
    }
  }

  const normalizedEdits: NormalizedEdit[] = []
  const validationConflicts: AnchoredEditConflict[] = []
  for (let i = 0; i < anchoredEdits.length; i++) {
    const checked = normalizeAnchoredEdit(anchoredEdits[i], i)
    if (checked.ok) normalizedEdits.push(checked.edit)
    else validationConflicts.push(checked.conflict)
  }
  if (validationConflicts.length > 0) {
    return {
      ok: false,
      reason: 'invalid',
      snapshotHash,
      error: validationConflicts.map((c) => c.message).join('\n'),
      contextSnippet: formatAnchoredContextSnippet(lines, focusFrom(anchoredEdits)),
      conflicts: validationConflicts,
    }
  }

  const lineHashes8 = lines.map((line) => computeLineHash8(line))
  const matchesLine = (idx: number, expectedHash: string): boolean =>
    Boolean(lineHashes8[idx]?.startsWith(expectedHash))

  const resolved: ResolvedAnchoredEdit[] = []
  const resolutionConflicts: AnchoredEditConflict[] = []
  const extraFocusRanges: Array<{ startLine: number; endLine: number }> = []

  for (const edit of normalizedEdits) {
    const span = edit.endLine - edit.startLine
    const exactStart = edit.startLine - 1
    const exactEnd = edit.endLine - 1
    if (
      exactStart >= 0 &&
      exactEnd < lines.length &&
      matchesLine(exactStart, edit.startHash) &&
      matchesLine(exactEnd, edit.endHash)
    ) {
      resolved.push({
        index: edit.index,
        requestedStartLine: edit.startLine,
        requestedEndLine: edit.endLine,
        resolvedStartLine: edit.startLine,
        resolvedEndLine: edit.endLine,
        relocated: false,
        lineOffset: 0,
        newString: edit.newString,
      })
      continue
    }

    const candidates: number[] = []
    for (let idx = 0; idx + span < lines.length; idx++) {
      if (matchesLine(idx, edit.startHash) && matchesLine(idx + span, edit.endHash)) {
        candidates.push(idx + 1)
      }
    }
    if (candidates.length === 1) {
      const target = candidates[0]!
      resolved.push({
        index: edit.index,
        requestedStartLine: edit.startLine,
        requestedEndLine: edit.endLine,
        resolvedStartLine: target,
        resolvedEndLine: target + span,
        relocated: true,
        lineOffset: target - edit.startLine,
        newString: edit.newString,
      })
    } else if (candidates.length > 1) {
      for (const cand of candidates.slice(0, 3)) {
        extraFocusRanges.push({ startLine: cand, endLine: cand + span })
      }
      resolutionConflicts.push({
        index: edit.index,
        kind: 'ambiguous',
        requestedStartLine: edit.startLine,
        requestedEndLine: edit.endLine,
        candidateStartLines: candidates,
        message: `Edit #${edit.index + 1} (${edit.startLine}#${edit.startHash}..${edit.endLine}#${edit.endHash}): ambiguous anchor — matched ${candidates.length} locations at start lines [${candidates.join(', ')}].`,
      })
    } else {
      const actualS = lineHashes8[exactStart]?.slice(0, 4) ?? 'EOF'
      const actualE = lineHashes8[exactEnd]?.slice(0, 4) ?? 'EOF'
      resolutionConflicts.push({
        index: edit.index,
        kind: 'stale',
        requestedStartLine: edit.startLine,
        requestedEndLine: edit.endLine,
        message: `Edit #${edit.index + 1} (${edit.startLine}#${edit.startHash}..${edit.endLine}#${edit.endHash}): stale anchor — no matching span in file (at requested position: ${edit.startLine}#${actualS}..${edit.endLine}#${actualE}).`,
      })
    }
  }

  if (resolutionConflicts.length > 0) {
    return {
      ok: false,
      reason: 'conflict',
      snapshotHash,
      error: resolutionConflicts.map((c) => c.message).join('\n'),
      contextSnippet: formatAnchoredContextSnippet(lines, focusFrom(anchoredEdits, extraFocusRanges)),
      conflicts: resolutionConflicts,
    }
  }

  const ascending = [...resolved].sort(
    (a, b) => a.resolvedStartLine - b.resolvedStartLine || a.resolvedEndLine - b.resolvedEndLine,
  )
  const overlapConflicts: AnchoredEditConflict[] = []
  for (let i = 0; i + 1 < ascending.length; i++) {
    const cur = ascending[i]!
    const next = ascending[i + 1]!
    if (cur.resolvedEndLine >= next.resolvedStartLine) {
      overlapConflicts.push({
        index: next.index,
        kind: 'overlap',
        requestedStartLine: next.requestedStartLine,
        requestedEndLine: next.requestedEndLine,
        message: `Overlapping anchored edits: Edit #${cur.index + 1} (${cur.resolvedStartLine}..${cur.resolvedEndLine}) overlaps Edit #${next.index + 1} (${next.resolvedStartLine}..${next.resolvedEndLine}).`,
      })
    }
  }
  if (overlapConflicts.length > 0) {
    return {
      ok: false,
      reason: 'overlap',
      snapshotHash,
      error: overlapConflicts.map((c) => c.message).join('\n'),
      contextSnippet: formatAnchoredContextSnippet(
        lines,
        resolved.map((r) => ({ startLine: r.resolvedStartLine, endLine: r.resolvedEndLine })),
      ),
      conflicts: overlapConflicts,
    }
  }

  const nextLines = [...lines]
  for (const edit of [...resolved].sort((a, b) => b.resolvedStartLine - a.resolvedStartLine)) {
    nextLines.splice(
      edit.resolvedStartLine - 1,
      edit.resolvedEndLine - edit.resolvedStartLine + 1,
      ...splitReplacementLines(edit.newString),
    )
  }
  const nextContent = joinFileLines(nextLines, eol, hasTrailingNewline)
  return {
    ok: true,
    nextContent,
    previousSnapshotHash: snapshotHash,
    snapshotHash: computeSnapshotHash(nextContent),
    totalLines: nextLines.length,
    applied: resolved,
    relocatedCount: resolved.filter((e) => e.relocated).length,
  }
}
