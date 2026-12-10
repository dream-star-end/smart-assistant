/**
 * Zero-DOM pure parsers for tool execution streams, unified diffs, Codex `apply_patch` file changes,
 * ripgrep/glob outputs, and structured MCP payloads (OCV5-1185 P2-2A).
 *
 * Shared across Web (`packages/web-react/src/components/tool`), Desktop, and Mobile hosts.
 */

export type ToolInputRecord = Record<string, unknown> | null | undefined

function asStr(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asArr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// ── 1. Shell & oc_bash Stream Parsers ────────────────────────────────────────

export type OcBashOutputStreams = {
  stdout: string
  stderr: string
  exitCode: number | null
  note: string
}

export type ShellEnvelopeStreams = {
  stdout: string
  stderr: string
  exitCode: number | null
  background: boolean
}

export type TerminalSegment = {
  text: string
  tone: 'stdout' | 'stderr' | 'exit'
}

/** Recognizes `oc_bash` plain-text output format (`exit=N ...\n<stdout>\n--- stderr ---\n<stderr>`). */
export function parseOcBashOutputStreams(output: string): OcBashOutputStreams | null {
  const trimmed = output.trim()
  const match =
    /^(?:Encountered error in tool execution:\s*)?(?:status=([a-z_]+)\s+(?:job_id=\S+\s+)?)?exit=(\d+|none)\b([^\r\n]*)(?:\r?\n([\s\S]*))?$/i.exec(
      trimmed,
    )
  if (!match) return null
  const rawExit = match[2] ?? ''
  const exitCode = rawExit && rawExit !== 'none' ? Number(rawExit) : null
  const restHeader = (match[3] ?? '').trim()
  const body = match[4] ?? ''
  const stderrMarker = '\n--- stderr ---\n'
  const sep = body.indexOf(stderrMarker)
  let stdout = ''
  let stderr = ''
  if (sep >= 0) {
    stdout = body.slice(0, sep)
    stderr = body.slice(sep + stderrMarker.length)
  } else if (body.startsWith('--- stderr ---\n')) {
    stderr = body.slice('--- stderr ---\n'.length)
  } else {
    stdout = body
  }
  const timeoutMatch = /\btimed out after (\d+)ms\b/i.exec(restHeader)
  const note = timeoutMatch?.[1]
    ? `命令执行超时（超过 ${Math.max(1, Math.round(Number(timeoutMatch[1]) / 1000))} 秒）`
    : ''
  return {
    stdout: stdout.trimEnd(),
    stderr: stderr.trimEnd(),
    exitCode: exitCode !== null && Number.isFinite(exitCode) ? exitCode : null,
    note,
  }
}

function normalizeShellKey(key: string): string {
  return key.toLowerCase().replaceAll('_', '').replaceAll(' ', '')
}

function isCursorShellEnvelope(value: Record<string, unknown>): boolean {
  if (!isRecord(value.success)) return false
  const keys = Object.keys(value)
  if (keys.some((k) => k !== 'success' && k !== 'isBackground')) return false
  if ('isBackground' in value && typeof value.isBackground !== 'boolean') return false
  return true
}

function isShellResultObject(value: Record<string, unknown>): boolean {
  const keys = new Set(Object.keys(value).map(normalizeShellKey))
  return keys.has('command') && (keys.has('exitcode') || keys.has('stderr') || keys.has('stdout'))
}

function shellResultString(value: Record<string, unknown>, field: string): string {
  const want = normalizeShellKey(field)
  for (const key of Object.keys(value)) {
    if (normalizeShellKey(key) === want) {
      const v = value[key]
      return typeof v === 'string' && v.trim() ? v : ''
    }
  }
  return ''
}

function shellResultExitCode(value: Record<string, unknown>): number | null {
  for (const key of Object.keys(value)) {
    if (normalizeShellKey(key) === 'exitcode') {
      const v = value[key]
      return typeof v === 'number' && Number.isFinite(v) ? v : null
    }
  }
  return null
}

export function parseShellEnvelopeStreams(
  output: string | null | undefined,
): ShellEnvelopeStreams | null {
  if (typeof output !== 'string') return null
  const trimmed = output.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!isRecord(parsed)) return null
    const enveloped = isCursorShellEnvelope(parsed)
    const inner = enveloped ? (parsed.success as Record<string, unknown>) : parsed
    if (!enveloped && !isShellResultObject(inner)) return null
    return {
      stdout: shellResultString(inner, 'stdout'),
      stderr: shellResultString(inner, 'stderr'),
      exitCode: shellResultExitCode(inner),
      background: enveloped && parsed.isBackground === true,
    }
  } catch {
    return null
  }
}

