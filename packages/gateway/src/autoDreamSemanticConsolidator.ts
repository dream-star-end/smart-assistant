/**
 * L2 Semantic Auto-Consolidation Engine (OCV5-841 Wave 2).
 *
 * Automatically merges duplicate/overlapping Core memories into concise evergreen notes
 * (via 100% reversible archive-first `applySemanticMemoryMerge`) and archives redundant
 * user skills using compact metadata only, enforcing:
 *  - B2: Shared-skill maintenance permission & agent visibility scope superset check.
 *  - B6: Explicit strict L2 JSON schemas (`L2_MEMORY_MERGE_SCHEMA` / `L2_SKILL_DEDUP_SCHEMA`);
 *        schema mismatches are recorded in `errors[]` (never silently treated as 0 hits).
 *  - B7: Real abortable timeouts (`AbortSignal`), stop-loop on timeout/abort, per-call
 *        authorization re-check (`isStillAuthorized`), and hard call cap (`MAX_L2_CALLS_PER_RUN = 4`).
 *  - B8: Pre-LLM source `sha256` binding (`expectedSourceShas`) and fresh disk re-verification
 *        of both kept & candidate skills immediately before `archiveUserSkill`.
 *  - B10: Full-content `scanMemoryContent` BEFORE sending any memory or skill to the LLM.
 *  - W1: Exact UTF-8 byte budgets (`MAX_CLUSTER_BYTES = 12_288`, `MAX_SKILL_METADATA_BYTES = 16_384`).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import {
  MEMORY_FILE_RE,
  type MemoryAceMeta,
  type MemoryType,
  type SkillUsageDbLike,
  appendContextHygieneRun,
  applyOversizedMemoryDistill,
  applySemanticMemoryMerge,
  archiveUserSkill,
  classifySkillTier,
  getLocalSkillUsageMap,
  isSkillScopeSuperset,
  isMemoryExpired,
  memoryCalendarDate,
  normalizeSkillPriority,
  parseFrontmatter,
  parseMemoryAceMeta,
  parseMemoryFrontmatter,
  resolveEffectiveSkillAgentScope,
  scanMemoryContent,
  type SemanticArchiveSuperseded,
  type SemanticMemoryMergeGroup,
} from '@openclaude/storage'
import {
  type AcePlaybookDelta,
  L2_ACE_UPDATES_SCHEMA,
  aceResultFields,
  applyAcePlaybookUpdates,
  buildAceClusterEvidence,
  buildAceClusterPromptText,
  extractClusterSupersededAndAceUpdates,
  propagateMergedGroupAceCounters,
  runPhaseAAcePlaybookUpdates,
} from './autoDreamAcePlaybook.js'
import {
  deferredFilename,
  deferredKey,
  openDeferredPriority,
  UndispatchedConsolidation,
} from './autoDreamDeferred.js'
export { applyAcePlaybookUpdates, type AcePlaybookDelta }

export const MAX_CLUSTER_BYTES = 12_288
export const MAX_CLUSTER_CHARS = MAX_CLUSTER_BYTES
export const OVERSIZED_DISTILL_MIN_BYTES = 12 * 1024
export const OVERSIZED_DISTILL_MAX_PROMPT_BYTES = 100 * 1024
export const OVERSIZED_DISTILL_TARGET_MAX_CHARS = 6_000
export const MAX_OVERSIZED_DISTILL_PER_RUN = 2
export const MAX_SKILL_METADATA_BYTES = 16_384
export const MAX_SKILL_METADATA_CHARS = MAX_SKILL_METADATA_BYTES
export const MAX_MERGED_CONTENT_CHARS = 8_000
export const MAX_L2_CALLS_PER_RUN = 4
export const SEMANTIC_DAILY_INTERVAL_MS = 24 * 60 * 60_000
export const SEMANTIC_MIN_DEBOUNCE_MS = 10 * 60_000
export const SEMANTIC_MEMORY_COUNT_TRIGGER = 25
export const SEMANTIC_SKILL_COUNT_TRIGGER = 35
export const SEMANTIC_NEW_MEMORY_TRIGGER = 5
export const SEMANTIC_LLM_TIMEOUT_MS = 45_000

const STATE_FILENAME = 'semantic-consolidation-state.json'
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const ALLOWED_TYPES: ReadonlySet<MemoryType> = new Set(['user', 'feedback', 'project', 'reference'])

/** B6: Explicit CCB `--json-schema` for L2 Core memory cluster consolidation. */
export const L2_MEMORY_MERGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['merge_groups', 'archive_superseded'],
  properties: {
    merge_groups: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'targetSlug',
          'sourceSlugs',
          'mergedTitle',
          'mergedDescription',
          'mergedType',
          'mergedContent',
          'reason',
        ],
        properties: {
          targetSlug: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
          sourceSlugs: {
            type: 'array',
            minItems: 2,
            maxItems: 12,
            items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
          },
          mergedTitle: { type: 'string', minLength: 1, maxLength: 120 },
          mergedDescription: { type: 'string', minLength: 1, maxLength: 240 },
          mergedType: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
          mergedContent: { type: 'string', minLength: 1, maxLength: MAX_MERGED_CONTENT_CHARS },
          reason: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    archive_superseded: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['slug', 'reason'],
        properties: {
          slug: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
          supersededBy: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
          reason: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    ace_updates: L2_ACE_UPDATES_SCHEMA,
  },
}

/** B6: Explicit CCB `--json-schema` for L2 metadata-only user skill deduplication. */
export const L2_SKILL_DEDUP_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['duplicate_skills'],
  properties: {
    duplicate_skills: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['archiveName', 'keptName', 'reason'],
        properties: {
          archiveName: { type: 'string', minLength: 1, maxLength: 120 },
          keptName: { type: 'string', minLength: 1, maxLength: 120 },
          reason: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  },
}

/** B6: Explicit CCB `--json-schema` for L2 oversized single-file memory distillation. */
export const L2_OVERSIZED_DISTILL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['distill'],
  properties: {
    distill: {
      type: 'array',
      maxItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'slug',
          'distilledTitle',
          'distilledDescription',
          'distilledType',
          'distilledContent',
          'reason',
        ],
        properties: {
          slug: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' },
          distilledTitle: { type: 'string', minLength: 1, maxLength: 120 },
          distilledDescription: { type: 'string', minLength: 1, maxLength: 240 },
          distilledType: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
          distilledContent: {
            type: 'string',
            minLength: 1,
            maxLength: OVERSIZED_DISTILL_TARGET_MAX_CHARS,
          },
          reason: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  },
}

export type SkillVisibilityScope = readonly string[] | 'all' | ReadonlySet<string>

export interface SemanticConsolidationState {
  schemaVersion: 1
  lastRunAtMs?: number
  lastMemoryCount?: number
  lastBatchId?: string
  lastSummary?: string
}

export interface CoreMemoryFileEntry {
  file: string
  slug: string
  type: MemoryType
  name: string
  description: string
  body: string
  rawContent: string
  /** Raw UTF-8 byte size of the on-disk file (distinct from JSON-serialized `bytes`). */
  rawBytes: number
  sha256: string
  bytes: number
  chars: number
  ace: MemoryAceMeta
}

