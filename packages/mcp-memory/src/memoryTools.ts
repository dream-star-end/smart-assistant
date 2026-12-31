/**
 * memoryTools — 长期记忆(Recall / Archival)工具的可复用核心逻辑。
 *
 * 权威源:这 4 个记忆工具(session_search / archival_add / archival_search /
 * archival_delete)的实现只此一份。历史上它们(连同已退役的 Core `memory` 子命令)
 * 内联在 mcp-memory 的常驻 MCP server(index.ts)里;Phase 2 把它们从常驻 stdio
 * server 拆出改成一次性 `oc-memory` CLI(见 ocMemoryCli.ts)——常驻 stdio
 * 传输脆弱(被 console 污染 / 崩溃即死 → codex 死等 turn 被掐),一次性进程无
 * 传输可死。index.ts 不再暴露这些工具;它们唯一的消费者是本模块 + CLI。
 *
 * memdir 重构:Core 记忆(旧 `memory` add/replace/remove/read 子命令)已退役——
 * Core 记忆改为「引擎原生直接编辑文件」(agents/<id>/memory/<slug>.md + MEMORY.md
 * 索引,见 storage/src/memoryDir.ts)。CLI 侧仍拦截 `oc-memory memory ...` 打印迁移
 * 提示(见 ocMemoryCli.ts),但不再有 handleMemory / MemoryStore 依赖。
 *
 * 依赖:全部来自 @openclaude/storage(archival* + session search + 可选 embedding),
 * 与旧 MCP handler 完全同源。容器内 embedding 未配置(EMBEDDING_* / OPENAI_API_KEY
 * 均缺省)→ isEmbeddingAvailable() 为 false → 走 BM25-only,与旧 MCP server 行为一致。
 *
 * 返回结构刻意沿用旧 MCP handler 的 `{ content:[{type:'text',text}], isError? }`
 * ——CLI 直接取 content[0].text 打印,isError 决定退出码;单一返回形状不分叉。
 */
import { allowsArchivalEmbedding } from './toolEnginePolicy.js'
import { policySessionKey, currentProjectId } from './memoryRuntimeSettings.js'
import { retrieveSessions } from './sessionLocalRecall.js'
import {
  BOARD_PROJECT_ID_RE,
  GEMINI_EMBEDDING_2_MODEL,
  type EmbeddingProvider,
  MemoryBarrierTimeoutError,
  MemoryDir,
  ProjectMemoryDir,
  ProjectMemoryLedger,
  archivalAdd,
  archivalCount,
  archivalDelete,
  deleteArchivalVector,
  getEmbeddingProvider,
  memoryGeminiProvider,
  memoryDecisionForEnv,
  canEmbedMemoryText,
  isPersonalMemoryRuntime,
  getSessionsDb,
  hybridArchivalSearch,
  initVectorStore,
  isEmbeddingAvailable,
  loadSessionTurns,
  recordAccess,
  readUserProfile,
  scanMemoryContent,
  paths,
  isManagedAgentRuntime,
  isMemoryExpired,
  memoryCalendarDate,
  computeMemoryAceScoreMultiplier,
  parseMemoryAceMeta,
  parseMemoryFrontmatter,
  tokenizeCoreMemory,
  coverageAtLeastHalf,
  readMemoryTurnPolicy,
  reciprocalRankFusion,
  searchArchivedMemories,
  upsertArchivalVector,
} from '@openclaude/storage'
import {
  type CoreMemoryDocument,
  type CoreMemorySemanticOptions,
  rankCoreMemorySemantically,
} from './coreMemorySemantic.js'
import { SearchBudget } from './searchBudget.js'
import { explicitGeminiPages } from './geminiMarkdown.js'
import { archiveEvidence } from './coreArchiveEvidence.js'
import { coreSemanticPage, type CoreDecisionTrace } from './coreMemoryDecision.js'
import {
  MarkdownHybridIndex,
  type MarkdownHybridIndexOptions,
  type MarkdownHybridEmbedder,
  type MarkdownSearchResult,
  type MarkdownSourceDocument,
  selectHybridSemanticFiles,
} from './markdownHybridIndex.js'

export interface MemoryToolResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
  /** Privacy-minimized observability metadata; never rendered to the model. */
  telemetry?: {
    outcome: 'hit' | 'no_match' | 'success' | 'denied' | 'error' | 'skipped'
    policyReason?: string
    retrievalMode?: 'lexical' | 'semantic' | 'hybrid' | 'bm25' | 'none'
    resultCount?: number
    topMatchKey?: string
    semanticBackend?: 'local-onnx' | 'fts-only' | typeof GEMINI_EMBEDDING_2_MODEL
    resolvedModelDir?: string | null
    fallbackReason?: string | null
    qmd?: { syncMs: number; searchMs: number; embeddedChunks: number; vecCount: number }
    snapshotMs?: number
    coreDecision?: CoreDecisionTrace
    coreOrigin?: 'current' | 'archive' | 'mixed' | 'none'
    sessionVectors?: { contributed: number; embedded: number }
  }
}

export function toolOk(msg: string, telemetry?: MemoryToolResult['telemetry']): MemoryToolResult {
  return { content: [{ type: 'text', text: msg }], ...(telemetry ? { telemetry } : {}) }
}
export function toolError(
  msg: string,
  telemetry: MemoryToolResult['telemetry'] = { outcome: 'error' },
): MemoryToolResult {
  return { content: [{ type: 'text', text: `error: ${msg}` }], isError: true, telemetry }
}

/**
 * Per-agent memory runtime: (optional) embedding provider + in-flight embed
 * tasks. Created once per process (MCP server startup or a single CLI
 * invocation) and threaded through every handler so there is no hidden
 * module-level singleton state.
 *
 * memdir 重构后不再持有 MemoryStore —— Core 记忆已改为引擎原生直接编辑文件,
 * 本 context 只服务 session_search / archival_* 三类深层召回工具。
 */
export interface MemoryToolsContext {
  agentId: string
  embeddingProvider: EmbeddingProvider | null
  /** The MCP daemon serves several conversations; never borrow the launching turn. */
  sessionEnv?: Readonly<NodeJS.ProcessEnv>
  /** Live MCP cancellation; never serialized into the historical scope. */
  sessionSignal?: AbortSignal
  /** Optional in-process test seams; not exposed to tool arguments. */
  sessionEmbedder?: MarkdownHybridEmbedder | null
  sessionBudgetMs?: number
  /** Track in-flight embedding tasks so archival_delete can await before cleanup
   *  (add/delete race), and the CLI can drain before exit. */
  pendingEmbeds: Map<string, Promise<void>>
}

/**
 * Build a MemoryToolsContext for `agentId`. Startup sequence:
 *   1. archivalCount(agentId)                — triggers ensureSchema() so the
 *      archival + archival_fts tables exist BEFORE any hybridArchivalSearch
 *      (which queries archival_fts directly).
 *   2. embedding provider init (best-effort) — BM25-only when unavailable.
 */
export async function createMemoryToolsContext(agentId: string, sessionEnv?: Readonly<NodeJS.ProcessEnv>): Promise<MemoryToolsContext> {
  // archivalCount triggers ensureSchema() which creates archival + archival_fts
  // tables. Must run before hybridArchivalSearch which queries archival_fts.
  await archivalCount(agentId)

  let embeddingProvider: EmbeddingProvider | null = null
  const personal = isPersonalMemoryRuntime(sessionEnv) || isPersonalMemoryRuntime()
  if (personal || isEmbeddingAvailable()) {
    try {
      embeddingProvider = personal ? memoryGeminiProvider(sessionEnv) : getEmbeddingProvider()
      if (!embeddingProvider) return { agentId, embeddingProvider: null, sessionEnv, pendingEmbeds: new Map() }
      await initVectorStore(embeddingProvider.dimensions, embeddingProvider)
      process.stderr.write(
        `[oc-memory] embedding enabled: ${embeddingProvider.providerId}/${embeddingProvider.modelId} (${embeddingProvider.dimensions}d)\n`,
      )
    } catch (err: any) {
      process.stderr.write(
        `[oc-memory] embedding init failed (falling back to BM25-only): ${err?.message}\n`,
      )
      embeddingProvider = null
    }
  }

  return { agentId, embeddingProvider, sessionEnv, pendingEmbeds: new Map() }
}

