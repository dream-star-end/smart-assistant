/**
 * Offline challenger for first-turn discovery. Not a permission check, an
 * instruction to call a tool, or the default turn policy. No persistent cache:
 * the caller must supply the CURRENT authorized metadata on every lookup.
 */
import { cleanSkillQuery } from '@openclaude/storage'
import { deriveSkillQueries, tokenizeZhAware } from '../../packages/gateway/src/skillRetrievalShadow.js'
import { label } from '../../packages/gateway/src/contracts/engineRecallTopic.js'

export interface DiscoveryMetadata {
  name: string
  description: string
  tags?: readonly string[]
}

type Decision = 'stale' | 'no-task' | 'weak' | 'suggest'
type Result = { decision: Decision; names: string[] }
type Posting = { index: number; weight: number; anchor: boolean }

// Same catalog/query ceilings as the first-turn hint builder. Do not expose a
// partial index as a successful evaluation on an oversized catalog.
const maxSkills = 512
const maxQuery = 320
const maxDescription = 220
const followUp = /^(?:好[的吧]?|继续|接着|展开说说|详细点|收到|谢谢|明白|你好|ok|yes|continue|thanks|hi|hello)[\s,.!?，。！？]*$/i
const transformation = /(?:翻译|译成|译为|怎么译|改写|润色|转述|替换|校对|改成|改为|复述|语法|造句|\b(?:translate|rephrase|rewrite|proofread|paraphrase)\b)/iu
const explanation = /(?:解释|定义|含义|是什么意思|什么是|区别|概念|科普|\b(?:what (?:is|are|does)|explain|define|difference between)\b)/iu
const negated = /^(?:(?:请|暂时|先|也|并|且|但|并且|千万|实际|真的|请你|please\s+)\s*)*(?:别|不要|不用|不需要|不必|禁止|无需|不许|拒绝|不允许|勿|never\b|do not\b|don't\b|without\b)/iu
const noise = new Set(
  ('一下 请问 这个 用户 请帮 帮我 想要 可以 需要 怎么 如何 任务 使用 操作 处理 当前 检查 ' +
   'are and the you can how what for my this want with please help use using into from').split(' '),
)

function actionText(raw: string): string {
  // Never allow a quoted instruction or skill slug to override the outer
  // request. A separate affirmative request can coexist with a prohibition.
  const q = cleanSkillQuery(raw.slice(0, maxQuery)).normalize('NFKC').trim()
  if (!q || q.startsWith('/') || followUp.test(q)) return ''
  const surrounding = q.replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/gu, ' ')
  const clauses = surrounding.split(/[，,。；;!?！？]|\b(?:then|but)\b|然后|接着/iu)
  const task = clauses.filter(s => {
    const text = s.trim()
    return text && !negated.test(text) && !transformation.test(text) && !explanation.test(text)
  })
  if (task.length === 0) return ''
  // Preserve file names and explicit tool references for normal action queries.
  return task.length === clauses.filter(s => s.trim()).length ? q : task.join(' ')
}

function terms(value: string) {
  return tokenizeZhAware(value).filter(t => t.length >= 2 && !noise.has(t))
}

function snapshot(row: DiscoveryMetadata) {
  return {
    name: row.name,
    description: row.description.slice(0, maxDescription),
    tags: (row.tags ?? []).slice(0, 16).map(tag => tag.slice(0, 48)),
  }
}

function matches(row: DiscoveryMetadata, frozen: ReturnType<typeof snapshot>) {
  const tags = row.tags ?? []
  return row.name === frozen.name && row.description.slice(0, maxDescription) === frozen.description &&
    Math.min(tags.length, 16) === frozen.tags.length &&
    frozen.tags.every((tag, i) => tags[i]?.slice(0, 48) === tag)
}

export function compileSkillDiscovery(catalog: readonly DiscoveryMetadata[]) {
  if (catalog.length > maxSkills) throw Error('discovery catalog exceeds first-turn bound')
  const metadata = catalog.map(snapshot)
  const valid = new Set<string>()
  const vectors = metadata.map(({ name, description, tags }) => {
    if (!/^[\p{L}\d_-]{2,96}$/u.test(name) || valid.has(name)) {
      throw Error('invalid or duplicate skill name')
    }
    valid.add(name)
    const counts = new Map<string, number>()
    const add = (value: string, weight: number) => {
      for (const token of terms(value)) counts.set(token, (counts.get(token) ?? 0) + weight)
    }
    if (label(name) !== name) return { counts, length: 0 }
    add(name.replace(/[-_]/g, ' '), 3)
    add(tags.join(' '), 2)
    add(description, 1)
    const length = [...counts.values()].reduce((a, b) => a + b, 0)
    return { counts, length }
  })
  const mean = vectors.reduce((sum, v) => sum + v.length, 0) / vectors.length || 1
  const postings = new Map<string, Posting[]>()
  vectors.forEach(({ counts, length }, index) => {
    const norm = 1.2 * (0.25 + 0.75 * length / mean)
    for (const [term, tf] of counts) {
      const list = postings.get(term) ?? []
      list.push({ index, weight: 2.2 * tf / (tf + norm), anchor: tf > 1 })
      postings.set(term, list)
    }
  })

  function rank(raw: string, current: readonly DiscoveryMetadata[]): Result {
    // Reject rather than re-rank a stale subset: even its document frequencies
    // would retain information about the previous turn's metadata.
    if (current.length !== metadata.length || !metadata.every((s, i) => current[i] && matches(current[i], s))) {
      return { decision: 'stale', names: [] }
    }
    const query = actionText(raw)
    if (!query) return { decision: 'no-task', names: [] }
    const scores = new Float64Array(metadata.length)
    const evidence = new Uint16Array(metadata.length)
    const named = new Set(query.toLowerCase().match(/[\p{L}\d_-]+/gu) ?? [])
    // Rewrites can improve order, never supply the evidence to admit a result.
    deriveSkillQueries(query).forEach((rewrite, pass) => {
      for (const token of terms(rewrite)) {
        const list = postings.get(token)
        if (!list) continue
        const idf = Math.log((metadata.length + 1) / (list.length + 0.5))
        for (const { index, weight, anchor } of list) {
          scores[index] += idf * weight / (1 + pass)
          if (!pass) evidence[index] += (anchor || token.length >= 3) ? 2 : 1
        }
      }
    })
    const eligible: Array<{ name: string; score: number; explicit: boolean }> = []
    for (const [i, row] of metadata.entries()) {
      const explicit = named.has(row.name.toLowerCase()) && label(row.name) === row.name
      if (explicit || evidence[i] >= 2) eligible.push({ name: row.name, score: scores[i], explicit })
    }
    eligible.sort((a, b) => Number(b.explicit) - Number(a.explicit) || b.score - a.score ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const names = eligible.slice(0, 3).map(r => r.name)
    return { decision: names.length ? 'suggest' : 'weak', names }
  }

  return { rank }
}