export interface CoreMemoryCluster {
  type: MemoryType
  files: CoreMemoryFileEntry[]
  totalBytes: number
  totalChars: number
}

export interface EligibleUserSkillMeta {
  name: string
  description: string
  tags: string[]
  bytes: number
  useCount30d: number
  tier: 'hot' | 'warm' | 'cold'
  priority: number
  layer: 'user'
  agentsScope: readonly string[]
}

export interface SemanticModelInvocation {
  evidence?: unknown
  memoryJob?: 'organize' | 'synthesize' | 'resolve'
  attemptId: string
  agentId: string
  userId: string
  model: string
  prompt: string
  outputSchema: Record<string, unknown>
  signal: AbortSignal
}

export interface SemanticConsolidationOptions {
  enhanced?: true
  authorizationEpoch?: string
  agentId: string
  userId?: string
  agentDir: string
  skillsDir: string
  model?: string
  runModel: (input: SemanticModelInvocation) => Promise<string>
  /** B2: Explicit permission to maintain shared user skills (defaults to agentId === 'main'). */
  allowSharedSkillMaintenance?: boolean
  /** B7: Live authorization check executed before every LLM call. */
  isStillAuthorized?: () => Promise<boolean>
  /** B7: Hard cap on total LLM calls in a single run (defaults to MAX_L2_CALLS_PER_RUN = 4). */
  maxCallsPerRun?: number
  /** Optional test seam for oversized memory distillation apply primitive. */
  applyDistill?: typeof applyOversizedMemoryDistill
  sessionsDb?: SkillUsageDbLike
  nowMs?: number
  force?: boolean
  timeoutMs?: number
  log?: (event: string, fields: Record<string, unknown>) => void
}

export interface SemanticConsolidationResult {
  ran: boolean
  skippedReason?: string
  batchId: string | null
  clustersEvaluated: number
  mergedMemoryGroups: number
  mergedMemorySources: number
  supersededMemoriesArchived: number
  supersededMemoriesMarked?: number
  aceMemoriesUpdated?: number
  distilledOversizedMemories: number
  duplicateSkillsArchived: number
  semanticSummary: string
  errors: string[]
}

/** Enabled by default; `OC_AUTO_SEMANTIC_CONSOLIDATE=off|0|false` acts as emergency bypass. */
export function isSemanticConsolidationEnabled(): boolean {
  const raw = process.env.OC_AUTO_SEMANTIC_CONSOLIDATE?.trim().toLowerCase()
  if (raw === 'off' || raw === '0' || raw === 'false') return false
  return true
}

export function parseSkillAgentsScope(raw: unknown): SkillVisibilityScope {
  if (raw === undefined || raw === null) return 'all'
  const list = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean)
    : typeof raw === 'string'
      ? raw.split(',').map((v) => v.trim()).filter(Boolean)
      : []
  if (list.length === 0 || list.includes('*')) return 'all'
  return new Set(list)
}

/** B2: True iff `keptScope` is visible to every agent that could see `candidateScope` (delegates to storage single-authority rule). */
export function isVisibilityScopeSuperset(
  keptScope: SkillVisibilityScope,
  candidateScope: SkillVisibilityScope,
): boolean {
  const toList = (scope: SkillVisibilityScope): string[] =>
    scope === 'all' ? ['*'] : Array.isArray(scope) ? [...scope] : [...scope]
  if (keptScope === 'all') return true
  if (candidateScope === 'all') return false
  return isSkillScopeSuperset(toList(keptScope), toList(candidateScope))
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function tokenizeLexical(text: string): Set<string> {
  const out = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9]{2,}/g)) {
    out.add(m[0])
  }
  const cjk = lower.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i < cjk.length - 1; i += 1) {
    out.add(cjk.slice(i, i + 2))
  }
  return out
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const tok of a) {
    if (b.has(tok)) inter += 1
  }
  const union = a.size + b.size - inter
  return union > 0 ? inter / union : 0
}

