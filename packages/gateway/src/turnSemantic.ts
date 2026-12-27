import { digest } from './contracts/engineRecallTopic.js'
import { embedLocalForRecall } from './qmdEmbedLocal.js'

interface Candidate { file: string; title: string; hook: string; rank: number }
type Embed = (kind: 'query' | 'document', texts: string[]) =>
  Promise<{ modelId: string; vectors: number[][] } | undefined>

// An explicit identifier or requested version always takes the exact route.
// Adjacent topics ("flight refund" vs "my usual seat") are often almost
// indistinguishable in the small multilingual model without an intent check.
function personal(query: string) {
  const q = query.normalize('NFKC')
  return !/\b(?:[a-z][\w-]*[-_]\d+|v?\d+\.\d+)\b/iu.test(q)
    && /(?:平[时常]|通常|上[次回]|之前|以前|偏好|习惯|常用|惯用|一贯|老[样规]|照[旧常]|往常|还是按|照着|来着|还记得|说过|定的|喜欢|每次|向来)|\b(?:as usual|my usual|my preferences?|last time|previously|we agreed|remember)\b/iu.test(q)
}

/** Only an unambiguous personal match can add ONE pointer. The output is
 * still subject to the live file scan, expiry and turn ownership checks. */
export function selectTurnFile(query: string, rows: Candidate[], scores: number[]) {
  if (!personal(query) || !rows.length || rows.length !== scores.length || scores.some(n => !Number.isFinite(n))) return
  const ranked = rows.map((row, i) => ({ row, score: scores[i]! })).sort((a, b) => b.score - a.score)
  const first = ranked[0]!
  const chinese = /\p{Script=Han}/u.test(query)
  const floor = chinese ? 0.865 : 0.815
  if (first.score < floor || (ranked.length === 1 && first.score < floor + 0.02)) return
  if (ranked[1] && first.score - ranked[1].score < 0.006) return
  return first.row.file
}

// The warm pipeline owns its eviction and serializes inference. Keep only the
// most recent authorized index projection (no query, body, path or decision).
// A cold pass may prime documents but must not queue a backlog of late queries.
export class TurnSemanticIndex {
  private ready?: { key: string; model: string; vectors: Float32Array[] }
  private running = false

  constructor(private embed: Embed) {}

  async find(scope: string, query: string, rows: Candidate[]) {
    if (this.running || !rows.length || !personal(query)) return
    this.running = true
    try {
      const texts = rows.map(r => `${r.title}\n${r.hook.slice(0, 220)}`)
      const key = digest(JSON.stringify([scope, texts]))
      if (this.ready?.key !== key) {
        const vectors: Float32Array[] = []
        let model = ''
        for (let i = 0; i < texts.length; i += 24) {
          const batch = texts.slice(i, i + 24)
          const result = await this.embed('document', batch)
          if (!result || result.vectors.length !== batch.length || (model && model !== result.modelId)) return
          model = result.modelId
          vectors.push(...result.vectors.map(row => Float32Array.from(row)))
        }
        this.ready = { key, model, vectors }
      }
      const result = await this.embed('query', [query])
      if (!result || result.modelId !== this.ready.model) {
        this.ready = undefined
        return
      }
      const q = result.vectors[0]
      if (!q) return
      const scores = this.ready.vectors.map(v => v.length === q.length
        ? v.reduce((sum, n, i) => sum + n * q[i]!, 0) : Number.NaN)
      return selectTurnFile(query, rows, scores)
    } finally {
      this.running = false
    }
  }
}

const index = new TurnSemanticIndex(embedLocalForRecall)
export const findTurnFile = index.find.bind(index)
