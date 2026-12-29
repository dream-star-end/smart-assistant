/**
 * Only entered by an authorized deep session search. Personal cloud rank
 * uses verified user turns only. Unproven FTS snippets may be scored by the
 * offline fallback, never sent to a remote provider.
 */
import { createLimitRegistry } from '@openclaude/kernel'
import {
  canEmbedMemoryText, isPersonalMemoryRuntime, memoryGeminiProvider,
  classifyMemoryTurnPolicy, getSessionsDb, hasPersistentSessionVectors, hybridSessionSearch, isManagedAgentRuntime,
  readMemoryTurnPolicy, reciprocalRankFusion, scanMemoryContent, searchSessions, sessionRecallScope,
  type HistoryPassage, type HybridSessionResult, type SearchHit,
} from '@openclaude/storage'
import {
  loadLocalOnnxEmbedder, selectHybridSemanticFiles,
  type MarkdownHybridEmbedder, type MarkdownSearchHit,
} from './markdownHybridIndex.js'
import { currentProjectId, policySessionKey, semanticMasterBase, skillIdentitySettings } from './memoryRuntimeSettings.js'
import { SearchBudget } from './searchBudget.js'
import { masterProofReader } from './sessionMasterProof.js'
import type { MemoryToolsContext, MemoryToolResult } from './memoryTools.js'

const limits = createLimitRegistry()
const cloudTime = 'mcp_memory.session_search.gemini_ms'
limits.register({
  id: cloudTime, domain: 'mcp_memory.session_search', tier: 'L2_budget', unit: 'ms',
  owner: 'mcp-memory', tunable: true, onHit: 'backpressure', value: 30_000,
  rationale: 'Reserve time for offline fallback within the existing interactive history search deadline',
})

type Scope = ReturnType<typeof sessionRecallScope>
type Window = NonNullable<ReturnType<Scope['window']>> & { renew?: () => Promise<boolean> }
type Candidate = { hit: SearchHit; text: string; vector?: Float32Array; source?: HistoryPassage }
type Check = () => Promise<MemoryToolResult | null>
type Search = {
  hits: HybridSessionResult[]
  vectors: number
  embedded: number
  local: boolean
  gemini?: boolean
  reason?: string
  valid?: (afterSummary?: boolean) => Promise<boolean>
}

type Env = MemoryToolsContext['sessionEnv']
function ownerId(env: Env) {
  const uid = skillIdentitySettings(env).OC_USER_ID
  return uid && /^[1-9]\d{0,18}$/.test(uid) ? `c:${uid}` : ''
}

const PERSONAL_DM_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])

function channelFromSessionKey(key: string): string {
  const m = /^agent:[^:]+:([^:]+):dm:[^:]+$/u.exec(key)
  return m && PERSONAL_DM_CHANNELS.has(m[1]!) ? m[1]! : 'webchat'
}

function sameTurn(key: string, env: Env) {
  return key === (policySessionKey(env) ?? '')
}

async function explicit(key: string, env: Env, remote = false) {
  if (!remote && !isManagedAgentRuntime(undefined, env)) return true
  if (!key) return false
  const policy = await readMemoryTurnPolicy(key)
  // Align with outer deep policy (memorySearchPolicyError('deep')): allow
  // explicit_continuity, on_demand_session, and inherited_parent_allow (subagents).
  return Boolean(policy?.allowed && policy.reason !== 'on_demand_core' && policy.reason !== 'inherited_parent_core')
}

function cosine(a: Float32Array, b: Float32Array, dimensions: number) {
  if (a.length !== dimensions || b.length !== dimensions) throw new Error('invalid shape')
  let dot = 0
  let left = 0
  let right = 0
  for (let i = 0; i < dimensions; i++) {
    dot += a[i]! * b[i]!
    left += a[i]! ** 2
    right += b[i]! ** 2
  }
  const value = dot / Math.sqrt(left * right)
  if (!Number.isFinite(value)) throw new Error('invalid vector')
  return value
}