function parseSimpleFrontmatter(raw: string): {
  name: string
  description: string
  type: MemoryType
  body: string
} {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!m) {
    return { name: '', description: '', type: 'reference', body: raw.trim() }
  }
  const fm = m[1]!
  const body = m[2]!.trim()
  let name = ''
  let description = ''
  let type: MemoryType = 'reference'
  for (const line of fm.split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (!kv) continue
    const key = kv[1]!.toLowerCase()
    const val = kv[2]!.trim().replace(/^["']|["']$/g, '')
    if (key === 'name') name = val
    else if (key === 'description') description = val
    else if (key === 'type' && ALLOWED_TYPES.has(val as MemoryType)) type = val as MemoryType
  }
  return { name, description, type, body }
}

/**
 * Read regular non-symlink `memory/*.md` files (never touches CLAUDE.md or user.md).
 * B2/B11: Verifies `agentDir` and `memory/` are non-symlink directories whose realpaths
 * stay strictly inside `realAgentDir`, and skips any symlink or boundary-escaping file.
 * B10: Runs full-content `scanMemoryContent` before any file can enter an LLM prompt!
 */
export async function loadCoreMemoryFiles(agentDir: string): Promise<CoreMemoryFileEntry[]> {
  const memDir = join(agentDir, 'memory')
  let realMemDir: string
  try {
    const agentStat = await lstat(agentDir)
    if (agentStat.isSymbolicLink() || !agentStat.isDirectory()) return []
    const memStat = await lstat(memDir)
    if (memStat.isSymbolicLink() || !memStat.isDirectory()) return []
    const realAgentDir = await realpath(agentDir)
    realMemDir = await realpath(memDir)
    const realAgentPrefix = realAgentDir.endsWith(sep) ? realAgentDir : `${realAgentDir}${sep}`
    if (!realMemDir.startsWith(realAgentPrefix)) return []
  } catch {
    return []
  }
  let entries: string[]
  try {
    entries = await readdir(realMemDir)
  } catch {
    return []
  }
  const realMemPrefix = realMemDir.endsWith(sep) ? realMemDir : `${realMemDir}${sep}`
  const results: CoreMemoryFileEntry[] = []
  for (const file of entries.sort()) {
    if (!MEMORY_FILE_RE.test(file)) continue
    const fullPath = join(realMemDir, file)
    try {
      const st = await lstat(fullPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const realFull = await realpath(fullPath)
      if (!realFull.startsWith(realMemPrefix)) continue
      const rawContent = await readFile(realFull, 'utf8')
      // B10: Scan FULL file content before allowing it into L2 LLM prompt!
      if (!scanMemoryContent(rawContent).ok) continue
      const parsed = parseSimpleFrontmatter(rawContent)
      if ((parsed.name && !scanMemoryContent(parsed.name).ok) || (parsed.description && !scanMemoryContent(parsed.description).ok)) continue
      const slug = file.slice(0, -3)
      const rawBytes = Buffer.byteLength(rawContent, 'utf8')
      const docJsonBytes = Buffer.byteLength(JSON.stringify({ slug, type: parsed.type, name: parsed.name || slug, description: parsed.description, body: parsed.body }), 'utf8')
      results.push({
        file,
        slug,
        type: parsed.type,
        name: parsed.name || slug,
        description: parsed.description,
        body: parsed.body,
        rawContent,
        rawBytes,
        sha256: sha256Hex(rawContent),
        bytes: docJsonBytes,
        chars: rawContent.length,
        ace: parseMemoryAceMeta(parseMemoryFrontmatter(rawContent).fm),
      })
    } catch {
      /* skip unreadable file */
    }
  }
  return results
}

/**
 * Partition Core memories into compact same-type clusters (each <= 12,288 UTF-8 bytes, W1),
 * skipping single-file clusters.
 */
export function clusterMemoryFiles(
  files: readonly CoreMemoryFileEntry[],
  maxClusterBytes = MAX_CLUSTER_BYTES,
): CoreMemoryCluster[] {
  const byType = new Map<MemoryType, CoreMemoryFileEntry[]>()
  for (const f of files) {
    // Already marked superseded: keep auditable on disk, do not re-cluster or collapse.
    if (f.ace.status === 'superseded') continue
    const list = byType.get(f.type) ?? []
    list.push(f)
    byType.set(f.type, list)
  }

  const clusters: CoreMemoryCluster[] = []
  for (const [type, group] of byType) {
    if (group.length < 2) continue
    const tokensBySlug = new Map<string, Set<string>>()
    for (const f of group) {
      tokensBySlug.set(
        f.slug,
        tokenizeLexical(`${f.slug} ${f.name} ${f.description} ${f.body.slice(0, 400)}`),
      )
    }
    const remaining = [...group]
    while (remaining.length >= 2) {
      const seed = remaining.shift()!
      if (seed.bytes + 2 > maxClusterBytes) continue
      const seedTokens = tokensBySlug.get(seed.slug)!
      remaining.sort((a, b) => {
        const simB = jaccardSimilarity(seedTokens, tokensBySlug.get(b.slug)!)
        const simA = jaccardSimilarity(seedTokens, tokensBySlug.get(a.slug)!)
        return simB - simA
      })
      const clusterFiles: CoreMemoryFileEntry[] = [seed]
      let totalBytes = seed.bytes + 2
      let totalChars = seed.chars
      const nextRemaining: CoreMemoryFileEntry[] = []
      for (const candidate of remaining) {
        if (totalBytes + candidate.bytes + 1 <= maxClusterBytes) {
          clusterFiles.push(candidate)
          totalBytes += candidate.bytes + 1
          totalChars += candidate.chars
        } else {
          nextRemaining.push(candidate)
        }
      }
      remaining.length = 0
      remaining.push(...nextRemaining)
      if (clusterFiles.length >= 2) {
        clusters.push({ type, files: clusterFiles, totalBytes, totalChars })
      }
    }
  }
  return clusters
}

/**
 * Select oversized Core memories (>= `minBytes` UTF-8 raw file bytes), sorted
 * largest-first so the worst context-bloat offenders are distilled first.
 */
export function selectOversizedMemories(
  files: readonly CoreMemoryFileEntry[],
  minBytes = OVERSIZED_DISTILL_MIN_BYTES,
): CoreMemoryFileEntry[] {
  return files
    .map((entry) => ({
      entry,
      size: Buffer.byteLength(entry.rawContent, 'utf8'),
    }))
    .filter((item) => item.size >= minBytes)
    .sort((a, b) => b.size - a.size || a.entry.slug.localeCompare(b.entry.slug))
    .map((item) => item.entry)
}

async function readFreshSkillDiskState(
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

/** Scan eligible user skills (strictly `layer === 'user'`, `priority < 60`, and passes B10 full scan). */
export async function loadEligibleUserSkillsMetadata(
  skillsDir: string,
  sessionsDb?: SkillUsageDbLike,
): Promise<EligibleUserSkillMeta[]> {
  let entries: string[]
  try {
    entries = await readdir(skillsDir)
  } catch {
    return []
  }
  const usageMap = await getLocalSkillUsageMap(sessionsDb ? { db: sessionsDb } : undefined).catch(() => null)
  const out: EligibleUserSkillMeta[] = []
  for (const name of entries.sort()) {
    if (name.startsWith('.') || name === 'skills-archive') continue
    const fresh = await readFreshSkillDiskState(skillsDir, name)
    if (!fresh || !fresh.exists || !fresh.safe || !fresh.isUserLayer || fresh.priority >= 60) continue
    const usage = usageMap?.get(name.toLowerCase())
    const useCount30d = usage?.useCount ?? 0
    const tier = classifySkillTier(usage ?? null, { priority: fresh.priority })
    out.push({
      name,
      description: fresh.description,
      tags: fresh.tags,
      bytes: fresh.bytes,
      useCount30d,
      tier,
      priority: fresh.priority,
      layer: 'user',
      agentsScope: fresh.scope,
    })
  }
  return out
}

export function shouldRunSemanticConsolidation(params: {
  state: SemanticConsolidationState
  nowMs: number
  memoryCount: number
  eligibleSkillCount: number
  oversizedMemoryCount?: number
  force?: boolean
}): { run: boolean; reason: string } {
  const oversizedCount = params.oversizedMemoryCount ?? 0
  if (params.memoryCount < 2 && params.eligibleSkillCount < 2 && oversizedCount < 1) {
    return { run: false, reason: 'insufficient_assets' }
  }
  if (params.force) return { run: true, reason: 'forced' }
  const lastRunAt = params.state.lastRunAtMs ?? 0
  const elapsed = params.nowMs - lastRunAt
  if (lastRunAt > 0 && elapsed < SEMANTIC_MIN_DEBOUNCE_MS) {
    return { run: false, reason: 'debounced' }
  }
  if (oversizedCount >= 1) {
    return { run: true, reason: 'oversized_memory_threshold' }
  }
  const newMemories = Math.max(0, params.memoryCount - (params.state.lastMemoryCount ?? 0))
  if (params.memoryCount >= SEMANTIC_MEMORY_COUNT_TRIGGER) {
    return { run: true, reason: 'memory_count_threshold' }
  }
  if (params.eligibleSkillCount >= SEMANTIC_SKILL_COUNT_TRIGGER) {
    return { run: true, reason: 'skill_count_threshold' }
  }
  if (newMemories >= SEMANTIC_NEW_MEMORY_TRIGGER) {
    return { run: true, reason: 'new_memories_threshold' }
  }
  if (lastRunAt === 0 || elapsed >= SEMANTIC_DAILY_INTERVAL_MS) {
    return { run: true, reason: 'daily_cadence' }
  }
  return { run: false, reason: 'interval_not_elapsed' }
}

async function readConsolidationState(agentDir: string): Promise<SemanticConsolidationState> {
  try {
    const raw = await readFile(join(agentDir, STATE_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as Partial<SemanticConsolidationState>
    if (parsed && parsed.schemaVersion === 1) {
      return {
        schemaVersion: 1,
        ...(typeof parsed.lastRunAtMs === 'number' ? { lastRunAtMs: parsed.lastRunAtMs } : {}),
        ...(typeof parsed.lastMemoryCount === 'number' ? { lastMemoryCount: parsed.lastMemoryCount } : {}),
        ...(typeof parsed.lastBatchId === 'string' ? { lastBatchId: parsed.lastBatchId } : {}),
        ...(typeof parsed.lastSummary === 'string' ? { lastSummary: parsed.lastSummary } : {}),
      }
    }
  } catch {
    /* first run or corrupt state */
  }
  return { schemaVersion: 1 }
}

async function writeConsolidationState(
  agentDir: string,
  state: SemanticConsolidationState,
): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 })
  const target = join(agentDir, STATE_FILENAME)
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, target)
}

function parseModelJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  try {
    const parsed = JSON.parse(unfenced)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    const start = unfenced.indexOf('{')
    const end = unfenced.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(unfenced.slice(start, end + 1))
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null
      } catch {
        return null
      }
    }
    return null
  }
}