/** Await any in-flight embedding tasks. CLI calls this before exit so a
 *  short-lived process doesn't drop a fire-and-forget embed on the floor
 *  (no-op when embeddings are unavailable — the map stays empty). */
export async function drainPendingEmbeds(ctx: MemoryToolsContext): Promise<void> {
  const pending = [...ctx.pendingEmbeds.values()]
  if (pending.length > 0) await Promise.allSettled(pending)
}

/** Lucene/Okapi BM25; k1/b are the standard defaults. N is 14–100 in-memory Core files. */
const CORE_BM25_K1 = 1.2
const CORE_BM25_B = 0.75
/**
 * Strong hit: phrase match, or matched query-term characters cover at least
 * half the query (`matchedCharacters * 2 >= totalTermCharacters`).
 *
 * 1/3 (`* 3`) is too loose for CJK: a 3-token query such as 今天天气怎么样
 * is 6 characters, so a single 2-character token already passes 1/3 and
 * would admit weather/how-to false hits as "strong". Half-coverage means
 * that same 2-character token *does* admit 记忆功能优化 (terms 记忆+功能 =
 * 4 chars) while rejecting weather (2 < 3) and dashi-taskboard (任务 2 << 18).
 *
 * Weak fallback uses the same half-coverage floor so a junk query cannot
 * return "maybe unrelated" hits. In practice the weak band is empty once
 * strong also uses 50% — kept so a future extra strong constraint can still
 * fall back without reopening the no-match hole.
 */
const WEAK_LEXICAL_FALLBACK_LIMIT = 3
const WEAK_LEXICAL_FALLBACK_NOTE =
  'Weak lexical fallback: no match cleared the coverage bar; these top hits may be unrelated — read excerpts before using them.'
/**
 * Keep hits within this fraction of the top BM25 score. 0.35 is the upper
 * end of the usual 0.25–0.35 IR window: a document at 35% of top-1 is still
 * in the same relevance band (near-duplicate cluster), while generic-token
 * tails of H3/OCR boilerplate fall off. Sweep 0.2–0.5 is in the eval notes;
 * 0.35 is the in-window value that also clears E06.
 */
const CORE_RELATIVE_SCORE_RATIO = 0.35

function bm25Idf(documentCount: number, df: number): number {
  return Math.log(1 + (documentCount - df + 0.5) / (df + 0.5))
}

function bm25TermScore(tf: number, docLength: number, avgdl: number, idf: number): number {
  if (tf <= 0) return 0
  const denom = tf + CORE_BM25_K1 * (1 - CORE_BM25_B + CORE_BM25_B * (docLength / avgdl))
  return idf * ((tf * (CORE_BM25_K1 + 1)) / denom)
}

type CoreHit = { score: number; path: string; label: string; size: number; snippet: string; matchedCharacters: number }

function applyRelativeScoreCutoff(hits: CoreHit[], ratio: number): CoreHit[] {
  if (hits.length <= 1) return hits
  const topScore = hits[0]!.score
  if (!(topScore > 0)) return hits
  return hits.filter((hit) => hit.score >= topScore * ratio)
}

function countSubstring(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let from = 0
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) break
    count++
    from = at + needle.length
  }
  return count
}

export async function memorySearchPolicyError(kind: 'core' | 'deep', env?: Readonly<NodeJS.ProcessEnv>): Promise<MemoryToolResult | null> {
  if (!isManagedAgentRuntime(undefined, env)) return null
  const sessionKey = policySessionKey(env)
  if (!sessionKey) return toolError('memory search is unavailable without an active turn policy', {
    outcome: 'denied',
    policyReason: 'missing_session',
  })
  const policy = await readMemoryTurnPolicy(sessionKey)
  if (!policy) return toolError('memory search is unavailable because the active turn policy is missing or expired', {
    outcome: 'denied',
    policyReason: 'missing_or_expired',
  })
  if (!policy.allowed)
    return toolError(`memory search is disabled for this turn (${policy.reason}); answer from the current request`, {
      outcome: 'denied',
      policyReason: policy.reason,
    })
  if (
    kind === 'deep' &&
    (policy.reason === 'on_demand_core' || policy.reason === 'inherited_parent_core')
  ) {
    return toolError(
      `session and archival search require explicit continuity or stored-material intent (${policy.reason})`,
      { outcome: 'denied', policyReason: policy.reason },
    )
  }
  return null
}

export type StrongCoreHit = { path: string; label: string }

function ttlWarn(message: string): void {
  process.stderr.write(`[memory-ttl] ${message}\n`)
}

