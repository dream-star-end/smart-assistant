/**
 * markdownHybridIndex — Local zero-API-cost `qmd-lite` Markdown hybrid retrieval index.
 *
 * Persistent per-memoryRoot SQLite index (`markdown-memory-index.db`, WAL mode) combining:
 *   - Markdown heading-aware (`#` / `##` / `###`) + natural-boundary full-file chunking
 *     (eliminating the 500-char prefix blind spot on long notes)
 *   - File-level SHA-256 + mtime incremental sync (unchanged files do 0 work; deleted files auto-clean)
 *   - FTS5 BM25 with CJK word + bigram pre-tokenization (reusing Intl.Segmenter('zh'))
 *   - Optional `sqlite-vec` (`FLOAT[384]`, cosine metric) backed by local read-only ONNX
 *     `multilingual-e5-small` (q8 via `@huggingface/transformers`, strictly offline:
 *     `allowRemoteModels = false`, `local_files_only = true`) or an injected embedder
 *   - Reciprocal Rank Fusion (RRF) combining BM25 and cosine KNN with graceful FTS5-only
 *     degradation when no local ONNX model directory is present.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { createLimitRegistry } from '@openclaude/kernel'
import { QMD_EMBED_LOCAL_PATH } from '@openclaude/protocol'
import { paths, reciprocalRankFusion, tokenizeCoreMemory } from '@openclaude/storage'
import {
  gatewayAuthHeaders,
  gatewayBaseUrl,
  postJsonToGateway,
  readGatewayToken,
} from './gatewayClient.js'
import { isQmdWarmEmbedDisabled } from './memoryRuntimeSettings.js'
import {
  CORE_MEMORY_MODEL_DIR_ENV,
  type LocalQmdModelProbe,
  QMD_MODEL_DIR_ENV,
  type QmdSemanticBackend,
  hasLocalOnnxModelFiles,
  inspectLocalOnnxModelDir,
  resolveLocalQmdModelDir,
  resolveLocalQmdModelProbe,
} from './qmdModelProbe.js'

export {
  CORE_MEMORY_MODEL_DIR_ENV,
  QMD_EMBED_LOCAL_PATH,
  QMD_MODEL_DIR_ENV,
  hasLocalOnnxModelFiles,
  inspectLocalOnnxModelDir,
  resolveLocalQmdModelDir,
  resolveLocalQmdModelProbe,
  type LocalQmdModelProbe,
  type QmdSemanticBackend,
}
export const DEFAULT_QMD_EMBEDDING_DIMENSIONS = 384
export const DEFAULT_MARKDOWN_INDEX_FILENAME = 'markdown-memory-index.db'
export { QMD_WARM_EMBED_ENV } from './memoryRuntimeSettings.js'

const _qmdLim = createLimitRegistry()
_qmdLim.register({
  id: 'mcp_memory.markdown_hybrid_index.chunk_char_budget',
  domain: 'mcp_memory.markdown_hybrid_index',
  tier: 'L2_budget',
  unit: 'chars',
  rationale: 'Target chunk length keeps multilingual-e5-small inputs well within 512 tokens while preserving full-file coverage',
  onHit: 'paginate',
  owner: 'mcp-memory',
  value: 420,
})
_qmdLim.register({
  id: 'mcp_memory.markdown_hybrid_index.chunk_overlap_chars',
  domain: 'mcp_memory.markdown_hybrid_index',
  tier: 'L2_budget',
  unit: 'chars',
  rationale: 'Overlap between consecutive subchunks of long sections preserves cross-boundary context',
  onHit: 'paginate',
  owner: 'mcp-memory',
  value: 64,
})
_qmdLim.register({
  id: 'mcp_memory.markdown_hybrid_index.embed_batch_size',
  domain: 'mcp_memory.markdown_hybrid_index',
  tier: 'L2_budget',
  unit: 'chunks',
  rationale: 'Bound per-batch ONNX inference memory usage in container cgroup',
  onHit: 'backpressure',
  owner: 'mcp-memory',
  value: 24,
})
_qmdLim.register({
  id: 'mcp_memory.markdown_hybrid_index.sqlite_busy_timeout_ms',
  domain: 'mcp_memory.markdown_hybrid_index',
  tier: 'L2_budget',
  unit: 'ms',
  rationale: 'SQLite WAL busy timeout for concurrent one-shot oc-memory CLI invocations',
  onHit: 'fail_loud',
  owner: 'mcp-memory',
  value: 5_000,
})
_qmdLim.register({
  id: 'mcp_memory.markdown_hybrid_index.search_overfetch_floor',
  domain: 'mcp_memory.markdown_hybrid_index',
  tier: 'L2_budget',
  unit: 'rows',
  rationale: 'Minimum candidate pool fetched per retrieval leg before RRF fusion and file aggregation',
  onHit: 'paginate',
  owner: 'mcp-memory',
  value: 32,
})
_qmdLim.register({
  id: 'mcp_memory.markdown_hybrid_index.gateway_warm_embed_timeout_ms',
  domain: 'mcp_memory.markdown_hybrid_index',
  tier: 'L2_budget',
  unit: 'ms',
  rationale: 'Timeout for loopback warm ONNX embedding RPC to container gateway (covers first cold load under cgroup CPU contention)',
  onHit: 'fail_loud',
  owner: 'mcp-memory',
  value: 25_000,
})
_qmdLim.register({
  id: 'mcp_memory.markdown_hybrid_index.gateway_warm_embed_cooldown_ms',
  domain: 'mcp_memory.markdown_hybrid_index',
  tier: 'L2_budget',
  unit: 'ms',
  rationale: 'Cooldown before retrying gateway warm embedder after a transport/HTTP failure',
  onHit: 'backpressure',
  owner: 'mcp-memory',
  value: 30_000,
})

const CHUNK_CHAR_BUDGET = _qmdLim.resolve('mcp_memory.markdown_hybrid_index.chunk_char_budget')
const CHUNK_OVERLAP_CHARS = _qmdLim.resolve('mcp_memory.markdown_hybrid_index.chunk_overlap_chars')
const EMBED_BATCH_SIZE = _qmdLim.resolve('mcp_memory.markdown_hybrid_index.embed_batch_size')
const SQLITE_BUSY_TIMEOUT_MS = _qmdLim.resolve('mcp_memory.markdown_hybrid_index.sqlite_busy_timeout_ms')
const SEARCH_OVERFETCH_FLOOR = _qmdLim.resolve('mcp_memory.markdown_hybrid_index.search_overfetch_floor')
const GATEWAY_WARM_EMBED_TIMEOUT_MS = _qmdLim.resolve(
  'mcp_memory.markdown_hybrid_index.gateway_warm_embed_timeout_ms',
)
const GATEWAY_WARM_EMBED_COOLDOWN_MS = _qmdLim.resolve(
  'mcp_memory.markdown_hybrid_index.gateway_warm_embed_cooldown_ms',
)
const DEFAULT_RRF_K = 60
const DEFAULT_EXCERPT_CHARS = 560

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const WORD_TOKEN_RE = /[\p{L}\p{N}_]+/gu
const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const FENCE_RE = /^(\s*)(`{3,}|~{3,})/

export interface MarkdownSourceDocument {
  path: string
  label: string
  content: string
  size?: number
  mtimeMs?: number
  contentSha256?: string
}

export interface MarkdownChunk {
  chunkId: string
  path: string
  chunkIndex: number
  headingPath: string
  startOffset: number
  endOffset: number
  text: string
  chunkSha256: string
}

export interface MarkdownHybridEmbedder {
  readonly modelId: string
  readonly dimensions: number
  embed(texts: string[], kind: 'query' | 'document'): Promise<Float32Array[]>
}

export interface MarkdownHybridIndexOptions {
  /** Override SQLite index path (defaults to `<memoryRoot>/markdown-memory-index.db`). */
  dbPath?: string
  /** Override root directory for the default index DB filename (defaults to `paths.home`). */
  memoryRoot?: string
  /**
   * Override local ONNX model directory. Pass `null` to explicitly disable local ONNX loading.
   * When omitted, checks `OPENCLAUDE_QMD_MODEL_DIR`, `OPENCLAUDE_CORE_MEMORY_MODEL_DIR`,
   * and the standard local read-only `.models/core-memory/multilingual-e5-small` paths.
   */
  modelDir?: string | null
  /** Explicitly disable local ONNX model discovery (FTS5-only unless `embedder` is injected). */
  disableLocalModel?: boolean
  /** Injectable embedder (e.g. deterministic 384d mock embedder in tests). */
  embedder?: MarkdownHybridEmbedder | null
  /** Process environment override for model path lookup. */
  env?: NodeJS.ProcessEnv
}