/**
 * B7: Abortable model invocation. On timeout, fires `AbortController.abort()` so the
 * underlying runner interrupts & destroys its paid child session, waits for cooperative
 * teardown settlement (bounded grace), and signals `timedOutOrAborted = true`.
 */
async function callModelWithAbortableTimeout(
  runModel: SemanticConsolidationOptions['runModel'],
  input: Omit<SemanticModelInvocation, 'signal'>,
  timeoutMs: number,
): Promise<{ ok: true; output: string } | { ok: false; timedOut: boolean; error: string; undispatched: boolean }> {
  const ac = new AbortController()
  let timedOut = false
  const timeoutErr = new Error('SEMANTIC_CONSOLIDATOR_TIMEOUT')
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort(timeoutErr)
  }, timeoutMs)
  timer.unref?.()

  const runPromise = Promise.resolve().then(() => runModel({ ...input, signal: ac.signal }))
  // Observe any rejection immediately so abort-triggered rejects never surface as unhandledRejection.
  runPromise.catch(() => {})
  try {
    const output = await Promise.race([
      runPromise,
      new Promise<never>((_, reject) => {
        ac.signal.addEventListener(
          'abort',
          () => {
            // Wait briefly for cooperative runModel cleanup (activeAfterReturn === 0) before rejecting.
            const grace = setTimeout(() => reject(timeoutErr), 50)
            grace.unref?.()
            const finishAbort = () => {
              clearTimeout(grace)
              reject(timeoutErr)
            }
            runPromise.then(finishAbort, finishAbort)
          },
          { once: true },
        )
      }),
    ])
    return { ok: true, output }
  } catch (err) {
    const isTimeout = timedOut || ac.signal.aborted
    const msg = isTimeout ? 'SEMANTIC_CONSOLIDATOR_TIMEOUT' : err instanceof Error ? err.message : String(err)
    return {
      ok: false, timedOut: isTimeout, error: msg,
      undispatched: !isTimeout && err instanceof UndispatchedConsolidation,
    }
  } finally {
    clearTimeout(timer)
  }
}

function buildMemoryClusterPrompt(cluster: CoreMemoryCluster): string {
  return buildAceClusterPromptText(cluster.files)
}

export function buildSkillDedupPrompt(skills: readonly EligibleUserSkillMeta[]): string {
  const payload: Array<Record<string, unknown>> = []
  let totalBytes = 2 // "[]"
  for (const s of skills) {
    const item = {
      name: s.name,
      description: s.description,
      tags: s.tags,
      bytes: s.bytes,
      useCount30d: s.useCount30d,
      tier: s.tier,
      agents: [...s.agentsScope],
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(item), 'utf8')
    if (totalBytes + serializedBytes + 1 > MAX_SKILL_METADATA_BYTES) break
    payload.push(item)
    totalBytes += serializedBytes + 1
  }
  return [
    'You are a careful skill library deduplicator.',
    'Below is metadata ONLY for user-created skills (never platform or pinned skills).',
    'Identify ONLY high-confidence duplicate/redundant skills where an older or unused skill (`useCount30d: 0`) is clearly duplicated by a newer/more active skill whose `agents` scope covers all agents of the redundant skill.',
    'If unsure, return `{"duplicate_skills":[]}`.',
    'Return STRICT JSON ONLY with schema:',
    '{"duplicate_skills":[{"archiveName":"redundant-skill","keptName":"canonical-skill","reason":"..."}]}',
    '',
    'User skill metadata JSON:',
    JSON.stringify(payload),
  ].join('\n')
}

function validateMemoryClusterProposal(
  parsed: Record<string, unknown>,
  cluster: CoreMemoryCluster,
): {
  schemaValid: boolean
  mergeGroups: SemanticMemoryMergeGroup[]
  archiveSuperseded: SemanticArchiveSuperseded[]
  aceUpdates: AcePlaybookDelta[]
} {
  // B6: Reject wrong-schema responses (e.g. legacy v1 { upserts, deletes, summary }) explicitly!
  if (!Array.isArray(parsed.merge_groups) || !Array.isArray(parsed.archive_superseded)) {
    return { schemaValid: false, mergeGroups: [], archiveSuperseded: [], aceUpdates: [] }
  }
  const clusterBySlug = new Map(cluster.files.map((f) => [f.slug, f]))
  const claimed = new Set<string>()
  const mergeGroups: SemanticMemoryMergeGroup[] = []

  for (const raw of parsed.merge_groups) {
    if (!raw || typeof raw !== 'object') continue
    const g = raw as Record<string, unknown>
    const targetSlug = typeof g.targetSlug === 'string' ? g.targetSlug.trim().replace(/\.md$/i, '') : ''
    const mergedTitle = typeof g.mergedTitle === 'string' ? g.mergedTitle.trim().slice(0, 120) : ''
    const mergedDescription =
      typeof g.mergedDescription === 'string' ? g.mergedDescription.trim().slice(0, 240) : ''
    const mergedType: MemoryType =
      typeof g.mergedType === 'string' && ALLOWED_TYPES.has(g.mergedType as MemoryType)
        ? (g.mergedType as MemoryType)
        : cluster.type
    const mergedContent = typeof g.mergedContent === 'string' ? g.mergedContent.trim() : ''
    const reason =
      typeof g.reason === 'string' && g.reason.trim()
        ? g.reason.trim().slice(0, 200)
        : 'semantic_auto_merge'
    const rawSources = Array.isArray(g.sourceSlugs)
      ? [
          ...new Set(
            g.sourceSlugs
              .filter((s): s is string => typeof s === 'string')
              .map((s) => s.trim().replace(/\.md$/i, ''))
              .filter(Boolean),
          ),
        ]
      : []

    if (!SLUG_RE.test(targetSlug)) continue
    if (rawSources.length < 2) continue
    if (!rawSources.every((s) => clusterBySlug.has(s) && !claimed.has(s))) continue
    if (!mergedTitle || !mergedContent || mergedContent.length > MAX_MERGED_CONTENT_CHARS) continue
    if (!scanMemoryContent(mergedContent).ok) continue

    // B8: Bind pre-LLM source sha256 versions so concurrent human edits abort the group safely.
    const expectedSourceShas: Record<string, string> = {}
    for (const s of rawSources) {
      claimed.add(s)
      expectedSourceShas[s] = clusterBySlug.get(s)!.sha256
    }
    mergeGroups.push({
      targetSlug,
      sourceSlugs: rawSources,
      mergedTitle,
      mergedDescription: mergedDescription || mergedTitle,
      mergedType,
      mergedContent,
      reason,
      expectedSourceShas,
    })
  }

  const { archiveSuperseded, aceUpdates } = extractClusterSupersededAndAceUpdates(
    parsed,
    clusterBySlug,
    claimed,
  )
  return { schemaValid: true, mergeGroups, archiveSuperseded, aceUpdates }
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const end =
      mid > 0 &&
      mid < text.length &&
      text.charCodeAt(mid - 1) >= 0xd800 &&
      text.charCodeAt(mid - 1) <= 0xdbff
        ? mid - 1
        : mid
    if (Buffer.byteLength(text.slice(0, end), 'utf8') <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  let end = lo
  if (
    end > 0 &&
    end < text.length &&
    text.charCodeAt(end - 1) >= 0xd800 &&
    text.charCodeAt(end - 1) <= 0xdbff
  ) {
    end -= 1
  }
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end -= 1
    if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
      end -= 1
    }
  }
  return text.slice(0, end)
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const start =
      mid > 0 &&
      mid < text.length &&
      text.charCodeAt(mid) >= 0xdc00 &&
      text.charCodeAt(mid) <= 0xdfff
        ? mid + 1
        : mid
    if (Buffer.byteLength(text.slice(start), 'utf8') <= maxBytes) {
      hi = mid
    } else {
      lo = mid + 1
    }
  }
  let start = lo
  if (
    start > 0 &&
    start < text.length &&
    text.charCodeAt(start) >= 0xdc00 &&
    text.charCodeAt(start) <= 0xdfff
  ) {
    start += 1
  }
  while (start < text.length && Buffer.byteLength(text.slice(start), 'utf8') > maxBytes) {
    start += 1
    if (
      start < text.length &&
      text.charCodeAt(start) >= 0xdc00 &&
      text.charCodeAt(start) <= 0xdfff
    ) {
      start += 1
    }
  }
  return text.slice(start)
}