async function loadAndScoreCoreLexical(args: {
  agentId: string
  query: string
  today?: string
}): Promise<{
  documents: CoreMemoryDocument[]
  lexicalHits: CoreHit[]
  strongLexicalHits: CoreHit[]
  totalTermCharacters: number
}> {
  const query = args.query.trim()
  const today = args.today ?? memoryCalendarDate()
  const q = query.normalize('NFKC').toLocaleLowerCase()
  const terms = [
    ...new Set([
      ...[...new Intl.Segmenter('zh', { granularity: 'word' }).segment(q)]
        .filter((part) => part.isWordLike)
        .map((part) => part.segment),
    ].filter((term) => term.length >= 2 || term === q)),
  ]
  const totalTermCharacters = terms.reduce((total, term) => total + term.length, 0)
  type IndexedCoreDoc = {
    path: string
    label: string
    content: string
    size: number
    normalized: string
    tokens: string[]
    aceMultiplier: number
  }
  const lexicalHits: CoreHit[] = []
  const strongLexicalHits: CoreHit[] = []
  const documents: CoreMemoryDocument[] = []
  const indexed: IndexedCoreDoc[] = []
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
  const add = (path: string, label: string, content: string, size: number) => {
    if (!content.trim() || !scanMemoryContent(content).ok) return
    const { fm } = parseMemoryFrontmatter(content)
    if (isMemoryExpired(fm.expires, today, ttlWarn, path)) return
    const aceMultiplier = computeMemoryAceScoreMultiplier(parseMemoryAceMeta(fm))
    documents.push({ path, label, content, size })
    const normalized = content.normalize('NFKC').toLocaleLowerCase()
    indexed.push({
      path,
      label,
      content,
      size,
      normalized,
      tokens: tokenizeCoreMemory(normalized, segmenter),
      aceMultiplier,
    })
  }

  try {
    const { text } = await readUserProfile()
    add(paths.sharedUserMd, 'user profile', text, Buffer.byteLength(text))
  } catch {}
  const dir = new MemoryDir(args.agentId)
  for (const { meta, content } of await dir.listWithContent()) {
    add(`${dir.dirPath()}/${meta.file}`, `${meta.name} (${meta.type})`, content, meta.size)
  }

  const documentCount = indexed.length
  const avgdl =
    documentCount === 0
      ? 1
      : Math.max(
          indexed.reduce((sum, doc) => sum + doc.tokens.length, 0) / documentCount,
          1,
        )
  const df = new Map<string, number>()
  for (const term of terms) df.set(term, 0)
  let phraseDf = 0
  for (const doc of indexed) {
    const seen = new Set(doc.tokens)
    for (const term of terms) {
      if (seen.has(term)) df.set(term, (df.get(term) ?? 0) + 1)
    }
    if (q.length >= 2 && doc.normalized.includes(q)) phraseDf++
  }

  for (const doc of indexed) {
    const tf = new Map<string, number>()
    for (const token of doc.tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
    let score = 0
    let matchedTerms = 0
    let matchedCharacters = 0
    let at = q.length >= 2 ? doc.normalized.indexOf(q) : -1
    const phraseHit = at >= 0
    for (const term of terms) {
      const termTf = tf.get(term) ?? 0
      if (termTf <= 0) continue
      matchedTerms++
      matchedCharacters += term.length
      score += bm25TermScore(
        termTf,
        doc.tokens.length,
        avgdl,
        bm25Idf(documentCount, df.get(term) ?? 0),
      )
      const i = doc.normalized.indexOf(term)
      if (i >= 0 && (at < 0 || i < at)) at = i
    }
    if (phraseHit) {
      score += bm25TermScore(
        countSubstring(doc.normalized, q),
        doc.tokens.length,
        avgdl,
        bm25Idf(documentCount, phraseDf),
      )
    }
    if (matchedTerms === 0 && !phraseHit) continue
    score *= doc.aceMultiplier
    const from = Math.max(0, at - 180)
    const excerpt = doc.content.slice(from, from + 600).replace(/\s+/g, ' ').trim()
    const hit = {
      score,
      path: doc.path,
      label: doc.label,
      size: doc.size,
      snippet: `${from > 0 ? '…' : ''}${excerpt}${from + 600 < doc.content.length ? '…' : ''}`,
      matchedCharacters,
    }
    lexicalHits.push(hit)
    if (phraseHit || coverageAtLeastHalf(matchedCharacters, totalTermCharacters)) {
      strongLexicalHits.push(hit)
    }
  }
  lexicalHits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  strongLexicalHits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return { documents, lexicalHits, strongLexicalHits, totalTermCharacters }
}

/**
 * Dedup probe for the auto-write path. Reuses the same strong-hit rule as
 * core-search (phrase match, or matched query-term characters covering at
 * least half the query via CORE_COVERAGE_NUMERATOR). Expired entries are
 * already dropped by the loader, so a lapsed auto memory cannot block a new write.
 */
export async function hasStrongCoreMemoryHit(args: {
  agentId: string
  query: string
  today?: string
}): Promise<{ hit: boolean; path?: string; label?: string }> {
  const query = args.query.trim()
  if (!query) return { hit: false }
  const scored = await loadAndScoreCoreLexical({
    agentId: args.agentId,
    query,
    today: args.today,
  })
  const top = scored.strongLexicalHits[0]
  return top ? { hit: true, path: top.path, label: top.label } : { hit: false }
}

type HybridResult = MarkdownSearchResult & Pick<NonNullable<MemoryToolResult['telemetry']>, 'qmd'>

async function runMarkdownHybridQuery(
  scope: string,
  documents: readonly MarkdownSourceDocument[],
  query: string,
  opts: {
    limit: number
    enableVectors: boolean
    hybridIndexOptions?: MarkdownHybridIndexOptions
    env?: Readonly<NodeJS.ProcessEnv>
    current?: (selected: Set<string>) => Promise<boolean>
    filterCurrent?: (selected: Set<string>) => Promise<Set<string> | null>
  },
): Promise<HybridResult | null> {
  let index: MarkdownHybridIndex | null = null
  try {
    const started = Date.now()
    index = new MarkdownHybridIndex(opts.hybridIndexOptions)
    // Empty scopes still prune deleted files but need no model load.
    const enableVectors = opts.enableVectors && documents.length > 0
    const provider = enableVectors && opts.current && !opts.hybridIndexOptions?.disableLocalModel &&
      opts.hybridIndexOptions?.embedder === undefined && opts.hybridIndexOptions?.modelDir === undefined &&
      canEmbedMemoryText(query) ? memoryGeminiProvider(opts.env) : null
    if (provider && opts.current) {
      // Same verified lexical rows, separate vector spaces. Never switch or
      // rebuild the local sqlite-vec table just because Gemini is healthy.
      const current = opts.current
      await index.syncDocuments(scope, documents, { enableVectors: false })
      const ready = Date.now()
      const primary = await index.search(scope, query, {
        sourceSnapshot: documents, limit: opts.limit, groupByFile: true,
        gemini: { provider, current, filterCurrent: opts.filterCurrent, maxPages: explicitGeminiPages },
      })
      // search() already tried the local supplement. Re-entering sync here
      // repeats the same failed inference and can spend the remaining clock.
      return {
        ...primary,
        fallbackReason: primary.vectorEnabled ? primary.fallbackReason : 'vector_query_failed',
        qmd: { syncMs: ready - started, searchMs: Date.now() - ready,
          embeddedChunks: primary.cloudEmbedded ?? 0, vecCount: primary.vecCount },
      }
    }
    const sync = await index.syncDocuments(scope, documents, { enableVectors })
    const ready = Date.now()
    const search = await index.search(scope, query, {
      sourceSnapshot: documents,
      limit: opts.limit,
      enableVectors,
      groupByFile: true,
    })
    return {
      ...search,
      fallbackReason: search.fallbackReason ?? sync.fallbackReason,
      qmd: {
        syncMs: ready - started,
        searchMs: Date.now() - ready,
        embeddedChunks: sync.embeddedChunks,
        vecCount: search.vecCount,
      },
    }
  } catch {
    return null
  } finally {
    index?.close()
  }
}

function applyHybridHeadingExcerpts(hits: CoreHit[], hybridResult: MarkdownSearchResult | null): void {
  if (!hybridResult || hybridResult.hits.length === 0) return
  const byPath = new Map(hybridResult.hits.map((h) => [h.path, h]))
  for (const hit of hits) {
    const matched = byPath.get(hit.path)
    if (!matched) continue
    if (matched.headingPath || matched.startOffset > 0) {
      hit.snippet = matched.excerpt
    }
  }
}

function hybridDiagOf(
  hybridResult: HybridResult | null,
): Pick<NonNullable<MemoryToolResult['telemetry']>, 'semanticBackend' | 'resolvedModelDir' | 'fallbackReason' | 'qmd'> {
  return hybridResult
    ? {
        semanticBackend: hybridResult.semanticBackend,
        resolvedModelDir: hybridResult.resolvedModelDir,
        fallbackReason: hybridResult.fallbackReason,
        qmd: hybridResult.qmd,
      }
    : { fallbackReason: 'index_unavailable' }
}

interface InteractiveSearch {
  /** Cancellation belongs to the calling MCP request, including explicit deep reads. */
  signal?: AbortSignal
  /** Frozen MCP connection identity. CLI reads its own assigned environment. */
  sessionEnv?: Readonly<NodeJS.ProcessEnv>
  /** CLI and MCP explicitly opt into a single foreground clock. Managed turns
   * are always foreground, even if their adapter omits this flag. */
  interactive?: true
  /** Explicit opt-in to the original full search with per-backend deadlines. */
  deep?: boolean
  /** Test seam. The CLI does not accept arbitrary timeouts. */
  searchBudgetMs?: number
  hybridIndexOptions?: MarkdownHybridIndexOptions
}

/** Keep the scope and the turn policy on both sides of asynchronous ranking.
 * A transport timeout is not evidence of an empty result set. */
async function guardedSearch(
  scope: 'core' | 'project',
  args: InteractiveSearch,
  search: (budget: SearchBudget | undefined) => Promise<MemoryToolResult>,
): Promise<MemoryToolResult> {
  args.signal?.throwIfAborted()
  const denied = await memorySearchPolicyError('core', args.sessionEnv)
  if (denied) return denied
  const foreground = args.interactive || args.searchBudgetMs !== undefined || isManagedAgentRuntime()
  const budget = args.deep ? SearchBudget.lookup(Number.POSITIVE_INFINITY, args.signal)
    : foreground || args.signal ? SearchBudget.lookup(args.searchBudgetMs, args.signal) : SearchBudget.offline()
  let result: MemoryToolResult
  try {
    result = await search(budget)
  } catch (err) {
    args.signal?.throwIfAborted()
    if (!(err instanceof MemoryBarrierTimeoutError)) throw err
    return toolError('Memory is being updated; retry the search later.', {
      outcome: 'error', policyReason: `${scope}_barrier_timeout`,
    })
  }
  // Deep permission may have changed during the final asynchronous read.
  const telemetry = result.telemetry
  const includesArchive = telemetry?.policyReason === 'archived_fallback_hit' ||
    telemetry?.policyReason === 'weak_lexical_with_archived'
  const revoked = await memorySearchPolicyError(includesArchive ? 'deep' : 'core', args.sessionEnv)
  args.signal?.throwIfAborted()
  if (revoked) return revoked
  if (result.isError || !telemetry) return result
  return reportSearchCompleteness(scope, result, telemetry, budget.signal.aborted, args.deep)
}

function reportSearchCompleteness(
  scope: 'core' | 'project', result: MemoryToolResult, telemetry: NonNullable<MemoryToolResult['telemetry']>,
  timedOut: boolean, deep?: boolean,
) {
  const incomplete = timedOut || telemetry.fallbackReason === 'document_embedding_failed'
    || telemetry.fallbackReason === 'vector_query_failed'
  if (!incomplete) return result
  const diag = {
    ...telemetry,
    policyReason: `${scope}_search_${timedOut ? 'timeout' : 'incomplete'}`,
    fallbackReason: timedOut ? 'semantic_timeout' : telemetry.fallbackReason,
  }
  if (timedOut) {
    // An empty lexical page is not evidence that the semantic search missed.
    if (telemetry.outcome !== 'hit')
      return toolOk('Semantic search timed out; no lexical hits. Results are incomplete.', { ...diag, outcome: 'skipped' })
    const page = telemetry.retrievalMode === 'hybrid' || telemetry.retrievalMode === 'semantic'
      ? 'showing partial results' : 'showing lexical results only'
    return toolOk(`Semantic search timed out; ${page}.\n${result.content[0]!.text}`, diag)
  }
  const retry = deep ? 'retry later.' : 'retry with --deep (MCP: deep=true) for full results.'
  const notice = `Semantic search was incomplete; ${retry}`
  if (telemetry.outcome !== 'hit') return toolError(notice, { ...diag, outcome: 'error' })
  return toolOk(`Partial results. ${notice}\n${result.content[0]!.text}`, diag)
}

interface CoreSearchArgs extends InteractiveSearch {
  agentId: string
  query: string
  limit?: number
  offset?: number
  /** Test seam: freeze the TTL calendar day (YYYY-MM-DD). */
  today?: string
  /** Test seam for the authenticated master relay; omitted by the CLI. */
  semanticOptions?: CoreMemorySemanticOptions
  /** Test seam: exercise weak lexical fallback archived supplement path directly. */
  _forceWeakLexicalFallback?: boolean
}

export async function handleCoreSearch(args: CoreSearchArgs): Promise<MemoryToolResult> {
  return guardedSearch('core', args, async budget => {
    const result = await searchCore(args, budget)
    const t = result.telemetry
    if (t && (t.outcome === 'hit' || t.outcome === 'no_match')) {
      t.coreOrigin = t.policyReason === 'archived_fallback_hit' ? 'archive'
        : t.policyReason === 'weak_lexical_with_archived' ? 'mixed'
          : t.outcome === 'hit' ? 'current' : 'none'
    }
    return result
  })
}

/** Ranking may outlive an edit, deletion or pause. Re-open only the sources
 * about to leave this process (including the telemetry key), never paths
 * supplied by a ranker. Byte equality preserves the original safety scan. */
async function filterCurrentCorePaths(
  agentId: string, documents: CoreMemoryDocument[], exposed: Set<string>, today?: string,
): Promise<Set<string>> {
  const valid = new Set<string>()
  if (!exposed.size) return valid
  const snapshots = documents.filter(doc => exposed.has(doc.path))
  const dir = new MemoryDir(agentId)
  const prefix = `${dir.dirPath()}/`
  const currentDay = today ?? memoryCalendarDate()
  await Promise.all(snapshots.map(async doc => {
    if (isMemoryExpired(parseMemoryFrontmatter(doc.content).fm.expires, currentDay)) return
    if (doc.path === paths.sharedUserMd) {
      const profile = await readUserProfile().catch(() => null)
      if (profile?.text === doc.content) valid.add(doc.path)
      return
    }
    if (!doc.path.startsWith(prefix)) return
    const current = await dir.readReadonly(doc.path.slice(prefix.length))
    if (current?.content === doc.content) valid.add(doc.path)
  }))
  return valid
}

async function refreshCoreHit(agentId: string, hit: CoreHit, today?: string): Promise<CoreHit | null> {
  const currentDay = today ?? memoryCalendarDate()
  let content: string | undefined
  if (hit.path === paths.sharedUserMd) {
    content = (await readUserProfile().catch(() => null))?.text
  } else {
    const dir = new MemoryDir(agentId)
    const prefix = `${dir.dirPath()}/`
    if (!hit.path.startsWith(prefix)) return null
    content = (await dir.readReadonly(hit.path.slice(prefix.length)))?.content
  }
  if (!content || !content.trim() || !scanMemoryContent(content).ok) return null
  const { fm, body } = parseMemoryFrontmatter(content)
  if (isMemoryExpired(fm.expires, currentDay) || parseMemoryAceMeta(fm).status === 'superseded') return null
  const excerpt = (body || content).replace(/\s+/g, ' ').trim().slice(0, 500)
  return {
    ...hit,
    size: Buffer.byteLength(content, 'utf8'),
    snippet: excerpt,
  }
}

async function currentCorePage(
  agentId: string, documents: CoreMemoryDocument[], exposed: Set<string>, today?: string,
): Promise<boolean> {
  const valid = await filterCurrentCorePaths(agentId, documents, exposed, today)
  return valid.size === exposed.size
}

async function searchCore(args: CoreSearchArgs, budget?: SearchBudget): Promise<MemoryToolResult> {
  const query = args.query.trim()
  if (!query)
    return toolError('core-search requires a non-empty query string', {
      outcome: 'error', policyReason: 'core_invalid_query',
    })
  const limit = args.limit ?? 5
  const offset = args.offset ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > 20)
    return toolError('core-search --limit must be an integer from 1 to 20', {
      outcome: 'error', policyReason: 'core_invalid_limit',
    })
  if (!Number.isInteger(offset) || offset < 0)
    return toolError('core-search --offset must be a non-negative integer', {
      outcome: 'error', policyReason: 'core_invalid_offset',
    })

  const started = Date.now()
  const today = args.today ?? memoryCalendarDate()
  const { documents, lexicalHits, strongLexicalHits, totalTermCharacters } =
    await loadAndScoreCoreLexical({
      agentId: args.agentId,
      query,
      today,
    })

  const snapshotMs = Date.now() - started
  const explicitMasterRelay = Boolean(
    args.semanticOptions?.baseUrl?.trim() && args.semanticOptions?.token?.trim(),
  )
  const wantHybridVectors = strongLexicalHits.length === 0 && !explicitMasterRelay
  const current = async (selected: Set<string>) => !await memorySearchPolicyError('core', args.sessionEnv) &&
    await currentCorePage(args.agentId, documents, selected, args.today)
  const filterCurrent = async (selected: Set<string>): Promise<Set<string> | null> => {
    if (await memorySearchPolicyError('core', args.sessionEnv)) return null
    return filterCurrentCorePaths(args.agentId, documents, selected, args.today)
  }
  const evidence = !strongLexicalHits.length && documents.length ? archiveEvidence(query, documents) : undefined
  const mayRead = async () => !budget?.signal.aborted && !(await memorySearchPolicyError('deep', args.sessionEnv))
  const archivedPage = async (
    strict: boolean,
    retrievalMode: 'lexical' | 'semantic' | 'hybrid',
    diag: Partial<ReturnType<typeof hybridDiagOf>> & { snapshotMs: number },
    unchanged: () => Promise<boolean>,
  ) => {
    if (!await mayRead()) return
    const lookup = (signal?: AbortSignal) =>
      searchArchivedMemories(paths.agentDir(args.agentId), query, 3, {
        signal, ...(strict ? evidence : archiveEvidence(query)),
      })
    const archivedHits = await (strict ? SearchBudget.archiveProbe(budget).run(lookup) : lookup()).catch(() => [])
    if (!archivedHits.length || !await mayRead()) return
    if (strict && !await unchanged()) {
      return toolError('Core memory changed during search; retry for current results.', {
        outcome: 'error', policyReason: 'core_source_changed',
      })
    }
    const archivedLines = [
      `No safe Core memories match "${query}".`,
      '',
      'Archived memories that match this topic (previously auto-archived; can be restored anytime via Archived Records or `/api/agents/:id/memory/archive/restore`):',
      'Historical evidence only. Do not apply retired instructions as current decisions.',
      ...archivedHits.map(
        (h) => `- **${h.title}** (${h.target}) — ${h.snippet || h.description || h.reason} (id: ${h.id})`,
      ),
    ]
    return toolOk(archivedLines.join('\n'), {
      outcome: 'hit', policyReason: 'archived_fallback_hit', retrievalMode,
      resultCount: archivedHits.length, topMatchKey: archivedHits[0]?.target, ...diag,
    })
  }
  // An interactive cold ONNX load can consume the entire semantic deadline.
  // Resolve specific named identifiers lexically before that load, but never
  // bypass an assigned Decision provider or an explicit relay. A miss must
  // not cause another competitive scan after ranking.
  const early = budget?.foreground && wantHybridVectors && evidence && archiveEvidence(query) &&
    !memoryDecisionForEnv(args.sessionEnv)
  if (early) {
    const exact = await archivedPage(true, 'lexical', { snapshotMs }, async () => {
      const fresh = await loadAndScoreCoreLexical({ agentId: args.agentId, query, today: args.today })
      return !fresh.strongLexicalHits.length && !!archiveEvidence(query, fresh.documents)
    })
    if (exact) return exact
  }
  const hybridResult = await runMarkdownHybridQuery(
    `core:${args.agentId}`,
    documents,
    query,
    {
      limit: Math.max(offset + limit, 20),
      enableVectors: wantHybridVectors,
      env: args.sessionEnv,
      current,
      filterCurrent,
      hybridIndexOptions: { ...args.hybridIndexOptions, searchBudget: budget },
    },
  )

  applyHybridHeadingExcerpts(strongLexicalHits, hybridResult)
  applyHybridHeadingExcerpts(lexicalHits, hybridResult)

  // A successful Gemini search or a complete offline fallback owns vector admission.
  const semanticPage = wantHybridVectors
    ? await coreSemanticPage(query, documents, hybridResult, current, args.sessionEnv, budget, filterCurrent)
    : null
  if (semanticPage === 'changed') {
    return toolError('Core memory changed during search; retry for current results.', {
      outcome: 'error', policyReason: 'core_source_changed',
    })
  }
  const localQmdHits = semanticPage?.hits ?? null
  const usedHybridVector = localQmdHits !== null

  // 词法强命中时语义不会改善结果，只作为失手时的 fallback，避免无谓的 embedding 往返。
  // Do not invoke another ranker after a successful vector query.
  const rank = (signal?: AbortSignal) =>
    rankCoreMemorySemantically(query, documents, { ...args.semanticOptions, signal })
  const legacyRank = explicitMasterRelay || !isPersonalMemoryRuntime(args.sessionEnv) && !isPersonalMemoryRuntime()
  const semanticFiles = legacyRank && documents.length > 0 && strongLexicalHits.length === 0 && !usedHybridVector
    ? budget ? await budget.run(rank).catch(() => null) : await rank()
    : null
  // Admit by half-coverage (or whole-query phrase). If nothing clears that bar,
  // only fall back when a weak hit still covers half the query characters —
  // otherwise return No match rather than "maybe unrelated" junk.
  let weakLexicalFallback = false
  let hits: CoreHit[]
  if (localQmdHits !== null) {
    hits = localQmdHits.map((hit) => ({
      score: hit.score,
      path: hit.path,
      label: hit.label,
      size: hit.size,
      snippet: hit.excerpt,
      matchedCharacters: 0,
    }))
  } else if (semanticFiles === null) {
    if (strongLexicalHits.length > 0) {
      hits = strongLexicalHits
      if (args._forceWeakLexicalFallback) weakLexicalFallback = true
    } else {
      // On timeout, retain bounded, visibly weak lexical leads rather than
      // treating partial term coverage as a definitive semantic miss.
      const weakEligible = budget?.signal.aborted ? lexicalHits : lexicalHits.filter((hit) =>
        coverageAtLeastHalf(hit.matchedCharacters, totalTermCharacters),
      )
      if (weakEligible.length > 0) {
        hits = weakEligible.slice(0, WEAK_LEXICAL_FALLBACK_LIMIT)
        weakLexicalFallback = true
      } else hits = []
    }
    hits = applyRelativeScoreCutoff(hits, CORE_RELATIVE_SCORE_RATIO)
  } else {
    // 强命中为空才会到这里；语义空数组则保持空结果，不回落到弱词法。
    hits = strongLexicalHits
  }
  if (semanticFiles?.length) {
    const documentByPath = new Map(documents.map((document) => [document.path, document]))
    const lexicalByPath = new Map(strongLexicalHits.map((hit) => [hit.path, hit]))
    hits = reciprocalRankFusion(
      strongLexicalHits.map((hit) => hit.path),
      semanticFiles.map((file) => file.path),
    ).flatMap((candidate) => {
      const lexical = lexicalByPath.get(candidate.id)
      if (lexical) return [{ ...lexical, score: candidate.score }]
      const semantic = semanticFiles.find((file) => file.path === candidate.id)
      const document = documentByPath.get(candidate.id)
      if (!semantic || !document) return []
      const from = Math.max(0, semantic.start - 80)
      const excerpt = document.content.slice(from, from + 600).replace(/\s+/g, ' ').trim()
      return [{
        score: candidate.score,
        path: document.path,
        label: document.label,
        size: document.size,
        snippet: `${from > 0 ? '…' : ''}${excerpt}${from + 600 < document.content.length ? '…' : ''}`,
        matchedCharacters: 0,
      }]
    })
  }
  const page = hits.slice(offset, offset + limit)
  const hybridDiag = { ...hybridDiagOf(hybridResult), snapshotMs, coreDecision: semanticPage?.trace }
  const retrievalMode: 'lexical' | 'semantic' | 'hybrid' = usedHybridVector
    ? hybridResult && hybridResult.bm25Count > 0
      ? 'hybrid'
      : 'semantic'
    : semanticFiles === null
      ? 'lexical'
      : 'semantic'
  // The pure semantic and hybrid paths must agree, independently of pagination.
  // A confirmed page and an explicit rejection are both authoritative.
  const competing = !early && hits.length > 0 && !weakLexicalFallback && !semanticPage?.confirmed &&
    (usedHybridVector || Boolean(semanticFiles?.length)) && !!evidence
  if (hits.length === 0 || competing) {
    // Allow archived fallback when active hits are empty (including after
    // Decision vetoed an unrelated single neighbour), while still respecting
    // the deep connection policy inside archivedPage.
    const fallback = await archivedPage(competing, retrievalMode, hybridDiag,
      () => current(new Set(hits.map(hit => hit.path))))
    if (fallback) return fallback
    if (hits.length === 0) return toolOk(`No safe Core memories match "${query}".`, {
      outcome: 'no_match',
      retrievalMode,
      resultCount: 0,
      ...hybridDiag,
    })
  }
  // Eliminate weak-match shadowing: when only weak lexical fallback hits exist,
  // also check archived memories so relevant auto-archived items remain discoverable.
  const archivedSupplement = weakLexicalFallback && !budget?.signal.aborted &&
    !(await memorySearchPolicyError('deep', args.sessionEnv))
    ? await searchArchivedMemories(paths.agentDir(args.agentId), query, 3).catch(() => [])
    : []
  const weakArchivedPolicyReason =
    archivedSupplement.length > 0 ? 'weak_lexical_with_archived' : undefined
  const revoked = await memorySearchPolicyError('core', args.sessionEnv)
  if (revoked) return revoked
  const exposed = new Set([hits[0]!.path, ...page.map(hit => hit.path)])
  const validExposed = await filterCurrentCorePaths(args.agentId, documents, exposed, args.today)
  let finalPage = page
  let topHit: CoreHit | undefined = hits[0]
  if (validExposed.size !== exposed.size) {
    const refreshedTop = topHit && !validExposed.has(topHit.path)
      ? await refreshCoreHit(args.agentId, topHit, args.today)
      : topHit
    const refreshedPage = (await Promise.all(
      page.map(hit => validExposed.has(hit.path) ? Promise.resolve(hit) : refreshCoreHit(args.agentId, hit, args.today)),
    )).filter((h): h is CoreHit => h !== null)
    finalPage = refreshedPage
    topHit = refreshedTop ?? refreshedPage[0]
    if (!topHit && !finalPage.length) {
      return toolOk(`No safe Core memories match "${query}".`, {
        outcome: 'no_match',
        retrievalMode,
        resultCount: 0,
        ...hybridDiag,
      })
    }
  }
  if (!finalPage.length)
    return toolOk(
      `Found ${hits.length} safe Core matches for "${query}", but offset ${offset} is past the last result.`,
      {
        outcome: 'hit',
        ...(weakArchivedPolicyReason ? { policyReason: weakArchivedPolicyReason } : {}),
        retrievalMode,
        resultCount: hits.length,
        topMatchKey: topHit?.path,
        ...hybridDiag,
      },
    )
  const lines = [`Found ${hits.length} safe Core matches for "${query}". Showing ${offset + 1}-${offset + finalPage.length}:`]
  if (weakLexicalFallback) lines.push(WEAK_LEXICAL_FALLBACK_NOTE)
  lines.push('')
  finalPage.forEach((hit, i) => {
    lines.push(`[${offset + i + 1}] ${hit.label}\npath: ${hit.path}\nsize: ${hit.size} bytes\nexcerpt: ${hit.snippet}`, '')
  })
  if (offset + finalPage.length < hits.length)
    lines.push(`More matches available: rerun with --offset ${offset + finalPage.length}.`)
  lines.push('Excerpts are bounded; use Read with offset/limit on the path for complete content.')
  if (archivedSupplement.length > 0) {
    lines.push(
      '',
      'Archived memories that also match this topic (previously auto-archived; can be restored anytime via Archived Records or `/api/agents/:id/memory/archive/restore`):',
      ...archivedSupplement.map(
        (h) => `- **${h.title}** (${h.target}) — ${h.snippet || h.description || h.reason} (id: ${h.id})`,
      ),
    )
  }
  return toolOk(lines.join('\n'), {
    outcome: 'hit',
    ...(weakArchivedPolicyReason ? { policyReason: weakArchivedPolicyReason } : {}),
    retrievalMode,
    resultCount: hits.length,
    topMatchKey: topHit?.path,
    ...hybridDiag,
  })
}

