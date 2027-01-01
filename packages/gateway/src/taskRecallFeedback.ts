import { digest } from './contracts/engineRecallTopic.js'
import { memoryHintRevision } from './engine/memoryPromptPolicy.js'
import type { Candidate } from './engine/semanticIndex.js'
import { createLogger } from './logger.js'

type Start = {
  sessionKey: string
  userId?: string | null
  agentId: string
  projectId?: string | null
  query: string
  allowed: boolean
}
type Result = { rows: readonly Candidate[]; answer: string; completed: boolean; current: boolean }
type Kind = 'json' | 'table' | 'lines' | 'money'
type Match = { id: string; kind: Kind; lines?: number }
type Window = {
  agent: string
  scope: string
  revision: number
  expires: number
  weights: Map<string, number>
  preceding: Match[]
}

// No raw query, output, pointer, identity or grant is kept. A fixed window
// (not extended by activity) bounds self-reinforcement. Dropping this cache
// on rollout is harmless; only independently eligible candidates can use it.
const windows = new Map<string, Window>()
const log = createLogger({ module: 'taskRecallFeedback' })
export const feedbackNote = ({ file, title, hook, feedbackVersion }: Candidate) =>
  digest(JSON.stringify([file, title, hook, feedbackVersion]))

export function clearRecallFeedback(agentId?: string) {
  if (!agentId) return windows.clear()
  const agent = digest(agentId)
  for (const [key, state] of windows) if (state.agent === agent) windows.delete(key)
}