function admission(query: string, model: string, scores: Map<string, number>) {
  const hits = [...scores].map(([path, vecScore]): MarkdownSearchHit => ({
    path, vecScore, chunkId: path, label: '', headingPath: '', excerpt: '',
    size: 0, startOffset: 0, endOffset: 0, score: 0, bm25Rank: null, bm25Score: null, vecRank: null,
  }))
  return selectHybridSemanticFiles(query, hits, model).map(h => h.path)
}

function fuse(base: SearchHit[], winners: Map<string, Candidate>, vectorIds: string[], limit: number) {
  // The local history window is deliberately incomplete. Do not let its
  // recency bias evict a verified lexical hit. Reorder the visible page and
  // fill vacant slots only; a lexical miss can still recover a semantic page.
  const lexical = new Map(base.slice(0, limit).map(h => [h.sessionId, h]))
  let free = limit - lexical.size
  const admitted = vectorIds.filter(id => {
    if (lexical.has(id)) return true
    if (!free) return false
    free--
    return true
  })
  return reciprocalRankFusion([...lexical.keys()], admitted).map(rank => {
    const hit = lexical.get(rank.id) ?? winners.get(rank.id)!.hit
    return { ...hit, score: rank.score, bm25Rank: rank.bm25Rank, vecRank: rank.vecRank }
  })
}

function poolOf(base: SearchHit[], passages: HistoryPassage[]): Candidate[] {
  const visible = base.slice(0, 8)
    .filter(h => PERSONAL_DM_CHANNELS.has(h.channel) &&
      (h.channel === 'webchat' || h.sessionId.includes(`:${h.channel}:dm:`)) &&
      scanMemoryContent(h.snippet).ok &&
      classifyMemoryTurnPolicy(h.snippet, h.channel).allowed)
    .map(hit => {
      const cleanSnippet = hit.snippet.replace(/<\/?mark>/g, '')
      const safeTitle = hit.title && hit.title !== '(untitled)' && hit.title !== hit.peerId &&
        scanMemoryContent(hit.title).ok && !cleanSnippet.includes(hit.title) ? `${hit.title}\n` : ''
      return { hit, text: `${safeTitle}${cleanSnippet}`.slice(0, 640) }
    })
  return [...visible, ...passages.map(source => ({ hit: source.hit, text: source.text, vector: source.vector, source }))]
}

async function scoreWindow(
  query: string, candidates: Candidate[], model: MarkdownHybridEmbedder, budget: SearchBudget, check: Check,
  batchSize = candidates.length,
) {
  const [vector] = await budget.run(signal => model.embed([query.slice(0, 640)], 'query', signal))
  const fresh = candidates.filter(c => !c.vector)
  for (let start = 0; start < fresh.length; start += batchSize) {
    const batch = fresh.slice(start, start + batchSize)
    if (await check()) throw new Error('history access revoked')
    const results = await budget.run(signal => model.embed(batch.map(c => c.text), 'document', signal))
    if (results.length !== batch.length) throw new Error('incomplete batch')
    batch.forEach((candidate, i) => {
      candidate.vector = results[i]
      if (candidate.source) candidate.source.vector = results[i]
    })
  }
  const scores = new Map<string, number>()
  const winners = new Map<string, Candidate>()
  for (const item of candidates) {
    const score = cosine(vector!, item.vector!, model.dimensions)
    const id = item.hit.sessionId
    if (score > (scores.get(id) ?? Number.NEGATIVE_INFINITY)) {
      scores.set(id, score)
      winners.set(id, item)
    }
  }
  return { winners, vectorIds: admission(query, model.modelId, scores), embedded: fresh.length }
}

function plain(base: SearchHit[], limit: number, reason?: string): Search {
  return { hits: fuse(base, new Map(), [], limit), reason, vectors: 0, embedded: 0, local: false }
}

function lexical(env: Env, key: string, agent: string, query: string, limit: number, scope: Scope) {
  if (!sameTurn(key, env)) throw new Error('session changed')
  return searchSessions(query, limit, agent).then(rows => rows.filter(row => scope.visible(row)))
}

async function renew(window: Window | undefined, key: string, env: Env) {
  if (!window || !await explicit(key, env, !!window.renew)) return
  if (!window.renew || await window.renew()) return window
}