export interface MarkdownSyncStats {
  indexedFiles: number
  skippedFiles: number
  deletedFiles: number
  embeddedChunks: number
  vectorEnabled: boolean
  modelId: string | null
  semanticBackend: QmdSemanticBackend
  resolvedModelDir: string | null
  fallbackReason: string | null
}

export interface MarkdownSearchHit {
  chunkId: string
  path: string
  label: string
  size: number
  headingPath: string
  startOffset: number
  endOffset: number
  excerpt: string
  score: number
  bm25Rank: number | null
  bm25Score: number | null
  vecRank: number | null
  vecScore: number | null
}

export interface MarkdownSearchResult {
  hits: MarkdownSearchHit[]
  mode: 'hybrid' | 'bm25' | 'vector'
  bm25Count: number
  vecCount: number
  vectorEnabled: boolean
  modelId: string | null
  semanticBackend: QmdSemanticBackend
  resolvedModelDir: string | null
  fallbackReason: string | null
}

export interface MarkdownSearchOptions {
  limit?: number
  groupByFile?: boolean
  enableVectors?: boolean
  rrfK?: number
  /** Minimum cosine similarity for vector KNN candidates (default 0.05). */
  minVecScore?: number
}

// ── Shared CJK / FTS5 helpers ──────────────────────────────────────────────

let _zhSegmenter: Intl.Segmenter | null | undefined

function getZhSegmenter(): Intl.Segmenter | null {
  if (_zhSegmenter !== undefined) return _zhSegmenter
  try {
    _zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })
  } catch {
    _zhSegmenter = null
  }
  return _zhSegmenter
}

function hasCjk(text: string): boolean {
  return CJK_CHAR_RE.test(text)
}

function splitCjkRun(run: string): string[] {
  const segmenter = getZhSegmenter()
  if (!segmenter) return Array.from(run)
  const words = tokenizeCoreMemory(run, segmenter)
  return words.length > 0 ? words : Array.from(run)
}

function cjkBigrams(run: string): string[] {
  const chars = Array.from(run)
  const out: string[] = []
  for (let i = 0; i + 1 < chars.length; i++) {
    out.push(`${chars[i]}${chars[i + 1]}`)
  }
  return out
}

/**
 * Expand CJK runs into `original + Intl.Segmenter words + character bigrams`
 * so SQLite FTS5 `unicode61` indexes Chinese compounds and substrings cleanly
 * while keeping Latin/digit identifiers intact.
 */
export function tokenizeMarkdownCjkForFts(text: string): string {
  if (!text) return ''
  const normalized = text.normalize('NFKC')
  return normalized.replace(CJK_RUN_RE, (run) => {
    const extra: string[] = []
    const seen = new Set<string>([run])
    for (const word of splitCjkRun(run)) {
      if (word && !seen.has(word)) {
        seen.add(word)
        extra.push(word)
      }
    }
    for (const gram of cjkBigrams(run)) {
      if (gram && !seen.has(gram)) {
        seen.add(gram)
        extra.push(gram)
      }
    }
    return extra.length > 0 ? `${run} ${extra.join(' ')}` : run
  })
}

function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`
}

function expandQueryTokens(query: string): { latin: string[]; cjk: string[] } {
  const normalized = query.normalize('NFKC')
  const trimmed = normalized.trim()
  const raw = normalized.match(WORD_TOKEN_RE) ?? []
  const latin: string[] = []
  const cjk: string[] = []
  const seen = new Set<string>()
  for (const token of raw) {
    if (!hasCjk(token)) {
      const lower = token.toLocaleLowerCase()
      if (!seen.has(lower)) {
        seen.add(lower)
        latin.push(lower)
      }
      continue
    }
    const words = splitCjkRun(token).filter((w) => w.length >= 2)
    const pieces = words.length > 0 ? words : token.length >= 2 || token === trimmed ? [token] : []
    for (const piece of pieces) {
      if (!seen.has(piece)) {
        seen.add(piece)
        cjk.push(piece)
      }
    }
  }
  return { latin, cjk }
}

/**
 * Build a safe FTS5 MATCH expression. Never produces raw FTS5 syntax errors.
 * `default` mirrors `storage/src/ftsQuery.ts` (AND for short CJK phrases, OR for
 * conversational multi-term CJK queries); `relaxed` OR-joins all tokens for fallback recall.
 */
export function buildMarkdownFtsQuery(query: string, mode: 'default' | 'relaxed' = 'default'): string {
  const { latin, cjk } = expandQueryTokens(query)
  const all = [...latin, ...cjk]
  if (all.length === 0) return ''
  if (mode === 'relaxed') {
    return all.map(quoteFtsToken).join(' OR ')
  }
  if (cjk.length <= 2) {
    return all.map(quoteFtsToken).join(' ')
  }
  const orGroup = `(${cjk.map(quoteFtsToken).join(' OR ')})`
  return latin.length > 0 ? `${latin.map(quoteFtsToken).join(' AND ')} AND ${orGroup}` : orGroup
}

// ── SHA-256 & Markdown heading-aware chunking ──────────────────────────────

export function computeContentSha256(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function makeChunkId(scope: string, path: string, chunkIndex: number): string {
  const pathDigest = createHash('sha256').update(path).digest('hex').slice(0, 16)
  return `${scope}:${pathDigest}#${chunkIndex}`
}

