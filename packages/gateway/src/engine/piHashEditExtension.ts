/**
 * OCV5-1402 — Pi engine hash-anchored edit extension surface & projection renderer.
 *
 * Re-exports pure core + cross-process lock primitives for unit tests and provides
 * `renderPiHashEditExtensionSource()` to emit a zero-external-repo-dependency TypeScript
 * extension loaded by `@earendil-works/pi-coding-agent` (`jiti`) from
 * `<launchAgentDir>/extensions/hash-edit.ts`.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  type AnchoredEditConflict,
  type AnchoredEditInput,
  type ApplyAnchoredEditsResult,
  HASH_EDIT_CONTEXT_RADIUS_LINES,
  HASH_EDIT_READ_PAGE_LINES,
  type ReadAnchoredOptions,
  type ReadAnchoredResult,
  type ResolvedAnchoredEdit,
  applyAnchoredEdits,
  computeLineHash,
  computeSnapshotHash,
  formatAnchoredContent,
  formatAnchoredContextSnippet,
  formatAnchoredLines,
  joinFileLines,
  splitFileLines,
} from './piHashEditCore.js'
import {
  type CrossProcessLockOptions,
  HASH_EDIT_LOCK_DIR_NAME,
  HASH_EDIT_LOCK_WAIT_MS,
  HASH_EDIT_STALE_LOCK_AGE_MS,
  PYTHON_FLOCK_HELPER_SCRIPT,
  resolveLockFilePath,
  withCrossProcessFileLock,
} from './piHashEditLock.js'

export {
  HASH_EDIT_CONTEXT_RADIUS_LINES,
  HASH_EDIT_LOCK_DIR_NAME,
  HASH_EDIT_READ_PAGE_LINES,
  applyAnchoredEdits,
  computeLineHash,
  computeSnapshotHash,
  formatAnchoredContent,
  formatAnchoredContextSnippet,
  formatAnchoredLines,
  joinFileLines,
  resolveLockFilePath,
  splitFileLines,
  withCrossProcessFileLock,
  type AnchoredEditConflict,
  type AnchoredEditInput,
  type ApplyAnchoredEditsResult,
  type CrossProcessLockOptions,
  type ReadAnchoredOptions,
  type ReadAnchoredResult,
  type ResolvedAnchoredEdit,
}

export interface HashEditFileOptions extends CrossProcessLockOptions {
  expectedSnapshotHash?: string
}

export function readAnchoredFile(filePath: string, opts?: ReadAnchoredOptions): ReadAnchoredResult {
  const absPath = path.resolve(filePath)
  return { path: absPath, ...formatAnchoredContent(readFileSync(absPath, 'utf8'), opts) }
}

export async function hashEditFile(
  filePath: string,
  anchoredEdits: readonly AnchoredEditInput[],
  opts?: HashEditFileOptions,
): Promise<ApplyAnchoredEditsResult> {
  const absPath = path.resolve(filePath)
  return withCrossProcessFileLock(
    absPath,
    () => {
      const result = applyAnchoredEdits(readFileSync(absPath, 'utf8'), anchoredEdits, {
        expectedSnapshotHash: opts?.expectedSnapshotHash,
      })
      if (result.ok) writeFileSync(absPath, result.nextContent, 'utf8')
      return result
    },
    { lockWaitMs: opts?.lockWaitMs, disablePythonFlock: opts?.disablePythonFlock },
  )
}

/**
 * Render a zero-external-repo-dependency TypeScript extension projected to
 * `<launchAgentDir>/extensions/hash-edit.ts` for `@earendil-works/pi-coding-agent` (`jiti`).
 */