interface ProjectSearchArgs extends InteractiveSearch {
  projectId?: string
  query: string
  limit?: number
  offset?: number
  today?: string
}

function projectScopeDenied() {
  return toolError('Project search requires the current turn’s project scope.', {
    outcome: 'denied', policyReason: 'project_source_changed',
  })
}

export async function handleProjectSearch(args: ProjectSearchArgs): Promise<MemoryToolResult> {
  return guardedSearch('project', args, async budget => {
    // The shell need not inherit the MCP server's project environment.
    // A scoped connection must never borrow the process's ambient board.
    const env = args.sessionEnv
    const managed = isManagedAgentRuntime(undefined, env)
    const key = managed ? policySessionKey(env) : undefined
    const lease = key ? await readMemoryTurnPolicy(key) : undefined
    const bound = () => currentProjectId(env)?.trim().toLowerCase()
    const initial = bound()
    const projectId = args.projectId?.trim().toLowerCase() || lease?.boardProjectId || initial || ''
    if ((managed && !lease?.allowed) || (initial && initial !== projectId) ||
        (lease?.boardProjectId && lease.boardProjectId !== projectId)) return projectScopeDenied()
    const current = async () => {
      if (initial !== bound()) return false
      if (!key) return !managed
      if (key !== policySessionKey(env)) return false
      const now = await readMemoryTurnPolicy(key)
      return now.allowed && now.boardProjectId === lease?.boardProjectId
    }
    const result = await searchProject(args, projectId, current, budget)
    return await current() ? result : projectScopeDenied()
  })
}