export function parseTerminalOutputSegments(output: string | null | undefined): TerminalSegment[] {
  if (!output) return []
  const env = parseShellEnvelopeStreams(output)
  if (env) {
    const segs: TerminalSegment[] = []
    if (env.stdout) segs.push({ text: env.stdout, tone: 'stdout' })
    if (env.stderr) {
      const needsBreak = Boolean(env.stdout && !env.stdout.endsWith('\n'))
      segs.push({ text: `${needsBreak ? '\n' : ''}${env.stderr}`, tone: 'stderr' })
    }
    if (env.exitCode !== null && env.exitCode !== 0) {
      const last = segs[segs.length - 1]
      const needsBreak = Boolean(last && !last.text.endsWith('\n'))
      segs.push({ text: `${needsBreak ? '\n' : ''}退出码 ${env.exitCode}`, tone: 'exit' })
    }
    return segs
  }
  const ocBash = parseOcBashOutputStreams(output)
  if (ocBash) {
    const segs: TerminalSegment[] = []
    if (ocBash.stdout) segs.push({ text: ocBash.stdout, tone: 'stdout' })
    if (ocBash.stderr) {
      const needsBreak = Boolean(ocBash.stdout && !ocBash.stdout.endsWith('\n'))
      segs.push({ text: `${needsBreak ? '\n' : ''}${ocBash.stderr}`, tone: 'stderr' })
    }
    if (ocBash.note) {
      const last = segs[segs.length - 1]
      const needsBreak = Boolean(last && !last.text.endsWith('\n'))
      segs.push({ text: `${needsBreak ? '\n' : ''}${ocBash.note}`, tone: 'exit' })
    } else if (ocBash.exitCode !== null && ocBash.exitCode !== 0) {
      const last = segs[segs.length - 1]
      const needsBreak = Boolean(last && !last.text.endsWith('\n'))
      segs.push({ text: `${needsBreak ? '\n' : ''}退出码 ${ocBash.exitCode}`, tone: 'exit' })
    }
    return segs
  }
  return [{ text: output, tone: 'stdout' }]
}

// ── 2. Codex File Changes & Unified Diff Parsers ─────────────────────────────

export type CodexFileChange = {
  path: string
  kind: string
  diff: string
}

/** Recognizes Codex `fileChange` / `apply_patch` `changes` array; returns `null` for Claude native Edit/Write. */
export function parseCodexFileChanges(input: ToolInputRecord): CodexFileChange[] | null {
  const rows = asArr(input?.changes).filter(isRecord)
  if (rows.length === 0) return null
  const fallbackKind = asStr(input?.kind)
  return rows.map((change) => {
    const kindRaw = isRecord(change.kind) ? asStr(change.kind.type) : asStr(change.kind)
    return {
      path: asStr(change.path) || asStr(input?.file_path),
      kind: (kindRaw || fallbackKind).toLowerCase(),
      diff: asStr(change.diff),
    }
  })
}

/** Strips leading `+` from pure-addition diff blocks when every non-empty line starts with `+`. */
export function stripAddDiffPrefix(diff: string): string {
  const lines = diff.replace(/\n$/, '').split('\n')
  if (!lines.some((line) => line.startsWith('+'))) return diff
  if (!lines.every((line) => !line || line.startsWith('+'))) return diff
  return lines.map((line) => (line.startsWith('+') ? line.slice(1) : line)).join('\n')
}

