/**
 * Tolerant Core-memory frontmatter parser (hand-rolled, no YAML).
 * Shared by MemoryDir, TTL filtering, and the auto-write contract.
 */

// 记忆文件名白名单:首字母数字,其后 [A-Za-z0-9_-] 最多 63 个,以 .md 结尾。
// - 禁止 `.`(除 .md 后缀)→ 备份文件 `MEMORY.md.pre-memdir.bak` 天然不匹配;
// - 禁止 `/`、`..` → 防路径穿越(与 path.basename 双保险)。
export const MEMORY_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/

/** Normalize newlines; drop CR. Frontmatter / index parsing always uses \n. */
export function normalizeMemoryEol(s: string): string {
  return s.replace(/\r\n/g, '\n')
}

/**
 * Tolerant frontmatter parse:
 *  - Text must start with a `---` line and have a later `---` closer;
 *    otherwise the whole blob is body (models sometimes omit frontmatter).
 *  - `key: value` lines only. Keys are case-insensitive. Quotes around values
 *    are stripped. Malformed lines are skipped, never thrown.
 */
export function parseMemoryFrontmatter(raw: string): { fm: Record<string, string>; body: string } {
  const lines = normalizeMemoryEol(raw).split('\n')
  if (lines[0]?.trim() !== '---') return { fm: {}, body: normalizeMemoryEol(raw) }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i
      break
    }
  }
  if (end === -1) return { fm: {}, body: normalizeMemoryEol(raw) }
  const fm: Record<string, string> = {}
  for (let i = 1; i < end; i++) {
    const m = lines[i].match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    fm[m[1].toLowerCase()] = v
  }
  const body = lines
    .slice(end + 1)
    .join('\n')
    .replace(/^\n+/, '')
  return { fm, body }
}

export type MemoryAceStatus = 'active' | 'superseded'

export interface MemoryAceMeta {
  helpfulCount: number
  harmfulCount: number
  lastUsedAt?: string
  status: MemoryAceStatus
  supersededBy?: string
}