async function searchProject(
  args: ProjectSearchArgs, projectId: string, current: () => Promise<boolean>, budget?: SearchBudget,
): Promise<MemoryToolResult> {
  if (!projectId) return toolError('project-search requires --project UUID or OPENCLAUDE_PROJECT_ID', {
    outcome: 'error', policyReason: 'project_missing_id',
  })
  if (!BOARD_PROJECT_ID_RE.test(projectId)) return toolError('project-search --project must be a project UUID', {
    outcome: 'error', policyReason: 'project_invalid_id',
  })
  const query = args.query.trim()
  if (!query)
    return toolError('project-search requires a non-empty query string', {
      outcome: 'error', policyReason: 'project_invalid_query',
    })
  const limit = args.limit ?? 5
  const offset = args.offset ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > 20)
    return toolError('project-search --limit must be an integer from 1 to 20', {
      outcome: 'error', policyReason: 'project_invalid_limit',
    })
  if (!Number.isInteger(offset) || offset < 0)
    return toolError('project-search --offset must be a non-negative integer', {
      outcome: 'error', policyReason: 'project_invalid_offset',
    })
  const started = Date.now()
  const today = args.today ?? memoryCalendarDate()
  let failureStage = 'project_db_open_failed'
  try {
    const Database = (await import('better-sqlite3')).default
    const readLedger = () => {
      const db = new Database(paths.taskboardDb, { readonly: true, fileMustExist: true, timeout: 5000 })
      try {
        failureStage = 'project_ledger_failed'
        db.pragma('busy_timeout = 5000')
        db.pragma('query_only = ON')
        return new ProjectMemoryLedger(db).listOfficial(projectId)
      } finally {
        db.close()
      }
    }
    const officialRows = readLedger()
    failureStage = 'project_read_failed'
    const dir = new ProjectMemoryDir(projectId)
    const verifiedDocs: MarkdownSourceDocument[] = []
    for (const row of officialRows) {
      if (isMemoryExpired(row.expires ?? undefined, today)) continue
      // Security invariant: every project memory file MUST pass taskboard.db SHA-256 verification.
      const read = await dir.readOfficial(row.slug, row.contentSha256)
      if (!read || isMemoryExpired(read.expires, today) || !read.content.trim() || !scanMemoryContent(read.content).ok) continue
      verifiedDocs.push({
        path: dir.officialFile(row.slug),
        label: `${read.name} (scope:project)`,
        content: read.content,
        size: Buffer.byteLength(read.content),
        contentSha256: row.contentSha256,
      })
    }

    const filterCurrentProjectFiles = async (selected: Set<string>): Promise<Set<string> | null> => {
      if (!await current()) return null
      const valid = new Set<string>()
      if (!selected.size) return valid
      const originals = officialRows.filter(row => selected.has(dir.officialFile(row.slug)))
      const files = await Promise.all(originals.map(row => dir.readOfficial(row.slug, row.contentSha256)))
      const ledger = new Map(readLedger().map(row => [row.slug, row]))
      const day = args.today ?? memoryCalendarDate()
      for (const [i, old] of originals.entries()) {
        const row = ledger.get(old.slug)
        if (
          row && files[i] && row.version === old.version && row.contentSha256 === old.contentSha256 &&
          row.expires === old.expires && !isMemoryExpired(row.expires ?? undefined, day) &&
          !isMemoryExpired(files[i]!.expires, day)
        ) {
          valid.add(dir.officialFile(old.slug))
        }
      }
      return valid
    }
    const currentProjectFiles = async (selected: Set<string>) => {
      const valid = await filterCurrentProjectFiles(selected)
      return valid !== null && valid.size === selected.size
    }
    const snapshotMs = Date.now() - started
    failureStage = 'project_search_failed'
    const hybridResult = await runMarkdownHybridQuery(
      `project:${projectId}`,
      verifiedDocs,
      query,
      {
        limit: Math.max(offset + limit, 20),
        enableVectors: true,
        current: currentProjectFiles,
        filterCurrent: filterCurrentProjectFiles,
        env: args.sessionEnv,
        hybridIndexOptions: { ...args.hybridIndexOptions, searchBudget: budget },
      },
    )

    const hits: Array<{ score: number; path: string; label: string; size: number; snippet: string }> = []
    if (hybridResult && hybridResult.hits.length > 0) {
      const vecOnlyCandidates = hybridResult.hits.filter(
        (h) => h.bm25Rank === null && h.vecRank !== null,
      )
      const admittedVecOnly = new Set(
        selectHybridSemanticFiles(query, vecOnlyCandidates, hybridResult.modelId).map(
          (h) => h.path,
        ),
      )
      for (const h of hybridResult.hits) {
        if (h.bm25Rank === null && !admittedVecOnly.has(h.path)) continue
        hits.push({
          score: h.score,
          path: h.path,
          label: h.label,
          size: h.size,
          snippet: h.excerpt,
        })
      }
    }

    // Substring safety fallback for symbol/punctuation-only queries FTS5 strips.
    if (hits.length === 0) {
      for (const doc of verifiedDocs) {
        if (!isStrongOrWeak(query, doc.content)) continue
        const q = query.normalize('NFKC').toLocaleLowerCase()
        const at = doc.content.normalize('NFKC').toLocaleLowerCase().indexOf(q)
        const from = Math.max(0, at - 140)
        const excerpt = doc.content.slice(from, from + 500).replace(/\s+/g, ' ').trim()
        hits.push({
          score: 1 / 61,
          path: doc.path,
          label: doc.label,
          size: doc.size ?? Buffer.byteLength(doc.content),
          snippet: `${from > 0 ? '…' : ''}${excerpt}${from + 500 < doc.content.length ? '…' : ''}`,
        })
      }
    }

    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    const retrievalMode: 'hybrid' | 'semantic' | 'bm25' | 'lexical' = hybridResult
      ? hybridResult.mode === 'hybrid'
        ? 'hybrid'
        : hybridResult.mode === 'vector'
          ? 'semantic'
          : 'bm25'
      : 'lexical'

    const hybridDiag = { ...hybridDiagOf(hybridResult), snapshotMs }

    const page = hits.slice(offset, offset + limit)
    if (hits.length === 0) {
      return toolOk(`No safe project memories match "${query}".`, {
        outcome: 'no_match',
        retrievalMode,
        resultCount: 0,
        ...hybridDiag,
      })
    }
    // Only the visible page and the telemetry key leave this process.
    // Reverify those files against the ledger; if a file was legitimately updated
    // in flight, refresh its verified content in-memory instead of failing with isError.
    const exposed = new Set([hits[0]!.path, ...page.map(hit => hit.path)])
    const validExposed = await filterCurrentProjectFiles(exposed)
    if (validExposed === null) return projectScopeDenied()
    let finalPage = page
    let topHit: (typeof hits)[number] | undefined = hits[0]
    if (validExposed.size !== exposed.size) {
      const ledger = new Map(readLedger().map(row => [dir.officialFile(row.slug), row]))
      const day = args.today ?? memoryCalendarDate()
      const refreshProjectHit = async (hit: (typeof hits)[number]) => {
        if (validExposed.has(hit.path)) return hit
        const row = ledger.get(hit.path)
        if (!row || isMemoryExpired(row.expires ?? undefined, day)) return null
        const fresh = await dir.readOfficial(row.slug, row.contentSha256)
        if (!fresh || isMemoryExpired(fresh.expires, day) || !fresh.content.trim() || !scanMemoryContent(fresh.content).ok) return null
        const excerpt = fresh.content.replace(/\s+/g, ' ').trim().slice(0, 500)
        return { ...hit, label: `${fresh.name} (scope:project)`, size: Buffer.byteLength(fresh.content), snippet: excerpt }
      }
      const refreshedTop = topHit ? await refreshProjectHit(topHit) : null
      const refreshedPage = (await Promise.all(page.map(refreshProjectHit))).filter(
        (h): h is (typeof hits)[number] => h !== null,
      )
      finalPage = refreshedPage
      topHit = refreshedTop ?? refreshedPage[0]
      if (!topHit && !finalPage.length) {
        return toolOk(`No safe project memories match "${query}".`, {
          outcome: 'no_match',
          retrievalMode,
          resultCount: 0,
          ...hybridDiag,
        })
      }
    }
    failureStage = 'project_search_failed'
    if (!finalPage.length) {
      return toolOk(
        `Found ${hits.length} safe project matches for "${query}", but offset ${offset} is past the last result.`,
        {
          outcome: 'hit',
          retrievalMode,
          resultCount: hits.length,
          topMatchKey: topHit?.path,
          ...hybridDiag,
        },
      )
    }
    const lines = [
      `Found ${hits.length} safe project matches for "${query}". Showing ${offset + 1}-${offset + finalPage.length}:`,
      '',
    ]
    finalPage.forEach((hit, i) => {
      lines.push(
        `[${offset + i + 1}] ${hit.label}\npath: ${hit.path}\nscope: project\nsize: ${hit.size} bytes\nexcerpt: ${hit.snippet}`,
        '',
      )
    })
    return toolOk(lines.join('\n'), {
      outcome: 'hit',
      retrievalMode,
      resultCount: hits.length,
      topMatchKey: topHit?.path,
      ...hybridDiag,
    })
  } catch (err) {
    return toolError(`project-search failed: ${(err as Error).message}`, {
      outcome: 'error', policyReason: failureStage,
    })
  }
}

