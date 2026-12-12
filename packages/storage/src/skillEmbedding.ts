/**
 * Semantic skill retrieval core (storage layer).
 *
 * Shared, side-effect-free building blocks for embedding-based skill_search.
 * Used in-process by the gateway (host) and, via the gateway embedding bridge,
 * by per-container mcp-memory. Deliberately holds NO API key logic beyond the
 * provider factory and NO cache/DB coupling — the cache store and the bridge
 * endpoint are separate units that compose these helpers.
 *
 * Dedicated `SKILL_EMBEDDING_*` config namespace (NOT the generic `EMBEDDING_*`)
 * so enabling skill semantic search never flips on archival/session hybrid search.
 *
 * Default backend: DashScope `text-embedding-v4` via its OpenAI-compatible
 * endpoint (1024-dim). Must be reached over a direct IPv4 path with no proxy
 * (China-region endpoint) — that is the caller's egress concern, not handled here.
 */
import { createHash } from 'node:crypto'
import {
  type EmbeddingProvider,
  type EmbeddingProviderConfig,
  GEMINI_EMBEDDING_2_DIMENSIONS,
  GEMINI_EMBEDDING_2_MODEL,
  GEMINI_EMBEDDING_BASE_URL,
  OPENAI_EMBEDDING_BASE_URL,
  OPENAI_LARGE_EMBEDDING_DIMENSIONS,
  OPENAI_LARGE_EMBEDDING_MODEL,
  createEmbeddingProvider,
  defaultEmbeddingBatchSize,
} from './embedding.js'

const DASHSCOPE_COMPAT_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

export interface SkillEmbedMeta {
  name: string
  description: string
  tags?: string[]
  related_skills?: string[]
  /**
   * 人向「适用场景」用例(marketplace storefront 元数据)。参与检索语义(排在 tags 前),
   * 但**仅当非空才影响哈希**:为空/不传时 canonical JSON 与旧实现逐字节一致,避免整库
   * 向量缓存失效(见 skillCanonicalInput 的条件性加键)。
   */
  use_cases?: string[]
}

export interface RankedSkill {
  name: string
  score: number
}

// ── Provider (dedicated singleton) ───────────────

function parseDim(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value.trim())) return fallback
  const n = Number(value.trim())
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function cleanApiKey(value: string | null | undefined): string {
  const key = (value ?? '').trim()
  if (!key || /[\r\n\0]/.test(key)) return ''
  return key
}

/**
 * Skill embedding config.
 *
 * When unpinned (no SKILL_EMBEDDING_MODEL / SKILL_EMBEDDING_BASE_URL), priority is:
 *   1. Gemini (`gemini-embedding-2`, 1536d on generativelanguage.googleapis.com)
 *   2. OpenAI (`text-embedding-3-large`, 1024d on api.openai.com)
 *   3. DashScope (`text-embedding-v4`, 1024d on dashscope.aliyuncs.com)
 *
 * When `opts` includes `geminiApiKey` or `openAiApiKey`, that value is the only
 * authority for that provider: explicit null or blank (e.g. pool has members but
 * none are usable) does not fall back to env. The env key is read only when the
 * override property is omitted.
 */
