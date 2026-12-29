import { normalizeSkillPriority } from '../skillStore/frontmatterCodec.js'
import type { SkillFrontmatter } from '../skillStore/types.js'

interface RetirementRow {
  name: string
  meta: Partial<SkillFrontmatter>
}

// Only negative evidence: an empty dependency set is NOT proof of a safe
// replacement. Automation, templates and human use may refer to any old name.
const reservedTags = new Set([
  'pinned', 'protected', 'critical', 'manual-only', 'never-archive',
  'scheduled', 'automation', 'disaster-recovery', 'billing', 'recall-topic',
])

function protectLinkedNames(tag: string, name: string, blocked: Set<string>) {
  for (const prefix of ['alias:', 'reference-for:']) {
    if (!tag.startsWith(prefix)) continue
    blocked.add(name)
    blocked.add(tag.slice(prefix.length))
    return
  }
  if (reservedTags.has(tag)) blocked.add(name)
}

function isReserved(name: string, meta: RetirementRow['meta']) {
  const source = meta as Record<string, unknown>
  return name !== meta.name || (normalizeSkillPriority(meta.priority) ?? 0) >= 60 ||
    (source.layer !== undefined && source.layer !== 'user') || source.pinned === 'true'
}

/** Resolve both ends before filtering by visibility, priority or prompt budget. */
export function skillRetirementDependencies(rows: readonly RetirementRow[]): Set<string> {
  const blocked = new Set<string>()
  for (const { name, meta } of rows) {
    if (isReserved(name, meta)) blocked.add(name)
    const related = meta.related_skills ?? []
    const tags = meta.tags ?? []
    if (!Array.isArray(related) || !Array.isArray(tags)) blocked.add(name)
    if (Array.isArray(related) && related.length) {
      blocked.add(name)
      for (const target of related) if (typeof target === 'string') blocked.add(target)
    }
    if (!Array.isArray(tags)) continue
    for (const tag of tags) {
      if (typeof tag === 'string') protectLinkedNames(tag, name, blocked)
      else blocked.add(name)
    }
  }
  return blocked
}