function isStrongOrWeak(query: string, content: string): boolean {
  const q = query.normalize('NFKC').toLocaleLowerCase()
  const n = content.normalize('NFKC').toLocaleLowerCase()
  return q.length >= 2 && n.includes(q)
}

// ── memory (Core) 已退役 ──
// memdir 重构:Core 记忆(旧 memory add/replace/remove/read)改为引擎原生直接编辑文件
// (agents/<id>/memory/<slug>.md + MEMORY.md 索引)。此处不再有 handleMemory;
// `oc-memory memory ...` 由 CLI 拦截打印迁移提示(见 ocMemoryCli.ts)。

async function appendSessionSummaries(
  lines: string[], hits: Awaited<ReturnType<typeof retrieveSessions>>['hits'], local: boolean, signal?: AbortSignal,
) {
  lines.push('---')
  lines.push('Full summaries:')
  lines.push('')
  for (const h of hits.slice(0, 3)) {
    // A new local vector match authorizes only the current verified passage.
    if (local && h.bm25Rank === null) continue
    signal?.throwIfAborted()
    const turns = await loadSessionTurns(h.sessionId)
    const text = turns
      .map((t) => `[${t.role}] ${t.content}`)
      .join('\n')
      .slice(0, 4000)
    lines.push(`### ${h.title}`)
    lines.push(text)
    lines.push('')
  }
}