function finalize(
  live: SearchHit[], scores: Awaited<ReturnType<typeof scoreWindow>>, current: Window | undefined, limit: number,
): Search {
  current?.commit()
  const ids = scores.vectorIds.filter(id => {
    const winner = scores.winners.get(id)!
    if (winner.source) return current?.valid(winner.source)
    return live.some(h => h.sessionId === id && h.snippet === winner.hit.snippet)
  })
  const hits = fuse(live, scores.winners, ids, limit)
  const additions = hits.filter(hit => hit.bm25Rank === null)
  return {
    hits, vectors: hits.filter(h => h.vecRank !== null).length,
    embedded: scores.embedded, local: true,
    async valid(afterSummary) {
      // Rendering old BM25 summaries can itself await disk I/O.
      if (afterSummary && additions.length && current?.renew && !await current.renew()) return false
      return additions.every(hit => {
        const source = scores.winners.get(hit.sessionId)?.source
        return !!(source && current?.valid(source))
      })
    },
  }
}

async function historyWindow(
  ctx: MemoryToolsContext, model: MarkdownHybridEmbedder, scope: Scope, budget: SearchBudget,
  remote: boolean, authorized: () => Promise<boolean>,
): Promise<Window | undefined> {
  if (!await authorized()) return
  if (!remote) return scope.window(model.modelId, model.dimensions)
  const env = ctx.sessionEnv
  const prove = masterProofReader(env, budget, ctx.agentId, ownerId(env), currentProjectId(env) ?? '', authorized)
  return scope.masterWindow(model.modelId, model.dimensions, prove)
}

/** A provider failure discards the entire score set. The caller can start
 * E5 again in a different vector space under the same outer clock. */
async function geminiSearch(
  ctx: MemoryToolsContext, key: string, query: string, limit: number, scope: Scope,
  budget: SearchBudget, remote: boolean, authorized: () => Promise<boolean>, readVisible: () => Promise<SearchHit[]>,
): Promise<Search | undefined> {
  if (!canEmbedMemoryText(query) || !classifyMemoryTurnPolicy(query, channelFromSessionKey(key)).allowed) return
  const provider = memoryGeminiProvider(ctx.sessionEnv)
  if (!provider) return
  const cap = limits.resolve(cloudTime)
  const clock = new SearchBudget(ctx.sessionBudgetMs === undefined ? cap : Math.min(cap, ctx.sessionBudgetMs * 0.6))
  const model: MarkdownHybridEmbedder = {
    modelId: `${provider.providerId}:${provider.backendId}:${provider.modelId}`,
    dimensions: provider.dimensions,
    embed: (texts, kind, outer) => clock.run(signal =>
      provider.embed(texts, kind, outer ? AbortSignal.any([outer, signal]) : signal)),
  }
  const view = await historyWindow(ctx, model, scope, budget, remote, authorized)
  if (!view || !await authorized()) return
  // No FTS snippet, title, or assistant message enters this pool. The
  // storage view caps fresh user turns at eight and binds their revisions.
  const passages = view.passages.filter(p => canEmbedMemoryText(p.text) && view.valid(p))
  if (!passages.length) {
    view.commit()
    return
  }
  const candidates = poolOf([], passages)
  const scores = await scoreWindow(query, candidates, model, budget, async () => {
    // The first request embeds only the query. Recheck after that await and
    // before the document batch, not just before saving its result.
    if (!await renew(view, key, ctx.sessionEnv) || !await authorized() ||
      passages.some(p => !p.vector && !view.valid(p))) throw new Error('history access revoked')
    return null
  }, provider.maxBatchSize)
  const live = await readVisible()
  const current = await renew(view, key, ctx.sessionEnv)
  if (!current || !await authorized()) return plain([], limit)
  // local=true still denotes the scoped cache: a vector-only match never
  // grants the caller permission to unfold the entire conversation.
  return { ...finalize(live, scores, current, limit), gemini: true }
}

function historyBudget(ctx: MemoryToolsContext, personal: boolean) {
  return personal ? SearchBudget.lookup(ctx.sessionBudgetMs, ctx.sessionSignal)
    : new SearchBudget(ctx.sessionBudgetMs, undefined, ctx.sessionSignal)
}

