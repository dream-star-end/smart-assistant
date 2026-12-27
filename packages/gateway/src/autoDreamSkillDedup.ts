import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  archiveUserSkill, isSkillScopeSuperset, normalizeSkillPriority,
  parseFrontmatter, resolveEffectiveSkillAgentScope, scanMemoryContent,
} from '@openclaude/storage'

// L2 Phase B only. The caller retains the original cadence, call budget,
// metadata-only prompt, schema checks and shared-skill authorization gate.
export async function readFreshSkillDiskState(
  skillsDir: string,
  name: string,
): Promise<{
  exists: boolean
  isUserLayer: boolean
  priority: number
  scope: string[]
  safe: boolean
  bytes: number
  description: string
  tags: string[]
} | null> {
  const skillDir = join(skillsDir, name)
  const skillMd = join(skillDir, 'SKILL.md')
  try {
    const dirStat = await lstat(skillDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    const mdStat = await lstat(skillMd)
    if (mdStat.isSymbolicLink() || !mdStat.isFile()) return null
    const content = await readFile(skillMd, 'utf8')
    // B10: Full-content safety scan before reading metadata or sending to LLM!
    if (!scanMemoryContent(content).ok) {
      return { exists: true, isUserLayer: false, priority: 100, scope: [], safe: false, bytes: mdStat.size, description: '', tags: [] }
    }
    const { meta } = parseFrontmatter(content)
    const metaRec = meta as Record<string, unknown>
    const rawLayer = typeof metaRec.layer === 'string' ? metaRec.layer.trim().toLowerCase() : 'user'
    const isUserLayer = rawLayer !== 'platform' && rawLayer !== 'baseline' && rawLayer !== 'system'
    const priority = normalizeSkillPriority(metaRec.priority) ?? 50
    // B2: Reuse single-authority sidecar scope resolution aligned 1:1 with active SkillStore!
    const scope = await resolveEffectiveSkillAgentScope(skillDir)
    const description = (typeof metaRec.description === 'string' ? metaRec.description : '').slice(0, 240)
    const tags = Array.isArray(metaRec.tags)
      ? metaRec.tags.filter((t): t is string => typeof t === 'string').slice(0, 8)
      : []
    const metaSafe =
      scanMemoryContent(name).ok &&
      (!description || scanMemoryContent(description).ok) &&
      tags.every((t) => scanMemoryContent(t).ok)
    return {
      exists: true,
      isUserLayer,
      priority,
      scope,
      safe: metaSafe,
      bytes: mdStat.size,
      description,
      tags,
    }
  } catch {
    return null
  }
}

function planSkillArchives(eligibleSkills: readonly { name: string }[], duplicates: unknown[]) {
  const eligibleNames = new Set(eligibleSkills.map((s) => s.name))
  const plannedArchive = new Set<string>()
  const keptNames = new Set<string>()
  const candidates: Array<{ archiveName: string; keptName: string; reason: string }> = []
  for (const item of duplicates) {
    if (!item || typeof item !== 'object') continue
    const d = item as Record<string, unknown>
    const archiveName = typeof d.archiveName === 'string' ? d.archiveName.trim() : ''
    const keptName = typeof d.keptName === 'string' ? d.keptName.trim() : ''
    const reason =
      typeof d.reason === 'string' && d.reason.trim()
        ? d.reason.trim().slice(0, 200)
        : 'semantic_duplicate_skill'
    if (!archiveName || !keptName || archiveName === keptName) continue
    if (!eligibleNames.has(archiveName) || !eligibleNames.has(keptName)) continue
    if (plannedArchive.has(archiveName) || keptNames.has(archiveName) || plannedArchive.has(keptName)) {
      continue
    }
    plannedArchive.add(archiveName)
    keptNames.add(keptName)
    candidates.push({ archiveName, keptName, reason })
  }
  return candidates
}

export async function applySkillDedup(
  skillsDir: string, batchId: string,
  eligibleSkills: readonly { name: string }[], duplicates: unknown[],
  checkAuthorized: () => Promise<boolean>, archivedSkillNames: string[],
) {
  const candidates = planSkillArchives(eligibleSkills, duplicates)
  for (const cand of candidates) {
    // B8 + B2: Re-read BOTH kept and candidate skills fresh from disk immediately before archiving!
    const [freshKept, freshCand] = await Promise.all([
      readFreshSkillDiskState(skillsDir, cand.keptName),
      readFreshSkillDiskState(skillsDir, cand.archiveName),
    ])
    if (!freshKept?.exists || !freshCand?.exists) continue
    if (!freshCand.isUserLayer || freshCand.priority >= 60) continue
    // B2: Kept skill MUST be visible to every agent that could see the candidate skill!
    if (!isSkillScopeSuperset(freshKept.scope, freshCand.scope)) continue

    // B8: Bind priority, kept existence, and effective scope superset check INSIDE the archive lock!
    if (!(await checkAuthorized())) break
    const archived = await archiveUserSkill(skillsDir, cand.archiveName, {
      reason: `semantic_duplicate_skill:${cand.reason}`,
      batchId,
      actor: 'auto-dream-semantic',
      guard: {
        maxPriorityExclusive: 60,
        requireKeptSkillName: cand.keptName,
        checkScopeSuperset: true,
      },
    })
    if (archived.entry) archivedSkillNames.push(cand.archiveName)
  }
}