// ── session_search (Recall: hybrid BM25 + vector over past sessions) ──
export async function handleSessionSearch(
  ctx: MemoryToolsContext,
  args: {
    query: string
    limit?: number
    agentId?: string
    summarize?: boolean
  },
): Promise<MemoryToolResult> {
  ctx.sessionSignal?.throwIfAborted()
  const denied = await memorySearchPolicyError('deep', ctx.sessionEnv)
  if (denied) return denied
  // Default: search only THIS agent's sessions. Pass agentId to search another agent.
  const searchAgentId = args.agentId ?? ctx.agentId
  const limit = args.limit ?? 5

  const result = await retrieveSessions(ctx, args.query, searchAgentId, limit, () => memorySearchPolicyError('deep', ctx.sessionEnv))
  ctx.sessionSignal?.throwIfAborted()
  const revoked = await memorySearchPolicyError('deep', ctx.sessionEnv)
  if (revoked) return revoked
  const { hits, vectors } = result
  const retrievalMode = !vectors ? 'bm25' : hits.some(h => h.bm25Rank !== null) ? 'hybrid' : 'semantic'
  const backend: NonNullable<MemoryToolResult['telemetry']>['semanticBackend'] = result.gemini
    ? GEMINI_EMBEDDING_2_MODEL : result.local ? 'local-onnx' : !vectors ? 'fts-only' : undefined
  const diagnostics = {
    fallbackReason: result.reason,
    sessionVectors: { contributed: vectors, embedded: result.embedded },
    semanticBackend: backend,
  }

  if (hits.length === 0) {
    const scope = args.agentId ? ` (agent: ${args.agentId})` : ''
    if (result.reason === 'semantic_timeout') {
      return toolOk('Semantic search timed out; no lexical hits. Results are incomplete.', {
        outcome: 'skipped', retrievalMode, ...diagnostics, resultCount: 0,
      })
    }
    return toolOk(`No past sessions match "${args.query}"${scope}.`, {
      outcome: 'no_match',
      retrievalMode, ...diagnostics,
      resultCount: 0,
    })
  }
  const scope = args.agentId ? ` (agent: ${args.agentId})` : ''
  const mode = retrievalMode === 'bm25' ? 'BM25' : retrievalMode
  const lines: string[] = [
    `Found ${hits.length} past sessions matching "${args.query}"${scope} (${mode}):`,
    '',
  ]
  if (result.reason === 'semantic_timeout') lines.unshift('Semantic search timed out; showing lexical results only.')
  for (const h of hits) {
    const when = new Date(h.lastAt).toISOString().slice(0, 19).replace('T', ' ')
    lines.push(`• ${h.title} — ${when} [${h.channel}] (score ${h.score.toFixed(2)})`)
    const cleanSnippet = h.snippet.replace(/<\/?mark>/g, '**').slice(0, 300)
    lines.push(`  ${cleanSnippet}`)
    lines.push('')
  }
  if (args.summarize) {
    await appendSessionSummaries(lines, hits, result.local, ctx.sessionSignal)
    const denied = await memorySearchPolicyError('deep', ctx.sessionEnv)
    if (denied) return denied
  }
  if (result.valid && !await result.valid(args.summarize)) return toolError('Session history changed during search; retry for current results.')
  return toolOk(lines.join('\n'), {
    outcome: 'hit', retrievalMode, ...diagnostics,
    resultCount: hits.length,
    topMatchKey: hits[0]?.sessionId,
  })
}