function findNaturalSplitEnd(text: string, start: number, targetChars: number): number {
  const hardEnd = Math.min(text.length, start + targetChars)
  if (hardEnd === text.length) return hardEnd
  const minEnd = start + Math.floor(targetChars * 0.55)
  const window = text.slice(minEnd, hardEnd)
  let best = -1
  for (const sep of ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ']) {
    const idx = window.lastIndexOf(sep)
    if (idx >= 0) best = Math.max(best, idx + sep.length)
  }
  let end = best > 0 ? minEnd + best : hardEnd
  if (end > start && /[\uD800-\uDBFF]/u.test(text[end - 1] ?? '')) {
    end--
  }
  return end > start ? end : hardEnd
}

interface RawSection {
  headingPath: string
  startOffset: number
  endOffset: number
}

function detectFrontmatterEnd(content: string): number {
  if (!content.startsWith('---')) return 0
  const m = content.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
  return m ? m[0].length : 0
}

function splitMarkdownSections(content: string): RawSection[] {
  const fmEnd = detectFrontmatterEnd(content)
  const sections: RawSection[] = []
  const headingStack: Array<{ level: number; title: string }> = []

  let currentHeadingPath = ''
  let currentStart = 0
  let offset = 0
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  const lines = content.split(/(?<=\n)/)
  for (const line of lines) {
    const lineStart = offset
    offset += line.length
    const stripped = line.replace(/\r?\n$/, '')

    if (lineStart < fmEnd) continue

    const fenceMatch = stripped.match(FENCE_RE)
    if (fenceMatch) {
      const marker = fenceMatch[2] ?? ''
      if (!inFence) {
        inFence = true
        fenceChar = marker[0] ?? '`'
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false
      }
      continue
    }
    if (inFence) continue

    const headingMatch = stripped.match(ATX_HEADING_RE)
    if (!headingMatch) continue

    const level = headingMatch[1]!.length
    const title = headingMatch[2]!.trim()

    if (lineStart > currentStart && content.slice(currentStart, lineStart).trim().length > 0) {
      sections.push({
        headingPath: currentHeadingPath,
        startOffset: currentStart,
        endOffset: lineStart,
      })
    }

    while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
      headingStack.pop()
    }
    headingStack.push({ level, title })
    currentHeadingPath = headingStack.map((h) => h.title).join(' > ')
    currentStart = lineStart
  }

  if (currentStart < content.length && content.slice(currentStart).trim().length > 0) {
    sections.push({
      headingPath: currentHeadingPath,
      startOffset: currentStart,
      endOffset: content.length,
    })
  }

  return sections
}

/**
 * Split a Markdown document into heading-aware chunks covering the entire file
 * with exact character offsets (`startOffset`, `endOffset`) and hierarchical
 * `headingPath` (`# > ## > ###`). Long sections are split at natural paragraph/
 * sentence boundaries with overlap.
 */
export function chunkMarkdownDocument(input: {
  path: string
  content: string
  scope?: string
  targetChars?: number
  overlapChars?: number
}): MarkdownChunk[] {
  const { path, content } = input
  if (!content.trim()) return []
  const scope = input.scope ?? 'default'
  const targetChars = Math.max(120, input.targetChars ?? CHUNK_CHAR_BUDGET)
  const overlapChars = Math.max(0, Math.min(Math.floor(targetChars / 3), input.overlapChars ?? CHUNK_OVERLAP_CHARS))

  const sections = splitMarkdownSections(content)
  const chunks: MarkdownChunk[] = []

  for (const section of sections) {
    const raw = content.slice(section.startOffset, section.endOffset)
    if (!raw.trim()) continue

    let cursor = 0
    while (cursor < raw.length) {
      while (cursor < raw.length && /\s/.test(raw[cursor] ?? '')) cursor++
      if (cursor >= raw.length) break

      const sliceEnd = findNaturalSplitEnd(raw, cursor, targetChars)
      const piece = raw.slice(cursor, sliceEnd)
      const trimmed = piece.trim()
      if (trimmed) {
        const leadingWs = piece.length - piece.trimStart().length
        const trailingWs = piece.length - piece.trimEnd().length
        const startOffset = section.startOffset + cursor + leadingWs
        const endOffset = section.startOffset + sliceEnd - trailingWs
        const chunkIndex = chunks.length
        chunks.push({
          chunkId: makeChunkId(scope, path, chunkIndex),
          path,
          chunkIndex,
          headingPath: section.headingPath,
          startOffset,
          endOffset,
          text: trimmed,
          chunkSha256: computeContentSha256(`${section.headingPath}\n${trimmed}`),
        })
      }
      if (sliceEnd >= raw.length) break
      const nextCursor = Math.max(cursor + 1, sliceEnd - overlapChars)
      cursor = nextCursor
    }
  }

  return chunks
}

// ── Local read-only ONNX multilingual-e5-small loader (strictly offline) ───

interface FeatureExtractionTensor {
  tolist(): number[][]
}

type FeatureExtractionPipeline = (
  texts: string[],
  options: { pooling: 'mean'; normalize: true; truncation: true },
) => Promise<FeatureExtractionTensor>

function normalizeUnitVector(raw: ArrayLike<number>, expectedDims: number): Float32Array | null {
  if (raw.length !== expectedDims) return null
  const out = new Float32Array(expectedDims)
  let sumSq = 0
  for (let i = 0; i < expectedDims; i++) {
    const v = raw[i]
    if (!Number.isFinite(v)) return null
    out[i] = v
    sumSq += v * v
  }
  if (!(sumSq > 0)) return null
  const inv = 1 / Math.sqrt(sumSq)
  for (let i = 0; i < expectedDims; i++) out[i] *= inv
  return out
}

const localOnnxCache = new Map<string, Promise<MarkdownHybridEmbedder | null>>()
const warmGatewayEmbedderCache = new Map<string, MarkdownHybridEmbedder>()