export type DiffRowSignLike = {
  sign: '-' | '+' | ' '
}

export function diffStats(rows: readonly DiffRowSignLike[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.sign === '+') added += 1
    else if (row.sign === '-') removed += 1
  }
  return { added, removed }
}

export type DiffDisplayEntry<TRow extends DiffRowSignLike = DiffRowSignLike> =
  | { kind: 'row'; row: TRow; index: number }
  | { kind: 'gap'; start: number; end: number; count: number }

export function collapseDiffContext<TRow extends DiffRowSignLike>(
  rows: readonly TRow[],
  contextLines = 3,
  expandedGaps?: ReadonlySet<number>,
): DiffDisplayEntry<TRow>[] {
  const n = rows.length
  if (n === 0) return []
  const changedIndices: number[] = []
  for (let i = 0; i < n; i += 1) {
    if (rows[i]!.sign !== ' ') changedIndices.push(i)
  }
  if (changedIndices.length === 0) {
    return rows.map((row, index) => ({ kind: 'row', row, index }))
  }
  const keep = new Uint8Array(n)
  for (const idx of changedIndices) {
    const lo = Math.max(0, idx - contextLines)
    const hi = Math.min(n - 1, idx + contextLines)
    for (let k = lo; k <= hi; k += 1) keep[k] = 1
  }
  const out: DiffDisplayEntry<TRow>[] = []
  let i = 0
  while (i < n) {
    if (keep[i]) {
      out.push({ kind: 'row', row: rows[i]!, index: i })
      i += 1
      continue
    }
    const start = i
    while (i < n && !keep[i]) i += 1
    const count = i - start
    if (count <= 1 || expandedGaps?.has(start)) {
      for (let k = start; k < i; k += 1) {
        out.push({ kind: 'row', row: rows[k]!, index: k })
      }
    } else {
      out.push({ kind: 'gap', start, end: i - 1, count })
    }
  }
  return out
}