export function skillEmbeddingConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { geminiApiKey?: string | null; openAiApiKey?: string | null } = {},
): EmbeddingProviderConfig {
  const geminiKey = Object.prototype.hasOwnProperty.call(opts, 'geminiApiKey')
    ? cleanApiKey(opts.geminiApiKey)
    : cleanApiKey(env.GEMINI_API_KEY)
  const openAiKey = Object.prototype.hasOwnProperty.call(opts, 'openAiApiKey')
    ? cleanApiKey(opts.openAiApiKey)
    : cleanApiKey(env.OPENAI_API_KEY)
  const pinned = env.SKILL_EMBEDDING_MODEL !== undefined || env.SKILL_EMBEDDING_BASE_URL !== undefined
  const rawDimensions = env.SKILL_EMBEDDING_DIMENSIONS
  if (geminiKey && !pinned) {
    return {
      provider: 'gemini',
      model: GEMINI_EMBEDDING_2_MODEL,
      dimensions: parseDim(rawDimensions, GEMINI_EMBEDDING_2_DIMENSIONS),
      apiKey: geminiKey,
      baseUrl: GEMINI_EMBEDDING_BASE_URL,
      batchSize: defaultEmbeddingBatchSize(GEMINI_EMBEDDING_BASE_URL),
      timeoutMs: 3000,
    }
  }
  if (openAiKey && !pinned) {
    return {
      provider: 'openai',
      model: OPENAI_LARGE_EMBEDDING_MODEL,
      dimensions: parseDim(rawDimensions, OPENAI_LARGE_EMBEDDING_DIMENSIONS),
      apiKey: openAiKey,
      baseUrl: OPENAI_EMBEDDING_BASE_URL,
      batchSize: defaultEmbeddingBatchSize(OPENAI_EMBEDDING_BASE_URL),
      timeoutMs: 3000,
    }
  }
  const baseUrl = env.SKILL_EMBEDDING_BASE_URL ?? DASHSCOPE_COMPAT_BASE
  return {
    provider: 'openai', // OpenAI-compatible wire format; real backend tracked via skillEmbeddingBackendId()
    model: env.SKILL_EMBEDDING_MODEL ?? 'text-embedding-v4',
    dimensions: parseDim(rawDimensions, 1024),
    apiKey: env.SKILL_EMBEDDING_API_KEY ?? env.DASHSCOPE_API_KEY ?? '',
    baseUrl,
    batchSize: defaultEmbeddingBatchSize(baseUrl),
    timeoutMs: 3000, // interactive path — fail fast to keyword fallback
  }
}

/**
 * Stable identity of the embedding backend, for cache namespacing.
 * Prevents DashScope vectors (providerId still "openai" on the wire) from
 * colliding with real-OpenAI vectors in a shared cache.
 */
export function skillEmbeddingBackendId(baseUrl?: string): string {
  const url = baseUrl ?? skillEmbeddingConfigFromEnv().baseUrl ?? DASHSCOPE_COMPAT_BASE
  try {
    return new URL(url).host
  } catch {
    return 'unknown'
  }
}

let _provider: EmbeddingProvider | null = null
let _providerSignature = ''

function skillProviderSignature(cfg: EmbeddingProviderConfig): string {
  return [
    cfg.provider ?? '',
    cfg.model ?? '',
    String(cfg.dimensions ?? ''),
    cfg.baseUrl ?? '',
    String(cfg.batchSize ?? ''),
    String(cfg.timeoutMs ?? ''),
    cfg.apiKey ?? '',
  ].join('\0')
}

export function getSkillEmbeddingProvider(config?: EmbeddingProviderConfig): EmbeddingProvider {
  const cfg = config ?? skillEmbeddingConfigFromEnv()
  const signature = skillProviderSignature(cfg)
  if (_provider && _providerSignature === signature) return _provider
  _provider = createEmbeddingProvider(cfg) // throws if apiKey missing
  _providerSignature = signature
  return _provider
}

export function isSkillEmbeddingAvailable(): boolean {
  try {
    return (skillEmbeddingConfigFromEnv().apiKey ?? '').length > 0
  } catch {
    return false
  }
}

/** Reset the dedicated provider singleton (for tests / config reload). */
export function resetSkillEmbeddingProvider(): void {
  _provider = null
  _providerSignature = ''
}

// ── Canonical representation + content hash ───────

function sortedTrimmed(xs: string[] | undefined): string[] {
  return [...(xs ?? [])]
    .map((s) => s.trim())
    .filter(Boolean)
    .sort()
}

/**
 * Deterministic canonical serialization of the fields that affect a skill's
 * vector. Used both as the cache-invalidation hash input and (rendered) as the
 * embedded text — keep the two aligned so a content change always re-embeds.
 */
export function skillCanonicalInput(m: SkillEmbedMeta): string {
  const useCases = sortedTrimmed(m.use_cases)
  const obj: Record<string, unknown> = {
    name: m.name.trim(),
    description: (m.description ?? '').trim(),
    tags: sortedTrimmed(m.tags),
    related: sortedTrimmed(m.related_skills),
  }
  // use_cases 条件性加键:非空时才写入 → 为空/不传时 JSON 与旧实现完全一致(哈希不变,
  // 存量向量缓存不失效)。加了内容才变更哈希(触发该技能重新 embed),符合缓存语义。
  if (useCases.length) obj.use_cases = useCases
  return JSON.stringify(obj)
}

/** sha256 of the canonical input — cache invalidation key (per content). */
export function skillContentHash(m: SkillEmbedMeta): string {
  return createHash('sha256').update(skillCanonicalInput(m)).digest('hex')
}