/**
 * Deterministically bound an oversized memory body to <= `maxBytes` UTF-8 bytes:
 * keeps head 60% + tail 35% + middle omission notice + markdown section outline
 * so the LLM sees both initial framing and latest conclusions without overflowing context.
 */
export function boundOversizedBodyForPrompt(
  body: string,
  maxBytes = OVERSIZED_DISTILL_MAX_PROMPT_BYTES,
): { text: string; truncated: boolean; omittedBytes: number } {
  const totalBytes = Buffer.byteLength(body, 'utf8')
  if (totalBytes <= maxBytes) {
    return { text: body, truncated: false, omittedBytes: 0 }
  }
  const headBudget = Math.floor(maxBytes * 0.6)
  const tailBudget = Math.floor(maxBytes * 0.35)
  const head = sliceUtf8Head(body, headBudget)
  const tail = sliceUtf8Tail(body, tailBudget)
  const headBytes = Buffer.byteLength(head, 'utf8')
  const tailBytes = Buffer.byteLength(tail, 'utf8')
  const omittedBytes = Math.max(0, totalBytes - headBytes - tailBytes)
  const middleBudget = Math.max(0, maxBytes - headBytes - tailBytes)

  const headings: string[] = []
  const seenHeadings = new Set<string>()
  for (const match of body.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const line = match[0].trim().slice(0, 100)
    if (!seenHeadings.has(line)) {
      seenHeadings.add(line)
      headings.push(line)
      if (headings.length >= 40) break
    }
  }

  const noticeLine = `\n\n[... OMITTED ${omittedBytes} UTF-8 bytes from middle; full original is losslessly archived on disk ...]\n`
  let middle = ''
  if (middleBudget > 0) {
    let candidate = noticeLine
    if (headings.length > 0) {
      const outlineLines: string[] = ['[Section outline across full note:]']
      for (const h of headings) {
        const nextBlock = `${candidate}${outlineLines.join('\n')}\n- ${h}\n\n`
        if (Buffer.byteLength(nextBlock, 'utf8') > middleBudget) break
        outlineLines.push(`- ${h}`)
      }
      if (outlineLines.length > 1) {
        candidate = `${candidate}${outlineLines.join('\n')}\n\n`
      } else {
        candidate = `${candidate}\n`
      }
    } else {
      candidate = `${candidate}\n`
    }
    middle =
      Buffer.byteLength(candidate, 'utf8') <= middleBudget
        ? candidate
        : sliceUtf8Head(noticeLine, middleBudget)
  }

  let combined = `${head}${middle}${tail}`
  if (Buffer.byteLength(combined, 'utf8') > maxBytes) {
    combined = sliceUtf8Head(combined, maxBytes)
  }
  return { text: combined, truncated: true, omittedBytes }
}

function buildOversizedEvidence(
  entry: CoreMemoryFileEntry,
  maxPromptBytes = OVERSIZED_DISTILL_MAX_PROMPT_BYTES,
) {
  const bounded = boundOversizedBodyForPrompt(entry.body, maxPromptBytes)
  return {
    slug: entry.slug,
    type: entry.type,
    name: entry.name,
    description: entry.description,
    rawBytes: entry.rawBytes,
    truncatedInPrompt: bounded.truncated,
    omittedBytes: bounded.omittedBytes,
    body: bounded.text,
  }
}

export function buildOversizedDistillPrompt(
  entry: CoreMemoryFileEntry,
  maxPromptBytes = OVERSIZED_DISTILL_MAX_PROMPT_BYTES,
): string {
  const payload = buildOversizedEvidence(entry, maxPromptBytes)
  return [
    'You are a careful, high-precision long-term memory distiller.',
    'The single Core memory note below is oversized and bloats future prompt context.',
    'The full original file will be archived losslessly on disk before replacement.',
    `Distill it into ONE concise evergreen hot summary (markdown body <= ${OVERSIZED_DISTILL_TARGET_MAX_CHARS} chars) preserving all durable conclusions, hard constraints, dates, paths, identifiers, and latest state.`,
    'Remove verbose logs, raw dumps, superseded drafts, and repetitive prose.',
    'If the note cannot be safely distilled or should be left unchanged, return `{"distill":[]}`.',
    'Return STRICT JSON ONLY with schema:',
    `{"distill":[{"slug":"${entry.slug}","distilledTitle":"short title","distilledDescription":"one-line search hook","distilledType":"user|feedback|project|reference","distilledContent":"concise markdown body <= ${OVERSIZED_DISTILL_TARGET_MAX_CHARS} chars","reason":"short reason"}]}`,
    '',
    'Oversized memory note JSON:',
    JSON.stringify(payload),
  ].join('\n')
}

interface ValidatedOversizedDistill {
  slug: string
  distilledTitle: string
  distilledDescription: string
  distilledType: MemoryType
  distilledContent: string
  reason: string
}

