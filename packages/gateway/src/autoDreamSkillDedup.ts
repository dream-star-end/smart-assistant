import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  isSkillScopeVisibleToAgent, normalizeSkillPriority, parseFrontmatter,
  resolveEffectiveSkillAgentScope, scanMemoryContent, skillRetirementDependencies,
  validateSkillName,
} from '@openclaude/storage'

// L2 Phase B only. The caller retains the original cadence, call budget,
// metadata-only prompt, schema checks and shared-skill authorization gate.
export interface EligibleUserSkillMeta {
  name: string
  description: string
  tags: string[]
  bytes: number
  priority: number
  layer: 'user'
  agentsScope: readonly string[]
  revision: string
}

export interface SkillReviewPair {
  candidate: string
  alternative: string
}

async function readFreshSkillDiskState(skillsDir: string, name: string) {
  if (!validateSkillName(name).ok) return null
  const skillDir = join(skillsDir, name)
  const skillMd = join(skillDir, 'SKILL.md')
  try {
    if (!(await lstat(skillDir)).isDirectory() || !(await lstat(skillMd)).isFile()) return null
    const content = await readFile(skillMd, 'utf8')
    if (!scanMemoryContent(content).ok) return null
    const { meta } = parseFrontmatter(content)
    const description = typeof meta.description === 'string' ? meta.description.slice(0, 240) : ''
    const tags = Array.isArray(meta.tags) ? meta.tags.slice(0, 8) : []
    if (!scanMemoryContent(name).ok || !description || !scanMemoryContent(description).ok ||
      !tags.every(tag => scanMemoryContent(tag).ok)) return null
    const row: EligibleUserSkillMeta = {
      name, description, tags, layer: 'user', bytes: Buffer.byteLength(content),
      agentsScope: (await resolveEffectiveSkillAgentScope(skillDir)).sort(),
      priority: normalizeSkillPriority(meta.priority) ?? 50,
      revision: createHash('sha256').update(content).digest('hex'),
    }
    return { name, meta, row }
  } catch {
    return null
  }
}

// Neither age nor aggregate view counts (formerly mislabeled "30 days") tell
// us whether one guide can replace another. No access to user usage DB here.
export async function reviewableSkills(skillsDir: string, agentId: string) {
  const entries = await readdir(skillsDir).catch(() => [] as string[])
  const rows = []
  for (const name of entries.sort()) {
    const item = await readFreshSkillDiskState(skillsDir, name)
    if (item) rows.push(item)
  }
  // Include full tags on pinned and scoped-out rows to protect referenced
  // roots, but do not expose these rows, extra tags or revisions to the model.
  const blocked = skillRetirementDependencies(rows)
  return rows.filter(({ name, row }) =>
    !blocked.has(name) && isSkillScopeVisibleToAgent(row.agentsScope, agentId),
  ).map(({ row }) => row)
}

// A suggestion is never an archive ticket. Neither a model response nor a
// matching body proves old-name compatibility, manual ownership, or absence
// of scheduled callers. Re-check eligibility, scopes and revisions even here.
export async function reviewSkillDuplicates(
  skillsDir: string, agentId: string, submitted: readonly EligibleUserSkillMeta[],
  duplicates: unknown[], checkAuthorized: () => Promise<boolean>,
): Promise<SkillReviewPair[]> {
  if (!duplicates.length || !(await checkAuthorized())) return []
  const before = new Map(submitted.map(row => [row.name, row]))
  const fresh = await reviewableSkills(skillsDir, agentId)
  const stable = new Map<string, string>()
  for (const row of fresh) {
    const old = before.get(row.name)
    const scope = JSON.stringify(row.agentsScope)
    if (old?.revision === row.revision && JSON.stringify(old.agentsScope) === scope)
      stable.set(row.name, scope)
  }
  const pairs: SkillReviewPair[] = []
  const seen = new Set<string>()
  for (const entry of duplicates) {
    if (!entry || typeof entry !== 'object') continue
    const { archiveName: candidate, keptName: alternative } = entry as Record<string, unknown>
    if (typeof candidate !== 'string' || typeof alternative !== 'string' || candidate === alternative) continue
    if (!stable.has(candidate) || stable.get(candidate) !== stable.get(alternative)) continue
    if (seen.has(candidate) || seen.has(alternative)) continue
    seen.add(candidate)
    seen.add(alternative)
    pairs.push({ candidate, alternative })
  }
  return pairs
}
