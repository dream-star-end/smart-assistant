import { digest } from '../contracts/engineRecallTopic.js'

export interface Candidate {
  file: string; title: string; hook: string; rank: number
  /** Opaque version of this specific source; not part of the model projection. */
  feedbackVersion?: string
}
export interface RecallProof {
  observe?: (event: 'query_request' | 'document_request' | 'document_join' | 'rate_limited' |
    'rate_wait' | 'rate_deferred' | 'decision_request' | 'decision_unavailable' | 'query_failed' |
    'document_failed' | 'decision_accepted' | 'decision_rejected' | 'cancelled' | 'deadline' |
    'primary_match' | 'primary_unavailable' | 'primary_abstained' | 'local_attempt') => void
  sessionId: string
  /** An ordinary work request requires positive independent evidence, never E5 alone. */
  implicit?: boolean
  verify(row: Candidate): Promise<boolean>
  signal?: AbortSignal
  namedLastTurn?(row: Candidate): boolean
}
type Primary = (
  scope: string, query: string, rows: Candidate[], current: () => boolean, proof: RecallProof,
) => Promise<{ file?: string } | null>
type Embed = (kind: 'query' | 'document', texts: string[]) =>
  Promise<{ modelId: string; vectors: number[][] } | undefined>

// A user asking to reuse a preference can be much more specific than a
// request to search old chats. This is only a decision about a Core hint:
// never persist a stronger turn policy or enable history/archives here.
const reuseConvention = /(?:按(?:照)?|依照|沿用|照|根据|遵循|符合)(?:我(?:们)?|咱们?)?的?(?:一贯|惯常|平[时常]|惯用|往常|上[次回]|以前|之前|原[来先]|老(?:样子|规矩|习惯|办法|一套))|(?:按(?:照)?|照|依照|沿用|符合|根据)(?:我(?:们)?|咱们?)的?[\p{Script=Han}]{0,5}(?:喜好|口味|习惯|偏好|惯例|规矩)|(?:我(?:们)?|咱们?)(?:平[时常]|惯常|一贯|原先|惯用|常用|向来|以往|通常|之前定的|以前说过)|(?:上次|之前|以前)(?:我(?:们)?)?(?:说过|定过|约定|交代过)|照旧|老样子|(?:哪[些个种款]|什么).{0,14}我(?:还|最|更)(?:想|希望|喜欢|偏爱)|(?:几点|哪个|哪种|怎么|多少|谁|什么).{0,8}来着|\b(?:as usual|(?:use|follow|keep) (?:my|our) (?:usual|normal|preferred)|(?:my|our) usual|as (?:we agreed|before|last time))\b/iu
const metalinguistic = /翻译|(?:解释|改写|朗读|复述|拼写)(?:一下)?(?:这段话|这句话|下文|以下|[：:“"「])|(?:这个词|什么意思|的含义)|\b(?:translate|define|rephrase)\b/iu

// Distinguish questions about the speaker's own established behaviour
// from generic "usually" questions and from a problem's history.
const speakerHistory = /(?:我(?:们)?|咱们?)(?:从前|以前|过去|以往|之前|原来|往[常日]|上[次回]|每[次回逢]|历来|一般|经常|总是)|\b(?:i|we) (?:used to|normally|typically|usually|always|previously)\b/iu
const asksAboutRoutine = /[?？]|哪|什么|几|多少|多久|怎么|如何|何时|提醒|还记得|来着|\b(?:how|when|where|which|what)\b/iu
const explanation = /为什么|为何|原因|原理|怎么回事|怎么办|有什么区别|(?:怎么|怎样|如何)(?:排查|修复|解决)|\b(?:why|how (?:do i|to|can i) (?:troubleshoot|fix|diagnose))\b/iu
function reuseRequested(query: string) {
  if (metalinguistic.test(query) || explanation.test(query)) return false
  return reuseConvention.test(query) || (speakerHistory.test(query) && asksAboutRoutine.test(query))
}

export function wantsPersonalRecall(query: string, policy: { allowed: boolean; reason: string }): boolean {
  if (!policy.allowed) return false
  if (policy.reason === 'explicit_continuity') return true
  return policy.reason === 'on_demand_session' && reuseRequested(query.slice(0, 320).normalize('NFKC'))
}

// An implicit query is a bounded work order, never a general discussion,
// pasted material, exact identifier, troubleshooting or a history grant.
// Look for intent across clauses. A request can begin with the situation
// and put the actual work after a comma, without "as usual" or "last time".
const commission = /帮我(?:们)?|给我(?:们)?|替我|为我|陪我|我(?:想|需要|准备|打算)|\b(?:for me|help me|i need|i'd like)\b/iu
const deliverable = /(?:^|[，。；,;]\s*)(?:请|麻烦|先|重新|直接|现在|需要|再|能否|可以|你)*(?:(?:为|给|向|把|将|针对|跟|用|按|准备给).{1,32}?)?(?:起草|写|整理|制作|做|设计|安排|生成|规划|拟|列|汇总|推荐|排版|润色|准备|导出|审阅|审查|挑|选购|预订|绘制|优化|搭建|编排|改造|重构|制定|发一|约一)|^(?:please\s+)?(?:draft|prepare|write|compose|design|summarize|plan|schedule|format|review|organize|recommend|create)\b/iu
const situatedQuestion = /[，,。；;].{0,32}(?:该|怎么|怎样|如何|哪种|选哪|能不能|要不要)/u
// A standalone conversion or an explicit one-off override is not a
// request to apply a stored routine, even if its title is quoted verbatim.
function selfContained(query: string) {
  return /(?:本次|本轮|这次|此处|本篇|这份|今天|此次).{0,10}(?:只按|仅按|只用|仅用|破例|改用|不要沿用)|\b(?:for this (?:task|one|report) only|this time only)\b/iu.test(query)
    || (metalinguistic.test(query) && !reuseConvention.test(query) && !/还记得|保存的|记忆中|我的偏好/u.test(query))
}
export function implicitMemoryTask(query: string, policy: { allowed: boolean; reason: string }): boolean {
  if (!policy.allowed || policy.reason !== 'on_demand_session' || query.length > 800) return false
  const q = query.normalize('NFKC').trim()
  if (q.length < 6 || selfContained(q) || explanation.test(q) || generalQuestion(q) ||
      /原文|原话|逐字|怎么记的|一字不改|原样(?:发|抄|读|给|贴)|\bverbatim\b/iu.test(q)) return false
  const lines = q.split(/\r?\n/)
  if (lines.length > 6 || /```|<\/?[a-z][a-z0-9]*(?:\s[^>]*)?>/i.test(q)) return false
  const head = q.slice(0, 320)
  if (!commission.test(head) && !deliverable.test(head) && !situatedQuestion.test(head)) return false
  return !/(?:仅根据|仅使用|只用下文|无需参考|不参考|别参考|忘掉|不要记|不使用记忆|独立完成|\b(?:ignore|forget)\b)/iu.test(q)
}

// An explicit identifier or requested version always takes the exact route.
// Adjacent topics ("flight refund" vs "my usual seat") are often almost
// indistinguishable in the small multilingual model without an intent check.
function personal(query: string) {
  const q = query.normalize('NFKC')
  if (selfContained(q)) return false
  return !metalinguistic.test(q) && !explanation.test(q) && !/\b(?:[a-z][\w-]*[-_]\d+|v?\d+\.\d+)\b/iu.test(q)
    && (reuseRequested(q) || /(?:(?:按|照|沿用|依照)(?:我|咱|之前|老|原|上次|往常)|惯[例常]|原先|老办法|老习惯|老一套|按原样|以往|平[时常]|通常|上[次回]|之前|以前|偏好|习惯|常用|惯用|一贯|老[样规]|照[旧常]|往常|还是按|照着|来着|还记得|说过|定的|喜欢|每次|向来|一直用|原来的|上回说|原本的)|\b(?:as usual|my usual|my preferences?|last time|previously|we agreed|remember)\b/iu.test(q))
}

// An explanation or troubleshooting request can name the same object as a
// preference without asking us to use it. Keep project/reference notes and
// exact identifiers eligible; apply this only to a verified personal note.
export function generalQuestion(query: string) {
  if (selfContained(query)) return true
  if (personal(query) || /我|咱|默认|偏爱|沿用|照办|惯例|\b(?:my|our|mine|we)\b/iu.test(query)) return false
  return /为什么|为何|原因|原理|(?:怎么|如何)(?:回事|排查|解决|修复|工作|换算|计算|区分|辨别)|(?:什么|哪些)(?:技术|机制|作用|区别|差别|不同|原理|联系)|\b(?:why|how (?:does|do|can)|what causes|difference between|how to convert|troubleshoot)\b/iu.test(query)
}

// A deliberate request to reuse a convention can be short. One complete
// subject word in exactly one title is more useful than three arbitrary
// overlapping bigrams. A generic topic or ambiguous title still needs ranking.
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
  if (!personal(query) || !rows.length || rows.length !== scores.length) return
  const winner = localWinner(query, scores)
  return winner && rows[winner.index]!.file
}

function localWinner(query: string, scores: number[]) {
  if (!scores.length || scores.some(n => !Number.isFinite(n))) return
  const ranked = scores.map((score, index) => ({ index, score })).sort((a, b) => b.score - a.score)
  const first = ranked[0]!
  const floor = /\p{Script=Han}/u.test(query) ? 0.865 : 0.815
  if (first.score < floor || (ranked.length === 1 && first.score < floor + 0.02)) return
  const gap = ranked[1] ? first.score - ranked[1].score : Number.POSITIVE_INFINITY
  if (gap < 0.006) return
  return { index: first.index, gap }
}

// Remove only an isolated instruction to reuse a routine, never a clause
// naming its subject. This second view is local and can veto, not promote.
const routineAside = /^(?:还|还是)?(?:照旧|老样子|(?:按(?:照)?|照|沿用|根据)(?:我(?:们)?|咱们?)?(?:平时|往常|之前|原来)?的?(?:老规矩|喜好|老?习惯|惯例|偏好|老办法|老样子)|as usual|as before)$/iu
function topicOnly(query: string) {
  const clauses = query.split(/[，,；;]/u)
  const focused = clauses.filter(part => !routineAside.test(part.trim()))
  if (focused.length === clauses.length) return
  const text = focused.join('，').trim()
  return /[\p{L}\p{N}]{2}/u.test(text) ? text : undefined
}

type Page = { key: string; vectors: Float32Array[] }
type Projection = { scope: string; model: string; pages: Page[] }
type Lookup = {
  id: string
  owner?: string
  live: () => boolean
  successor?: () => boolean
  work: Promise<number[] | undefined>
}

// E5 fallback: one bounded projection and at most one local inference. An identical
// request may join a running inference, but no query, answer or permission
// outlives it. The caller still verifies the winning file under its own turn.
export class TurnSemanticIndex {
  private projection?: Projection
  private pending?: Lookup

  constructor(private embed: Embed, private primary?: Primary) {}

  async find(scope: string, query: string, rows: Candidate[], current = () => true, proof?: RecallProof) {
    if (!rows.length || (!proof?.implicit && !personal(query)) || !current()) return
    const subject = !proof?.implicit && distinctSubject(query, rows)
    if (subject) return subject
    if (proof && this.primary) {
      // Only an unavailable primary (null) can fall back. An ambiguous
      // answer ({}) must not be replaced by a faster, less certain guess.
      const result = await this.primary(scope, query, rows, current, proof).catch(() => null)
      if (!current() || proof.signal?.aborted) return
      proof.observe?.(result === null ? 'primary_unavailable' : result.file ? 'primary_match' : 'primary_abstained')
      if (result !== null) return result.file
    }
    if (!proof?.implicit) {
      proof?.observe?.('local_attempt')
      return this.local(scope, query, rows, current, proof)
    }
  }

  private async local(scope: string, query: string, rows: Candidate[], current: () => boolean, proof?: RecallProof) {
    const live = () => !proof?.signal?.aborted && current()
    const owner = proof && digest(JSON.stringify([scope, proof.sessionId]))
    const texts = rows.map(r => `${r.title}\n${r.hook.slice(0, 220)}`)
    const id = digest(JSON.stringify([scope, query, texts]))
    let lookup = this.pending
    if (lookup && lookup.id !== id) {
      // Bound wait for an in-flight local lookup instead of dropping a distinct
      // concurrent turn immediately. One successor waits per active lookup.
      const sameExpiredOwner = Boolean(owner && lookup.owner === owner && !lookup.live())
      if (!sameExpiredOwner && lookup.successor?.()) return
      if (sameExpiredOwner && lookup.successor?.()) return
      lookup.successor = live
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => { if (timer) clearTimeout(timer) }
      try {
        await new Promise<void>(resolve => {
          const done = () => {
            if (timer) clearTimeout(timer)
            proof?.signal?.removeEventListener('abort', done)
            resolve()
          }
          if (!live()) { done(); return }
          proof?.signal?.addEventListener('abort', done, { once: true })
          if (!sameExpiredOwner) {
            timer = setTimeout(done, 1500)
          }
          void lookup!.work.then(done, done)
        })
      } finally {
        onAbort()
        if (lookup.successor === live) lookup.successor = undefined
      }
      if (!live()) return
      lookup = this.pending
    }
    if (lookup && lookup.id !== id) return
    if (!lookup) {
      lookup = { id, owner, live, work: this.scores(scope, query, texts, live) }
      this.pending = lookup
    }
    try {
      const scores = await lookup.work
      return scores && live() ? selectTurnFile(query, rows, scores) : undefined
    } finally {
      if (this.pending === lookup) this.pending = undefined
    }
  }

  private async scores(scope: string, query: string, texts: string[], current: () => boolean) {
    // q8 results depend on the entire batch. Reuse exact ordered pages only,
    // never individual rows from a differently padded or shuffled batch.
    if (this.projection?.scope !== scope) this.projection = { scope, model: '', pages: [] }
    const view = this.projection
    const pageSize = 24
    const pageCount = Math.ceil(texts.length / pageSize)
    if (view.pages.length > pageCount) view.pages.length = pageCount
    for (let i = 0; i < pageCount; i++) {
      const batch = texts.slice(i * pageSize, (i + 1) * pageSize)
      const key = digest(JSON.stringify(batch))
      if (view.pages[i]?.key === key) continue
      if (!current()) return
      const result = await this.embed('document', batch)
      if (!result || result.vectors.length !== batch.length) return
      if (view.model && view.model !== result.modelId) {
        this.projection = undefined
        return
      }
      // A completed page is reusable even if the turn ended during inference.
      // A new reader has to pass consent and reproduce scope + page digest.
      view.model = result.modelId
      view.pages[i] = { key, vectors: result.vectors.map(v => Float32Array.from(v)) }
    }
    if (!current()) return
    const original = await this.compare(view, query)
    if (!original) return
    const winner = localWinner(query, original)
    if (!winner || winner.gap >= 0.02) return original
    const topic = topicOnly(query)
    if (!topic) return original
    if (!current()) return
    const second = await this.compare(view, topic)
    return second && localWinner(query, second)?.index === winner.index ? original : undefined
  }

  private async compare(view: Projection, text: string) {
    const result = await this.embed('query', [text])
    if (!result) return // busy is not evidence of a change of vector space
    if (result.modelId !== view.model) {
      this.projection = undefined
      return
    }
    const q = result.vectors[0]
    if (!q) return
    // Avoid a callback per dimension on the short delivery path. Preserve
    // the original summation order and never compare different vector spaces.
    const scores: number[] = []
    for (const page of view.pages) {
      for (const vector of page.vectors) {
        if (vector.length !== q.length) return
        let dot = 0
        for (let j = 0; j < vector.length; j++) dot += vector[j]! * q[j]!
        scores.push(dot)
      }
    }
    return scores
  }
}