function validateOversizedDistillProposal(
  parsed: Record<string, unknown>,
  entry: CoreMemoryFileEntry,
): {
  schemaValid: boolean
  item: ValidatedOversizedDistill | null
  rejectReason?: string
} {
  if (!Object.prototype.hasOwnProperty.call(parsed, 'distill')) {
    return { schemaValid: false, item: null }
  }
  const rawDistill = parsed.distill
  let candidate: unknown = null
  if (rawDistill === null) {
    return { schemaValid: true, item: null }
  }
  if (Array.isArray(rawDistill)) {
    if (rawDistill.length > 1) return { schemaValid: false, item: null }
    if (rawDistill.length === 0) return { schemaValid: true, item: null }
    candidate = rawDistill[0]
  } else if (typeof rawDistill === 'object') {
    candidate = rawDistill
  } else {
    return { schemaValid: false, item: null }
  }

  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { schemaValid: false, item: null }
  }
  const d = candidate as Record<string, unknown>
  const slug = typeof d.slug === 'string' ? d.slug.trim().replace(/\.md$/i, '') : ''
  if (!SLUG_RE.test(slug) || slug !== entry.slug) {
    return { schemaValid: true, item: null, rejectReason: 'slug_mismatch' }
  }
  const rawTitle = typeof d.distilledTitle === 'string' ? d.distilledTitle.trim() : ''
  const rawDesc = typeof d.distilledDescription === 'string' ? d.distilledDescription.trim() : ''
  if (!rawTitle || rawTitle.length > 120 || /[\r\n]/.test(rawTitle)) {
    return { schemaValid: true, item: null, rejectReason: 'invalid_title' }
  }
  if (!rawDesc || rawDesc.length > 240 || /[\r\n]/.test(rawDesc)) {
    return { schemaValid: true, item: null, rejectReason: 'invalid_description' }
  }
  if (typeof d.distilledType !== 'string' || !ALLOWED_TYPES.has(d.distilledType as MemoryType)) {
    return { schemaValid: true, item: null, rejectReason: 'invalid_type' }
  }
  const distilledContent = typeof d.distilledContent === 'string' ? d.distilledContent.trim() : ''
  if (!distilledContent || distilledContent.length > OVERSIZED_DISTILL_TARGET_MAX_CHARS) {
    return { schemaValid: true, item: null, rejectReason: 'invalid_content_length' }
  }
  if (
    !scanMemoryContent(rawTitle).ok ||
    !scanMemoryContent(rawDesc).ok ||
    !scanMemoryContent(distilledContent).ok
  ) {
    return { schemaValid: true, item: null, rejectReason: 'unsafe_content' }
  }
  const reason =
    typeof d.reason === 'string' && d.reason.trim()
      ? d.reason.trim().slice(0, 200)
      : 'oversized_memory_distill'
  return {
    schemaValid: true,
    item: {
      slug,
      distilledTitle: rawTitle,
      distilledDescription: rawDesc,
      distilledType: d.distilledType as MemoryType,
      distilledContent,
      reason,
    },
  }
}

function buildHumanSemanticSummary(counts: {
  mergedMemoryGroups: number
  mergedMemorySources: number
  supersededMemoriesArchived: number
  distilledOversizedMemories: number
  duplicateSkillsArchived: number
}): string {
  const parts: string[] = []
  if (counts.mergedMemoryGroups > 0) {
    parts.push(
      `自动合并 ${counts.mergedMemoryGroups} 组重复记忆（共 ${counts.mergedMemorySources} 条）`,
    )
  }
  if (counts.supersededMemoriesArchived > 0) {
    parts.push(`收纳 ${counts.supersededMemoriesArchived} 条已过时记忆`)
  }
  if (counts.distilledOversizedMemories > 0) {
    parts.push(`精简蒸馏 ${counts.distilledOversizedMemories} 篇超长记忆`)
  }
  if (counts.duplicateSkillsArchived > 0) {
    parts.push(`收纳 ${counts.duplicateSkillsArchived} 个重复或久未使用的技能`)
  }
  if (parts.length === 0) return ''
  return `${parts.join('，')}，随时可在已收纳记录恢复`
}

/**
 * Run L2 semantic auto-consolidation (Core memory cluster merge + metadata-only skill dedup).
 * Enforces B2, B6, B7, B8, B10, and W1 invariants.
 */