async function createLocalOnnxEmbedder(modelDir: string): Promise<MarkdownHybridEmbedder | null> {
  try {
    const transformers = await import('@huggingface/transformers')
    // Hard offline guard: NEVER allow runtime model downloads from HuggingFace Hub.
    transformers.env.allowLocalModels = true
    transformers.env.allowRemoteModels = false
    transformers.env.useBrowserCache = false

    const pipe = (await transformers.pipeline('feature-extraction', modelDir, {
      dtype: 'q8',
      local_files_only: true,
    })) as unknown as FeatureExtractionPipeline

    const modelId = `local-onnx:multilingual-e5-small-q8:${modelDir}`
    return {
      modelId,
      dimensions: DEFAULT_QMD_EMBEDDING_DIMENSIONS,
      async embed(texts: string[], kind: 'query' | 'document'): Promise<Float32Array[]> {
        if (texts.length === 0) return []
        const prefix = kind === 'query' ? 'query: ' : 'passage: '
        const vectors: Float32Array[] = []
        for (let at = 0; at < texts.length; at += EMBED_BATCH_SIZE) {
          const batch = texts.slice(at, at + EMBED_BATCH_SIZE).map((t) => `${prefix}${t}`)
          const tensor = await pipe(batch, {
            pooling: 'mean',
            normalize: true,
            truncation: true,
          })
          const rows = tensor.tolist()
          if (rows.length !== batch.length) {
            throw new Error(`local ONNX embed count mismatch: expected ${batch.length}, got ${rows.length}`)
          }
          for (const row of rows) {
            const norm = normalizeUnitVector(row, DEFAULT_QMD_EMBEDDING_DIMENSIONS)
            if (!norm) throw new Error('local ONNX embed produced invalid or mismatched vector')
            vectors.push(norm)
          }
        }
        return vectors
      },
    }
  } catch {
    /* best-effort: return null when local ONNX runtime or weights fail to initialize */
    return null
  }
}

function getInProcessLocalOnnxEmbedder(modelDir: string): Promise<MarkdownHybridEmbedder | null> {
  let pending = localOnnxCache.get(modelDir)
  if (!pending) {
    pending = createLocalOnnxEmbedder(modelDir)
    localOnnxCache.set(modelDir, pending)
  }
  return pending
}

/**
 * Gateway-first warm ONNX embedder client (`POST /internal/v3/qmd-embed-local`).
 * Reuses the container gateway's single warm ONNX pipeline across one-shot CLI calls
 * and transparently falls back to in-process ONNX if the gateway is unreachable.
 */
export function createGatewayWarmOnnxEmbedder(
  modelDir: string,
  env?: NodeJS.ProcessEnv,
  fallbackLoader: (dir: string) => Promise<MarkdownHybridEmbedder | null> = getInProcessLocalOnnxEmbedder,
): MarkdownHybridEmbedder {
  const modelId = `local-onnx:multilingual-e5-small-q8:${modelDir}`
  const endpointUrl = `${gatewayBaseUrl(env)}${QMD_EMBED_LOCAL_PATH}`
  const headers = gatewayAuthHeaders(env)
  let warmBackoffUntil = 0

  return {
    modelId,
    dimensions: DEFAULT_QMD_EMBEDDING_DIMENSIONS,
    async embed(texts: string[], kind: 'query' | 'document'): Promise<Float32Array[]> {
      if (texts.length === 0) return []
      if (Date.now() >= warmBackoffUntil) {
        try {
          const vectors: Float32Array[] = []
          for (let at = 0; at < texts.length; at += EMBED_BATCH_SIZE) {
            const batch = texts.slice(at, at + EMBED_BATCH_SIZE)
            const res = await postJsonToGateway(endpointUrl, {
              headers,
              body: JSON.stringify({ modelDir, kind, texts: batch }),
              timeoutMs: GATEWAY_WARM_EMBED_TIMEOUT_MS,
            })
            if (res.statusCode !== 200) {
              throw new Error(`gateway warm embed returned HTTP ${res.statusCode}`)
            }
            const parsed = JSON.parse(res.body) as { vectors?: unknown }
            if (!Array.isArray(parsed.vectors) || parsed.vectors.length !== batch.length) {
              throw new Error('gateway warm embed returned malformed vector payload')
            }
            for (const row of parsed.vectors) {
              if (!Array.isArray(row)) {
                throw new Error('gateway warm embed vector row is not an array')
              }
              const norm = normalizeUnitVector(row, DEFAULT_QMD_EMBEDDING_DIMENSIONS)
              if (!norm) {
                throw new Error('gateway warm embed produced invalid or mismatched vector')
              }
              vectors.push(norm)
            }
          }
          return vectors
        } catch {
          /* best-effort: gateway unreachable or disabled; back off and fall back to in-process ONNX */
          warmBackoffUntil = Date.now() + GATEWAY_WARM_EMBED_COOLDOWN_MS
        }
      }

      const fallback = await fallbackLoader(modelDir)
      if (!fallback) {
        throw new Error('local ONNX embedder unavailable after gateway warm fallback')
      }
      return fallback.embed(texts, kind)
    },
  }
}

export async function loadLocalOnnxEmbedder(
  options?: { modelDir?: string | null; disableLocalModel?: boolean },
  env?: NodeJS.ProcessEnv,
): Promise<MarkdownHybridEmbedder | null> {
  const modelDir = resolveLocalQmdModelDir(options, env)
  if (!modelDir) return null

  const warmDisabled = isQmdWarmEmbedDisabled(env)
  const token = warmDisabled ? '' : readGatewayToken(env)
  if (token) {
    const cacheKey = `${modelDir}\0${gatewayBaseUrl(env)}\0${token}`
    let cached = warmGatewayEmbedderCache.get(cacheKey)
    if (!cached) {
      cached = createGatewayWarmOnnxEmbedder(modelDir, env)
      warmGatewayEmbedderCache.set(cacheKey, cached)
    }
    return cached
  }

  return getInProcessLocalOnnxEmbedder(modelDir)
}

// ── Excerpt & semantic gate helpers ────────────────────────────────────────

export function formatHeadingExcerpt(
  headingPath: string,
  text: string,
  query?: string,
  maxChars = DEFAULT_EXCERPT_CHARS,
): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  let snippet = compact
  if (compact.length > maxChars) {
    let anchor = -1
    if (query) {
      const lower = compact.normalize('NFKC').toLocaleLowerCase()
      const q = query.normalize('NFKC').trim().toLocaleLowerCase()
      if (q.length >= 2) anchor = lower.indexOf(q)
      if (anchor < 0) {
        const { latin, cjk } = expandQueryTokens(query)
        for (const token of [...latin, ...cjk]) {
          const idx = lower.indexOf(token)
          if (idx >= 0 && (anchor < 0 || idx < anchor)) anchor = idx
        }
      }
    }
    const start = anchor > 0 ? Math.max(0, anchor - Math.floor(maxChars * 0.3)) : 0
    const end = Math.min(compact.length, start + maxChars)
    snippet = `${start > 0 ? '…' : ''}${compact.slice(start, end).trim()}${end < compact.length ? '…' : ''}`
  }
  if (headingPath && !snippet.startsWith(`[${headingPath}]`)) {
    return `[${headingPath}] ${snippet}`
  }
  return snippet
}

/**
 * Calibrated file-level semantic admission gate for vector-only hits.
 * Matches `multilingual-e5-small` q8 cosine calibration when using local ONNX,
 * and standard cosine outlier gating for general/injected 384d embedders.
 */