// ── archival_add (Archival: unlimited FTS5-searchable long-term store) ──
export async function handleArchivalAdd(
  ctx: MemoryToolsContext,
  args: { content: string; tags?: string },
): Promise<MemoryToolResult> {
  // Guard against missing/empty content — the archival table's `content` column
  // is NOT NULL, so reaching the INSERT with undefined surfaces a cryptic
  // "constraint failed" SQL error.
  if (typeof args.content !== 'string' || args.content.trim() === '') {
    return toolError(
      'archival_add requires a non-empty content string (only content and optional tags are accepted)',
    )
  }
  const id = await archivalAdd(ctx.agentId, args.content, args.tags)

  // Generate embedding and store vector (fire-and-forget to avoid blocking response).
  // Tracked in pendingEmbeds so archival_delete / CLI drain can await before cleanup.
  if (ctx.embeddingProvider && allowsArchivalEmbedding(ctx.embeddingProvider.providerId, args.content, canEmbedMemoryText)) {
    const provider = ctx.embeddingProvider
    const task = (async () => {
      try {
        const [vec] = await provider.embed([args.content], 'document')
        // Verify the archival row still exists before inserting vector
        // (a concurrent delete may have removed it during embedding)
        const db = await getSessionsDb()
        const row = db.prepare('SELECT 1 FROM archival WHERE id = ?').get(id)
        if (row) await upsertArchivalVector(id, vec)
      } catch (err: any) {
        process.stderr.write(`[oc-memory] embedding failed for archival ${id}: ${err?.message}\n`)
      } finally {
        ctx.pendingEmbeds.delete(id)
      }
    })()
    // embed() is async — task always suspends at first await before finally runs,
    // so set() always registers before delete() fires.
    ctx.pendingEmbeds.set(id, task)
  }

  const count = await archivalCount(ctx.agentId)
  return toolOk(`Stored in archival memory (id=${id}). Total entries: ${count}`, {
    outcome: 'success',
    retrievalMode: 'none',
    resultCount: 1,
    topMatchKey: id,
  })
}

// ── archival_search (Archival: hybrid BM25 + vector + RRF) ──
export async function handleArchivalSearch(
  ctx: MemoryToolsContext,
  args: { query: string; limit?: number; signal?: AbortSignal },
): Promise<MemoryToolResult> {
  const signal = args.signal ?? ctx.sessionSignal
  signal?.throwIfAborted()
  const denied = await memorySearchPolicyError('deep', ctx.sessionEnv)
  signal?.throwIfAborted()
  if (denied) return denied
  if (typeof args.query !== 'string' || args.query.trim() === '') {
    return toolError('archival_search requires a non-empty query string')
  }
  const limit = args.limit ?? 5
  const authorized = ctx.embeddingProvider && !allowsArchivalEmbedding(ctx.embeddingProvider.providerId, args.query, canEmbedMemoryText)
    ? null : ctx.embeddingProvider
  const results = await hybridArchivalSearch(ctx.agentId, args.query, authorized, limit)
  signal?.throwIfAborted()
  if (results.length === 0) return toolOk(`No archival entries match "${args.query}".`, {
    outcome: 'no_match',
    retrievalMode: authorized ? 'hybrid' : 'bm25',
    resultCount: 0,
  })

  // Track access for lifecycle (non-blocking)
  recordAccess(results.map((r) => r.id)).catch(() => {})

  const mode = authorized ? 'hybrid (BM25+vector)' : 'BM25-only'
  const lines = results.map((r, i) => {
    const ranks: string[] = []
    if (r.bm25Rank != null) ranks.push(`bm25:#${r.bm25Rank}`)
    if (r.vecRank != null) ranks.push(`vec:#${r.vecRank}`)
    const rankInfo = ranks.length > 0 ? ` [${ranks.join(', ')}]` : ''
    return `[${i + 1}] id=${r.id} tags=${r.tags || '(none)'}${rankInfo}\n${r.content}`
  })
  return toolOk(`Found ${results.length} archival entries (${mode}):\n\n${lines.join('\n\n---\n\n')}`, {
    outcome: 'hit',
    retrievalMode: authorized ? 'hybrid' : 'bm25',
    resultCount: results.length,
    topMatchKey: results[0]?.id,
  })
}

// ── archival_delete ──
export async function handleArchivalDelete(
  ctx: MemoryToolsContext,
  args: { id: string },
): Promise<MemoryToolResult> {
  if (typeof args.id !== 'string' || args.id.trim() === '') {
    return toolError('archival_delete requires a non-empty id string (from archival_search results)')
  }
  const ok = await archivalDelete(ctx.agentId, args.id)
  if (!ok) return toolError(`Entry ${args.id} not found.`)

  // Await any in-flight embedding before deleting vector (prevents add/delete race)
  const pending = ctx.pendingEmbeds.get(args.id)
  if (pending) await pending

  if (ctx.embeddingProvider) {
    try {
      await deleteArchivalVector(args.id)
    } catch (err: any) {
      // deleteArchivalVector does not throw on missing rows —
      // any error here is a real DB/vec issue, so log it.
      process.stderr.write(`[oc-memory] vector delete failed for ${args.id}: ${err?.message}\n`)
    }
  }
  return toolOk(`Deleted archival entry ${args.id}.`, {
    outcome: 'success',
    retrievalMode: 'none',
    resultCount: 1,
    topMatchKey: args.id,
  })
}