async function scopedSearch(
  ctx: MemoryToolsContext, key: string, query: string, limit: number, scope: Scope, check: Check,
  bound: () => boolean, personal: boolean,
): Promise<Search> {
  const env = ctx.sessionEnv
  const readVisibleSessions = () => lexical(env, key, ctx.agentId, query, Math.max(limit, 8), scope)
  let base = await readVisibleSessions()
  const budget = historyBudget(ctx, personal)
  try {
    if (!scanMemoryContent(query).ok) return plain(base, limit, 'unsafe_query')
    // A reduced connection env can remove authority, never turn it into local trust.
    const remote = !!(semanticMasterBase(env) || semanticMasterBase())
    if (!base.length && !scope.current() && !remote) return plain(base, limit, 'no_local_candidates')
    if (personal && ownerId(env) && await explicit(key, env, true)) {
      const allowed = async () => bound() && await explicit(key, env, true) && !await check() && bound()
      try {
        const found = await geminiSearch(ctx, key, query, limit, scope, budget, remote, allowed, readVisibleSessions)
        if (found) return found
      } catch {
        ctx.sessionSignal?.throwIfAborted()
        if (!await allowed()) return plain([], limit)
        base = await readVisibleSessions()
      }
    }
    const model = ctx.sessionEmbedder === undefined
      ? await budget.run(() => loadLocalOnnxEmbedder()) : ctx.sessionEmbedder
    if (!model) return plain(base, limit, 'model_unavailable')
    const authorized = async () => bound() && await explicit(key, env, remote) && bound()
    const window = await historyWindow(ctx, model, scope, budget, remote, authorized)
    const candidates = poolOf(base.slice(0, limit), window?.passages ?? [])
    if (!candidates.length) {
      // An empty, verified page may still invalidate old vectors or move the
      // bounded cursor past a page of unrelated chats. No vectors are inserted.
      if (window?.renew && bound()) window.commit()
      return plain(base, limit, 'no_local_candidates')
    }
    if (!sameTurn(key, env) || await check()) return plain([], limit)
    const scores = await scoreWindow(query, candidates, model, budget, async () => {
      if (window && !await authorized()) throw new Error('history access revoked')
      return check()
    })
    // Re-read rather than trust a snippet cached before asynchronous inference.
    const live = await readVisibleSessions()
    if (await check() || !sameTurn(key, env)) return plain([], limit)
    const current = await renew(window, key, env)
    if (!bound()) return plain([], limit)
    return finalize(live, scores, current, limit)
  } catch {
    ctx.sessionSignal?.throwIfAborted()
    return plain(await readVisibleSessions(), limit, budget.signal.aborted ? 'semantic_timeout' : 'local_unavailable')
  }
}

export async function retrieveSessions(
  ctx: MemoryToolsContext, query: string, agent: string, limit: number, check: Check,
): Promise<Search> {
  const db = await getSessionsDb()
  const env = ctx.sessionEnv
  const key = policySessionKey(env) ?? ''
  const owner = ownerId(env)
  const project = currentProjectId(env) ?? ''
  const scope = sessionRecallScope(db, { agentId: agent, key, owner, project })
  const current = () => sameTurn(key, env) && ownerId(env) === owner && (currentProjectId(env) ?? '') === project
  const bound = (result: Search) => ({
    ...result, valid: async (afterSummary?: boolean) => current() && (!result.gemini || await explicit(key, env, true)) &&
      (!result.valid || await result.valid(afterSummary)) &&
      current() && result.hits.every(scope.visible),
  })
  // Legacy sessions_vec rows do not carry a per-turn proof. A reduced
  // connection environment must not re-enable the daemon's provider.
  const personal = isPersonalMemoryRuntime(env) || isPersonalMemoryRuntime()
  if (!personal && ctx.embeddingProvider && hasPersistentSessionVectors(db)) {
    const hits = (await hybridSessionSearch(query, ctx.embeddingProvider, limit, agent)).filter(h => scope.visible(h))
    return bound({ hits, vectors: hits.filter(h => h.vecRank !== null).length, embedded: 0, local: false })
  }
  if (agent !== ctx.agentId) return bound(plain(await lexical(env, key, agent, query, limit, scope), limit))
  return bound(await scopedSearch(ctx, key, query, limit, scope, check, current, personal))
}
