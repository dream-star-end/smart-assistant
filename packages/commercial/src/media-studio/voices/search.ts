import { createHash } from 'node:crypto'
import { createLimitRegistry, type LimitTier } from '@openclaude/kernel'
import { cosineSim, type EmbeddingProvider } from '@openclaude/storage'

import {
  prepareSearchEmbedding,
  type PrepareSearchEmbedding,
} from '../../openai/platformSkillEmbedding.js'
import type { StudioVoiceGender, StudioVoiceItem } from './catalog.js'

const _voiceSearchLimits = createLimitRegistry()
function registerVoiceSearchLimit(
  id: string,
  value: number,
  unit: string,
  tier: LimitTier,
  rationale: string,
): number {
  _voiceSearchLimits.register({
    id,
    value,
    unit,
    tier,
    rationale,
    onHit: 'backpressure',
    domain: 'commercial.media_studio',
    owner: 'commercial-studio',
  })
  return _voiceSearchLimits.resolve(id)
}

const EMBED_BATCH_SIZE = 64
const EMBED_CONCURRENCY = 2
const EMBED_TIMEOUT_MS = registerVoiceSearchLimit(
  'studio_voices.embed_timeout_ms',
  8_000,
  'ms',
  'L2_budget',
  'Bound upstream embedding latency per voice search batch before degrading to bilingual lexical scoring.',
)
const MAX_CACHED_VECTORS = registerVoiceSearchLimit(
  'studio_voices.max_cached_vectors',
  4_000,
  'vectors',
  'L0_physical',
  'Cap in-memory voice embedding cache entries across backend rotations and user-owned voices.',
)