export function selectHybridSemanticFiles(
  query: string,
  hits: MarkdownSearchHit[],
  modelId: string | null,
): MarkdownSearchHit[] {
  const vecHits = hits
    .filter((h) => h.vecScore !== null && Number.isFinite(h.vecScore))
    .sort((a, b) => (b.vecScore ?? -1) - (a.vecScore ?? -1) || a.path.localeCompare(b.path))
  const top = vecHits[0]
  if (!top || top.vecScore === null) return []

  const cjk = hasCjk(query)
  const isE5Onnx = Boolean(modelId?.startsWith('local-onnx:multilingual-e5'))
  const second = vecHits[1]

  if (isE5Onnx) {
    if (cjk) {
      if (!second) return top.vecScore >= 0.87 ? [top] : []
      if (top.vecScore >= 0.89) {
        return vecHits.filter((h) => (h.vecScore ?? 0) >= 0.89)
      }
      const margin = top.vecScore - (second.vecScore ?? 0)
      return top.vecScore >= 0.865 && margin >= 0.015 ? [top] : []
    }
    // Cross-lingual / Latin queries against multilingual-e5-small q8:
    // Empirical unrelated noise ceiling <= 0.792; clustered true positives land in 0.815–0.85+.
    if (!second) return top.vecScore >= 0.815 ? [top] : []
    if (top.vecScore >= 0.815) {
      const clusterFloor = Math.max(0.815, top.vecScore - 0.02)
      return vecHits.filter((h) => (h.vecScore ?? 0) >= clusterFloor).slice(0, 5)
    }
    const margin = top.vecScore - (second.vecScore ?? 0)
    return top.vecScore >= 0.80 && margin >= 0.015 ? [top] : []
  }

  // General / injected 384d embedders
  const floor = cjk ? 0.34 : 0.30
  if (top.vecScore < floor) return []
  if (!second) return [top]
  const margin = top.vecScore - (second.vecScore ?? 0)
  if (top.vecScore >= 0.85) {
    return vecHits.filter((h) => (h.vecScore ?? 0) >= 0.85)
  }
  const restMean =
    vecHits.slice(1).reduce((sum, h) => sum + (h.vecScore ?? 0), 0) / (vecHits.length - 1)
  const outlier = top.vecScore - restMean
  if (margin >= 0.025 || (outlier >= 0.04 && margin >= 0.02)) return [top]
  return []
}

// ── Persistent SQLite Hybrid Index Class ───────────────────────────────────

interface StoredFileRow {
  path: string
  label: string
  mtime_ms: number
  size: number
  content_sha256: string
}

interface StoredChunkRow {
  chunk_id: string
  path: string
  label: string
  size: number
  heading_path: string
  start_offset: number
  end_offset: number
  text: string
}

export class MarkdownHybridIndex {
  private readonly dbPath: string
  private readonly db: Database.Database
  private readonly options: MarkdownHybridIndexOptions
  private vecExtensionLoaded = false
  private vecTableDims = 0
  private closed = false

  constructor(options: MarkdownHybridIndexOptions = {}) {
    this.options = options
    const root = options.memoryRoot ?? paths.home
    this.dbPath = options.dbPath ?? join(root, DEFAULT_MARKDOWN_INDEX_FILENAME)
    mkdirSync(dirname(this.dbPath), { recursive: true })
    this.db = new Database(this.dbPath, { timeout: SQLITE_BUSY_TIMEOUT_MS })
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
    this.db.pragma('foreign_keys = ON')
    this.initBaseSchema()
    this.tryLoadVecExtension()
  }

  getDbPath(): string {
    return this.dbPath
  }

  isVectorTableReady(): boolean {
    return this.vecExtensionLoaded && this.vecTableDims > 0
  }

  getDiagnostics(): LocalQmdModelProbe & { vecExtensionLoaded: boolean } {
    if (this.options.embedder) {
      return {
        semanticBackend: this.vecExtensionLoaded ? 'local-onnx' : 'fts-only',
        modelDir: null,
        fallbackReason: this.vecExtensionLoaded ? null : 'sqlite_vec_unavailable',
        checkedDirs: [],
        vecExtensionLoaded: this.vecExtensionLoaded,
      }
    }
    const probe = resolveLocalQmdModelProbe(
      { modelDir: this.options.modelDir, disableLocalModel: this.options.disableLocalModel },
      this.options.env,
    )
    if (!this.vecExtensionLoaded) {
      return {
        ...probe,
        semanticBackend: 'fts-only',
        fallbackReason: 'sqlite_vec_unavailable',
        vecExtensionLoaded: false,
      }
    }
    return { ...probe, vecExtensionLoaded: true }
  }

  private initBaseSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS md_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS md_files (
        scope TEXT NOT NULL,
        path TEXT NOT NULL,
        label TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL,
        size INTEGER NOT NULL,
        content_sha256 TEXT NOT NULL,
        indexed_at INTEGER NOT NULL,
        PRIMARY KEY (scope, path)
      );

      CREATE TABLE IF NOT EXISTS md_chunks (
        chunk_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        path TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        heading_path TEXT NOT NULL,
        start_offset INTEGER NOT NULL,
        end_offset INTEGER NOT NULL,
        text TEXT NOT NULL,
        chunk_sha256 TEXT NOT NULL,
        embedded_model TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_md_chunks_scope_path
        ON md_chunks(scope, path);

      CREATE VIRTUAL TABLE IF NOT EXISTS md_chunks_fts USING fts5(
        chunk_id UNINDEXED,
        scope UNINDEXED,
        path UNINDEXED,
        heading_path,
        content,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `)
  }

  private tryLoadVecExtension(): void {
    try {
      sqliteVec.load(this.db)
      this.vecExtensionLoaded = true
      const storedDims = Number(this.getMeta('vec_dimensions') ?? '0')
      if (Number.isSafeInteger(storedDims) && storedDims > 0 && this.tableExists('md_chunks_vec')) {
        this.vecTableDims = storedDims
      }
    } catch {
      this.vecExtensionLoaded = false
    }
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table','view') AND name = ?`)
      .get(name) as { ok: number } | undefined
    return row != null
  }

