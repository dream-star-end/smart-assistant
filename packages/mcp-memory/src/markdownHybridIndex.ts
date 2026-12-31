/**
 * markdownHybridIndex — Local-first storage for the `qmd-lite` Markdown hybrid retrieval index.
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
import { canIndexGeminiDocument, geminiChunkText, geminiMarkdown, type CloudMarkdownRead } from './geminiMarkdown.js'
import { createHash } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { createLimitRegistry } from '@openclaude/kernel'
import type { SearchBudget } from './searchBudget.js'
import { GEMINI_EMBEDDING_2_MODEL, QMD_EMBED_LOCAL_PATH } from '@openclaude/protocol'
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
  embed(texts: string[], kind: 'query' | 'document', signal?: AbortSignal): Promise<Float32Array[]>
}

export interface MarkdownHybridIndexOptions {
  /** Shared across sync and query for this interactive request only. */
  searchBudget?: SearchBudget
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
  /** Model that produced `vecScore` when vector lanes are fused across Gemini + E5. */
  vecModelId?: string | null
}

export interface MarkdownSearchResult {
  /** Verified pre-grouping evidence. Only Core's optional judge consumes
   * these; they are never a display page or an independent admission. */
  coreSignals?: MarkdownSearchHit[]
  cloudEmbedded?: number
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
  gemini?: CloudMarkdownRead
  /** When tied to a verified snapshot, never expose another sync's revision. */
  sourceSnapshot?: readonly MarkdownSourceDocument[]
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
      // Avoid the default per-core spinning pool contending with other CLI calls.
      session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
    })) as unknown as FeatureExtractionPipeline

    const modelId = `local-onnx:multilingual-e5-small-q8:${modelDir}`
    return {
      modelId,
      dimensions: DEFAULT_QMD_EMBEDDING_DIMENSIONS,
      async embed(texts: string[], kind: 'query' | 'document', signal?: AbortSignal): Promise<Float32Array[]> {
        if (texts.length === 0) return []
        const prefix = kind === 'query' ? 'query: ' : 'passage: '
        const vectors: Float32Array[] = []
        for (let at = 0; at < texts.length; at += EMBED_BATCH_SIZE) {
          signal?.throwIfAborted()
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
    async embed(texts: string[], kind: 'query' | 'document', signal?: AbortSignal): Promise<Float32Array[]> {
      if (texts.length === 0) return []
      if (Date.now() >= warmBackoffUntil) {
        try {
          const vectors: Float32Array[] = []
          for (let at = 0; at < texts.length; at += EMBED_BATCH_SIZE) {
            signal?.throwIfAborted()
            const batch = texts.slice(at, at + EMBED_BATCH_SIZE)
            const res = await postJsonToGateway(endpointUrl, {
              headers,
              body: JSON.stringify({ modelDir, kind, texts: batch }),
              timeoutMs: GATEWAY_WARM_EMBED_TIMEOUT_MS,
              signal,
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
          signal?.throwIfAborted()
          /* best-effort: gateway unreachable or disabled; back off and fall back to in-process ONNX */
          warmBackoffUntil = Date.now() + GATEWAY_WARM_EMBED_COOLDOWN_MS
        }
      }

      const fallback = await fallbackLoader(modelDir)
      signal?.throwIfAborted()
      if (!fallback) {
        throw new Error('local ONNX embedder unavailable after gateway warm fallback')
      }
      return fallback.embed(texts, kind, signal)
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

function selectCalibratedVectorSlice<T extends { vecScore: number | null; tieKey: string }>(
  query: string,
  candidates: readonly T[],
  modelId: string | null,
): T[] {
  const vecHits = candidates
    .filter((h) => h.vecScore !== null && Number.isFinite(h.vecScore))
    .sort((a, b) => (b.vecScore ?? -1) - (a.vecScore ?? -1) || a.tieKey.localeCompare(b.tieKey))
  const top = vecHits[0]
  if (!top || top.vecScore === null) return []

  const cjk = hasCjk(query)
  const isE5Onnx = Boolean(modelId?.startsWith('local-onnx:multilingual-e5'))
  const second = vecHits[1]

  if (modelId === GEMINI_EMBEDDING_2_MODEL || modelId?.endsWith(`:${GEMINI_EMBEDDING_2_MODEL}`)) {
    // Gemini 2 cosines are not E5 q8 cosines. A single weak neighbour
    // or tied unrelated topics cannot supply a personal instruction.
    const floor = second ? 0.60 : 0.68
    if (top.vecScore < floor) return []
    return vecHits.filter(h => (h.vecScore ?? 0) >= Math.max(floor, top.vecScore! - 0.035)).slice(0, 5)
  }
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

/**
 * Calibrated file-level semantic admission gate for vector-only hits.
 * Matches `multilingual-e5-small` q8 cosine calibration when using local ONNX,
 * Gemini 2 calibration for cloud hits, and standard cosine outlier gating for
 * general/injected 384d embedders. When hits carry distinct `vecModelId` values
 * (e.g. cold-start Gemini + E5 supplement), each model lane is calibrated
 * independently before merging so low-score E5 hits never pass Gemini floors.
 */
export function selectHybridSemanticFiles(
  query: string,
  hits: MarkdownSearchHit[],
  modelId: string | null,
): MarkdownSearchHit[] {
  const byModel = new Map<string | null, Array<MarkdownSearchHit & { tieKey: string }>>()
  for (const hit of hits) {
    if (hit.vecScore === null || !Number.isFinite(hit.vecScore)) continue
    const laneModel = hit.vecModelId !== undefined ? hit.vecModelId : modelId
    const list = byModel.get(laneModel) ?? []
    list.push({ ...hit, tieKey: hit.path })
    byModel.set(laneModel, list)
  }
  if (byModel.size === 0) return []
  if (byModel.size === 1) {
    const [[laneModel, laneHits]] = byModel.entries()
    return selectCalibratedVectorSlice(query, laneHits, laneModel).map(({ tieKey: _k, ...rest }) => rest)
  }
  const admittedByPath = new Map<string, MarkdownSearchHit>()
  for (const [laneModel, laneHits] of byModel.entries()) {
    for (const { tieKey: _k, ...hit } of selectCalibratedVectorSlice(query, laneHits, laneModel)) {
      const prev = admittedByPath.get(hit.path)
      if (!prev || hit.score > prev.score) admittedByPath.set(hit.path, hit)
    }
  }
  return [...admittedByPath.values()]
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, 5)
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
  content_sha256: string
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
    const hasTable = this.tableExists('md_chunks_vec')

    // The vector table is partitioned by scope. A same-dimension model change
    // is handled by embedded_model on each chunk, never by evicting unrelated
    // scopes. In particular a probe/search must not cause a global backfill.
    if (hasTable && storedDims === dimensions) {
      this.vecTableDims = dimensions
      return true
    }

    const rebuild = this.db.transaction(() => {
      if (hasTable && storedDims !== dimensions) {
        this.db.exec('DROP TABLE IF EXISTS md_chunks_vec')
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
      // A newly created vec0 table has no rows, even if old metadata survived.
      this.db.prepare(`UPDATE md_chunks SET embedded_model = ''`).run()
      this.setMeta('vec_dimensions', String(dimensions))
      this.setMeta('vec_model_id', modelId)
    })
    rebuild()
    this.vecTableDims = dimensions
    return true
  }

  private async resolveEmbedderWithDiagnostics(
    enableVectors: boolean, budget = this.options.searchBudget,
  ): Promise<{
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
    const load = () => loadLocalOnnxEmbedder({ modelDir: probe.modelDir }, this.options.env)
    const embedder = budget ? await budget.run(load).catch(() => null) : await load()
    if (!embedder) {
      return {
        embedder: null,
        semanticBackend: 'fts-only',
        resolvedModelDir: probe.modelDir,
        fallbackReason: budget?.signal.aborted ? 'semantic_timeout' : 'onnx_runtime_load_failed',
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

  private deleteFileRows(scope: string, path: string, keepVectors?: ReadonlyMap<string, string>): void {
    const chunkRows = this.db
      .prepare('SELECT chunk_id FROM md_chunks WHERE scope = ? AND path = ?')
      .all(scope, path) as Array<{ chunk_id: string }>
    if (this.vecExtensionLoaded && this.tableExists('md_chunks_vec')) {
      const delVec = this.db.prepare('DELETE FROM md_chunks_vec WHERE chunk_id = ?')
      for (const row of chunkRows) if (!keepVectors?.has(row.chunk_id)) delVec.run(row.chunk_id)
    }
    this.db.prepare('DELETE FROM md_chunks_fts WHERE scope = ? AND path = ?').run(scope, path)
    this.db.prepare('DELETE FROM md_chunks WHERE scope = ? AND path = ?').run(scope, path)
    this.db.prepare('DELETE FROM md_files WHERE scope = ? AND path = ?').run(scope, path)
  }

  private getPathsNeedingVectorBackfill(scope: string, modelId: string): Map<string, Map<string, string>> {
    const rows = this.db
      .prepare(
        `SELECT path, json_group_array(json_array(chunk_id, embedded_model)) AS missing
         FROM md_chunks
         WHERE scope = ? AND embedded_model != ?
         GROUP BY path`,
      )
      .all(scope, modelId) as Array<{ path: string; missing: string }>
    return new Map(rows.map(r => [r.path, new Map(JSON.parse(r.missing) as [string, string][])]))
  }

  private vectorRetention(
    scope: string,
    existingByPath: Map<string, StoredFileRow>,
    pendingFiles: readonly { doc: MarkdownSourceDocument; sameContent: boolean }[],
  ) {
    const existingChunks = this.db.prepare(
      'SELECT chunk_id, chunk_sha256, embedded_model FROM md_chunks WHERE scope = ? AND path = ?',
    )
    // Chunk IDs are positional. Replacing a file cascades to Gemini's FK,
    // even when a new heading only shifts the unchanged sections. Carry
    // those vectors through this transaction, never across notes or scopes.
    const cloud = pendingFiles.some(p => !p.sameContent && existingByPath.has(p.doc.path)) &&
      this.tableExists('md_gemini_2_1536') ? {
        read: this.db.prepare(`SELECT c.chunk_sha256, v.fingerprint, v.vec FROM md_chunks c
          JOIN md_gemini_2_1536 v ON v.id=c.chunk_id
          JOIN md_files f ON f.scope=c.scope AND f.path=c.path
          WHERE c.scope=? AND c.path=? AND f.label=? AND f.content_sha256=?`),
        put: this.db.prepare('INSERT INTO md_gemini_2_1536(id, fingerprint, vec) VALUES (?, ?, ?)'),
      } : null
    return (item: { doc: MarkdownSourceDocument; chunks: MarkdownChunk[] }) => {
      const prior = existingByPath.get(item.doc.path)
      const retained = new Map<string, { fingerprint: string; vec: Buffer }>()
      if (cloud && prior?.label === item.doc.label && canIndexGeminiDocument(item.doc)) {
        const saved = cloud.read.all(scope, prior.path, prior.label, prior.content_sha256) as
          Array<{ chunk_sha256: string; fingerprint: string; vec: Buffer }>
        for (const row of saved) retained.set(row.chunk_sha256, row)
      }
      const keep = new Map<string, string>()
      if (this.isVectorTableReady() && prior?.label === item.doc.label) {
        // chunk_sha256 covers both heading and text. Preserve even on a lexical-only edit.
        const hashes = new Map(item.chunks.map(c => [c.chunkId, c.chunkSha256]))
        const rows = existingChunks.all(scope, item.doc.path) as Array<{
          chunk_id: string; chunk_sha256: string; embedded_model: string
        }>
        for (const row of rows) {
          if (row.embedded_model && hashes.get(row.chunk_id) === row.chunk_sha256) {
            keep.set(row.chunk_id, row.embedded_model)
          }
        }
      }
      const restoreCloud = (chunk: MarkdownChunk) => {
        const saved = retained.get(chunk.chunkSha256)
        if (saved && saved.fingerprint === computeContentSha256(geminiChunkText(item.doc, chunk))) {
          cloud?.put.run(chunk.chunkId, saved.fingerprint, saved.vec)
        }
      }
      return { keep, restoreCloud }
    }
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
    const resolved = await this.resolveEmbedderWithDiagnostics(enableVectors, this.options.searchBudget?.indexing)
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
    let incompleteEmbeddings = false

    type PendingFile = {
      doc: MarkdownSourceDocument
      size: number
      mtimeMs: number
      contentSha256: string
      chunks: MarkdownChunk[]
      sameContent: boolean
      needed: Map<string, string>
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
        sameContent,
        needed: (sameContent && pathsNeedingVectorBackfill?.get(doc.path)) || new Map(),
      })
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
      const retain = this.vectorRetention(scope, existingByPath, pendingFiles)
      for (const item of pendingFiles) {
        indexedFiles++
        if (item.sameContent) continue // Only missing embeddings; FTS and good vectors are current.
        const { keep, restoreCloud } = retain(item)
        this.deleteFileRows(scope, item.doc.path, keep)
        upsertFile.run(
          scope,
          item.doc.path,
          item.doc.label,
          item.mtimeMs,
          item.size,
          item.contentSha256,
          now,
        )
        for (let i = 0; i < item.chunks.length; i++) {
          const chunk = item.chunks[i]!
          const previous = keep.get(chunk.chunkId) ?? ''
          if (activeEmbedder && previous !== activeEmbedder.modelId) item.needed.set(chunk.chunkId, previous)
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
            previous,
          )
          restoreCloud(chunk)
          insertFts.run(
            chunk.chunkId,
            scope,
            chunk.path,
            tokenizeMarkdownCjkForFts(chunk.headingPath),
            tokenizeMarkdownCjkForFts(`${item.doc.label}\n${chunk.text}`),
          )
        }
      }
    })
    if (pendingFiles.length || removedPaths.length || mtimeUpdates.length) applyTx.immediate()

    if (activeEmbedder && pendingFiles.length > 0) {
      const backfill = await this.backfillVectors(scope, activeEmbedder, pendingFiles)
      embeddedChunks = backfill.written
      incompleteEmbeddings = backfill.failed
    }

    return {
      indexedFiles,
      skippedFiles,
      deletedFiles,
      embeddedChunks,
      vectorEnabled,
      modelId: activeEmbedder?.modelId ?? null,
      semanticBackend,
      resolvedModelDir: resolved.resolvedModelDir,
      fallbackReason: incompleteEmbeddings ? 'document_embedding_failed' : fallbackReason,
    }
  }

  /**
   * Commit every successful batch independently. FTS and complete vectors survive
   * process interruption; the next invocation only computes still-missing chunks.
   * Neither tokenization nor ONNX inference holds a SQLite write lock here.
   */
  private async backfillVectors(
    scope: string,
    embedder: MarkdownHybridEmbedder,
    files: Array<{
      doc: MarkdownSourceDocument; chunks: MarkdownChunk[]; contentSha256: string; needed: Map<string, string>
    }>,
  ): Promise<{ written: number; failed: boolean }> {
    const work = files.flatMap(file => file.chunks.filter(c => file.needed.has(c.chunkId)).map(c => {
      const prefix = [file.doc.label, c.headingPath].filter(Boolean).join(' | ')
      const text = prefix ? `${prefix}\n${c.text}` : c.text
      return {
        id: c.chunkId, label: file.doc.label, sha: file.contentSha256,
        previous: file.needed.get(c.chunkId)!, text, bytes: Buffer.byteLength(text),
      }
    }))
    // E5 pads an entire batch to the longest sequence. UTF-8 sizes also
    // distinguish dense CJK from Latin. Keep identity attached while sorting.
    work.sort((a, b) => a.bytes - b.bytes)

    // A newer writer might finish during inference. Recheck scope, exact file
    // and label inside the write transaction before touching its vector.
    const mark = this.db.prepare(
      `UPDATE md_chunks SET embedded_model = ?
       WHERE chunk_id = ? AND scope = ? AND embedded_model = ?
       AND EXISTS (
         SELECT 1 FROM md_files AS f WHERE f.scope = md_chunks.scope AND f.path = md_chunks.path
           AND f.content_sha256 = ? AND f.label = ?
       )`,
    )
    const remove = this.db.prepare('DELETE FROM md_chunks_vec WHERE chunk_id = ?')
    const insert = this.db.prepare('INSERT INTO md_chunks_vec(chunk_id, scope, embedding) VALUES (?, ?, ?)')
    const save = this.db.transaction((batch: typeof work, vectors: Array<Float32Array | null>) => {
      let count = 0
      for (const [i, item] of batch.entries()) {
        const vec = vectors[i]
        if (!vec) continue
        const result = mark.run(embedder.modelId, item.id, scope, item.previous, item.sha, item.label)
        if (result.changes === 0) continue
        remove.run(item.id)
        insert.run(item.id, scope, vec)
        count++
      }
      return count
    })
    let written = 0
    let failed = false
    for (let at = 0; at < work.length; at += EMBED_BATCH_SIZE) {
      const batch = work.slice(at, at + EMBED_BATCH_SIZE)
      let vectors: Array<Float32Array | null>
      try {
        const texts = batch.map(item => item.text)
        const budget = this.options.searchBudget?.indexing
        const rows = budget
          ? await budget.run(signal => embedder.embed(texts, 'document', signal))
          : await embedder.embed(texts, 'document')
        if (rows.length !== batch.length) {
          failed = true
          continue
        }
        vectors = rows.map(row => normalizeUnitVector(row, embedder.dimensions))
        if (vectors.some(v => !v)) failed = true
      } catch {
        failed = true
        if (this.options.searchBudget?.signal.aborted) break
        continue
      }
      written += save.immediate(batch, vectors)
    }
    return { written, failed }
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
    covered?: ReadonlySet<string>,
  ): Promise<Array<{ chunkId: string; vecScore: number }> | null> {
    if (!this.vecExtensionLoaded || !this.tableExists('md_chunks_vec')) return null
    const hasVectors = this.db
      .prepare('SELECT 1 FROM md_chunks WHERE scope = ? AND embedded_model = ? LIMIT 1')
      .get(scope, embedder.modelId)
    if (!hasVectors) return []

    try {
      const budget = this.options.searchBudget
      const [rawQueryVec] = budget
        ? await budget.run(signal => embedder.embed([query], 'query', signal))
        : await embedder.embed([query], 'query')
      if (!rawQueryVec) return null
      const queryVec = normalizeUnitVector(rawQueryVec, embedder.dimensions)
      if (!queryVec) return null

      // Normally only the k nearest rows need model checks. A correlated
      // EXISTS runs after vec0 has picked them, so keep track of rejected rows.
      type Neighbor = { chunk_id: string; distance: number }
      const pool = this.db
        .prepare(
          `SELECT chunk_id, distance, EXISTS (
             SELECT 1 FROM md_chunks AS c
             WHERE c.chunk_id = md_chunks_vec.chunk_id
               AND c.scope = md_chunks_vec.scope AND c.embedded_model = ?
           ) AS eligible
           FROM md_chunks_vec
           WHERE embedding MATCH ? AND scope = ? AND k = ?
           ORDER BY distance`,
        )
        .all(embedder.modelId, queryVec, scope, fetchLimit) as Array<Neighbor & { eligible: number }>
      let rows: Neighbor[] = pool.filter(row => row.eligible && !covered?.has(row.chunk_id))
      if (pool.length === fetchLimit && rows.length < fetchLimit) {
        // Exclude stale models and already cloud-ranked rows before vec0's
        // cutoff when they could crowd a still-uncovered neighbour out.
        rows = this.db
          .prepare(
            `SELECT chunk_id, distance
             FROM md_chunks_vec
             WHERE embedding MATCH ? AND scope = ? AND k = ?
               AND chunk_id IN (
                 SELECT chunk_id FROM md_chunks WHERE scope = ? AND embedded_model = ?
                    AND chunk_id NOT IN (SELECT value FROM json_each(?))
               )
             ORDER BY distance`,
          )
          .all(queryVec, scope, fetchLimit, scope, embedder.modelId, JSON.stringify(covered ? [...covered] : [])) as Neighbor[]
      }

      const out: Array<{ chunkId: string; vecScore: number }> = []
      for (const row of rows) {
        const cosine = 1 - Number(row.distance)
        if (!Number.isFinite(cosine) || cosine < minVecScore) continue
        out.push({ chunkId: row.chunk_id, vecScore: cosine })
      }
      return out
    } catch {
      return null
    }
  }

  private loadChunksByIds(chunkIds: string[]): Map<string, StoredChunkRow> {
    const map = new Map<string, StoredChunkRow>()
    if (chunkIds.length === 0) return map
    const placeholders = chunkIds.map(() => '?').join(',')
    const rows = this.db
      .prepare(
        `SELECT c.chunk_id, c.path, f.label, f.size, f.content_sha256, c.heading_path,
                c.start_offset, c.end_offset, c.text
         FROM md_chunks c
         JOIN md_files f ON f.scope = c.scope AND f.path = c.path
         WHERE c.chunk_id IN (${placeholders})`,
      )
      .all(...chunkIds) as StoredChunkRow[]
    for (const row of rows) map.set(row.chunk_id, row)
    return map
  }

  private async backfillUncovered(
    scope: string,
    embedder: MarkdownHybridEmbedder,
    snapshot: readonly MarkdownSourceDocument[],
    covered?: ReadonlySet<string>,
  ): Promise<boolean> {
    const missingVecs = this.getPathsNeedingVectorBackfill(scope, embedder.modelId)
    // The lexical snapshot is already synchronized. Do not run another
    // file sync (or prune a newer writer's files) just to fill E5 gaps.
    const gaps = []
    for (const doc of snapshot) {
      const needed = missingVecs.get(doc.path)
      if (!needed) continue
      for (const id of needed.keys()) if (covered?.has(id)) needed.delete(id)
      if (!needed.size) continue
      gaps.push({
        doc, needed,
        chunks: chunkMarkdownDocument({ path: doc.path, content: doc.content, scope }),
        contentSha256: doc.contentSha256 ?? computeContentSha256(`${doc.label}\0${doc.content}`),
      })
    }
    return gaps.length === 0 || !(await this.backfillVectors(scope, embedder, gaps)).failed
  }

  private async prepareLocalSearch(
    scope: string, opts: MarkdownSearchOptions, wantVectors: boolean,
    semantic: Awaited<ReturnType<typeof geminiMarkdown>>,
  ) {
    const cloud = wantVectors && opts.gemini
    // Lazily load local E5 ONLY when cloud Gemini is absent, failed/timed out,
    // or cold-start coverage is incomplete (avoiding both E5 dead code on
    // outage and partial-page masking of unindexed chunks).
    const needLocalEmbedder = !semantic || semantic.incomplete
    let resolved: {
      embedder: MarkdownHybridEmbedder | null
      semanticBackend: QmdSemanticBackend
      resolvedModelDir: string | null
      fallbackReason: string | null
    } = {
      embedder: null,
      semanticBackend: 'fts-only',
      resolvedModelDir: null,
      fallbackReason: null,
    }
    let vectorEnabled = false
    let activeEmbedder: MarkdownHybridEmbedder | null = null
    let localFallbackReason: string | null = null
    let incomplete: 'document_embedding_failed' | 'vector_query_failed' | undefined
    if (needLocalEmbedder) {
      resolved = await this.resolveEmbedderWithDiagnostics(wantVectors)
      const embedder = resolved.embedder
      if (embedder && this.ensureVecTable(embedder.dimensions, embedder.modelId)) {
        if (cloud && opts.sourceSnapshot?.length &&
          !await this.backfillUncovered(scope, embedder, opts.sourceSnapshot, semantic?.coveredIds)) {
          incomplete = 'document_embedding_failed'
        }
        const hasLocalVectors =
          !cloud ||
          !this.db.prepare('SELECT 1 FROM md_chunks WHERE scope = ? LIMIT 1').get(scope) ||
          Boolean(
            this.db
              .prepare(
                `SELECT 1 FROM md_chunks_vec v
                 JOIN md_chunks c ON c.chunk_id = v.chunk_id
                 WHERE c.scope = ?
                 LIMIT 1`,
              )
              .get(scope),
          )
        if (hasLocalVectors) {
          vectorEnabled = true
          activeEmbedder = embedder
        } else {
          localFallbackReason = 'vector_backfill_empty'
        }
      }
    }
    const semanticBackend: QmdSemanticBackend = activeEmbedder ? resolved.semanticBackend : 'fts-only'
    const fallbackReason = activeEmbedder
      ? null
      : (localFallbackReason ?? resolved.fallbackReason ?? 'vec_table_init_failed')
    return { resolved, vectorEnabled, activeEmbedder, semanticBackend, fallbackReason, incomplete } as const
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
    const wantVectors = opts.enableVectors ?? true
    const cloud = wantVectors ? opts.gemini : undefined

    if (!trimmed) {
      if (cloud) {
        return {
          hits: [],
          mode: 'bm25',
          bm25Count: 0,
          vecCount: 0,
          vectorEnabled: wantVectors,
          modelId: cloud.provider.modelId,
          semanticBackend: GEMINI_EMBEDDING_2_MODEL,
          resolvedModelDir: null,
          fallbackReason: null,
        }
      }
      const resolved = await this.resolveEmbedderWithDiagnostics(wantVectors)
      const embedder = resolved.embedder
      const vectorEnabled = Boolean(
        embedder && this.ensureVecTable(embedder.dimensions, embedder.modelId),
      )
      const activeEmbedder = vectorEnabled ? embedder : null
      return {
        hits: [],
        mode: activeEmbedder ? 'hybrid' : 'bm25',
        bm25Count: 0,
        vecCount: 0,
        vectorEnabled,
        modelId: activeEmbedder?.modelId ?? null,
        semanticBackend: activeEmbedder ? resolved.semanticBackend : 'fts-only',
        resolvedModelDir: resolved.resolvedModelDir,
        fallbackReason: activeEmbedder
          ? null
          : (resolved.fallbackReason ?? 'vec_table_init_failed'),
      }
    }

    const limit = Math.max(1, opts.limit ?? 10)
    const fetchLimit = Math.max(limit * 6, SEARCH_OVERFETCH_FLOOR)
    const rrfK = opts.rrfK ?? DEFAULT_RRF_K
    const minVecScore = opts.minVecScore ?? 0.05
    const groupByFile = opts.groupByFile ?? true

    const bm25Rows = this.queryFts5(scope, trimmed, fetchLimit)
    const budget = this.options.searchBudget
    const rank = (signal?: AbortSignal) => geminiMarkdown(
      this.db, cloud!, trimmed, scope, opts.sourceSnapshot ?? [],
      doc => chunkMarkdownDocument({ path: doc.path, content: doc.content, scope }),
      bm25Rows.map(row => row.chunkId), fetchLimit, signal,
    )
    const semantic = cloud ? await (budget ? budget.run(rank) : rank()).catch(() => undefined) : undefined

    const local = await this.prepareLocalSearch(scope, opts, wantVectors, semantic)
    const { resolved, vectorEnabled, activeEmbedder, semanticBackend, fallbackReason } = local
    let incomplete: MarkdownSearchResult['fallbackReason'] = local.incomplete ?? null

    type RankedVecRow = { chunkId: string; vecScore: number; vecModelId: string }
    let vectorResult: RankedVecRow[] | null
    let fusedWithLocalSupplement = false
    if (semantic && !semantic.incomplete) {
      vectorResult = semantic.rows.map((r) => ({ ...r, vecModelId: cloud!.provider.modelId }))
    } else if (semantic?.incomplete) {
      const cloudRows: RankedVecRow[] = semantic.rows.map((r) => ({
        ...r,
        vecModelId: cloud!.provider.modelId,
      }))
      const rawLocal = activeEmbedder
        ? await this.queryVec(scope, trimmed, activeEmbedder, fetchLimit, minVecScore, semantic.coveredIds)
        : null
      if (rawLocal === null) incomplete = activeEmbedder ? 'vector_query_failed' : 'document_embedding_failed'
      const uncoveredLocal: RankedVecRow[] =
        rawLocal && activeEmbedder
          ? rawLocal.map((r) => ({ ...r, vecModelId: activeEmbedder.modelId }))
          : []
      if (uncoveredLocal.length > 0 && activeEmbedder) {
        fusedWithLocalSupplement = true
        // Independently calibrate and admit each vector space BEFORE rank fusion;
        // never compare raw Gemini and E5 cosines with Math.max.
        const admittedCloud = new Set(
          selectCalibratedVectorSlice(
            trimmed,
            cloudRows.map((r) => ({ ...r, tieKey: r.chunkId })),
            cloud!.provider.modelId,
          ).map((r) => r.chunkId),
        )
        const admittedLocal = new Set(
          selectCalibratedVectorSlice(
            trimmed,
            uncoveredLocal.map((r) => ({ ...r, tieKey: r.chunkId })),
            activeEmbedder.modelId,
          ).map((r) => r.chunkId),
        )
        const rankMerge = (a: RankedVecRow[], b: RankedVecRow[]): RankedVecRow[] => {
          const out: RankedVecRow[] = []
          const maxLen = Math.max(a.length, b.length)
          for (let i = 0; i < maxLen; i++) {
            if (i < a.length) out.push(a[i]!)
            if (i < b.length) out.push(b[i]!)
          }
          return out
        }
        const admittedOrder = rankMerge(
          cloudRows.filter((r) => admittedCloud.has(r.chunkId)),
          uncoveredLocal.filter((r) => admittedLocal.has(r.chunkId)),
        )
        const remainingOrder = rankMerge(
          cloudRows.filter((r) => !admittedCloud.has(r.chunkId)),
          uncoveredLocal.filter((r) => !admittedLocal.has(r.chunkId)),
        )
        vectorResult = [...admittedOrder, ...remainingOrder].slice(0, fetchLimit)
      } else {
        vectorResult = cloudRows
      }
    } else {
      const localOnly = activeEmbedder
        ? await this.queryVec(scope, trimmed, activeEmbedder, fetchLimit, minVecScore)
        : []
      vectorResult =
        localOnly === null
          ? null
          : localOnly.map((r) => ({ ...r, vecModelId: activeEmbedder!.modelId }))
    }

    const vecRows = vectorResult ?? []
    const bm25ById = new Map(bm25Rows.map((r) => [r.chunkId, r.bm25Score]))
    const vecById = new Map(vecRows.map((r) => [r.chunkId, r]))

    const fused = reciprocalRankFusion(
      bm25Rows.map((r) => r.chunkId),
      vecRows.map((r) => r.chunkId),
      rrfK,
    )
    const chunkMeta = this.loadChunksByIds(fused.map((f) => f.id))
    const snapshot = opts.sourceSnapshot && new Map(opts.sourceSnapshot.map(doc => [doc.path, doc]))

    const chunkHits: MarkdownSearchHit[] = []
    for (const candidate of fused) {
      const meta = chunkMeta.get(candidate.id)
      if (!meta) continue
      if (snapshot) {
        const current = snapshot.get(meta.path)
        if (!current || current.label !== meta.label) continue
        const expected = current.contentSha256 ?? computeContentSha256(`${current.label}\0${current.content}`)
        if (meta.content_sha256 !== expected) continue
      }
      const vecHit = vecById.get(candidate.id)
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
        vecScore: vecHit?.vecScore ?? null,
        ...(vecHit ? { vecModelId: vecHit.vecModelId } : {}),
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

    const onlyLocalVecHits =
      fusedWithLocalSupplement &&
      finalHits.some((h) => h.vecModelId === activeEmbedder?.modelId) &&
      !finalHits.some((h) => h.vecModelId === cloud!.provider.modelId)

    return {
      hits: finalHits,
      ...(semantic && !semantic.incomplete && scope.startsWith('core:') && groupByFile
        ? { coreSignals: chunkHits } : {}),
      mode,
      bm25Count: bm25Rows.length,
      vecCount: vecRows.length,
      vectorEnabled: !!semantic || vectorEnabled,
      modelId: onlyLocalVecHits
        ? (activeEmbedder?.modelId ?? null)
        : semantic
          ? cloud!.provider.modelId
          : (activeEmbedder?.modelId ?? null),
      semanticBackend: semantic ? GEMINI_EMBEDDING_2_MODEL : semanticBackend,
      ...(semantic ? { cloudEmbedded: semantic.embedded } : {}),
      resolvedModelDir: resolved.resolvedModelDir,
      fallbackReason: vectorResult === null ? 'vector_query_failed' : incomplete ?? (semantic ? null : fallbackReason),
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
    search.fallbackReason ??= sync.fallbackReason
    return { sync, search }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
