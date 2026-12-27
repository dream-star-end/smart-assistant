import { digest } from '../contracts/engineRecallTopic.js'

interface Candidate { file: string; title: string; hook: string; rank: number }
type Embed = (kind: 'query' | 'document', texts: string[]) =>
  Promise<{ modelId: string; vectors: number[][] } | undefined>

// An explicit identifier or requested version always takes the exact route.
// Adjacent topics ("flight refund" vs "my usual seat") are often almost
// indistinguishable in the small multilingual model without an intent check.
function personal(query: string) {
  const q = query.normalize('NFKC')
  return !/\b(?:[a-z][\w-]*[-_]\d+|v?\d+\.\d+)\b/iu.test(q)
    && /(?:(?:按|照|沿用|依照)(?:我|咱|之前|老|原|上次|往常)|惯[例常]|原先|老办法|老习惯|老一套|按原样|以往|平[时常]|通常|上[次回]|之前|以前|偏好|习惯|常用|惯用|一贯|老[样规]|照[旧常]|往常|还是按|照着|来着|还记得|说过|定的|喜欢|每次|向来|一直用|原来的|上回说|原本的)|\b(?:as usual|my usual|my preferences?|last time|previously|we agreed|remember)\b/iu.test(q)
}

// An explanation or troubleshooting request can name the same object as a
// preference without asking us to use it. Keep project/reference notes and
// exact identifiers eligible; apply this only to a verified personal note.
export function generalQuestion(query: string) {
  if (personal(query) || /我|咱|默认|偏爱|沿用|照办|惯例|\b(?:my|our|mine|we)\b/iu.test(query)) return false
  return /为什么|为何|原因|原理|怎么(?:回事|排查|解决|修复|工作)|如何(?:排查|解决|修复|工作)|什么(?:技术|机制|作用)|\b(?:why|how (?:does|do|can)|what causes|troubleshoot)\b/iu.test(query)
}

// A deliberate request to reuse a convention can be short. One complete
// subject word in exactly one title is more useful than three arbitrary
// overlapping bigrams. A generic topic or ambiguous title still needs E5.
let segmenter: Intl.Segmenter | undefined
const boilerplate = /^(?:之前|还有|原来|帮忙|帮我|上次|上回|我们|那个|这个|这次|这份|继续|如何|我的|处理|完成|修改|格式|办法|文件|项目|要求|偏好|惯例|方式|按原样|习惯|喜欢|风格|任务|数据|设置|方案|工作|内容|问题|一般|通常|现在|常用|做法|样子|规则|规矩|一下|需要|之前的|保持|还是|重新|一样|经常|平时)$/u
function distinctSubject(query: string, rows: Candidate[]) {
  if (!/(?:按|沿用|照|仍用|老规矩|习惯|惯例|偏好|喜欢|记得|来着|以前说|之前说|平时|常用)/u.test(query)) return
  segmenter ??= new Intl.Segmenter('zh', {granularity:'word'})
  const words = [...segmenter.segment(query)].map(part => part.segment)
    .filter(w => /^\p{Script=Han}{2,10}$/u.test(w) && !boilerplate.test(w))
  if (!words.length) return
  const hits = rows.filter(row => row.rank > 0 && words.some(w => row.title.includes(w)))
  if (hits.length !== 1) return
  const winner = hits[0]!
  if (rows.some(r => r !== winner && r.rank >= winner.rank)) return
  return winner.file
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

  async find(scope: string, query: string, rows: Candidate[], current = () => true) {
    if (!rows.length || !personal(query) || !current()) return
    const subject = distinctSubject(query, rows)
    if (subject || this.running) return subject
    this.running = true
    try {
      const texts = rows.map(r => `${r.title}\n${r.hook.slice(0, 220)}`)
      const key = digest(JSON.stringify([scope, texts]))
      if (this.ready?.key !== key) {
        const vectors: Float32Array[] = []
        let model = ''
        for (let i = 0; i < texts.length; i += 24) {
          if (!current()) return
          const batch = texts.slice(i, i + 24)
          const result = await this.embed('document', batch)
          if (!result || result.vectors.length !== batch.length || (model && model !== result.modelId)) return
          model = result.modelId
          vectors.push(...result.vectors.map(row => Float32Array.from(row)))
        }
        this.ready = { key, model, vectors }
      }
      if (!current()) return
      const result = await this.embed('query', [query])
      if (!result || result.modelId !== this.ready.model) {
        this.ready = undefined
        return
      }
      const q = result.vectors[0]
      if (!q) return
      const scores = this.ready.vectors.map(v => v.length === q.length
        ? v.reduce((sum, n, i) => sum + n * q[i]!, 0) : Number.NaN)
      return current() ? selectTurnFile(query, rows, scores) : undefined
    } finally {
      this.running = false
    }
  }
}