  private getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM md_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO md_meta(key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value)
  }

  private ensureVecTable(dimensions: number, modelId: string): boolean {
    if (!this.vecExtensionLoaded) return false
    if (!Number.isSafeInteger(dimensions) || dimensions <= 0) return false

    const storedDims = Number(this.getMeta('vec_dimensions') ?? '0')
    const storedModel = this.getMeta('vec_model_id') ?? ''
    const hasTable = this.tableExists('md_chunks_vec')

    if (hasTable && storedDims === dimensions && storedModel === modelId) {
      this.vecTableDims = dimensions
      return true
    }

    const rebuild = this.db.transaction(() => {
      if (hasTable && storedDims !== dimensions) {
        this.db.exec('DROP TABLE IF EXISTS md_chunks_vec')
      } else if (hasTable && storedModel !== modelId) {
        this.db.exec('DELETE FROM md_chunks_vec')
      }
      if (!this.tableExists('md_chunks_vec')) {
        this.db.exec(
          `CREATE VIRTUAL TABLE IF NOT EXISTS md_chunks_vec USING vec0(
            chunk_id TEXT PRIMARY KEY,
            scope TEXT partition key,
            embedding FLOAT[${dimensions}] distance_metric=cosine
          )`,
        )
      }
      if (storedModel !== modelId || storedDims !== dimensions) {
        this.db.prepare(`UPDATE md_chunks SET embedded_model = ''`).run()
      }
      this.setMeta('vec_dimensions', String(dimensions))
      this.setMeta('vec_model_id', modelId)
    })
    rebuild()
    this.vecTableDims = dimensions
    return true
  }

  private async resolveEmbedderWithDiagnostics(enableVectors: boolean): Promise<{
    embedder: MarkdownHybridEmbedder | null
    semanticBackend: QmdSemanticBackend
    resolvedModelDir: string | null
    fallbackReason: string | null
  }> {
    if (!enableVectors) {
      return {
        embedder: null,
        semanticBackend: 'fts-only',
        resolvedModelDir: null,
        fallbackReason: 'vectors_disabled',
      }
    }
    if (!this.vecExtensionLoaded) {
      return {
        embedder: null,
        semanticBackend: 'fts-only',
        resolvedModelDir: null,
        fallbackReason: 'sqlite_vec_unavailable',
      }
    }
    if (this.options.embedder !== undefined) {
      return this.options.embedder
        ? {
            embedder: this.options.embedder,
            semanticBackend: 'local-onnx',
            resolvedModelDir: null,
            fallbackReason: null,
          }
        : {
            embedder: null,
            semanticBackend: 'fts-only',
            resolvedModelDir: null,
            fallbackReason: 'embedder_disabled',
          }
    }
    const probe = resolveLocalQmdModelProbe(
      {
        modelDir: this.options.modelDir,
        disableLocalModel: this.options.disableLocalModel,
      },
      this.options.env,
    )
    if (!probe.modelDir) {
      return {
        embedder: null,
        semanticBackend: 'fts-only',
        resolvedModelDir: null,
        fallbackReason: probe.fallbackReason,
      }
    }
    const embedder = await loadLocalOnnxEmbedder(
      { modelDir: probe.modelDir },
      this.options.env,
    )
    if (!embedder) {
      return {
        embedder: null,
        semanticBackend: 'fts-only',
        resolvedModelDir: probe.modelDir,
        fallbackReason: 'onnx_runtime_load_failed',
      }
    }
    return {
      embedder,
      semanticBackend: 'local-onnx',
      resolvedModelDir: probe.modelDir,
      fallbackReason: null,
    }
  }

  private readMtimeMs(doc: MarkdownSourceDocument): number {
    if (typeof doc.mtimeMs === 'number' && Number.isFinite(doc.mtimeMs)) {
      return Math.floor(doc.mtimeMs)
    }
    try {
      return Math.floor(statSync(doc.path).mtimeMs)
    } catch {
      return 0
    }
  }

  private deleteFileRows(scope: string, path: string): void {
    const chunkRows = this.db
      .prepare('SELECT chunk_id FROM md_chunks WHERE scope = ? AND path = ?')
      .all(scope, path) as Array<{ chunk_id: string }>
    if (this.vecExtensionLoaded && this.tableExists('md_chunks_vec')) {
      const delVec = this.db.prepare('DELETE FROM md_chunks_vec WHERE chunk_id = ?')
      for (const row of chunkRows) delVec.run(row.chunk_id)
    }
    this.db.prepare('DELETE FROM md_chunks_fts WHERE scope = ? AND path = ?').run(scope, path)
    this.db.prepare('DELETE FROM md_chunks WHERE scope = ? AND path = ?').run(scope, path)
    this.db.prepare('DELETE FROM md_files WHERE scope = ? AND path = ?').run(scope, path)
  }

  private getPathsNeedingVectorBackfill(scope: string, modelId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT path, COUNT(*) AS missing
         FROM md_chunks
         WHERE scope = ? AND embedded_model != ?
         GROUP BY path`,
      )
      .all(scope, modelId) as Array<{ path: string; missing: number }>
    return new Set(rows.filter((r) => (r.missing ?? 0) > 0).map((r) => r.path))
  }

  /**
   * Incrementally synchronize a scope's Markdown documents into SQLite (FTS5 + optional vec0).
   * - Unchanged files (same `content_sha256` & vectors already present for active model) do 0 work.
   * - Removed files are automatically pruned from `md_files`, `md_chunks`, `md_chunks_fts`, `md_chunks_vec`.
   */
  async syncDocuments(
    scope: string,
    documents: readonly MarkdownSourceDocument[],
    opts?: { enableVectors?: boolean },
  ): Promise<MarkdownSyncStats> {
    const enableVectors = opts?.enableVectors ?? true
    const resolved = await this.resolveEmbedderWithDiagnostics(enableVectors)
    const embedder = resolved.embedder
    const vectorEnabled = Boolean(
      embedder && this.ensureVecTable(embedder.dimensions, embedder.modelId),
    )
    const activeEmbedder = vectorEnabled ? embedder : null
    const semanticBackend: QmdSemanticBackend = activeEmbedder ? resolved.semanticBackend : 'fts-only'
    const fallbackReason = activeEmbedder
      ? null
      : (resolved.fallbackReason ?? 'vec_table_init_failed')

    const existingRows = this.db
      .prepare('SELECT path, label, mtime_ms, size, content_sha256 FROM md_files WHERE scope = ?')
      .all(scope) as StoredFileRow[]
    const existingByPath = new Map(existingRows.map((row) => [row.path, row]))
    const pathsNeedingVectorBackfill = activeEmbedder
      ? this.getPathsNeedingVectorBackfill(scope, activeEmbedder.modelId)
      : null

    const currentPaths = new Set<string>()
    let indexedFiles = 0
    let skippedFiles = 0
    let deletedFiles = 0
    let embeddedChunks = 0

    type PendingFile = {
      doc: MarkdownSourceDocument
      size: number
      mtimeMs: number
      contentSha256: string
      chunks: MarkdownChunk[]
      vectors: Float32Array[] | null
    }
    const pendingFiles: PendingFile[] = []
    const mtimeUpdates: Array<{ path: string; mtimeMs: number }> = []

    for (const doc of documents) {
      if (!doc.content.trim()) continue
      currentPaths.add(doc.path)
      const size = doc.size ?? Buffer.byteLength(doc.content)
      const mtimeMs = this.readMtimeMs(doc)
      const contentSha256 =
        doc.contentSha256 ?? computeContentSha256(`${doc.label}\0${doc.content}`)
      const prev = existingByPath.get(doc.path)

      const sameContent = Boolean(
        prev &&
          prev.content_sha256 === contentSha256 &&
          prev.label === doc.label &&
          prev.size === size,
      )
      const needsVec = Boolean(pathsNeedingVectorBackfill?.has(doc.path))

      if (sameContent && !needsVec) {
        skippedFiles++
        if (prev && prev.mtime_ms !== mtimeMs) {
          mtimeUpdates.push({ path: doc.path, mtimeMs })
        }
        continue
      }

      const chunks = chunkMarkdownDocument({
        path: doc.path,
        content: doc.content,
        scope,
      })
      pendingFiles.push({
        doc,
        size,
        mtimeMs,
        contentSha256,
        chunks,
        vectors: null,
      })
    }

    // Compute embeddings outside SQLite write transaction so DB locks stay sub-millisecond.
    if (activeEmbedder && pendingFiles.length > 0) {
      const flatInputs: string[] = []
      const slices: Array<{ item: PendingFile; start: number; count: number }> = []
      for (const item of pendingFiles) {
        if (item.chunks.length === 0) continue
        const start = flatInputs.length
        for (const c of item.chunks) {
          const prefix = [item.doc.label, c.headingPath].filter(Boolean).join(' | ')
          flatInputs.push(prefix ? `${prefix}\n${c.text}` : c.text)
        }
        slices.push({ item, start, count: item.chunks.length })
      }
      if (flatInputs.length > 0) {
        const normalizedFlat: Array<Float32Array | null> = new Array(flatInputs.length).fill(null)
        for (let at = 0; at < flatInputs.length; at += EMBED_BATCH_SIZE) {
          const end = Math.min(flatInputs.length, at + EMBED_BATCH_SIZE)
          try {
            const rawVectors = await activeEmbedder.embed(flatInputs.slice(at, end), 'document')
            if (rawVectors.length === end - at) {
              for (let i = 0; i < rawVectors.length; i++) {
                const raw = rawVectors[i]
                if (raw) {
                  normalizedFlat[at + i] = normalizeUnitVector(raw, activeEmbedder.dimensions)
                }
              }
            }
          } catch {
            // Graceful degradation: FTS5 chunks are still committed even if embedding fails.
          }
        }
        for (const slice of slices) {
          const normalized: Float32Array[] = []
          let valid = true
          for (let i = 0; i < slice.count; i++) {
            const norm = normalizedFlat[slice.start + i]
            if (!norm) {
              valid = false
              break
            }
            normalized.push(norm)
          }
          if (valid) {
            slice.item.vectors = normalized
            embeddedChunks += normalized.length
          }
        }
      }
    }

    const removedPaths = existingRows
      .filter((row) => !currentPaths.has(row.path))
      .map((row) => row.path)

    const now = Date.now()
    const applyTx = this.db.transaction(() => {
      for (const removed of removedPaths) {
        this.deleteFileRows(scope, removed)
        deletedFiles++
      }

      if (mtimeUpdates.length > 0) {
        const updateMtime = this.db.prepare(
          'UPDATE md_files SET mtime_ms = ? WHERE scope = ? AND path = ?',
        )
        for (const u of mtimeUpdates) updateMtime.run(u.mtimeMs, scope, u.path)
      }

      const upsertFile = this.db.prepare(
        `INSERT INTO md_files(scope, path, label, mtime_ms, size, content_sha256, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, path) DO UPDATE SET
           label = excluded.label,
           mtime_ms = excluded.mtime_ms,
           size = excluded.size,
           content_sha256 = excluded.content_sha256,
           indexed_at = excluded.indexed_at`,
      )
      const insertChunk = this.db.prepare(
        `INSERT INTO md_chunks(
           chunk_id, scope, path, chunk_index, heading_path,
           start_offset, end_offset, text, chunk_sha256, embedded_model
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertFts = this.db.prepare(
        `INSERT INTO md_chunks_fts(chunk_id, scope, path, heading_path, content)
         VALUES (?, ?, ?, ?, ?)`,
      )
      const insertVec =
        activeEmbedder && this.tableExists('md_chunks_vec')
          ? this.db.prepare(
              'INSERT INTO md_chunks_vec(chunk_id, scope, embedding) VALUES (?, ?, ?)',
            )
          : null

      for (const item of pendingFiles) {
        this.deleteFileRows(scope, item.doc.path)
        upsertFile.run(
          scope,
          item.doc.path,
          item.doc.label,
          item.mtimeMs,
          item.size,
          item.contentSha256,
          now,
        )
        const embeddedModelTag =
          activeEmbedder && item.vectors ? activeEmbedder.modelId : ''
        for (let i = 0; i < item.chunks.length; i++) {
          const chunk = item.chunks[i]!
          insertChunk.run(
            chunk.chunkId,
            scope,
            chunk.path,
            chunk.chunkIndex,
            chunk.headingPath,
            chunk.startOffset,
            chunk.endOffset,
            chunk.text,
            chunk.chunkSha256,
            embeddedModelTag,
          )
          insertFts.run(
            chunk.chunkId,
            scope,
            chunk.path,
            tokenizeMarkdownCjkForFts(chunk.headingPath),
            tokenizeMarkdownCjkForFts(`${item.doc.label}\n${chunk.text}`),
          )
          if (insertVec && item.vectors) {
            insertVec.run(chunk.chunkId, scope, item.vectors[i]!)
          }
        }
        indexedFiles++
      }
    })
    applyTx()

    return {
      indexedFiles,
      skippedFiles,
      deletedFiles,
      embeddedChunks,
      vectorEnabled,
      modelId: activeEmbedder?.modelId ?? null,
      semanticBackend,
      resolvedModelDir: resolved.resolvedModelDir,
      fallbackReason,
    }
  }

  private queryFts5(
    scope: string,
    query: string,
    fetchLimit: number,
  ): Array<{ chunkId: string; bm25Score: number }> {
    const runMatch = (expr: string): Array<{ chunkId: string; bm25Score: number }> => {
      if (!expr) return []
      try {
        const rows = this.db
          .prepare(
            `SELECT chunk_id, bm25(md_chunks_fts, 0.0, 0.0, 0.0, 2.0, 1.0) AS rank
             FROM md_chunks_fts
             WHERE md_chunks_fts MATCH ? AND scope = ?
             ORDER BY rank
             LIMIT ?`,
          )
          .all(expr, scope, fetchLimit) as Array<{ chunk_id: string; rank: number }>
        return rows.map((row) => ({
          chunkId: row.chunk_id,
          bm25Score: Math.abs(Number(row.rank) || 0),
        }))
      } catch {
        return []
      }
    }

    const strictExpr = buildMarkdownFtsQuery(query, 'default')
    const strictRows = runMatch(strictExpr)
    if (strictRows.length > 0) return strictRows

    const relaxedExpr = buildMarkdownFtsQuery(query, 'relaxed')
    if (relaxedExpr && relaxedExpr !== strictExpr) {
      return runMatch(relaxedExpr)
    }
    return []
  }

  private async queryVec(
    scope: string,
    query: string,
    embedder: MarkdownHybridEmbedder,
    fetchLimit: number,
    minVecScore: number,
  ): Promise<Array<{ chunkId: string; vecScore: number }>> {
    if (!this.vecExtensionLoaded || !this.tableExists('md_chunks_vec')) return []
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS n FROM md_chunks WHERE scope = ? AND embedded_model = ?')
      .get(scope, embedder.modelId) as { n: number }
    if (!countRow || countRow.n === 0) return []

    try {
      const [rawQueryVec] = await embedder.embed([query], 'query')
      if (!rawQueryVec) return []
      const queryVec = normalizeUnitVector(rawQueryVec, embedder.dimensions)
      if (!queryVec) return []

      const rows = this.db
        .prepare(
          `SELECT chunk_id, distance
           FROM md_chunks_vec
           WHERE embedding MATCH ? AND scope = ? AND k = ?
           ORDER BY distance`,
        )
        .all(queryVec, scope, fetchLimit) as Array<{ chunk_id: string; distance: number }>

      const out: Array<{ chunkId: string; vecScore: number }> = []
      for (const row of rows) {
        const cosine = 1 - Number(row.distance)
        if (!Number.isFinite(cosine) || cosine < minVecScore) continue
        out.push({ chunkId: row.chunk_id, vecScore: cosine })
      }
      return out
    } catch {
      return []
    }
  }

  private loadChunksByIds(chunkIds: string[]): Map<string, StoredChunkRow> {
    const map = new Map<string, StoredChunkRow>()
    if (chunkIds.length === 0) return map
    const placeholders = chunkIds.map(() => '?').join(',')
    const rows = this.db
      .prepare(
        `SELECT c.chunk_id, c.path, f.label, f.size, c.heading_path,
                c.start_offset, c.end_offset, c.text
         FROM md_chunks c
         JOIN md_files f ON f.scope = c.scope AND f.path = c.path
         WHERE c.chunk_id IN (${placeholders})`,
      )
      .all(...chunkIds) as StoredChunkRow[]
    for (const row of rows) map.set(row.chunk_id, row)
    return map
  }

  /**
   * Search a scope using FTS5 BM25 + `sqlite-vec` cosine KNN fused via RRF.
   * Gracefully operates as FTS5 BM25-only when no vector embedder is available.
   */
  async search(
    scope: string,
    query: string,
    opts: MarkdownSearchOptions = {},
  ): Promise<MarkdownSearchResult> {
    const trimmed = query.trim()
    const enableVectors = opts.enableVectors ?? true
    const resolved = await this.resolveEmbedderWithDiagnostics(enableVectors)
    const embedder = resolved.embedder
    const vectorEnabled = Boolean(
      embedder && this.ensureVecTable(embedder.dimensions, embedder.modelId),
    )
    const activeEmbedder = vectorEnabled ? embedder : null
    const semanticBackend: QmdSemanticBackend = activeEmbedder ? resolved.semanticBackend : 'fts-only'
    const fallbackReason = activeEmbedder
      ? null
      : (resolved.fallbackReason ?? 'vec_table_init_failed')

    if (!trimmed) {
      return {
        hits: [],
        mode: activeEmbedder ? 'hybrid' : 'bm25',
        bm25Count: 0,
        vecCount: 0,
        vectorEnabled,
        modelId: activeEmbedder?.modelId ?? null,
        semanticBackend,
        resolvedModelDir: resolved.resolvedModelDir,
        fallbackReason,
      }
    }

    const limit = Math.max(1, opts.limit ?? 10)
    const fetchLimit = Math.max(limit * 6, SEARCH_OVERFETCH_FLOOR)
    const rrfK = opts.rrfK ?? DEFAULT_RRF_K
    const minVecScore = opts.minVecScore ?? 0.05
    const groupByFile = opts.groupByFile ?? true

    const bm25Rows = this.queryFts5(scope, trimmed, fetchLimit)
    const vecRows = activeEmbedder
      ? await this.queryVec(scope, trimmed, activeEmbedder, fetchLimit, minVecScore)
      : []

    const bm25ById = new Map(bm25Rows.map((r) => [r.chunkId, r.bm25Score]))
    const vecById = new Map(vecRows.map((r) => [r.chunkId, r.vecScore]))

    const fused = reciprocalRankFusion(
      bm25Rows.map((r) => r.chunkId),
      vecRows.map((r) => r.chunkId),
      rrfK,
    )
    const chunkMeta = this.loadChunksByIds(fused.map((f) => f.id))

    const chunkHits: MarkdownSearchHit[] = []
    for (const candidate of fused) {
      const meta = chunkMeta.get(candidate.id)
      if (!meta) continue
      chunkHits.push({
        chunkId: meta.chunk_id,
        path: meta.path,
        label: meta.label,
        size: meta.size,
        headingPath: meta.heading_path,
        startOffset: meta.start_offset,
        endOffset: meta.end_offset,
        excerpt: formatHeadingExcerpt(meta.heading_path, meta.text, trimmed),
        score: candidate.score,
        bm25Rank: candidate.bm25Rank,
        bm25Score: bm25ById.get(candidate.id) ?? null,
        vecRank: candidate.vecRank,
        vecScore: vecById.get(candidate.id) ?? null,
      })
    }

    let finalHits: MarkdownSearchHit[]
    if (groupByFile) {
      const byFile = new Map<string, MarkdownSearchHit>()
      for (const hit of chunkHits) {
        const existing = byFile.get(hit.path)
        if (!existing || hit.score > existing.score) {
          byFile.set(hit.path, hit)
        }
      }
      finalHits = [...byFile.values()]
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
        .slice(0, limit)
    } else {
      finalHits = chunkHits.slice(0, limit)
    }

    const mode: 'hybrid' | 'bm25' | 'vector' =
      bm25Rows.length > 0 && vecRows.length > 0
        ? 'hybrid'
        : vecRows.length > 0
          ? 'vector'
          : 'bm25'

    return {
      hits: finalHits,
      mode,
      bm25Count: bm25Rows.length,
      vecCount: vecRows.length,
      vectorEnabled,
      modelId: activeEmbedder?.modelId ?? null,
      semanticBackend,
      resolvedModelDir: resolved.resolvedModelDir,
      fallbackReason,
    }
  }

  async syncAndSearch(
    scope: string,
    documents: readonly MarkdownSourceDocument[],
    query: string,
    opts: MarkdownSearchOptions = {},
  ): Promise<{ sync: MarkdownSyncStats; search: MarkdownSearchResult }> {
    const sync = await this.syncDocuments(scope, documents, {
      enableVectors: opts.enableVectors,
    })
    const search = await this.search(scope, query, opts)
    return { sync, search }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