/**
 * Bilingual concept & synonym clusters for high-precision offline lexical search
 * and hybrid score boosting alongside vector embeddings.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['女主播', '主播', '播音', '新闻', '资讯', '播报', '主持', '电台', 'news', 'anchor', 'radio', 'host', 'announcer'],
  ['纪录片', '纪录', '科普', '解说', '讲解', '教程', '教学', '百科', 'documentary', 'informative', 'educational', 'science', 'tutorial', 'professor', 'knowledgeable'],
  ['沉稳', '稳重', '低沉', '浑厚', '磁性', '权威', '坚定', '扎实', 'deep', 'steady', 'magnetic', 'authoritative', 'firm', 'smooth', 'calm'],
  ['御姐', '质感', '知性', '优雅', '成熟', '大气', '高端', '广告', 'mature', 'intellectual', 'elegant', 'luxury', 'refined', 'brand'],
  ['少女', '甜美', '可爱', '青春', '活泼', '灵动', '清脆', '俏皮', '种草', 'youthful', 'sweet', 'bright', 'lively', 'upbeat', 'crisp', 'girl', 'shaonv', 'tianmei'],
  ['温暖', '温柔', '亲切', '治愈', '温婉', '闺蜜', '柔和', '舒缓', '轻柔', '暖', 'warm', 'gentle', 'soft', 'friendly', 'soothing', 'breezy', 'comforting', 'bestie'],
  ['儿童', '小孩', '萌娃', '童声', '卡通', '动画', '绘本', 'child', 'kid', 'cartoon', 'animation', 'cute'],
  ['青年', '少年', '青涩', '阳光', '大学生', '清新', '邻家', 'youth', 'young', 'fresh', 'sunny', 'qingse'],
  ['精英', '干练', '商务', '职场', '科技', '高管', '专业', '理性', 'executive', 'professional', 'business', 'tech', 'jingying'],
  ['有声书', '故事', '旁白', '叙事', '剧情', '电影', '预告片', '抒情', '沧桑', '沙哑', 'audiobook', 'story', 'storytelling', 'narrative', 'cinematic', 'dramatic', 'trailer', 'lyrical', 'gravelly'],
  ['英文', '英语', '美式', '英式', '双语', '出海', '多语种', 'english', 'american', 'british', 'bilingual', 'multilingual', 'en-us', 'en-gb'],
  ['中文', '普通话', '国语', '汉语', 'mandarin', 'chinese', 'zh-cn'],
  ['粤语', '广东话', '港普', '方言', 'cantonese', 'zh-hk', 'dialect'],
  ['男声', '男性', '男生', '男', '大叔', '绅士', 'male', 'man', 'boy', 'gentleman'],
  ['女声', '女性', '女生', '女', '小姐姐', 'female', 'woman', 'girl', 'lady'],
  ['免费', '微软', 'edge', 'free'],
  ['自定义', '复刻', '克隆', '设计', '我的', 'owned', 'custom', 'clone', 'design'],
  ['播客', '对谈', '对话', '聊天', '口语', 'podcast', 'conversational', 'casual'],
  ['气声', '低语', '耳语', '深夜', '冥想', '助眠', 'breathy', 'whisper', 'intimate', 'meditation'],
]

const TERM_TO_SYNONYMS = new Map<string, readonly string[]>()
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const key = term.toLowerCase()
    const existing = TERM_TO_SYNONYMS.get(key)
    TERM_TO_SYNONYMS.set(key, existing ? [...new Set([...existing, ...group])] : group)
  }
}

const KNOWN_CJK_TERMS: readonly string[] = [...new Set(
  SYNONYM_GROUPS.flat().filter((t) => /[\u4e00-\u9fff]/.test(t)),
)].sort((a, b) => b.length - a.length)

export function voiceEmbedText(v: StudioVoiceItem): string {
  const parts = [
    `channel:${v.channel}`,
    `id:${v.id}`,
    `name:${v.name}`,
    v.source === 'owned' ? 'source:owned custom' : `source:${v.source}`,
    v.language ? `lang:${v.language}` : '',
    v.gender ? `gender:${v.gender}` : '',
    v.tags?.length ? `tags:${v.tags.join(' ')}` : '',
    v.description.join(' '),
  ]
  return parts.filter(Boolean).join(' | ')
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24)
}

function detectGenderIntent(query: string): StudioVoiceGender | null {
  const q = query.toLowerCase()
  const wantFemale =
    /(女声|女性|女生|女孩|女主播|女主持|少女|御姐|闺蜜|女神|女王|姐姐|小姐姐|女高音|女旁白)/.test(q) ||
    /\b(female|woman|girl|lady|actress)\b/.test(q) ||
    /(?:^|[\s,，、])女(?:$|[\s,，、])/.test(q)
  const wantMale =
    /(男声|男性|男生|男孩|男主播|男主持|少年|大叔|绅士|哥哥|男低音|男旁白|霸道总裁)/.test(q) ||
    /\b(male|man|boy|gentleman|actor)\b/.test(q) ||
    /(?:^|[\s,，、])男(?:$|[\s,，、])/.test(q)
  if (wantFemale && !wantMale) return 'female'
  if (wantMale && !wantFemale) return 'male'
  return null
}

function extractQueryTerms(rawQuery: string): {
  rawLower: string
  exactTerms: string[]
  expandedTerms: string[]
} {
  const rawLower = rawQuery.trim().toLowerCase()
  const exactSet = new Set<string>()

  // 1. ASCII / alphanumeric tokens (handles IDs, English words, zh-CN, etc.)
  for (const m of rawLower.matchAll(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g)) {
    const tok = m[0]
    if (tok.length >= 2) exactSet.add(tok)
    // Also split compound snake/kebab tokens so "news_anchor" yields "news", "anchor"
    if (tok.includes('_') || tok.includes('-')) {
      for (const sub of tok.split(/[-_]+/)) {
        if (sub.length >= 2) exactSet.add(sub)
      }
    }
  }

  // 2. Known Chinese domain terms matched anywhere in the query
  for (const term of KNOWN_CJK_TERMS) {
    if (rawLower.includes(term)) exactSet.add(term)
  }

  // 3. CJK runs: add whole run (<=6 chars) and overlapping bigrams for general coverage
  for (const m of rawLower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0]
    if (run.length === 1) {
      exactSet.add(run)
    } else {
      if (run.length <= 6) exactSet.add(run)
      for (let i = 0; i < run.length - 1; i++) {
        exactSet.add(run.slice(i, i + 2))
      }
    }
  }

  const expandedSet = new Set<string>()
  for (const term of exactSet) {
    const syns = TERM_TO_SYNONYMS.get(term)
    if (syns) {
      for (const s of syns) {
        const sl = s.toLowerCase()
        if (!exactSet.has(sl)) expandedSet.add(sl)
      }
    }
  }

  return {
    rawLower,
    exactTerms: [...exactSet],
    expandedTerms: [...expandedSet],
  }
}

export function computeLexicalScore(
  voice: StudioVoiceItem,
  query: string,
  parsed = extractQueryTerms(query),
  genderIntent = detectGenderIntent(query),
): number {
  const { rawLower, exactTerms, expandedTerms } = parsed
  if (!rawLower) return 0

  const idLower = voice.id.toLowerCase()
  const nameLower = voice.name.toLowerCase()
  const descLower = voice.description.join(' ').toLowerCase()
  const tagsLower = (voice.tags ?? []).join(' ').toLowerCase()
  const hay = `${idLower} ${nameLower} ${voice.channel} ${voice.language ?? ''} ${voice.gender ?? ''} ${tagsLower} ${descLower}`

  let score = 0

  // Direct ID / name match gets strong priority
  if (idLower === rawLower || nameLower === rawLower) {
    score += 1.0
  } else if (idLower.startsWith(rawLower) || nameLower.startsWith(rawLower)) {
    score += 0.72
  } else if (idLower.includes(rawLower) || nameLower.includes(rawLower)) {
    score += 0.55
  } else if (descLower.includes(rawLower)) {
    score += 0.35
  }

  // Exact extracted term hits
  if (exactTerms.length > 0) {
    let weightedHits = 0
    for (const term of exactTerms) {
      if (idLower.includes(term) || nameLower.includes(term)) {
        weightedHits += 1.25
      } else if (tagsLower.includes(term)) {
        weightedHits += 1.0
      } else if (hay.includes(term)) {
        weightedHits += 0.85
      }
    }
    score += Math.min(0.65, (weightedHits / exactTerms.length) * 0.65)
  }

  // Synonym expansion hits (weighted lower than direct hits so direct terms win)
  if (expandedTerms.length > 0) {
    let synHits = 0
    for (const syn of expandedTerms) {
      if (hay.includes(syn)) synHits += 1
    }
    if (synHits > 0) {
      score += Math.min(0.32, Math.sqrt(synHits) * 0.14)
    }
  }

  // Gender intent alignment
  if (genderIntent && score > 0) {
    if (voice.gender === genderIntent) {
      score += 0.12
    } else if (voice.gender && voice.gender !== 'neutral' && voice.gender !== genderIntent) {
      score *= 0.45
    }
  }

  return Math.min(1.5, score)
}

export interface VoiceSearchResult {
  voices: StudioVoiceItem[]
  total: number
  mode: 'semantic' | 'lexical'
}

export class StudioVoiceSearchEngine {
  private readonly vectorCache = new Map<string, Float32Array>()
  private readonly inflightEmbeds = new Map<string, Promise<Map<string, Float32Array>>>()

  constructor(
    private readonly prepareEmbedding: PrepareSearchEmbedding = prepareSearchEmbedding,
  ) {}

  private cacheKey(backendId: string, contentHash: string): string {
    return `${backendId}:${contentHash}`
  }

  private setVector(key: string, vec: Float32Array): void {
    if (this.vectorCache.size >= MAX_CACHED_VECTORS && !this.vectorCache.has(key)) {
      const oldest = this.vectorCache.keys().next().value
      if (oldest !== undefined) this.vectorCache.delete(oldest)
    }
    this.vectorCache.set(key, vec)
  }

  private async ensureCatalogVectors(
    provider: EmbeddingProvider,
    backendId: string,
    items: readonly { item: StudioVoiceItem; text: string; hash: string }[],
    signal?: AbortSignal,
  ): Promise<Map<string, Float32Array>> {
    const out = new Map<string, Float32Array>()
    const missing: Array<{ hash: string; text: string }> = []
    const seenMissing = new Set<string>()

    for (const entry of items) {
      const cached = this.vectorCache.get(this.cacheKey(backendId, entry.hash))
      if (cached) {
        out.set(entry.hash, cached)
      } else if (!seenMissing.has(entry.hash)) {
        seenMissing.add(entry.hash)
        missing.push({ hash: entry.hash, text: entry.text })
      }
    }

    if (missing.length === 0) return out

    const fingerprint = hashText(
      missing
        .map((m) => m.hash)
        .sort()
        .join(','),
    )
    const inflightKey = `${backendId}:${fingerprint}`
    let job = this.inflightEmbeds.get(inflightKey)
    if (!job) {
      job = (async () => {
        const computed = new Map<string, Float32Array>()
        const batches: Array<Array<{ hash: string; text: string }>> = []
        for (let i = 0; i < missing.length; i += EMBED_BATCH_SIZE) {
          batches.push(missing.slice(i, i + EMBED_BATCH_SIZE))
        }
        let cursor = 0
        const worker = async () => {
          while (cursor < batches.length) {
            const idx = cursor++
            const batch = batches[idx]!
            const timeoutSignal = AbortSignal.timeout(EMBED_TIMEOUT_MS)
            const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
            const vecs = await provider.embed(
              batch.map((b) => b.text),
              'document',
              combined,
            )
            if (vecs.length !== batch.length) {
              throw new Error(`embedding count mismatch: expected ${batch.length}, got ${vecs.length}`)
            }
            for (let i = 0; i < batch.length; i++) {
              const vec = vecs[i]
              if (!vec || vec.length === 0) throw new Error('empty document embedding')
              const b = batch[i]!
              this.setVector(this.cacheKey(backendId, b.hash), vec)
              computed.set(b.hash, vec)
            }
          }
        }
        await Promise.all(
          Array.from({ length: Math.min(EMBED_CONCURRENCY, batches.length) }, () => worker()),
        )
        return computed
      })().finally(() => {
        this.inflightEmbeds.delete(inflightKey)
      })
      this.inflightEmbeds.set(inflightKey, job)
    }

    const computed = await job
    for (const [h, vec] of computed) out.set(h, vec)
    return out
  }

  /**
   * Best-effort non-throwing catalog embedding warmup so the first semantic search
   * hits a warm vector cache instead of timing out and degrading to lexical mode.
   */
  async prewarm(
    candidates: readonly StudioVoiceItem[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (candidates.length === 0) return false
    try {
      const factory = await this.prepareEmbedding()
      if (!factory) return false
      const { provider, backendId } = factory()
      const preparedItems = candidates.map((item) => {
        const text = voiceEmbedText(item)
        return { item, text, hash: hashText(text) }
      })
      await this.ensureCatalogVectors(provider, backendId, preparedItems, signal)
      return true
    } catch {
      return false
    }
  }

  async search(
    candidates: readonly StudioVoiceItem[],
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<VoiceSearchResult> {
    const trimmed = query.trim()
    if (!trimmed || candidates.length === 0) {
      return { voices: [], total: 0, mode: 'lexical' }
    }

    const parsed = extractQueryTerms(trimmed)
    const genderIntent = detectGenderIntent(trimmed)
    const lexicalScores = new Map<string, number>()
    for (const item of candidates) {
      lexicalScores.set(`${item.channel}:${item.id}`, computeLexicalScore(item, trimmed, parsed, genderIntent))
    }

    // Try semantic embedding first; smoothly degrade to lexical on unconfigured/failure.
    try {
      const factory = await this.prepareEmbedding()
      if (factory) {
        const { provider, backendId } = factory()
        const preparedItems = candidates.map((item) => {
          const text = voiceEmbedText(item)
          return { item, text, hash: hashText(text) }
        })
        const querySignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(EMBED_TIMEOUT_MS)])
          : AbortSignal.timeout(EMBED_TIMEOUT_MS)
        const [queryVecs, docVecs] = await Promise.all([
          provider.embed([trimmed], 'query', querySignal),
          this.ensureCatalogVectors(provider, backendId, preparedItems, signal),
        ])
        const qv = queryVecs[0]
        if (!qv || qv.length === 0) throw new Error('empty query embedding')

        const ranked = preparedItems
          .map(({ item, hash }) => {
            const dv = docVecs.get(hash)
            const rawCos = dv ? cosineSim(qv, dv) : 0
            const semScore = Math.max(0, Math.min(1, rawCos))
            const lexRaw = lexicalScores.get(`${item.channel}:${item.id}`) ?? 0
            const lexNorm = Math.min(1, lexRaw)

            // Exact ID/name match guarantees top placement even across embedding noise.
            const exactBoost =
              item.id.toLowerCase() === parsed.rawLower || item.name.toLowerCase() === parsed.rawLower
                ? 0.35
                : 0

            let combined = 0.68 * semScore + 0.32 * lexNorm + exactBoost
            if (genderIntent) {
              if (item.gender === genderIntent) combined += 0.06
              else if (item.gender && item.gender !== 'neutral' && item.gender !== genderIntent) {
                combined *= 0.72
              }
            }
            const score = Math.round(Math.min(1, combined) * 10000) / 10000
            return { item: { ...item, score }, score }
          })
          .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id))

        return {
          voices: ranked.slice(0, limit).map((r) => r.item),
          total: ranked.length,
          mode: 'semantic',
        }
      }
    } catch {
      // Fail-soft: fall back to rich bilingual lexical + synonym search below.
    }

    const lexicalRanked = candidates
      .map((item) => {
        const raw = lexicalScores.get(`${item.channel}:${item.id}`) ?? 0
        const score = Math.round(Math.min(1, raw) * 10000) / 10000
        return { item: { ...item, score }, raw }
      })
      .filter((r) => r.raw > 0)
      .sort((a, b) => b.raw - a.raw || a.item.id.localeCompare(b.item.id))

    return {
      voices: lexicalRanked.slice(0, limit).map((r) => r.item),
      total: lexicalRanked.length,
      mode: 'lexical',
    }
  }
}
