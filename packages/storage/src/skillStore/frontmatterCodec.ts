import { parse as parseYaml } from 'yaml'
import { skillApplicability } from '@openclaude/protocol'
import {
  MAX_SKILL_NAME_LENGTH,
  SKILL_PRIORITY_MAX,
  SKILL_PRIORITY_MIN,
  type SkillFrontmatter,
  type SkillMetadata,
  type SkillSearchResult,
  VALID_SKILL_NAME_RE,
  VALID_VERSION_RE,
} from './types.js'

export function trimIncompleteUtf8End(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  let i = buf.length - 1
  let cont = 0
  while (i >= 0 && cont < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1
    cont += 1
  }
  if (i < 0) return buf
  const lead = buf[i]!
  let expectedLen = 1
  if ((lead & 0x80) === 0) expectedLen = 1
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4
  else return buf
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf
}

/** frontmatter priority 归一化:非法/缺失 → undefined;数值钳制到 [-100,100] 整数。 */
export function normalizeSkillPriority(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : Number.NaN
  if (!Number.isFinite(n)) return undefined
  return Math.max(SKILL_PRIORITY_MIN, Math.min(SKILL_PRIORITY_MAX, Math.trunc(n)))
}

const referencePrefix = 'reference-for:'

/** Only organize the caller's already authorized, overlay-resolved rows.
 * A reference is still directly readable, searchable and independently managed.
 * No inheritance: a tag never grants access to the parent or its attachments.
 */
export function groupSkillDirectory(visible: readonly SkillMetadata[], draftName?: string) {
  const byName = new Map<string, SkillMetadata | null>()
  const markers = new Map<string, string[]>()
  for (const row of visible) {
    byName.set(row.name, byName.has(row.name) ? null : row)
    const links = row.tags?.filter(tag => typeof tag === 'string' && tag.startsWith(referencePrefix))
    if (links?.length) markers.set(row.name, links)
  }
  const parentByName = new Map<string, string>()
  for (const [name, links] of markers) {
    const child = byName.get(name)
    if (!child || name === draftName || links.length !== 1) continue
    const target = links[0]!.slice(referencePrefix.length)
    const parent = byName.get(target)
    // Missing parent, malformed names, ambiguous links, cycles and chains
    // leave the affected guide discoverable. Never bind to an untrusted overlay.
    if (!parent || target === draftName || markers.has(target) || !validateSkillName(target).ok) continue
    if (!isDirectoryLayer(child) || !isDirectoryLayer(parent)) continue
    if (child.source === 'platform' && parent.layer !== 'platform') continue
    parentByName.set(name, target)
  }
  return { roots: visible.filter(s => !parentByName.has(s.name)), parentByName }
}

function isDirectoryLayer(row: SkillMetadata): boolean {
  return row.layer === 'platform' || row.layer === 'shared' || row.layer === 'legacy'
}

function normalizeSearchText(s: string): string {
  return s.trim().toLocaleLowerCase()
}

function compactSearchText(s: string): string {
  return normalizeSearchText(s).replace(/[^\p{L}\p{N}]+/gu, '')
}

function searchTokens(query: string): string[] {
  const tokens = new Set(
    normalizeSearchText(query)
      .split(/[^\p{L}\p{N}-]+/u)
      .map((t) => t.trim())
      .filter(Boolean),
  )
  for (const token of [...tokens]) {
    for (const run of token.match(/\p{Script=Han}{2,}/gu) ?? []) {
      for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
    }
  }
  return [...tokens]
}

function boundedSearchLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return 5
  return Math.min(Math.max(Math.floor(limit as number), 1), 25)
}

/**
 * Deterministic local search over already-visible skill metadata.
 *
 * This deliberately searches only metadata (name / description / tags /
 * related_skills), never SKILL.md bodies.
 */
export function searchSkillMetadata(
  skillList: SkillMetadata[],
  query: string,
  limit?: number,
): SkillSearchResult[] {
  const q = normalizeSearchText(query)
  if (!q) return []

  const tokens = searchTokens(q)
  if (tokens.length === 0) return []

  const compactQuery = compactSearchText(q)
  const maxResults = boundedSearchLimit(limit)
  const applies = skillApplicability(query)
  const results: SkillSearchResult[] = []

  for (const skill of skillList) {
    const name = normalizeSearchText(skill.name)
    const description = normalizeSearchText(skill.description)
    const tags = (skill.tags ?? []).map(normalizeSearchText)
    const related = (skill.related_skills ?? []).map(normalizeSearchText)
    const matched = new Set<string>()
    let score = 0
    if (name !== q && !tags.includes(`alias:${q}`)) {
      const scope = applies(skill.description, tags.includes('auto-maintained'))
      if (scope === false) continue
      if (scope) {
        matched.add('scope')
        score += 32
      }
    }

    if (name === q) {
      score += 100
      matched.add('name:exact')
    } else if (name.includes(q)) {
      score += 70
      matched.add('name')
    }
    if (compactQuery && compactSearchText(name) === compactQuery) {
      score += 85
      matched.add('name:compact')
    }
    if (description.includes(q)) {
      score += 45
      matched.add('description')
    }
    if (tags.includes(q)) {
      score += 55
      matched.add('tags:exact')
    } else if (tags.some((tag) => tag.includes(q))) {
      score += 35
      matched.add('tags')
    }
    if (related.includes(q)) {
      score += 35
      matched.add('related_skills:exact')
    } else if (related.some((r) => r.includes(q))) {
      score += 20
      matched.add('related_skills')
    }

    for (const token of tokens) {
      if (token === q) continue
      if (name === token) {
        score += 60
        matched.add(`name:${token}`)
      } else if (name.includes(token)) {
        score += 30
        matched.add(`name:${token}`)
      }
      if (description.includes(token)) {
        score += 12
        matched.add(`description:${token}`)
      }
      if (tags.includes(token)) {
        score += 28
        matched.add(`tags:${token}`)
      } else if (tags.some((tag) => tag.includes(token))) {
        score += 14
        matched.add(`tags:${token}`)
      }
      if (related.includes(token)) {
        score += 18
        matched.add(`related_skills:${token}`)
      } else if (related.some((r) => r.includes(token))) {
        score += 9
        matched.add(`related_skills:${token}`)
      }
    }

    if (score > 0) {
      results.push({
        ...skill,
        score,
        matched: [...matched].sort(),
      })
    }
  }

  return results
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, maxResults)
}