export type UnifiedDiffLine = {
  kind: 'file-header' | 'hunk-header' | 'add' | 'del' | 'context'
  oldNo: number | null
  newNo: number | null
  sign: '' | '+' | '-' | ' '
  text: string
  raw: string
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/

/** Parses unified diff text into file headers, hunk headers, and numbered +/-/context lines. */
export function parseUnifiedDiffLines(diff: string): {
  lines: UnifiedDiffLine[]
  added: number
  removed: number
} {
  const rawLines = diff.replace(/\n$/, '').split('\n')
  const lines: UnifiedDiffLine[] = []
  let oldLine: number | null = null
  let newLine: number | null = null
  let added = 0
  let removed = 0

  for (const raw of rawLines) {
    if (
      raw.startsWith('+++ ') ||
      raw.startsWith('--- ') ||
      raw.startsWith('diff --git ') ||
      raw.startsWith('index ') ||
      raw.startsWith('new file mode ') ||
      raw.startsWith('deleted file mode ')
    ) {
      lines.push({ kind: 'file-header', oldNo: null, newNo: null, sign: '', text: raw, raw })
      continue
    }
    const hunk = HUNK_HEADER_RE.exec(raw)
    if (hunk) {
      oldLine = Number.parseInt(hunk[1]!, 10)
      newLine = Number.parseInt(hunk[2]!, 10)
      lines.push({ kind: 'hunk-header', oldNo: null, newNo: null, sign: '', text: raw, raw })
      continue
    }
    if (raw.startsWith('+')) {
      added += 1
      const n = newLine
      if (newLine !== null) newLine += 1
      lines.push({ kind: 'add', oldNo: null, newNo: n, sign: '+', text: raw.slice(1), raw })
      continue
    }
    if (raw.startsWith('-')) {
      removed += 1
      const o = oldLine
      if (oldLine !== null) oldLine += 1
      lines.push({ kind: 'del', oldNo: o, newNo: null, sign: '-', text: raw.slice(1), raw })
      continue
    }
    const o = oldLine
    const n = newLine
    if (oldLine !== null) oldLine += 1
    if (newLine !== null) newLine += 1
    const text = raw.startsWith(' ') ? raw.slice(1) : raw
    lines.push({ kind: 'context', oldNo: o, newNo: n, sign: ' ', text, raw })
  }
  return { lines, added, removed }
}

// ── 3. Grep & Glob Stream Parsers ────────────────────────────────────────────

export type GrepTextSegment = {
  text: string
  matched: boolean
}

export function escapeRegExp(source: string): string {
  return source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function grepPatternRegex(pattern: string): RegExp | null {
  if (!pattern) return null
  try {
    return new RegExp(pattern, 'gi')
  } catch {
    try {
      return new RegExp(escapeRegExp(pattern), 'gi')
    } catch {
      return null
    }
  }
}

/** Splits a single line of Grep output into matched/unmatched segments safely guarding zero-width regexes. */
export function splitGrepLineMatches(line: string, re: RegExp): GrepTextSegment[] {
  const segments: GrepTextSegment[] = []
  let last = 0
  let hasMatch = false
  re.lastIndex = 0
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (m[0] === '') {
      re.lastIndex += 1
      continue
    }
    hasMatch = true
    if (m.index > last) {
      segments.push({ text: line.slice(last, m.index), matched: false })
    }
    segments.push({ text: m[0], matched: true })
    last = m.index + m[0].length
  }
  if (!hasMatch) return [{ text: line, matched: false }]
  if (last < line.length) {
    segments.push({ text: line.slice(last), matched: false })
  }
  return segments
}

/** Deduplicates non-empty file path lines from `Grep (files_with_matches)` or `Glob` output. */
export function parseFilePathLines(text: string): string[] {
  return Array.from(
    new Set(
      text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  )
}

/** Returns true when every non-empty line in `Glob` output looks like a path or filename with extension. */
export function isGlobPathListOutput(output: string | null | undefined): boolean {
  if (!output) return false
  const lines = parseFilePathLines(output)
  return lines.length > 0 && lines.every((line) => /[\\/]|\.\w+$/.test(line))
}

// ── 4. Tool Status, KV Labels & Structured Payload Helpers ───────────────────

const KNOWN_STATUS_OUTPUT: Record<string, string> = {
  'the file has been updated.': '文件已更新',
  'the file has been created.': '文件已创建',
  'file created successfully': '文件已创建',
  'file created successfully.': '文件已创建',
  'file updated successfully': '文件已更新',
  'file updated successfully.': '文件已更新',
  'file written successfully': '文件已写入',
  'file written successfully.': '文件已写入',
  'successfully replaced': '已替换',
}

export function humanizeStatusOutput(raw: string): { text: string; known: boolean } {
  const trimmed = raw.trim()
  const hit = KNOWN_STATUS_OUTPUT[trimmed.toLowerCase()]
  if (hit) return { text: hit, known: true }
  const match = /^the file .* has been (updated|created)( successfully)?\.?$/i.exec(trimmed)
  if (match) {
    return {
      text: match[1]!.toLowerCase() === 'created' ? '文件已创建' : '文件已更新',
      known: true,
    }
  }
  return { text: raw, known: false }
}

export const KV_KEY_LABELS: Record<string, string> = {
  url: '地址',
  prompt: '提示词',
  query: '查询',
  results: '结果数',
  allowed_domains: '允许的域名',
  blocked_domains: '屏蔽的域名',
  file_path: '文件',
  path: '路径',
  pattern: '模式',
  command: '命令',
  description: '说明',
  note: '说明',
  summary: '摘要',
  max_chars: '最大字数',
  limit: '上限',
  offset: '起始',
  model: '模型',
  question: '问题',
  text: '文本',
  language: '语言',
  timeout: '超时',
  timeout_ms: '超时上限',
  cwd: '工作目录',
  job_id: '任务编号',
  action: '操作',
  kill_on_timeout: '超时终止',
  lifecycle_class: '运行模式',
  max_matches: '最大匹配数',
  max_results: '最大结果数',
  toolSummary: '步骤说明',
  tool_summary: '步骤说明',
  glob: '文件匹配',
  size: '尺寸',
  style: '风格',
  quality: '质量',
  n: '数量',
  count: '数量',
  status: '状态',
  reason: '原因',
  name: '名称',
  title: '标题',
  id: '编号',
  version: '版本',
  tags: '标签',
  format: '格式',
  duration: '时长',
  voice_id: '音色',
  aspect_ratio: '画幅',
  resolution: '分辨率',
  usage: '用量',
  input_tokens: '输入 token',
  output_tokens: '输出 token',
  total_tokens: '总 token',
  'tokens before': '压缩前 token',
  'tokens after': '压缩后 token',
}

export function kvKeyLabel(key: string): string {
  return KV_KEY_LABELS[key] ?? key.replace(/_/g, ' ')
}

export const OUTPUT_MODE_LABELS: Record<string, string> = {
  content: '匹配内容',
  files_with_matches: '匹配的文件',
  count: '匹配计数',
}

export function extractImageGenerationPath(
  input: ToolInputRecord,
  output?: string | null,
): string {
  const direct = asStr(input?.savedPath) || asStr(input?.path) || asStr(input?.outputPath)
  if (direct) return direct
  const text = asStr(output)
  if (!text) return ''
  const arrowMatch = /imageGeneration\s*→\s*(\S+)/.exec(text)
  if (arrowMatch?.[1]) return arrowMatch[1]
  const imagePathMatch = /((?:\/[\w. -]+)+\.(?:png|jpe?g|webp|gif))/i.exec(text)
  return imagePathMatch?.[1] ?? ''
}

export function stripDuplicateImageGenerationOutput(
  output: string | null | undefined,
  path: string,
): string | null {
  if (!output) return null
  const text = String(output).trim()
  if (!text) return null
  if (path && (text === path || text === `imageGeneration → ${path}`)) return null
  return output
}

export function parseJsonObjectSafe(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function parseToolJson(output?: string | null): Record<string, unknown> | null {
  if (!output) return null
  const text = String(output).trim()
  if (!text || !/^[[{]/.test(text)) return null
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function findPdfPath(value: unknown): string {
  if (typeof value === 'string') {
    const match = value.match(/\/[^\s"'<>]+\.pdf\b/i)
    return match ? match[0] : ''
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findPdfPath(entry)
      if (found) return found
    }
    return ''
  }
  if (isRecord(value)) {
    for (const key of ['file', 'pdf', 'pdf_path', 'path', 'output_file']) {
      const found = findPdfPath(value[key])
      if (found) return found
    }
    for (const nested of Object.values(value)) {
      const found = findPdfPath(nested)
      if (found) return found
    }
  }
  return ''
}

export function scanSciIdentifier(record: Record<string, unknown>): string {
  const val =
    record.doi ||
    record.arxiv ||
    record.arxiv_id ||
    record.identifier ||
    record.url ||
    record.title ||
    record.display_name
  return typeof val === 'string' ? val.trim().slice(0, 320) : ''
}

export function shortBackgroundTaskId(input: ToolInputRecord): string {
  const ids = input && Array.isArray(input.task_ids) ? input.task_ids : []
  const first =
    (typeof ids[0] === 'string' && ids[0]) ||
    (typeof input?.task_id === 'string' && input.task_id) ||
    (typeof input?.task_id === 'number' && Number.isFinite(input.task_id)
      ? String(input.task_id)
      : '')
  if (!first) return ''
  return first.length > 16 ? `${first.slice(0, 16)}…` : first
}
