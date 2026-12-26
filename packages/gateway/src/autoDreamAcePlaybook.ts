/**
 * Auditable ACE incremental Playbook helpers for Auto-Dream L2 semantic consolidation.
 *
 * Strictly confined to Core `memory/*.md` files via `MemoryDir.applyAceDelta`:
 * - Preserves and accumulates `helpful_count` / `harmful_count` / `last_used_at` across merges.
 * - Marks conflicting older memories `status: superseded` + `superseded_by` in-place
 *   without destructive body overwrite or summary collapse.
 * - Never touches code, gates, or evaluators.
 */
import {
  type MemoryAceMeta,
  type SemanticArchiveSuperseded,
  createMemoryDirForAgentDir,
} from '@openclaude/storage'

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export interface AcePlaybookDelta {
  slug: string
  deltaHelpful?: number
  deltaHarmful?: number
  supersededBy?: string
  reason?: string
  expectedSha?: string
}

export interface AceClusterFileLike {
  slug: string
  sha256: string
  ace: MemoryAceMeta
}

export function buildAceClusterEvidence(
  files: ReadonlyArray<{
    slug: string
    type: string
    name: string
    description: string
    body: string
    ace: MemoryAceMeta
  }>,
) {
  return files.map((f) => ({
    slug: f.slug,
    type: f.type,
    name: f.name,
    description: f.description,
    helpful_count: f.ace.helpfulCount,
    harmful_count: f.ace.harmfulCount,
    ...(f.ace.lastUsedAt ? { last_used_at: f.ace.lastUsedAt } : {}),
    status: f.ace.status,
    body: f.body,
  }))
}

export function buildAceClusterPromptText(files: Parameters<typeof buildAceClusterEvidence>[0]): string {
  const docs = buildAceClusterEvidence(files)
  return [
    'You are a careful, high-precision ACE incremental Playbook / long-term memory consolidator.',
    'Analyze the cluster of Core memory notes below (all same category).',
    'ONLY output high-confidence, auditable consolidations (never touch code, gates, or evaluators):',
    '1. `merge_groups`: Merge >=2 genuinely duplicate or heavily overlapping notes into 1 clean evergreen note, preserving ALL non-contradictory facts, dates, paths, and hard constraints. Never collapse distinct details; ACE counts are preserved and summed automatically.',
    '2. `archive_superseded`: Mark/archive a conflicting older note ONLY when another note explicitly supersedes it. Prefer including `supersededBy: "<newer-slug>"` so the older note is marked `status: superseded` + `superseded_by` in-place without destructive overwrite.',
    '3. `ace_updates` (optional): Increment `deltaHelpful` or `deltaHarmful` counters or set `supersededBy` on existing playbook entries without altering their body.',
    'If notes are distinct and non-redundant, return empty arrays `{"merge_groups":[],"archive_superseded":[]}`.',
    'Return STRICT JSON ONLY with schema:',
    '{"merge_groups":[{"targetSlug":"kebab-or-snake-slug","sourceSlugs":["slug1","slug2"],"mergedTitle":"...","mergedDescription":"...","mergedType":"user|feedback|project|reference","mergedContent":"markdown body <= 8000 chars","reason":"..."}],"archive_superseded":[{"slug":"...","supersededBy":"newer-slug","reason":"..."}],"ace_updates":[{"slug":"...","deltaHelpful":1,"deltaHarmful":0,"supersededBy":"...","reason":"..."}]}',
    '',
    'Cluster notes JSON:',
    JSON.stringify(docs),
  ].join('\n')
}

export const L2_ACE_UPDATES_SCHEMA: Record<string, unknown> = {
  type: 'array',
  maxItems: 12,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['slug'],
    properties: {
      slug: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
      deltaHelpful: { type: 'integer', minimum: 0, maximum: 10 },
      deltaHarmful: { type: 'integer', minimum: 0, maximum: 10 },
      supersededBy: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
      reason: { type: 'string', maxLength: 200 },
    },
  },
}

export function extractClusterSupersededAndAceUpdates(
  parsed: Record<string, unknown>,
  clusterBySlug: ReadonlyMap<string, AceClusterFileLike>,
  claimed: Set<string>,
): { archiveSuperseded: SemanticArchiveSuperseded[]; aceUpdates: AcePlaybookDelta[] } {
  const archiveSuperseded: SemanticArchiveSuperseded[] = []
  const aceUpdates: AcePlaybookDelta[] = []
  const rawSuperseded = Array.isArray(parsed.archive_superseded) ? parsed.archive_superseded : []
  for (const raw of rawSuperseded) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const slug = typeof item.slug === 'string' ? item.slug.trim().replace(/\.md$/i, '') : ''
    if (!slug || !clusterBySlug.has(slug) || claimed.has(slug)) continue
    claimed.add(slug)
    const reason =
      typeof item.reason === 'string' && item.reason.trim()
        ? item.reason.trim().slice(0, 200)
        : 'superseded_memory'
    const supersededBy =
      typeof item.supersededBy === 'string' ? item.supersededBy.trim().replace(/\.md$/i, '') : ''
    const expectedSha = clusterBySlug.get(slug)!.sha256
    if (supersededBy && SLUG_RE.test(supersededBy) && supersededBy !== slug) {
      aceUpdates.push({ slug, supersededBy, reason, expectedSha })
    } else {
      archiveSuperseded.push({ slug, reason, expectedSha })
    }
  }
  const rawAce = Array.isArray(parsed.ace_updates) ? parsed.ace_updates : []
  for (const raw of rawAce) {
    const parsedDelta = parseSingleAceUpdate(raw, clusterBySlug, claimed)
    if (parsedDelta) aceUpdates.push(parsedDelta)
  }
  return { archiveSuperseded, aceUpdates }
}

function clampAceCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? Math.min(10, raw) : 0
}

function cleanAceSlug(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/\.md$/i, '') : ''
}

function parseSingleAceUpdate(
  raw: unknown,
  clusterBySlug: ReadonlyMap<string, AceClusterFileLike>,
  claimed: Set<string>,
): AcePlaybookDelta | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const slug = cleanAceSlug(item.slug)
  if (!slug || !clusterBySlug.has(slug) || claimed.has(slug)) return null
  const deltaHelpful = clampAceCount(item.deltaHelpful)
  const deltaHarmful = clampAceCount(item.deltaHarmful)
  const rawSup = cleanAceSlug(item.supersededBy)
  const supersededBy = rawSup && SLUG_RE.test(rawSup) && rawSup !== slug ? rawSup : undefined
  if (deltaHelpful === 0 && deltaHarmful === 0 && !supersededBy) return null
  claimed.add(slug)
  const reason =
    typeof item.reason === 'string' && item.reason.trim()
      ? item.reason.trim().slice(0, 200)
      : 'ace_playbook_update'
  return {
    slug,
    ...(deltaHelpful > 0 ? { deltaHelpful } : {}),
    ...(deltaHarmful > 0 ? { deltaHarmful } : {}),
    ...(supersededBy ? { supersededBy } : {}),
    reason,
    expectedSha: clusterBySlug.get(slug)!.sha256,
  }
}

export function aceResultFields(aceRes: { updated: number; markedSuperseded: number }): {
  supersededMemoriesMarked?: number
  aceMemoriesUpdated?: number
} {
  return {
    ...(aceRes.markedSuperseded > 0 ? { supersededMemoriesMarked: aceRes.markedSuperseded } : {}),
    ...(aceRes.updated > 0 ? { aceMemoriesUpdated: aceRes.updated } : {}),
  }
}

export async function runPhaseAAcePlaybookUpdates(
  agentDir: string,
  agentId: string,
  allAceUpdates: readonly AcePlaybookDelta[],
  phaseAConsumedSlugs: Set<string>,
  runIsoNow: string,
  errors: string[],
): Promise<{ updated: number; markedSuperseded: number }> {
  const pending = allAceUpdates.filter((u) => !phaseAConsumedSlugs.has(u.slug))
  for (const u of allAceUpdates) phaseAConsumedSlugs.add(u.slug)
  if (pending.length === 0) return { updated: 0, markedSuperseded: 0 }
  try {
    const res = await applyAcePlaybookUpdates(agentDir, agentId, pending, runIsoNow)
    return { updated: res.updated, markedSuperseded: res.markedSuperseded }
  } catch (err) {
    errors.push(`apply_ace_${err instanceof Error ? err.message : String(err)}`)
    return { updated: 0, markedSuperseded: 0 }
  }
}

export async function propagateMergedGroupAceCounters(
  agentDir: string,
  agentId: string,
  mergedGroups: ReadonlyArray<{
    targetFile: string
    targetSha256: string
    sourceFiles: readonly string[]
  }>,
  memoryFilesBySlug: ReadonlyMap<string, AceClusterFileLike>,
  runIsoNow: string,
): Promise<void> {
  if (mergedGroups.length === 0) return
  const memdir = createMemoryDirForAgentDir(agentDir, agentId)
  for (const group of mergedGroups) {
    let summedHelpful = 0
    let summedHarmful = 0
    let latestUsedAt: string | undefined
    for (const src of group.sourceFiles) {
      const entry = memoryFilesBySlug.get(src.replace(/\.md$/i, ''))
      if (!entry) continue
      summedHelpful += entry.ace.helpfulCount
      summedHarmful += entry.ace.harmfulCount
      if (entry.ace.lastUsedAt && (!latestUsedAt || entry.ace.lastUsedAt > latestUsedAt)) {
        latestUsedAt = entry.ace.lastUsedAt
      }
    }
    if (summedHelpful === 0 && summedHarmful === 0 && latestUsedAt === undefined) continue
    await memdir
      .applyAceDelta(group.targetFile, {
        deltaHelpful: summedHelpful,
        deltaHarmful: summedHarmful,
        status: 'active',
        lastUsedAt: latestUsedAt ?? runIsoNow,
        expectedSha256: group.targetSha256,
      })
      .catch(() => {})
  }
}

export async function applyAcePlaybookUpdates(
  agentDir: string,
  agentId: string,
  deltas: readonly AcePlaybookDelta[],
  nowIso: string = new Date().toISOString(),
): Promise<{ updated: number; markedSuperseded: number; skipped: number }> {
  if (deltas.length === 0) return { updated: 0, markedSuperseded: 0, skipped: 0 }
  const memdir = createMemoryDirForAgentDir(agentDir, agentId)
  let updated = 0
  let markedSuperseded = 0
  let skipped = 0
  for (const delta of deltas) {
    const slug = delta.slug.trim().replace(/\.md$/i, '')
    if (!SLUG_RE.test(slug)) {
      skipped += 1
      continue
    }
    const res = await memdir.applyAceDelta(`${slug}.md`, {
      deltaHelpful: delta.deltaHelpful,
      deltaHarmful: delta.deltaHarmful,
      supersededBy: delta.supersededBy,
      status: delta.supersededBy ? 'superseded' : undefined,
      lastUsedAt: nowIso,
      expectedSha256: delta.expectedSha,
    })
    if (res.ok) {
      updated += 1
      if (delta.supersededBy) markedSuperseded += 1
    } else {
      skipped += 1
    }
  }
  return { updated, markedSuperseded, skipped }
}