export function renderPiHashEditExtensionSource(): string {
  const pyScriptJson = JSON.stringify(PYTHON_FLOCK_HELPER_SCRIPT)
  return `// Auto-projected by OpenClaude Gateway (OCV5-1402). Do not edit manually.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const CONTEXT_RADIUS = ${HASH_EDIT_CONTEXT_RADIUS_LINES}
const READ_PAGE_LINES = ${HASH_EDIT_READ_PAGE_LINES}
const LOCK_WAIT_MS = ${HASH_EDIT_LOCK_WAIT_MS}
const STALE_DIR_LOCK_MS = ${HASH_EDIT_STALE_LOCK_AGE_MS}
const LOCK_DIR_NAME = ${JSON.stringify(HASH_EDIT_LOCK_DIR_NAME)}
const LINE_HASH_RE = /^[0-9a-f]{4,8}$/
const SNAPSHOT_HASH_RE = /^[0-9a-f]{8,64}$/
const PY_FLOCK_SCRIPT = ${pyScriptJson}

interface AnchoredEditArg {
  start_line: number
  start_hash: string
  end_line?: number
  end_hash?: string
  new_string: string
}

const lineHash8 = (line: string) =>
  createHash('sha256').update(line.replace(/\\r$/, ''), 'utf8').digest('hex').slice(0, 8)
const snapshotHashFull = (content: string) =>
  createHash('sha256').update(content.replace(/\\r\\n/g, '\\n'), 'utf8').digest('hex')

function splitLines(content: string): { lines: string[]; eol: '\\n' | '\\r\\n'; trailing: boolean } {
  const eol: '\\n' | '\\r\\n' = content.includes('\\r\\n') ? '\\r\\n' : '\\n'
  const norm = content.replace(/\\r\\n/g, '\\n')
  if (!norm) return { lines: [], eol, trailing: false }
  const trailing = norm.endsWith('\\n')
  return { lines: (trailing ? norm.slice(0, -1) : norm).split('\\n'), eol, trailing }
}

const joinLines = (lines: readonly string[], eol: '\\n' | '\\r\\n', trailing: boolean) =>
  lines.length === 0 ? '' : lines.join(eol) + (trailing ? eol : '')

function splitReplacement(s: string): string[] {
  const norm = s.replace(/\\r\\n/g, '\\n')
  return norm ? (norm.endsWith('\\n') ? norm.slice(0, -1) : norm).split('\\n') : []
}

function formatSlice(lines: readonly string[], startLine: number, endLine: number): string {
  if (lines.length === 0) return '(empty file)'
  const s = Math.max(1, Math.min(startLine, lines.length))
  const e = Math.max(s, Math.min(endLine, lines.length))
  const out: string[] = []
  for (let ln = s; ln <= e; ln++) {
    const text = lines[ln - 1] ?? ''
    out.push(\`\${ln}#\${lineHash8(text).slice(0, 4)}\\t\${text}\`)
  }
  return out.join('\\n')
}

function formatContext(lines: readonly string[], ranges: ReadonlyArray<{ startLine: number; endLine: number }>): string {
  if (lines.length === 0) return '(empty file)'
  const wins: Array<{ start: number; end: number }> = []
  for (const r of ranges) {
    const s = Number.isInteger(r.startLine) && r.startLine >= 1 ? r.startLine : 1
    const e = Number.isInteger(r.endLine) && r.endLine >= s ? r.endLine : s
    wins.push(s > lines.length
      ? { start: Math.max(1, lines.length - CONTEXT_RADIUS * 2), end: lines.length }
      : { start: Math.max(1, s - CONTEXT_RADIUS), end: Math.min(lines.length, e + CONTEXT_RADIUS) })
  }
  if (wins.length === 0) wins.push({ start: 1, end: Math.min(lines.length, CONTEXT_RADIUS * 2 + 1) })
  wins.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const w of wins) {
    const prev = merged[merged.length - 1]
    if (prev && w.start <= prev.end + 1) prev.end = Math.max(prev.end, w.end)
    else merged.push({ ...w })
  }
  return merged.map((w) => formatSlice(lines, w.start, w.end)).join('\\n...\\n')
}

function resolveUserPath(rawPath: string, cwd: string): string {
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded)
}

function lockPathFor(filePath: string): string {
  const abs = path.resolve(filePath)
  let canonical = abs
  try { canonical = realpathSync(abs) } catch {
    try { canonical = path.join(realpathSync(path.dirname(abs)), path.basename(abs)) } catch { /* fallback */ }
  }
  const lockDir = path.join(os.tmpdir(), LOCK_DIR_NAME)
  mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  return path.join(lockDir, \`\${createHash('sha256').update(canonical, 'utf8').digest('hex')}.lock\`)
}

const localQueues = new Map<string, Promise<void>>()
let pyHelper: any = null
let pyUnavailable = false

function syncRef(h: any): void {
  if (!h || h.closed) return
  const m = h.activeLocks > 0 || h.pending.size > 0 ? 'ref' : 'unref'
  h.child[m](); h.child.stdin?.[m]?.(); h.child.stdout?.[m]?.(); h.child.stderr?.[m]?.()
}

function getHelper(): any {
  if (pyUnavailable || process.platform === 'win32') return null
  if (pyHelper && !pyHelper.closed) return pyHelper
  let child: any
  try { child = spawn('python3', ['-u', '-c', PY_FLOCK_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] }) } catch {
    pyUnavailable = true; return null
  }
  const onExit = () => { try { child.kill() } catch { /* best-effort */ } }
  process.once('exit', onExit)
  const h: any = { child, pending: new Map(), activeLocks: 0, nextId: 1, buf: '', closed: false }
  pyHelper = h
  syncRef(h)
  const closeAll = (err: Error) => {
    if (h.closed) return
    h.closed = true
    process.removeListener('exit', onExit)
    if (pyHelper === h) pyHelper = null
    for (const [, p] of h.pending) { if (p.timer) clearTimeout(p.timer); p.reject(err) }
    h.pending.clear()
  }
  child.stdin.on('error', () => { /* ignore EPIPE */ })
  child.stderr.on('data', () => { /* drain stderr */ })
  child.stdout.on('data', (chunk: Buffer) => {
    h.buf += chunk.toString('utf8')
    for (let idx = h.buf.indexOf('\\n'); idx >= 0; idx = h.buf.indexOf('\\n')) {
      const line = h.buf.slice(0, idx).trim()
      h.buf = h.buf.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        const req = h.pending.get(msg.id)
        if (req) {
          h.pending.delete(msg.id)
          if (req.timer) clearTimeout(req.timer)
          if (msg.ok) req.resolve(); else req.reject(new Error(msg.error || 'flock failed'))
        }
      } catch { /* ignore malformed line */ }
    }
    syncRef(h)
  })
  child.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'EACCES') pyUnavailable = true
    closeAll(err)
  })
  child.on('close', (code: number | null) => closeAll(new Error(\`flock helper closed (code=\${String(code)})\`)))
  return h
}

function sendCmd(h: any, payload: Record<string, unknown>, waitMs: number, onTimeout?: (id: number) => void): Promise<number> {
  if (h.closed || !h.child.stdin.writable) return Promise.reject(new Error('flock helper closed'))
  const id = h.nextId++
  return new Promise((resolve, reject) => {
    const req: any = { resolve: () => resolve(id), reject }
    if (waitMs > 0) {
      req.timer = setTimeout(() => {
        if (!h.pending.has(id)) return
        h.pending.delete(id); onTimeout?.(id); syncRef(h)
        reject(new Error(\`Timed out waiting for file lock after \${waitMs}ms\`))
      }, waitMs)
    }
    h.pending.set(id, req); syncRef(h)
    try { h.child.stdin.write(\`\${JSON.stringify({ id, ...payload })}\\n\`) } catch (err) {
      h.pending.delete(id); if (req.timer) clearTimeout(req.timer); syncRef(h)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

async function acquireFlock(lockFile: string): Promise<(() => Promise<void>) | null> {
  const h = getHelper()
  if (!h) return null
  h.activeLocks++; syncRef(h)
  let token = -1
  try {
    token = await sendCmd(h, { op: 'lock', path: lockFile }, LOCK_WAIT_MS, (id) => {
      if (!h.closed && h.child.stdin.writable) {
        try { h.child.stdin.write(\`\${JSON.stringify({ op: 'cancel', token: id })}\\n\`) } catch { /* ignore */ }
      }
    })
  } catch (err) {
    h.activeLocks = Math.max(0, h.activeLocks - 1); syncRef(h)
    if (pyUnavailable || h.closed) return null
    throw err
  }
  let done = false
  return async () => {
    if (done) return
    done = true
    try { if (!h.closed && h.child.stdin.writable) await sendCmd(h, { op: 'unlock', token }, 5000) } catch { /* OS releases flock */ }
    finally { h.activeLocks = Math.max(0, h.activeLocks - 1); syncRef(h) }
  }
}

async function acquireDirLock(lockFile: string): Promise<() => Promise<void>> {
  const dir = \`\${lockFile}.d\`
  const deadline = Date.now() + LOCK_WAIT_MS
  while (true) {
    try {
      mkdirSync(dir, { mode: 0o700 })
      let done = false
      return async () => { if (!done) { done = true; try { rmdirSync(dir) } catch { /* best-effort */ } } }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      try { if (Date.now() - statSync(dir).mtimeMs > STALE_DIR_LOCK_MS) { rmSync(dir, { recursive: true, force: true }); continue } }
      catch { continue }
      if (Date.now() >= deadline) throw new Error(\`Timed out waiting for lock \${dir}\`)
      await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 15)))
    }
  }
}

async function withFileLock<T>(filePath: string, fn: () => Promise<T> | T): Promise<T> {
  const lockFile = lockPathFor(filePath)
  const prev = localQueues.get(lockFile) ?? Promise.resolve()
  let releaseLocal!: () => void
  const cur = new Promise<void>((r) => { releaseLocal = r })
  const tail = prev.then(() => cur)
  localQueues.set(lockFile, tail)
  await prev
  try {
    const release = (await acquireFlock(lockFile)) ?? (await acquireDirLock(lockFile))
    try { return await fn() } finally { await release() }
  } finally {
    releaseLocal()
    if (localQueues.get(lockFile) === tail) localQueues.delete(lockFile)
  }
}

function applyAnchoredEditsInternal(content: string, anchoredEdits: readonly AnchoredEditArg[], expectedSnapshotHash?: string) {
  const fullSnap = snapshotHashFull(content)
  const snap = fullSnap.slice(0, 8)
  const { lines, eol, trailing } = splitLines(content)
  const focusFrom = (edits: ReadonlyArray<Partial<AnchoredEditArg>>, extras: Array<{ startLine: number; endLine: number }> = []) => [
    ...edits.filter((e) => typeof e.start_line === 'number' && Number.isInteger(e.start_line)).map((e) => {
      const s = e.start_line as number
      const end = typeof e.end_line === 'number' && Number.isInteger(e.end_line) ? e.end_line : s
      return { startLine: s, endLine: Math.max(s, end) }
    }),
    ...extras,
  ]
  if (!Array.isArray(anchoredEdits) || anchoredEdits.length === 0) {
    return { ok: false as const, reason: 'invalid', snapshotHash: snap, error: 'anchored_edits must be a non-empty array.', contextSnippet: formatContext(lines, []) }
  }
  if (expectedSnapshotHash !== undefined && expectedSnapshotHash.trim() !== '') {
    const exp = expectedSnapshotHash.trim().toLowerCase()
    if (!SNAPSHOT_HASH_RE.test(exp) || !fullSnap.startsWith(exp)) {
      return { ok: false as const, reason: 'snapshot_mismatch', snapshotHash: snap, error: \`Snapshot hash mismatch: expected \${exp}, actual \${snap}.\`, contextSnippet: formatContext(lines, focusFrom(anchoredEdits)) }
    }
  }
  const normalized: Array<{ index: number; startLine: number; endLine: number; startHash: string; endHash: string; newString: string }> = []
  const errs: string[] = []
  for (let i = 0; i < anchoredEdits.length; i++) {
    const raw = anchoredEdits[i]
    if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.start_line) || raw.start_line < 1) { errs.push(\`Edit #\${i + 1}: start_line must be an integer >= 1.\`); continue }
    const sh = typeof raw.start_hash === 'string' ? raw.start_hash.trim().toLowerCase() : ''
    if (!LINE_HASH_RE.test(sh)) { errs.push(\`Edit #\${i + 1}: start_hash must be 4–8 hex chars.\`); continue }
    const el = raw.end_line === undefined ? raw.start_line : raw.end_line
    if (!Number.isInteger(el) || el < raw.start_line) { errs.push(\`Edit #\${i + 1}: end_line must be an integer >= start_line.\`); continue }
    let eh = ''
    if (el === raw.start_line) {
      if (raw.end_hash === undefined || raw.end_hash.trim() === '') eh = sh
      else {
        eh = raw.end_hash.trim().toLowerCase()
        if (!LINE_HASH_RE.test(eh) || (!sh.startsWith(eh) && !eh.startsWith(sh))) { errs.push(\`Edit #\${i + 1}: invalid or conflicting end_hash on single-line edit.\`); continue }
      }
    } else {
      eh = typeof raw.end_hash === 'string' ? raw.end_hash.trim().toLowerCase() : ''
      if (!LINE_HASH_RE.test(eh)) { errs.push(\`Edit #\${i + 1}: end_hash (4–8 hex chars) is required when end_line > start_line.\`); continue }
    }
    if (typeof raw.new_string !== 'string') { errs.push(\`Edit #\${i + 1}: new_string must be a string.\`); continue }
    normalized.push({ index: i, startLine: raw.start_line, endLine: el, startHash: sh, endHash: eh, newString: raw.new_string })
  }
  if (errs.length > 0) return { ok: false as const, reason: 'invalid', snapshotHash: snap, error: errs.join('\\n'), contextSnippet: formatContext(lines, focusFrom(anchoredEdits)) }

  const hashes8 = lines.map((l) => lineHash8(l))
  const matchAt = (idx: number, h: string) => Boolean(hashes8[idx]?.startsWith(h))
  const resolved: Array<{ index: number; requestedStartLine: number; requestedEndLine: number; resolvedStartLine: number; resolvedEndLine: number; relocated: boolean; lineOffset: number; newString: string }> = []
  const conflicts: string[] = []
  const extras: Array<{ startLine: number; endLine: number }> = []
  for (const edit of normalized) {
    const span = edit.endLine - edit.startLine
    const si = edit.startLine - 1
    const ei = edit.endLine - 1
    if (si >= 0 && ei < lines.length && matchAt(si, edit.startHash) && matchAt(ei, edit.endHash)) {
      resolved.push({ index: edit.index, requestedStartLine: edit.startLine, requestedEndLine: edit.endLine, resolvedStartLine: edit.startLine, resolvedEndLine: edit.endLine, relocated: false, lineOffset: 0, newString: edit.newString })
      continue
    }
    const cands: number[] = []
    for (let idx = 0; idx + span < lines.length; idx++) {
      if (matchAt(idx, edit.startHash) && matchAt(idx + span, edit.endHash)) cands.push(idx + 1)
    }
    if (cands.length === 1) {
      const target = cands[0]!
      resolved.push({ index: edit.index, requestedStartLine: edit.startLine, requestedEndLine: edit.endLine, resolvedStartLine: target, resolvedEndLine: target + span, relocated: true, lineOffset: target - edit.startLine, newString: edit.newString })
    } else if (cands.length > 1) {
      for (const c of cands.slice(0, 3)) extras.push({ startLine: c, endLine: c + span })
      conflicts.push(\`Edit #\${edit.index + 1} (\${edit.startLine}#\${edit.startHash}..\${edit.endLine}#\${edit.endHash}): ambiguous anchor — matched \${cands.length} locations at start lines [\${cands.join(', ')}].\`)
    } else {
      conflicts.push(\`Edit #\${edit.index + 1} (\${edit.startLine}#\${edit.startHash}..\${edit.endLine}#\${edit.endHash}): stale anchor — no matching span in file (at requested position: \${edit.startLine}#\${hashes8[si]?.slice(0, 4) ?? 'EOF'}..\${edit.endLine}#\${hashes8[ei]?.slice(0, 4) ?? 'EOF'}).\`)
    }
  }
  if (conflicts.length > 0) return { ok: false as const, reason: 'conflict', snapshotHash: snap, error: conflicts.join('\\n'), contextSnippet: formatContext(lines, focusFrom(anchoredEdits, extras)) }

  const asc = [...resolved].sort((a, b) => a.resolvedStartLine - b.resolvedStartLine || a.resolvedEndLine - b.resolvedEndLine)
  for (let i = 0; i + 1 < asc.length; i++) {
    const a = asc[i]!; const b = asc[i + 1]!
    if (a.resolvedEndLine >= b.resolvedStartLine) {
      return { ok: false as const, reason: 'overlap', snapshotHash: snap, error: \`Overlapping anchored edits: Edit #\${a.index + 1} (\${a.resolvedStartLine}..\${a.resolvedEndLine}) overlaps Edit #\${b.index + 1} (\${b.resolvedStartLine}..\${b.resolvedEndLine}).\`, contextSnippet: formatContext(lines, resolved.map((r) => ({ startLine: r.resolvedStartLine, endLine: r.resolvedEndLine }))) }
    }
  }
  const nextLines = [...lines]
  for (const edit of [...resolved].sort((a, b) => b.resolvedStartLine - a.resolvedStartLine)) {
    nextLines.splice(edit.resolvedStartLine - 1, edit.resolvedEndLine - edit.resolvedStartLine + 1, ...splitReplacement(edit.newString))
  }
  const nextContent = joinLines(nextLines, eol, trailing)
  return { ok: true as const, nextContent, previousSnapshotHash: snap, snapshotHash: snapshotHashFull(nextContent).slice(0, 8), totalLines: nextLines.length, applied: resolved, relocatedCount: resolved.filter((r) => r.relocated).length }
}

const readAnchoredSchema = Type.Object({
  path: Type.String({ description: 'Path to the file to read (relative to cwd or absolute).' }),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: '1-based starting line number.' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: 'Maximum number of lines to read.' })),
})

const hashEditSchema = Type.Object({
  path: Type.String({ description: 'Path to the file to edit (relative to cwd or absolute).' }),
  expected_snapshot_hash: Type.Optional(Type.String({ description: 'Optional 8-hex file snapshot hash from read_anchored for strict whole-file CAS.' })),
  anchored_edits: Type.Array(Type.Object({
    start_line: Type.Integer({ minimum: 1, description: '1-based start line number of target range.' }),
    start_hash: Type.String({ description: '4-8 hex line hash for start_line from read_anchored.' }),
    end_line: Type.Optional(Type.Integer({ minimum: 1, description: '1-based inclusive end line number (defaults to start_line).' })),
    end_hash: Type.Optional(Type.String({ description: '4-8 hex line hash for end_line (required when end_line > start_line).' })),
    new_string: Type.String({ description: 'Replacement text (empty string deletes the line range).' }),
  }), { minItems: 1, description: 'Non-overlapping line-anchored edits applied atomically bottom-up under cross-process flock.' }),
})

export default function registerHashEditExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'read_anchored',
    label: 'read_anchored',
    description: 'Read a file with a [snapshot_hash] header and LINE#HASH\\t<content> line anchors for reliable hash_edit operations.',
    promptSnippet: 'Read file lines with [snapshot_hash] and LINE#HASH anchors for hash_edit',
    promptGuidelines: ['Use read_anchored before hash_edit to get [snapshot_hash] and LINE#HASH anchors.'],
    annotations: { readOnlyHint: true },
    parameters: readAnchoredSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: 'text', text: 'Operation aborted.' }], details: { aborted: true }, isError: true }
      const targetPath = resolveUserPath(params.path, ctx?.cwd || process.cwd())
      try {
        const raw = readFileSync(targetPath, 'utf8')
        const snap = snapshotHashFull(raw).slice(0, 8)
        const { lines } = splitLines(raw)
        const header = \`[snapshot_hash: \${snap}]\`
        if (lines.length === 0) {
          return { content: [{ type: 'text', text: \`\${header}\\n(empty file)\` }], details: { path: targetPath, snapshot_hash: snap, total_lines: 0, start_line: 0, end_line: 0, truncated: false } }
        }
        const offset = params.offset ?? 1
        const limit = params.limit ?? READ_PAGE_LINES
        if (!Number.isInteger(offset) || offset < 1) return { content: [{ type: 'text', text: \`Invalid offset: \${String(params.offset)}\` }], details: { path: targetPath }, isError: true }
        if (!Number.isInteger(limit) || limit < 1) return { content: [{ type: 'text', text: \`Invalid limit: \${String(params.limit)}\` }], details: { path: targetPath }, isError: true }
        if (offset > lines.length) return { content: [{ type: 'text', text: \`\${header}\\nOffset \${offset} exceeds total lines (\${lines.length}) in \${params.path}.\` }], details: { path: targetPath, snapshot_hash: snap, total_lines: lines.length }, isError: true }
        const endLine = Math.min(lines.length, offset + limit - 1)
        const truncated = endLine < lines.length
        const footer = truncated ? \`\\n[showing lines \${offset}-\${endLine} of \${lines.length}; pass offset=\${endLine + 1} to continue]\` : ''
        return { content: [{ type: 'text', text: \`\${header}\\n\${formatSlice(lines, offset, endLine)}\${footer}\` }], details: { path: targetPath, snapshot_hash: snap, total_lines: lines.length, start_line: offset, end_line: endLine, truncated } }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { content: [{ type: 'text', text: \`Failed to read "\${params.path}": \${msg}\` }], details: { path: targetPath, error: msg }, isError: true }
      }
    },
  })

  pi.registerTool({
    name: 'hash_edit',
    label: 'hash_edit',
    description: 'Atomically edit file line ranges using LINE#HASH anchors from read_anchored. Auto-relocates unique line drift under cross-process flock; rejects stale or ambiguous edits without writing and returns latest [snapshot_hash] + ±5 anchored context lines.',
    promptSnippet: 'Atomically edit files using LINE#HASH anchors with drift relocation and flock safety',
    promptGuidelines: ['Use hash_edit with LINE#HASH anchors from read_anchored; on conflict, retry immediately using the returned updated anchors.'],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    parameters: hashEditSchema,
    prepareArguments(raw: unknown) {
      if (!raw || typeof raw !== 'object') return raw as any
      const obj = { ...(raw as Record<string, unknown>) }
      if (typeof obj.anchored_edits === 'string') {
        try {
          const parsed = JSON.parse(obj.anchored_edits)
          obj.anchored_edits = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : obj.anchored_edits
        } catch { /* let schema validator report */ }
      } else if (obj.anchored_edits && typeof obj.anchored_edits === 'object' && !Array.isArray(obj.anchored_edits)) {
        obj.anchored_edits = [obj.anchored_edits]
      }
      return obj as any
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: 'text', text: 'Operation aborted.' }], details: { aborted: true }, isError: true }
      const targetPath = resolveUserPath(params.path, ctx?.cwd || process.cwd())
      try {
        const outcome = await withFileLock(targetPath, () => {
          if (signal?.aborted) return { aborted: true as const }
          const applied = applyAnchoredEditsInternal(readFileSync(targetPath, 'utf8'), params.anchored_edits, params.expected_snapshot_hash)
          if (applied.ok) writeFileSync(targetPath, applied.nextContent, 'utf8')
          return applied
        })
        if ('aborted' in outcome) return { content: [{ type: 'text', text: 'Operation aborted.' }], details: { aborted: true }, isError: true }
        if (!outcome.ok) {
          const text = [
            \`hash_edit rejected (\${outcome.reason}) for \${params.path} — file was NOT modified.\`,
            outcome.error,
            \`[snapshot_hash: \${outcome.snapshotHash}]\`,
            'Latest anchored context:',
            outcome.contextSnippet,
          ].join('\\n')
          return { content: [{ type: 'text', text }], details: { path: targetPath, reason: outcome.reason, snapshot_hash: outcome.snapshotHash }, isError: true }
        }
        const relocatedSummary = outcome.relocatedCount > 0
          ? \`\\nAuto-relocated \${outcome.relocatedCount} edit(s): \${outcome.applied.filter((a) => a.relocated).map((a) => \`#\${a.index + 1} (\${a.requestedStartLine}..\${a.requestedEndLine} -> \${a.resolvedStartLine}..\${a.resolvedEndLine}, offset \${a.lineOffset >= 0 ? '+' : ''}\${a.lineOffset})\`).join('; ')}\`
          : ''
        return {
          content: [{ type: 'text', text: \`Applied \${outcome.applied.length} anchored edit(s) to \${params.path}.\\n[snapshot_hash: \${outcome.snapshotHash}]\${relocatedSummary}\` }],
          details: { path: targetPath, previous_snapshot_hash: outcome.previousSnapshotHash, snapshot_hash: outcome.snapshotHash, total_lines: outcome.totalLines, applied_count: outcome.applied.length, relocated_count: outcome.relocatedCount, applied: outcome.applied },
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { content: [{ type: 'text', text: \`hash_edit failed for "\${params.path}": \${msg}\` }], details: { path: targetPath, error: msg }, isError: true }
      }
    },
  })
}
`
}
