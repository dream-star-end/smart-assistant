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

// Volatile, one authorization generation, no question text, results or
// permissions. A retry must reproduce the session, query and live sources.
export class PersonalRecall {
  private scope = ''
  private documents = new Map<string, Float32Array>()
  private queries = new Map<string, Cached>()
  private busy = false

  constructor(private resolve: () => Provider | null = memoryGeminiProvider) {}

  async rank(
    scope: string, query: string, rows: Candidate[], current: () => boolean, proof: RecallProof,
  ): Promise<CloudHit | null> {
    if (this.busy || !current() || !canEmbedMemoryText(query)) return null
    const provider = this.resolve()
    if (!provider) return null
    if (scope !== this.scope) {
      this.scope = scope
      this.documents.clear()
      this.queries.clear()
    }
    this.busy = true
    try {
      const id = digest(JSON.stringify([proof.sessionId, query]))
      const entries = rows.map(row => {
        const text = `${row.title}\n${row.hook.slice(0, 220)}`
        return { row, text, key: digest(JSON.stringify([row.file, text])) }
      }).filter(e => canEmbedMemoryText(e.text))
      const live = new Set(entries.map(e => e.key))
      for (const key of this.documents.keys()) if (!live.has(key)) this.documents.delete(key)
      const fresh = entries.filter(e => !this.documents.has(e.key))
        .sort((a,b) => b.row.rank - a.row.rank).slice(0, Math.min(24, provider.maxBatchSize))
      const checked = await Promise.all(fresh.map(e => proof.verify(e.row)))
      const page = fresh.filter((_,i) => checked[i])
      if ((!page.length && !this.documents.size) || !current()) return null
      const deadline = AbortSignal.timeout(3000)
      const signal = proof.signal ? AbortSignal.any([proof.signal, deadline]) : deadline
      signal.throwIfAborted()
      const cached = this.queries.get(id)
      const [docs, q] = await Promise.all([
        page.length ? provider.embed(page.map(e => e.text), 'document', signal) : [],
        cached && cached.until > Date.now() ? cached.vector :
          provider.embed([query], 'query', signal).then(v => unit(v[0]!)),
      ])
      if (signal.aborted || !current() || docs.length !== page.length) return null
      const vectors = docs.map(unit)
      for (const [i, entry] of page.entries()) this.documents.set(entry.key, vectors[i]!)
      if (this.queries.size >= 16) this.queries.delete(this.queries.keys().next().value!)
      this.queries.set(id, { until: cached && cached.until > Date.now() ? cached.until : Date.now() + 60_000, vector: q })
      const ranked: Array<{ row: Candidate; score: number }> = []
      for (const entry of entries) {
        const vector = this.documents.get(entry.key)
        if (!vector) continue
        let score = 0
        for (let i = 0; i < q.length; i++) score += q[i]! * vector[i]!
        ranked.push({ row: entry.row, score })
      }
      ranked.sort((a,b) => b.score - a.score)
      const [first, next] = ranked
      if (!first || first.score < (next ? 0.62 : 0.68) || (next && first.score - next.score < 0.035)) return {}
      return await proof.verify(first.row) && current() ? { file: first.row.file } : {}
    } catch {
      return null
    } finally {
      this.busy = false
    }
  }
}