export function validateSkillName(name: string): { ok: boolean; error?: string } {
  if (!name) return { ok: false, error: 'skill name required' }
  if (name.length > MAX_SKILL_NAME_LENGTH)
    return { ok: false, error: `name too long (max ${MAX_SKILL_NAME_LENGTH})` }
  if (!VALID_SKILL_NAME_RE.test(name))
    return { ok: false, error: 'name must be lowercase a-z 0-9 hyphens' }
  return { ok: true }
}

function stripQuotes(input: string): string {
  const s = input.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

// Some emitters wrap a quoted description at a column boundary with a
// backslash, then escape the first space on the continuation line. Decode
// only that scalar, not the whole header (priority/version remain strings).
function wrappedDescription(lines: string[], start: number, first: string) {
  if (!/^["'|>]/.test(first) || !/^[ \t]/.test(lines[start + 1] ?? '')) return
  let end = start + 1
  while (end < lines.length && (/^[ \t]/.test(lines[end]!) || !lines[end]!.trim())) end++
  const scalar = [first, ...lines.slice(start + 1, end)].join('\n')
  try {
    // Fast path for the common "word\<newline>  \ word" form. Do not
    // invoke a general YAML parser for every wrapped title on every scan.
    const joined = scalar.replace(/\\\n[ \t]+\\ /g, ' ')
    const value: unknown = /^"[^"\\\n]*"$/.test(joined)
      ? joined.slice(1, -1)
      : parseYaml(scalar, { logLevel: 'error', maxAliasCount: 0 })
    if (typeof value !== 'string') return
    const description = value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()
    if (description) return { description, end }
  } catch {
    // A malformed continuation retains the previous first-line behavior.
    return
  }
}

// Keep the legacy subset for unrelated fields and single-line metadata.
export function parseFrontmatter(raw: string): { meta: Partial<SkillFrontmatter>; body: string } {
  const fmMatch = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/)
  if (!fmMatch) return { meta: {}, body: raw }
  const fmText = fmMatch[1]!
  const body = fmMatch[2] ?? ''
  const meta: Record<string, unknown> = {}
  let currentArray: string[] | null = null
  const lines = fmText.replace(/\r$/gm, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim()) {
      currentArray = null
      continue
    }
    // Array item: "  - foo"
    const arrItem = line.match(/^\s*-\s*(.+)$/)
    if (arrItem && currentArray) {
      currentArray.push(stripQuotes(arrItem[1]!))
      continue
    }
    // Key: value
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/)
    if (kv) {
      const key = kv[1]!
      const rawVal = kv[2]!.trim()
      currentArray = null
      if (key === 'description') {
        const wrapped = wrappedDescription(lines, i, rawVal)
        if (wrapped) {
          meta.description = wrapped.description
          i = wrapped.end - 1
          continue
        }
      }
      if (!rawVal) {
        // next lines might be array
        currentArray = []
        meta[key] = currentArray
        continue
      }
      // Inline array: [a, b, c]
      if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        meta[key] = rawVal
          .slice(1, -1)
          .split(',')
          .map((s) => stripQuotes(s.trim()))
          .filter(Boolean)
        continue
      }
      meta[key] = stripQuotes(rawVal)
    }
  }
  return { meta: meta as Partial<SkillFrontmatter>, body }
}

export function formatFrontmatter(meta: SkillFrontmatter): string {
  const lines = ['---']
  lines.push(`name: ${meta.name}`)
  lines.push(`description: ${JSON.stringify(meta.description)}`)
  if (meta.version) lines.push(`version: ${meta.version}`)
  if (meta.tags && meta.tags.length > 0) lines.push(`tags: [${meta.tags.join(', ')}]`)
  if (meta.related_skills && meta.related_skills.length > 0)
    lines.push(`related_skills: [${meta.related_skills.join(', ')}]`)
  if (meta.created_at) lines.push(`created_at: ${meta.created_at}`)
  if (meta.updated_at) lines.push(`updated_at: ${meta.updated_at}`)
  lines.push('---')
  return lines.join('\n')
}

/** Bump the patch segment of a semver-like version string. */
export function bumpPatch(version: string): string {
  const parts = version.split('.')
  if (parts.length === 3) {
    const patch = Number.parseInt(parts[2]!, 10)
    return `${parts[0]}.${parts[1]}.${Number.isNaN(patch) ? 1 : patch + 1}`
  }
  return `${version}.1`
}

/** Returns true if version matches strict N.N.N numeric format. */
export function isValidVersion(version: string): boolean {
  return VALID_VERSION_RE.test(version)
}

/** Compare two N.N.N version strings numerically. Returns negative if a < b, positive if a > b. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}
