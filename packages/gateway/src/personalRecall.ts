import {
  canEmbedMemoryText, GEMINI_EMBEDDING_2_DIMENSIONS, memoryGeminiProvider,
  type EmbeddingProvider,
} from '@openclaude/storage'
import { digest } from './contracts/engineRecallTopic.js'
import type { Candidate, RecallProof } from './engine/semanticIndex.js'

function unit(vector: Float32Array) {
  if (vector.length !== GEMINI_EMBEDDING_2_DIMENSIONS) throw Error('unexpected dimension')
  let norm = 0
  for (const x of vector) norm += x * x
  if (!Number.isFinite(norm) || norm <= 0) throw Error('invalid embedding')
  const length = Math.sqrt(norm)
  return vector.map(n => n / length)
}

type Provider = Pick<EmbeddingProvider, 'embed'> & { maxBatchSize: number }
type CloudHit = { file?: string }
type Cached = { until: number; vector: Float32Array }

interface Projection {
  documents: Map<string, Float32Array>
  queries: Map<string, Cached>
}
interface Lane { tail: Promise<void>; count: number }

function put<T>(map: Map<string, T>, key: string, value: T, limit: number) {
  if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value!)
  map.set(key, value)
}

// Keep only vectors and digests, not the source text, grants or selections.
// A late request holds its original projection even after a scope change.
export class PersonalRecall {
  private projections = new Map<string, Projection>()
  private lanes = new Map<string, Lane>()

  constructor(private resolve: () => Provider | null = memoryGeminiProvider) {}

  async rank(
    scope: string, query: string, rows: Candidate[], current: () => boolean, proof: RecallProof,
  ): Promise<CloudHit | null> {
    // Only the bounded Core index supplied by contextSource is eligible.
    if (!rows.length || rows.length > 200 || proof.signal?.aborted || !current() || !canEmbedMemoryText(query)) return null
    const key = digest(JSON.stringify([scope, proof.sessionId]))
    const prior = this.lanes.get(key)
    if (prior ? prior.count >= 4 : this.lanes.size >= 4) return null
    const lane = prior ?? { tail: Promise.resolve(), count: 0 }
    this.lanes.set(key, lane)
    lane.count++
    const deadline = AbortSignal.timeout(3000)
    const signal = proof.signal ? AbortSignal.any([proof.signal, deadline]) : deadline
    let stop!: () => void
    const cancelled = new Promise<null>(resolve => {
      stop = () => resolve(null)
      signal.addEventListener('abort', stop, { once: true })
    })
    // Queue only the same session and generation. Followers can reuse finished
    // vectors, but must run their own source checks. A cancelled waiter leaves
    // immediately without letting a third turn jump ahead of the active reader.
    const live = () => !signal.aborted && current()
    const work = lane.tail.then(async () => {
      if (!live()) return null
      const provider = this.resolve()
      if (!provider) return null
      const memo: Projection = this.projections.get(scope) ?? { documents: new Map(), queries: new Map() }
      put(this.projections, scope, memo, 4)
      return Promise.race([cancelled, this.search(provider, memo, query, rows, proof, signal, live)])
    }).catch(() => null)
    lane.tail = work.then(() => {
      signal.removeEventListener('abort', stop)
      lane.count--
      if (lane.count === 0) this.lanes.delete(key)
    })
    return Promise.race([work, cancelled])
  }

  private async search(
    provider: Provider, memo: Projection, query: string, rows: Candidate[], proof: RecallProof,
    signal: AbortSignal, live: () => boolean,
  ): Promise<CloudHit | null> {
    const id = digest(JSON.stringify([proof.sessionId, query]))
    const entries = rows.map(row => {
      const text = `${row.title}\n${row.hook.slice(0, 220)}`
      const key = digest(JSON.stringify([row.file, text]))
      return { row, text, key, vector: memo.documents.get(key) }
    }).filter(e => canEmbedMemoryText(e.text)).sort((a, b) => b.row.rank - a.row.rank)
    const present = new Set(entries.map(e => e.key))
    for (const key of memo.documents.keys()) if (!present.has(key)) memo.documents.delete(key)
    const cached = memo.queries.get(id)
    let q = cached && cached.until > Date.now() ? cached.vector : undefined
    const ranked: Array<{ row: Candidate; score: number }> = []
    // Bound both disk fan-out and remote disclosure. Invalid sources and
    // previously embedded entries never consume the fresh-document allowance.
    const width = Math.min(24, provider.maxBatchSize)
    if (!Number.isInteger(width) || width < 1) return null
    let remaining = 3 * 24
    for (let start = 0; start < entries.length; start += width) {
      if (!live()) return null
      const page = entries.slice(start, start + width)
      const checked = await Promise.all(page.map(e => proof.verify(e.row)))
      if (!live()) return null
      const eligible = page.filter((_, i) => checked[i])
      if (!eligible.length) continue
      const missing = eligible.filter(e => !e.vector)
      const fresh = missing.slice(0, remaining)
      if (missing.length && !fresh.length) return null
      const [docs, questions]: [Float32Array[], Float32Array[]] = await Promise.all([
        fresh.length ? provider.embed(fresh.map(e => e.text), 'document', signal) : [],
        q ? [] : provider.embed([query], 'query', signal),
      ])
      if (!live() || docs.length !== fresh.length) return null
      if (!q) {
        q = unit(questions[0]!)
        put(memo.queries, id, { until: Date.now() + 60_000, vector: q }, 16)
      }
      const vectors = docs.map(unit)
      for (const [i, entry] of fresh.entries()) {
        entry.vector = vectors[i]!
        put(memo.documents, entry.key, entry.vector, 200)
      }
      remaining -= fresh.length
      // A later turn resumes from the cached pages. An incomplete ranking
      // cannot decide a winner or override the full local fallback.
      if (missing.length > fresh.length) return null
      for (const entry of eligible) {
        const vector = entry.vector!
        let score = 0
        for (let i = 0; i < q.length; i++) score += q[i]! * vector[i]!
        ranked.push({ row: entry.row, score })
      }
    }
    ranked.sort((a, b) => b.score - a.score)
    const [first, next] = ranked
    if (!first || first.score < (next ? 0.62 : 0.68)) return {}
    if (!await proof.verify(first.row) || !live()) return {}
    // Independent evidence: a unique, user-named source from the last
    // delivered turn must also win this fresh search. Never break an exact
    // tie, promote a runner-up, or relax the absolute relevance floor.
    if (next && first.score - next.score < 0.035 &&
        (first.score <= next.score || !proof.namedLastTurn?.(first.row))) return {}
    return { file: first.row.file }
  }
}