function parseNonNegativeInt(raw: string | undefined): number {
  if (!raw) return 0
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** Parse auditable ACE Playbook fields from memory frontmatter (defaults: active, 0/0). */
export function parseMemoryAceMeta(fm: Record<string, string>): MemoryAceMeta {
  const statusRaw = fm.status?.trim().toLowerCase()
  const status: MemoryAceStatus = statusRaw === 'superseded' ? 'superseded' : 'active'
  const lastUsedAt = fm.last_used_at?.trim() || undefined
  const supersededBy = fm.superseded_by?.trim() || undefined
  return {
    helpfulCount: parseNonNegativeInt(fm.helpful_count),
    harmfulCount: parseNonNegativeInt(fm.harmful_count),
    ...(lastUsedAt ? { lastUsedAt } : {}),
    status,
    ...(supersededBy ? { supersededBy } : {}),
  }
}

export function hasNonDefaultMemoryAceMeta(meta: MemoryAceMeta): boolean {
  return (
    meta.helpfulCount > 0 ||
    meta.harmfulCount > 0 ||
    meta.status === 'superseded' ||
    Boolean(meta.lastUsedAt) ||
    Boolean(meta.supersededBy)
  )
}

/**
 * Deterministic ACE priority delta for budgeted injection ordering.
 * Returns 0 for default notes (active, 0/0) so untouched memories keep exact original order.
 */
export function computeMemoryAceRankDelta(meta: MemoryAceMeta): number {
  if (meta.status === 'superseded') return -1000
  if (meta.harmfulCount > meta.helpfulCount) {
    return -100 - Math.min(200, (meta.harmfulCount - meta.helpfulCount) * 10)
  }
  if (meta.helpfulCount > 0) {
    return Math.min(100, (meta.helpfulCount - meta.harmfulCount) * 5 + 5)
  }
  return 0
}

/**
 * Gentle ACE score multiplier for retrieval ranking (BM25 / hybrid).
 * Returns 1.0 for default notes (active, 0/0).
 */
export function computeMemoryAceScoreMultiplier(meta: MemoryAceMeta): number {
  if (meta.status === 'superseded') return 0.35
  if (meta.harmfulCount > meta.helpfulCount) return 0.55
  if (meta.helpfulCount > 0) {
    return 1 + Math.min(0.35, Math.log1p(meta.helpfulCount) * 0.12)
  }
  return 1
}

export interface MemoryAceDeltaInput {
  deltaHelpful?: number
  deltaHarmful?: number
  lastUsedAt?: string
  status?: MemoryAceStatus
  supersededBy?: string
  expectedVersion?: string
  expectedSha256?: string
}

export function extractAceMetaFields(fm: Record<string, string>): Partial<MemoryAceMeta> {
  const ace = parseMemoryAceMeta(fm)
  return {
    ...(ace.helpfulCount > 0 ? { helpfulCount: ace.helpfulCount } : {}),
    ...(ace.harmfulCount > 0 ? { harmfulCount: ace.harmfulCount } : {}),
    ...(ace.lastUsedAt ? { lastUsedAt: ace.lastUsedAt } : {}),
    ...(ace.status === 'superseded' ? { status: ace.status } : {}),
    ...(ace.supersededBy ? { supersededBy: ace.supersededBy } : {}),
  }
}

export function applyAceDeltaToContent(
  current: string,
  input: {
    deltaHelpful?: number
    deltaHarmful?: number
    lastUsedAt?: string
    status?: MemoryAceStatus
    supersededBy?: string
  },
): { content: string; ace: MemoryAceMeta } {
  const { fm } = parseMemoryFrontmatter(current)
  const prev = parseMemoryAceMeta(fm)
  const nextHelpful = prev.helpfulCount + Math.max(0, Math.floor(input.deltaHelpful ?? 0))
  const nextHarmful = prev.harmfulCount + Math.max(0, Math.floor(input.deltaHarmful ?? 0))
  const nextStatus: MemoryAceStatus =
    input.status ?? (input.supersededBy ? 'superseded' : prev.status)
  const nextSupersededBy = input.supersededBy?.trim() || prev.supersededBy
  const nextLastUsedAt = input.lastUsedAt?.trim() || new Date().toISOString()
  const content = upsertMemoryFrontmatterFields(current, {
    helpful_count: nextHelpful,
    harmful_count: nextHarmful,
    last_used_at: nextLastUsedAt,
    status: nextStatus,
    ...(nextSupersededBy ? { superseded_by: nextSupersededBy } : {}),
  })
  return {
    content,
    ace: {
      helpfulCount: nextHelpful,
      harmfulCount: nextHarmful,
      lastUsedAt: nextLastUsedAt,
      status: nextStatus,
      ...(nextSupersededBy ? { supersededBy: nextSupersededBy } : {}),
    },
  }
}

export function orderIndexLinesByAce(
  rows: ReadonlyArray<{ line: string; aceDelta: number; idx: number }>,
  marker: string,
): string {
  if (!rows.some((row) => row.aceDelta !== 0)) return rows.map((row) => row.line).join('\n')
  const header: string[] = []
  const content: Array<{ line: string; aceDelta: number; idx: number }> = []
  for (const row of rows) {
    const t = row.line.trim()
    if (t === '' || t === marker) header.push(row.line)
    else content.push(row)
  }
  content.sort((a, b) => b.aceDelta - a.aceDelta || a.idx - b.idx)
  return [...header, ...content.map((row) => row.line)].join('\n')
}

function sanitizeFrontmatterValue(value: string | number): string {
  return String(value).replace(/[\r\n]+/g, ' ').trim()
}

function patchFrontmatterLines(
  lines: readonly string[],
  end: number,
  patchMap: ReadonlyMap<string, string>,
): string[] {
  const seen = new Set<string>()
  const updatedHeader: string[] = ['---']
  for (let i = 1; i < end; i++) {
    const line = lines[i]!
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:/)
    const key = m ? m[1]!.toLowerCase() : null
    if (!key || !patchMap.has(key)) {
      updatedHeader.push(line)
      continue
    }
    if (!seen.has(key)) {
      updatedHeader.push(`${key}: ${patchMap.get(key)!}`)
      seen.add(key)
    }
  }
  for (const [key, val] of patchMap) {
    if (!seen.has(key)) updatedHeader.push(`${key}: ${val}`)
  }
  updatedHeader.push('---')
  return updatedHeader
}

/**
 * Patch or append frontmatter key-value pairs while preserving all other frontmatter
 * lines and the entire markdown body verbatim (never collapses or overwrites body).
 */
export function upsertMemoryFrontmatterFields(
  raw: string,
  patch: Record<string, string | number | undefined>,
): string {
  const entries = Object.entries(patch)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [k.toLowerCase(), sanitizeFrontmatterValue(v!)] as const)
    .filter(([, v]) => v.length > 0)
  if (entries.length === 0) return raw

  const normalized = normalizeMemoryEol(raw)
  const lines = normalized.split('\n')
  const patchMap = new Map<string, string>(entries)

  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
    if (end !== -1) {
      return [...patchFrontmatterLines(lines, end, patchMap), ...lines.slice(end + 1)].join('\n')
    }
  }

  const header = ['---', ...[...patchMap.entries()].map(([k, v]) => `${k}: ${v}`), '---']
  return `${header.join('\n')}\n${normalized}`
}