export async function runSemanticConsolidation(
  opts: SemanticConsolidationOptions,
): Promise<SemanticConsolidationResult> {
  if (!isSemanticConsolidationEnabled()) {
    return {
      ran: false,
      skippedReason: 'disabled',
      batchId: null,
      clustersEvaluated: 0,
      mergedMemoryGroups: 0,
      mergedMemorySources: 0,
      supersededMemoriesArchived: 0,
      distilledOversizedMemories: 0,
      duplicateSkillsArchived: 0,
      semanticSummary: '',
      errors: [],
    }
  }

  const nowMs = opts.nowMs ?? Date.now()
  const timeoutMs = opts.timeoutMs ?? SEMANTIC_LLM_TIMEOUT_MS
  const maxCalls = Math.max(1, Math.min(opts.maxCallsPerRun ?? MAX_L2_CALLS_PER_RUN, 16))
  const model = opts.model ?? 'auto-dream-semantic'
  const userId = opts.userId ?? 'default'
  const allowSharedSkills = opts.allowSharedSkillMaintenance ?? opts.agentId === 'main'
  const state = await readConsolidationState(opts.agentDir)
  const today = memoryCalendarDate(new Date(nowMs))
  const memoryFiles = (await loadCoreMemoryFiles(opts.agentDir)).filter((entry) =>
    entry.ace.status !== 'superseded' &&
    !isMemoryExpired(parseMemoryFrontmatter(entry.rawContent).fm.expires, today))
  const oversizedMemories = selectOversizedMemories(memoryFiles)
  const eligibleSkills = allowSharedSkills
    ? await loadEligibleUserSkillsMetadata(opts.skillsDir, opts.sessionsDb)
    : []

  const gate = shouldRunSemanticConsolidation({
    state,
    nowMs,
    memoryCount: memoryFiles.length,
    eligibleSkillCount: eligibleSkills.length,
    oversizedMemoryCount: oversizedMemories.length,
    force: opts.force,
  })
  if (!gate.run) {
    return {
      ran: false,
      skippedReason: gate.reason,
      batchId: null,
      clustersEvaluated: 0,
      mergedMemoryGroups: 0,
      mergedMemorySources: 0,
      supersededMemoriesArchived: 0,
      distilledOversizedMemories: 0,
      duplicateSkillsArchived: 0,
      semanticSummary: '',
      errors: [],
    }
  }

  // Priority changes ordering only within the original phase budgets. No
  // independent schedule, follow-up model call, or exemption from the gate.
  const clusters = clusterMemoryFiles(memoryFiles)
  const mergeKey = (cluster: CoreMemoryCluster) => deferredKey(opts, 'merge', cluster.files)
  const distillKey = (entry: CoreMemoryFileEntry) => deferredKey(opts, 'distill', [entry])
  const eligible = new Set([
    ...clusters.map(mergeKey),
    ...oversizedMemories.filter((e) => e.type === 'feedback').map(distillKey),
  ])
  const priority = await openDeferredPriority(opts, eligible, nowMs)
  clusters.sort((a, b) => priority.rank(mergeKey(a)) - priority.rank(mergeKey(b)))
  oversizedMemories.sort((a, b) => priority.rank(distillKey(a)) - priority.rank(distillKey(b)))
  // Never replay the previous prompt. Verify once more against the authoritative
  // files after checking live consent and before consuming a stored priority.
  const claim = async (key: string, files: CoreMemoryFileEntry[]) => {
    if (!priority.queued(key)) return true
    const current = await loadCoreMemoryFiles(opts.agentDir)
    const valid = files.every((source) =>
      current.some((f) => f.file === source.file && f.sha256 === source.sha256))
    const owned = await priority.claim(key)
    return valid && owned
  }
  const batchId = `semantic-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`
  const errors: string[] = []
  let mergedMemoryGroups = 0
  let mergedMemorySources = 0
  let supersededMemoriesArchived = 0
  let distilledOversizedMemories = 0
  let duplicateSkillsArchived = 0
  let bytesFreed = 0
  let callsUsed = 0
  let clustersEvaluated = 0
  let stoppedEarly = false
  const archivedMemoryFiles: string[] = []
  const archivedSkillNames: string[] = []
  const phaseAConsumedSlugs = new Set<string>()

  const checkAuthorized = async (): Promise<boolean> => {
    if (!opts.isStillAuthorized && !opts.enhanced) return true
    try {
      if (await opts.isStillAuthorized?.()) return true
      errors.push('authorization_revoked')
    } catch {
      errors.push('authorization_check_failed')
    }
    await priority.invalidate()
    return false
  }

  // Phase A: Cluster-by-cluster Core memory semantic merge (<=12 KiB UTF-8 per cluster).
  // B11: Reserve call budget for Phase A2 when oversized memories exist so large cluster
  // counts cannot permanently starve single-file distillation under the global maxCalls cap.
  const reservedForDistill =
    oversizedMemories.length > 0
      ? Math.min(
          oversizedMemories.length,
          MAX_OVERSIZED_DISTILL_PER_RUN,
          Math.max(1, Math.floor(maxCalls / 2)),
        )
      : 0
  const phaseAMaxCalls = Math.max(0, maxCalls - reservedForDistill)
  const allMergeGroups: SemanticMemoryMergeGroup[] = []
  const allSuperseded: SemanticArchiveSuperseded[] = []
  const allAceUpdates: AcePlaybookDelta[] = []
  for (const cluster of clusters) {
    if (stoppedEarly || callsUsed >= phaseAMaxCalls) break
    if (!(await checkAuthorized())) {
      stoppedEarly = true
      break
    }
    const key = mergeKey(cluster)
    if (!(await claim(key, cluster.files))) continue
    callsUsed += 1
    clustersEvaluated += 1
    const res = await callModelWithAbortableTimeout(
      opts.runModel,
      {
        attemptId: randomUUID(),
        agentId: opts.agentId,
        userId,
        model,
        // Derive routing from verified metadata, never model instructions.
        memoryJob: cluster.type === 'feedback' || cluster.files.some((file) => file.ace.harmfulCount > 0)
          ? 'resolve' : 'synthesize',
        evidence: buildAceClusterEvidence(cluster.files),
        prompt: buildMemoryClusterPrompt(cluster),
        outputSchema: L2_MEMORY_MERGE_SCHEMA,
      },
      timeoutMs,
    )
    if (!res.ok) {
      if (res.undispatched && await checkAuthorized() && await priority.defer(key)) {
        opts.log?.('semantic_job_deferred', { phase: 'merge' })
        continue
      }
      errors.push(`cluster_${cluster.type}_${res.error}`)
      // B7: Stop loop immediately on timeout/abort — never launch next cluster while prior may still settle.
      if (res.timedOut) {
        stoppedEarly = true
        break
      }
      continue
    }
    const parsed = parseModelJsonObject(res.output)
    if (!parsed) {
      errors.push(`cluster_${cluster.type}_invalid_json`)
      continue
    }
    const validated = validateMemoryClusterProposal(parsed, cluster)
    if (!validated.schemaValid) {
      errors.push(`cluster_${cluster.type}_schema_mismatch`)
      continue
    }
    allMergeGroups.push(...validated.mergeGroups)
    allSuperseded.push(...validated.archiveSuperseded)
    allAceUpdates.push(...validated.aceUpdates)
  }

  const runIsoNow = new Date(nowMs).toISOString()
  // A policy change while the model was in flight invalidates the entire
  // uncommitted batch, including ACE scores. Never upgrade an existing run.
  if ((allMergeGroups.length || allSuperseded.length || allAceUpdates.length) && !(await checkAuthorized())) {
    stoppedEarly = true
    allMergeGroups.length = 0
    allSuperseded.length = 0
    allAceUpdates.length = 0
  }
  if (allMergeGroups.length > 0 || allSuperseded.length > 0) {
    try {
      const mergeResult = await applySemanticMemoryMerge({
        agentDir: opts.agentDir,
        mergeGroups: allMergeGroups,
        archiveSuperseded: allSuperseded,
        batchId,
        actor: 'auto-dream-semantic',
      })
      mergedMemoryGroups = mergeResult.mergedGroups.length
      mergedMemorySources = mergeResult.mergedGroups.reduce(
        (sum, g) => sum + g.sourceFiles.length,
        0,
      )
      supersededMemoriesArchived = Math.max(
        0,
        allSuperseded.length - mergeResult.skippedSuperseded.length,
      )
      bytesFreed += Math.max(0, mergeResult.bytesSaved)
      for (const entry of mergeResult.archivedEntries) {
        archivedMemoryFiles.push(entry.file)
        phaseAConsumedSlugs.add(entry.file.replace(/\.md$/i, ''))
      }
      for (const group of mergeResult.mergedGroups) {
        phaseAConsumedSlugs.add(group.targetFile.replace(/\.md$/i, ''))
        for (const src of group.sourceFiles) phaseAConsumedSlugs.add(src.replace(/\.md$/i, ''))
      }
      await propagateMergedGroupAceCounters(opts.agentDir, opts.agentId, mergeResult.mergedGroups, new Map(memoryFiles.map((f) => [f.slug, f])), runIsoNow)
    } catch (err) {
      errors.push(`apply_merge_${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (allAceUpdates.length && !(await checkAuthorized())) {
    stoppedEarly = true
    allAceUpdates.length = 0
  }
  const aceRes = await runPhaseAAcePlaybookUpdates(opts.agentDir, opts.agentId, allAceUpdates, phaseAConsumedSlugs, runIsoNow, errors)

  // Phase A2: Oversized single-file memory distillation (>=12 KiB UTF-8, B6 + B7 + B8 + B10)
  const applyDistill = opts.applyDistill ?? applyOversizedMemoryDistill
  const oversizedCandidates = oversizedMemories
    .filter((entry) => !phaseAConsumedSlugs.has(entry.slug))
    .slice(0, MAX_OVERSIZED_DISTILL_PER_RUN)
  for (const entry of oversizedCandidates) {
    if (stoppedEarly || callsUsed >= maxCalls) break
    if (!(await checkAuthorized())) {
      stoppedEarly = true
      break
    }
    const key = distillKey(entry)
    if (!(await claim(key, [entry]))) continue
    callsUsed += 1
    const res = await callModelWithAbortableTimeout(
      opts.runModel,
      {
        attemptId: randomUUID(),
        agentId: opts.agentId,
        userId,
        model,
        memoryJob: entry.type === 'feedback' ? 'resolve' : 'organize',
        evidence: buildOversizedEvidence(entry),
        prompt: buildOversizedDistillPrompt(entry),
        outputSchema: L2_OVERSIZED_DISTILL_SCHEMA,
      },
      timeoutMs,
    )
    if (!res.ok) {
      if (res.undispatched && await checkAuthorized() && await priority.defer(key)) {
        opts.log?.('semantic_job_deferred', { phase: 'distill' })
        continue
      }
      errors.push(`oversized_${entry.slug}_${res.error}`)
      if (res.timedOut) {
        stoppedEarly = true
        break
      }
      continue
    }
    const parsed = parseModelJsonObject(res.output)
    if (!parsed) {
      errors.push(`oversized_${entry.slug}_invalid_json`)
      continue
    }
    const validated = validateOversizedDistillProposal(parsed, entry)
    if (!validated.schemaValid) {
      errors.push(`oversized_${entry.slug}_schema_mismatch`)
      continue
    }
    if (!validated.item) {
      if (validated.rejectReason) {
        opts.log?.('semantic_oversized_distill_rejected', {
          agentId: opts.agentId,
          file: entry.file,
          reason: validated.rejectReason,
        })
      }
      continue
    }
    if (!(await checkAuthorized())) {
      stoppedEarly = true
      break
    }
    try {
      const distillRes = await applyDistill({
        agentDir: opts.agentDir,
        file: entry.file,
        expectedSourceSha256: entry.sha256,
        distilledTitle: validated.item.distilledTitle,
        distilledDescription: validated.item.distilledDescription,
        distilledType: validated.item.distilledType,
        distilledContent: validated.item.distilledContent,
        reason: validated.item.reason,
        batchId,
        actor: 'auto-dream-semantic',
      })
      if (distillRes.ok) {
        distilledOversizedMemories += 1
        bytesFreed += Math.max(0, distillRes.bytesSaved)
        archivedMemoryFiles.push(distillRes.archivedEntry?.file ?? entry.file)
      } else {
        opts.log?.('semantic_oversized_distill_skipped', {
          agentId: opts.agentId,
          file: entry.file,
          reason: distillRes.reason ?? 'skipped',
        })
      }
    } catch (err) {
      errors.push(
        `apply_distill_${entry.slug}_${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  // Phase B: Metadata-only user skill semantic dedup (<=16 KiB UTF-8, B2 + B6 + B7 + B8)
  if (!stoppedEarly && allowSharedSkills && eligibleSkills.length >= 2 && callsUsed < maxCalls) {
    if (await checkAuthorized()) {
      callsUsed += 1
      const res = await callModelWithAbortableTimeout(
        opts.runModel,
        {
          attemptId: randomUUID(),
          agentId: opts.agentId,
          userId,
          model,
          memoryJob: 'organize',
          prompt: buildSkillDedupPrompt(eligibleSkills),
          outputSchema: L2_SKILL_DEDUP_SCHEMA,
        },
        timeoutMs,
      )
      if (!res.ok) {
        errors.push(`skills_${res.error}`)
      } else {
        const parsed = parseModelJsonObject(res.output)
        if (!parsed) {
          errors.push('skills_invalid_json')
        } else if (!Array.isArray(parsed.duplicate_skills)) {
          errors.push('skills_schema_mismatch')
        } else {
          const eligibleNames = new Set(eligibleSkills.map((s) => s.name))
          const plannedArchive = new Set<string>()
          const keptNames = new Set<string>()
          const candidates: Array<{ archiveName: string; keptName: string; reason: string }> = []
          for (const item of parsed.duplicate_skills) {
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
          for (const cand of candidates) {
            // B8 + B2: Re-read BOTH kept and candidate skills fresh from disk immediately before archiving!
            const [freshKept, freshCand] = await Promise.all([
              readFreshSkillDiskState(opts.skillsDir, cand.keptName),
              readFreshSkillDiskState(opts.skillsDir, cand.archiveName),
            ])
            if (!freshKept?.exists || !freshCand?.exists) continue
            if (!freshCand.isUserLayer || freshCand.priority >= 60) continue
            // B2: Kept skill MUST be visible to every agent that could see the candidate skill!
            if (!isSkillScopeSuperset(freshKept.scope, freshCand.scope)) continue

            // B8: Bind priority, kept existence, and effective scope superset check INSIDE the archive lock!
            if (!(await checkAuthorized())) {
              stoppedEarly = true
              break
            }
            const archived = await archiveUserSkill(opts.skillsDir, cand.archiveName, {
              reason: `semantic_duplicate_skill:${cand.reason}`,
              batchId,
              actor: 'auto-dream-semantic',
              guard: {
                maxPriorityExclusive: 60,
                requireKeptSkillName: cand.keptName,
                checkScopeSuperset: true,
              },
            })
            if (archived.entry) {
              duplicateSkillsArchived += 1
              archivedSkillNames.push(cand.archiveName)
            }
          }
        }
      }
    }
  }

  const semanticSummary = buildHumanSemanticSummary({
    mergedMemoryGroups,
    mergedMemorySources,
    supersededMemoriesArchived,
    distilledOversizedMemories,
    duplicateSkillsArchived,
  })
  const hasChanges = Boolean(semanticSummary || aceRes.updated)

  const postMemoryFiles = await loadCoreMemoryFiles(opts.agentDir).catch(() => memoryFiles)
  await writeConsolidationState(opts.agentDir, {
    schemaVersion: 1,
    lastRunAtMs: nowMs,
    lastMemoryCount: postMemoryFiles.length,
    ...(hasChanges ? { lastBatchId: batchId, lastSummary: semanticSummary } : {}),
  }).catch(() => {})

  if (hasChanges) {
    const isoNow = new Date(nowMs).toISOString()
    await appendContextHygieneRun(opts.agentDir, {
      runId: randomUUID(),
      batchId,
      agentId: opts.agentId,
      mode: 'auto',
      dryRun: false,
      startedAt: isoNow,
      finishedAt: new Date(Date.now()).toISOString(),
      expiredMemoriesArchived: supersededMemoriesArchived,
      coldSkillsArchived: duplicateSkillsArchived,
      skillHistoriesPruned: 0,
      archivalDecayed: 0,
      archivalCleaned: 0,
      bytesFreed,
      mergedMemoryGroups,
      mergedMemorySources,
      semanticSummary,
      archivedMemoryFiles,
      archivedSkillNames,
      errors,
    }).catch((err) => {
      errors.push(`append_hygiene_${err instanceof Error ? err.message : String(err)}`)
    })
  }

  opts.log?.('semantic_consolidation_finished', {
    agentId: opts.agentId,
    batchId: hasChanges ? batchId : null,
    clustersEvaluated,
    callsUsed,
    mergedMemoryGroups,
    mergedMemorySources,
    supersededMemoriesArchived,
    distilledOversizedMemories,
    duplicateSkillsArchived,
    errorCount: errors.length,
  })

  return {
    ran: true,
    batchId: hasChanges ? batchId : null,
    clustersEvaluated,
    mergedMemoryGroups,
    mergedMemorySources,
    supersededMemoriesArchived,
    ...aceResultFields(aceRes),
    distilledOversizedMemories,
    duplicateSkillsArchived,
    semanticSummary,
    errors,
  }
}

export async function clearSemanticConsolidationState(agentDir: string): Promise<void> {
  await rm(join(agentDir, deferredFilename), { force: true }).catch(() => {})
  await rm(join(agentDir, STATE_FILENAME), { force: true }).catch(() => {})
}