/**
 * Marketplace artifact identity: sha256 of the *normalized full SKILL.md*.
 *
 * Single authority for the normalization so the publisher (commercial master),
 * the stored artifact_hash, and the container-side hub sync all compute the
 * exact same digest — the hash is what pins "what the reviewer saw == what the
 * agent executes". Any drift between two copies of this logic would silently
 * break that guarantee, so both callers import this one function.
 */
function stripTrailingAsciiBlankPerLine(text: string): string {
  const parts = text.split(/([\n\r\u2028\u2029])/)
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i]!
    let end = seg.length
    while (end > 0) {
      const ch = seg.charCodeAt(end - 1)
      if (ch !== 0x20 && ch !== 0x09) break
      end--
    }
    if (end !== seg.length) parts[i] = seg.slice(0, end)
  }
  return parts.join('')
}

export function marketplaceArtifactHash(rawSkillMd: string): string {
  const norm = stripTrailingAsciiBlankPerLine(rawSkillMd.replace(/\r\n/g, '\n')).trimEnd()
  return createHash('sha256').update(norm).digest('hex')
}

/** Natural-language text actually sent to the embedding model. */
export function skillEmbedText(m: SkillEmbedMeta): string {
  const parts = [`${m.name} — ${(m.description ?? '').trim()}`]
  const useCases = sortedTrimmed(m.use_cases)
  const tags = sortedTrimmed(m.tags)
  const related = sortedTrimmed(m.related_skills)
  // use cases 排在 tags 前:它是用户对「拿它做什么」最直接的表达,检索相关度权重高于 tags。
  if (useCases.length) parts.push(`use cases: ${useCases.join('; ')}`)
  if (tags.length) parts.push(`tags: ${tags.join(', ')}`)
  if (related.length) parts.push(`related: ${related.join(', ')}`)
  return parts.join(' | ')
}

// ── Query cleaning ───────────────────────────────

/**
 * Strip synthetic-prompt noise that dilutes the user's real intent
 * (team-run coordinator headers, previous-context blocks, system-prompt
 * appendices). Measured to lift R@5 (0.71 -> 0.74) on real v3 sessions.
 */
export function cleanSkillQuery(raw: string): string {
  let q = raw ?? ''
  q = q.replace(/<openclaude_previous_context>[\s\S]*?<\/openclaude_previous_context>/g, ' ')
  q = q.replace(/<[^>]*context[^>]*>[\s\S]*?<\/[^>]+>/g, ' ')
  if (/^\s*#\s*Agent Team Run/.test(q)) {
    const blocks = q.split('\n\n')
    if (blocks.length > 1) q = blocks.slice(1).join('\n\n')
  }
  q = q.split(/\n-{3,}\n\s*【/)[0] // drop "\n---\n【…系统提示】" appendix
  q = q.replace(/\s+/g, ' ').trim()
  return q.slice(0, 1500)
}

// ── Ranking ──────────────────────────────────────

export function cosineSim(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0
  let na = 0
  let nb = 0
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0
}

/** Pure cosine ranking over already-resolved skill vectors. */
export function rankSkillsByVectors(
  queryVec: ArrayLike<number>,
  skills: Array<{ name: string; vec: ArrayLike<number> }>,
): RankedSkill[] {
  return skills
    .map((s) => ({ name: s.name, score: cosineSim(queryVec, s.vec) }))
    .sort((a, b) => b.score - a.score)
}

function normText(s: string): string {
  return (s ?? '').trim().toLowerCase()
}
function compactText(s: string): string {
  return normText(s).replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * exact-name guard — when the user literally typed a skill's name, that skill
 * must surface regardless of embedding score. Chosen over RRF fusion because it
 * is explainable and does not pollute the (dominant) no-name query case where
 * pure embedding measured best.
 */
export function applyExactNameGuard(
  query: string,
  ranked: RankedSkill[],
  limit: number,
): RankedSkill[] {
  const q = normText(query)
  const cq = compactText(query)
  const pinned = (name: string): boolean => {
    const n = normText(name)
    if (!n) return false
    if (n === q) return true
    if (cq && compactText(name) === cq) return true
    // user spelled out the skill name (hyphens or not) inside the request
    if (n.length >= 4 && (q.includes(n) || (cq.length >= 4 && cq.includes(compactText(name)))))
      return true
    return false
  }
  const head = ranked.filter((r) => pinned(r.name))
  const tail = ranked.filter((r) => !pinned(r.name))
  return [...head, ...tail].slice(0, limit)
}