function isJsonAnswer(text: string) {
  if (!text.startsWith('{') && !text.startsWith('[')) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

const tableBody = /^[ \t]*\|[^\n|]+\|[^\n]+\n[ \t]*\|(?:[ \t]*:?-{3,}:?[ \t]*\|){2,}[ \t]*\n[ \t]*\|[^\n|]+\|[^\n]+/mu
const cues = {
  json: /\bjson\b/iu,
  table: /表格|表头|制表|\btable\b/iu,
  lines: /行数|[0-9一二三四五六七八九十]{1,3}\s*行|\blines?\b/iu,
  money: /万元|金额单位/u,
}

// Only the standalone native component is evidence. Examples, code blocks,
// incomplete previews and malformed row widths stay unknown. No cells leave
// this process and a native table never satisfies a Markdown-specific rule.
function nativeTable(text: string) {
  const block = /^\x60{3}ui\n([^\x60]+)\n\x60{3}$/u.exec(text)
  if (!block) return false
  try {
    const { type, columns, rows } = JSON.parse(block[1]!)
    if (type !== 'table' || !Array.isArray(columns) || !columns.length || !Array.isArray(rows) || !rows.length) return false
    return columns.every(x => typeof (x?.label ?? x) === 'string' && (x?.label ?? x).trim()) &&
      rows.every(row => Array.isArray(row) && row.length === columns.length &&
        row.some(v => typeof v === 'number' || (typeof v === 'string' && v.trim())))
  } catch {
    return false
  }
}

function observableKind(hook: string, actual: { json: boolean; table: boolean; native: boolean; money: boolean; lines: number }): Kind | undefined {
  const rule = hook.slice(0, 220).replace(/\s+/gu, '')
  if (/不|别|禁止|避免|而非|示例|例如|除非|可以|或者|[“「]/u.test(rule)) return
  if (actual.json && /(?:输出|返回|格式为)JSON(?![a-z])/iu.test(rule)) return 'json'
  if (actual.table && /(?:用|以|输出|返回|格式为)(?:Markdown)?表格/iu.test(rule)) return 'table'
  if (actual.native && !/markdown/iu.test(rule) && /(?:用|以|输出|返回|格式为)(?:UI|交互式)?表格/iu.test(rule)) return 'table'
  if (actual.money && /金额(?:单位|统一)?(?:以|用|使用|为|[:：])万元/u.test(rule)) return 'money'
  const count = /(?:只写|仅写|固定|恰好|严格)(\d{1,3})行/u.exec(rule)
  if (count && Number(count[1]) === actual.lines) return 'lines'
}

// Measure observable conformance, NOT causality or task success. Never reward
// mirroring a property already requested by the user or a quoted preference.
function measure(rows: readonly Candidate[], answer: string, query: string): Match[] {
  if (!rows.length || answer.length > 32_768 || query.length > 4096) return []
  const text = answer.trim().replace(/\r\n/gu, '\n')
  if (!text) return []
  const lines = text.split('\n').filter(s => s.trim()).length
  const facts = {
    lines,
    json: isJsonAnswer(text),
    native: nativeTable(text),
    table: tableBody.test(text) && !text.includes('~~~') && !text.includes('\x60\x60\x60'),
    money: /\d\s*万元/u.test(text) && !/\d\s*(?:元|亿元|美元)/u.test(text),
  }
  const matches: Match[] = []
  for (const row of rows) {
    const kind = observableKind(row.hook, facts)
    if (kind && !cues[kind].test(query)) {
      matches.push({ id: feedbackNote(row), kind, lines: kind === 'lines' ? lines : undefined })
    }
  }
  return matches
}

// Scope applies to both the reply about the last delivery and the current
// delivery itself. A one-off instruction is still executed, just not learned.
const oneTurn = /[仅僅只就限](?:是|[对對]|针对|針對|在|用[于於])?(?:[这這本此]|当前|當前)[一个個]?(?:[次回轮輪份条條单單篇]|任[务務]|[会會][话話]|对话|對話)/u
const resumeDefault = /(?:[以今][后後]|下一?[次轮輪]|[后後][续續]|之[后後])(?:仍然?|[还還][是要]|都)?(?:照[旧舊常]|用回|和以前一样|恢复原样)/u

export function isOneOffFeedback(query: string) {
  if (query.length > 4096) return false // outside the feedback measurement window
  if (/\b(?:this (?:time|turn) only|just this once|for this (?:turn|task) only)\b/iu.test(query)) return true
  const q = query.replace(/\s+/gu, '')
  return oneTurn.test(q) || resumeDefault.test(q) ||
    /[仅僅只]限|破例|[这這本][轮輪回次](?:例外|有效|生效|就好)/u.test(q)
}

function replySignal(query: string, previous: Match[]) {
  if (!previous.length || query.length > 240 || /[\r\n“”「」"'<>]|翻译|这次|本次|临时/u.test(query)) return
  const q = query.trim().replace(/\s+/gu, '')
  const denial = /^(?:我)?(?:不是|明明)?(?:已经)?(?:说过|说了|强调过)?(?:别|不要|不该|不需要|不是要|为什么又)(?:再)?(?:用|使用|输出|写|做成|给我|返回)?(JSON|(?:Markdown)?表格|万元|\d{1,3}行)(?=$|格式|[了啊吗，,。？?!！]|改用|改为)/iu.exec(q)
  if (denial) {
    const targets = previous.filter(m =>
      m.kind === 'lines' ? denial[1] === `${m.lines}行` : cues[m.kind].test(denial[1]!),
    )
    if (targets.length === 1) return { id: targets[0]!.id, weight: -1 }
  }
  if (previous.length === 1 && /^(?:就按这个格式|这个格式正合适|这个格式就是我要的|这个格式很好|以后就用这个格式)[。！!]?$/u.test(q)) {
    const prior = previous[0]!
    if (prior.kind === 'table' || prior.kind === 'json') return { id: prior.id, weight: 0.5 }
  }
}

function openWindow(key: string, agent: string, scope: string) {
  const revision = memoryHintRevision()
  const now = Date.now()
  for (const [id, entry] of windows) {
    if (entry.expires <= now || entry.revision !== revision) windows.delete(id)
  }
  const old = windows.get(key)
  const prior = old?.scope === scope ? old : undefined
  windows.delete(key)
  if (windows.size >= 128) windows.delete(windows.keys().next().value!)
  const state: Window = {
    agent, scope, revision, expires: prior?.expires ?? now + 20 * 60_000,
    weights: new Map(prior?.weights), preceding: [],
  }
  windows.set(key, state)
  return { state, previous: prior?.preceding ?? [] }
}

/** A bias is a bounded tie-break, never evidence of eligibility. Begin every
 * direct user turn (including no-recall turns) to fence late completions. */
export function beginRecallFeedback(input: Start) {
  const key = digest(JSON.stringify([input.agentId, input.sessionKey]))
  if (!input.allowed || !input.sessionKey || !input.agentId) {
    windows.delete(key)
    return { bias: (_row: Candidate) => 0, finish: (_result: Result) => undefined }
  }
  const scope = digest(JSON.stringify([input.userId ?? null, input.projectId ?? null]))
  const { state, previous } = openWindow(key, digest(input.agentId), scope)
  const oneOff = isOneOffFeedback(input.query)
  const signal = oneOff ? undefined : replySignal(input.query, previous)
  let settled = false
  const live = () => windows.get(key) === state && state.revision === memoryHintRevision() &&
    state.expires > Date.now()
  return {
    bias: (row: Candidate) => {
      if (settled || !live()) return 0
      const id = feedbackNote(row)
      return signal?.id === id ? signal.weight : state.weights.get(id) ?? 0
    },
    finish: ({ rows, answer, completed, current }: Result) => {
      if (settled || !live()) return
      settled = true
      if (!completed || !current) {
        windows.delete(key)
        return
      }
      if (oneOff) return
      if (signal) state.weights.set(signal.id, signal.weight)
      const unique = [...new Map(rows.map(row => [feedbackNote(row), row])).values()]
      state.preceding = measure(unique, answer, input.query)
      for (const match of state.preceding) {
        const old = state.weights.get(match.id) ?? 0
        if (old === 0) state.weights.set(match.id, 0.25)
      }
      while (state.weights.size > 16) state.weights.delete(state.weights.keys().next().value!)
      if (!unique.length && !previous.length) return
      log.info('memory_recall_feedback', {
        delivered: unique.length, constraintMatched: state.preceding.length,
        unverified: unique.length - state.preceding.length,
        explicitCorrection: signal?.weight === -1,
        explicitApproval: signal?.weight === 0.5,
        reworkSignal: previous.length > 0 && /重做|返工|重写|重新来|又错|说过了/u.test(input.query.slice(0, 80)),
      })
      return { matches: state.preceding, signal }
    },
  }
}
