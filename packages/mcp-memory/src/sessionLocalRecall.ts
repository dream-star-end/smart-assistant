/**
 * Only entered by an authorized deep session search. Keep any existing
 * populated provider index; never populate it from conversational text here.
 * The local fallback ranks a bounded live FTS pool and can add vector-only
 * hits solely for a verifiably local, same-owner, same-project conversation.
 */
import {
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
import type { MemoryToolsContext, MemoryToolResult } from './memoryTools.js'

type Scope = ReturnType<typeof sessionRecallScope>
type Candidate = { hit: SearchHit; text: string; vector?: Float32Array; source?: HistoryPassage }
type Check = () => Promise<MemoryToolResult | null>
type Search = {
  hits: HybridSessionResult[]
  vectors: number
  embedded: number
  local: boolean
  reason?: string
  valid?: () => boolean
}

type Env = MemoryToolsContext['sessionEnv']
function ownerId(env: Env) {
  const uid = skillIdentitySettings(env).OC_USER_ID
  return uid && /^[1-9]\d{0,18}$/.test(uid) ? `c:${uid}` : ''
}

function sameTurn(key: string, env: Env) {
  return key === (policySessionKey(env) ?? '')
}

async function explicit(key: string, env: Env) {
  if (!isManagedAgentRuntime(undefined, env)) return true
  if (!key) return false
  const policy = await readMemoryTurnPolicy(key)
  return policy.allowed && policy.reason === 'explicit_continuity'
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
  const lexical = new Map(base.map(h => [h.sessionId, h]))
  return reciprocalRankFusion([...lexical.keys()], vectorIds).slice(0, limit).map(rank => {
    const hit = lexical.get(rank.id) ?? winners.get(rank.id)!.hit
    return { ...hit, score: rank.score, bm25Rank: rank.bm25Rank, vecRank: rank.vecRank }
  })
}

function poolOf(base: SearchHit[], passages: HistoryPassage[]): Candidate[] {
  const visible = base.slice(0, 8)
    .filter(h => h.channel === 'webchat' && scanMemoryContent(h.snippet).ok &&
      classifyMemoryTurnPolicy(h.snippet, h.channel).allowed)
    .map(hit => ({ hit, text: hit.snippet.replace(/<\/?mark>/g, '').slice(0, 640) }))
  return [...visible, ...passages.map(source => ({ hit: source.hit, text: source.text, vector: source.vector, source }))]
}

async function scoreLocal(
  query: string, candidates: Candidate[], model: MarkdownHybridEmbedder, budget: SearchBudget, check: Check,
) {
  const [vector] = await budget.run(signal => model.embed([query.slice(0, 640)], 'query', signal))
  const fresh = candidates.filter(c => !c.vector)
  if (fresh.length) {
    if (await check()) throw new Error('history access revoked')
    const results = await budget.run(signal => model.embed(fresh.map(c => c.text), 'document', signal))
    if (results.length !== fresh.length) throw new Error('incomplete batch')
    fresh.forEach((candidate, i) => {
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

async function localSearch(
  ctx: MemoryToolsContext, key: string, query: string, limit: number, scope: Scope, check: Check,
): Promise<Search> {
  const env = ctx.sessionEnv
  const readVisibleSessions = () => lexical(env, key, ctx.agentId, query, Math.max(limit, 8), scope)
  const base = await readVisibleSessions()
  const budget = new SearchBudget(ctx.sessionBudgetMs)
  try {
    if (!scanMemoryContent(query).ok) return plain(base, limit, 'unsafe_query')
    if (!base.length && !scope.current()) return plain(base, limit, 'no_local_candidates')
    const model = ctx.sessionEmbedder === undefined
      ? await budget.run(() => loadLocalOnnxEmbedder()) : ctx.sessionEmbedder
    if (!model) return plain(base, limit, 'model_unavailable')
    // Master-backed client_sessions are not authoritative in a local tool
    // process. In that topology only re-rank the already-visible FTS pool.
    const allowed = !semanticMasterBase(env) && !semanticMasterBase() && await explicit(key, env)
    const window = allowed && scope.window(model.modelId, model.dimensions)
    const candidates = poolOf(base, window ? window.passages : [])
    if (!candidates.length) return plain(base, limit, 'no_local_candidates')
    if (!sameTurn(key, env) || await check()) return plain([], limit)
    const scores = await scoreLocal(query, candidates, model, budget, check)
    // Re-read rather than trust a snippet cached before asynchronous inference.
    const live = await readVisibleSessions()
    if (await check() || !sameTurn(key, env)) return plain([], limit)
    const current = window && await explicit(key, env) ? window : undefined
    if (current) current.commit()
    const ids = scores.vectorIds.filter(id => {
      const winner = scores.winners.get(id)!
      if (winner.source) return current?.valid(winner.source)
      return live.some(h => h.sessionId === id && h.snippet === winner.hit.snippet)
    })
    const hits = fuse(live, scores.winners, ids, limit)
    return {
      hits, vectors: hits.filter(h => h.vecRank !== null).length,
      embedded: scores.embedded, local: true,
      valid: () => hits.every(hit => {
        const source = scores.winners.get(hit.sessionId)?.source
        return hit.bm25Rank !== null || !!(source && current?.valid(source))
      }),
    }
  } catch {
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
  const bound = (result: Search) => ({
    ...result, valid: () => sameTurn(key, env) && ownerId(env) === owner && (currentProjectId(env) ?? '') === project &&
      result.hits.every(scope.visible) && (!result.valid || result.valid()),
  })
  if (ctx.embeddingProvider && hasPersistentSessionVectors(db)) {
    const hits = (await hybridSessionSearch(query, ctx.embeddingProvider, limit, agent)).filter(h => scope.visible(h))
    return bound({ hits, vectors: hits.filter(h => h.vecRank !== null).length, embedded: 0, local: false })
  }
  if (agent !== ctx.agentId) return bound(plain(await lexical(env, key, agent, query, limit, scope), limit))
  return bound(await localSearch(ctx, key, query, limit, scope, check))
}
