import { createLimitRegistry } from '@openclaude/kernel'
import { digest } from './contracts/engineRecallTopic.js'
import type { Candidate } from './engine/semanticIndex.js'
import { createLogger } from './logger.js'
import type { AgentSession } from './sessionTypes.js'
import { judgeFeedback, judgedDimension } from './taskFeedbackJudge.js'
import { readFeedback, writeFeedback, type FeedbackEvent } from './taskFeedbackLedger.js'
import {
  authorizeFeedback, canRecordFeedback, confirmedFeedback, feedbackScope, stillPersonal,
  type FeedbackGrant,
} from './taskFeedbackScope.js'
import { feedbackScores } from './taskFeedbackScore.js'
import type { Goal } from './taskMemoryIntent.js'
import { feedbackNote, isOneOffFeedback } from './taskRecallFeedback.js'

const log = createLogger({ module: 'taskFeedback' })
const limits = createLimitRegistry()
const lookup = 'gateway.task_feedback.history_ms'
limits.register({
  id: lookup, domain: 'gateway.task_feedback', tier: 'L2_budget', unit: 'ms', owner: 'gateway',
  value: 1500, tunable: true, onHit: 'backpressure',
  rationale: 'Optional historical tie-break overlaps embedding; expiry leaves normal recall and Decision fully intact',
})

const defaults = {
  authorize: authorizeFeedback, valid: stillPersonal, scope: feedbackScope, confirm: confirmedFeedback,
  canRecord: canRecordFeedback, judge: judgeFeedback, write: writeFeedback, read: readFeedback,
}
export type LearningServices = typeof defaults
type Observation = {
  matches: { id: string; kind: string }[]
  signal?: { id: string; weight: number }
}
type Receipt = {
  grant: Promise<FeedbackGrant | undefined>
  session: string
  revision: number
  index: number
  turn: string
  at: number
  stage: Goal['stage']
  notes: Set<string>
  observed: Observation['matches']
  labels: Observation['matches']
}

const previous = new WeakMap<AgentSession, Receipt>()
const neutral = () => 0
const maxAdjacentMs = 20 * 60_000

// Keep digests of exact, output-witnessed field names, never raw labels.
function labelEvidence(rows: readonly Candidate[], query: string, answer: string) {
  const labels: Receipt['labels'] = []
  if (answer.length > 32_768) return labels
  for (const row of rows) {
    const hook = row.hook.slice(0, 180)
    if (/不要|禁止|避免|例如|示例|临时|如果|不使用|不得/u.test(hook)) continue
    for (const match of hook.matchAll(/[「“]([\p{L}\p{N} ]{3,30})[」”]/gu)) {
      const value = match[1]!.trim()
      if (value.length >= 3 && !query.includes(value) && answer.includes(value)) {
        labels.push({ id: feedbackNote(row), kind: digest(value) })
      }
    }
  }
  return labels
}

// Only explicitly attributed rework, not generic dissatisfaction or a new task.
function reply(query: string, receipt: Receipt, observation?: Observation) {
  if (query.length > 240 || /[\r\n"'<>]|翻译|这次|本次|临时|仅限|举例|假如|如果/u.test(query)) return
  const named = /^(?:以后|今后|以后都)?(?:请)?(不要再用|不要再写|别再用|别再写|继续用|就用|保留)(?:[「“]([\p{L}\p{N} ]{3,30})[」”]|(结论先行|风险和回滚说明|验证后再发布|题名和年份|万元|金额单位|表格|JSON))(?:这个(?:标题|字段|列名|称呼))?[了吧。！!]*$/iu.exec(query.trim())
  if (named) {
    const kind = named[2] ? digest(named[2].trim()) : ({
      结论先行: 'conclusion', 风险和回滚说明: 'rollback', 验证后再发布: 'verification',
      题名和年份: 'source', 万元: 'money', 金额单位: 'money', 表格: 'table', json: 'json',
    } as Record<string, string>)[named[3]!.toLowerCase()]
    const targets = (named[2] ? receipt.labels : receipt.observed).filter(m => m.kind === kind)
    if (targets.length === 1) return {
      note: targets[0]!.id, signal: /^(?:别|不要)/u.test(named[1]!) ? 'correct' as const : 'approve' as const,
    }
  }
  if (/[“”「」]/u.test(query)) return
  const signal = observation?.signal
  if (signal && receipt.notes.has(signal.id)) {
    return { note: signal.id, signal: signal.weight < 0 ? 'correct' as const : 'approve' as const }
  }
  const text = query.trim().replace(/\s+/gu, '')
  const rework = /^(?:刚才的|这个|上次的)?(表格|JSON|行数|金额单位)(?:格式)?(?:又)?(?:错了|不对|弄错了|有误)[，,。]?(?:请)?(?:重做|重写|重新做|返工)/iu.exec(text)
  if (!rework) return
  const kind = ({ 表格: 'table', json: 'json', 行数: 'lines', 金额单位: 'money' } as Record<string, string>)[rework[1]!.toLowerCase()]
  const targets = receipt.observed.filter(m => m.kind === kind)
  if (targets.length === 1) return { note: targets[0]!.id, signal: 'rework' as const }
}

function boundedBias(work: Promise<(row: Candidate) => number>) {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<typeof neutral>(resolve => {
    timer = setTimeout(() => resolve(neutral), limits.resolve(lookup))
    timer.unref()
  })
  return Promise.race([work, timeout]).catch(() => neutral).finally(() => clearTimeout(timer))
}

let judging = 0

/** Each submission consumes the preceding receipt (including ignored turns).
 * Ranking and post-ACK writes have separate lifetimes: never keep a turn grant
 * alive, wait for a judge on the response path, or trust session fields after await. */
export function beginTaskLearning(
  session: AgentSession, stage: Goal['stage'] | undefined, allowed: boolean,
  services: LearningServices = defaults,
) {
  const last = previous.get(session)
  previous.delete(session)
  if (!allowed || (!stage && !last)) return
  const s = services.scope(session)
  if (!s || !services.valid(s)) return
  const prior = last && last.session === s.session && last.revision === s.revision &&
    session.turns === last.index && Date.now() - last.at < maxAdjacentMs ? last : undefined
  if (!prior && !stage) return
  const grant = stage ? services.authorize(s).catch(() => undefined) : prior!.grant
  const current = () => services.valid(s)
  return {
    bias(rows: Candidate[], live: () => boolean) {
      if (!stage) return
      const ids = rows.filter(row => row.feedbackVersion).map(feedbackNote)
      if (!ids.length) return
      return boundedBias((async () => {
        const auth = await grant
        if (!auth || !current() || !live()) return neutral
        const now = Date.now()
        const stored = await services.read(auth.scope, ids, now)
        if (!stored.length || !current() || !live()) return neutral
        const verified = await services.confirm(s, stored.filter(event => event.stage === stage), now)
        if (!verified.length || !current() || !live()) return neutral
        if ((await services.authorize(s))?.scope !== auth.scope || !current() || !live()) return neutral
        const weights = feedbackScores(verified, stage, now)
        let changed = false
        return (row: Candidate) => {
          const weight = weights.get(feedbackNote(row)) ?? 0
          if (weight && !changed) {
            changed = true
            log.info('memory_feedback_rank', { stage, direction: weight > 0 ? 'up' : 'down' })
          }
          return weight
        }
      })())
    },
    finish(query: string, answer: string, delivered: readonly Candidate[], observation?: Observation) {
      if (isOneOffFeedback(query)) return
      const key = session._runningClientMessageId || session._currentDispatch?.clientMessageId || session._currentTurnKey
      const index = session._currentTurnIndex
      if (!key || !index || !current() || !answer.trim()) return
      const rows = delivered.filter(row => row.feedbackVersion)
      const turn = digest(key)
      const at = Date.now()
      const correction = prior && prior.index + 1 === index && prior.turn !== turn
        ? reply(query, prior, observation) : undefined
      const notes = new Set(rows.map(feedbackNote))
      const observed = (observation?.matches ?? []).filter(m => notes.has(m.id))
      const receipt = stage && notes.size ? {
        grant, session: s.session, revision: s.revision, index, turn, at, stage, notes, observed,
        labels: labelEvidence(rows, query, answer),
      } : undefined
      if (receipt) previous.set(session, receipt)
      if (!correction && !receipt) return

      const record = async () => {
        const auth = await grant
        if (!auth || !current()) return
        const validGrant = async () => current() && (await services.authorize(s))?.scope === auth.scope && current()
        const [valid, bound] = await Promise.all([validGrant(), services.canRecord(s)])
        if (!valid || !bound || !current()) return
        const events: FeedbackEvent[] = []
        const original = { scope: auth.scope, session: s.session, turn, at }
        if (correction && prior && (await prior.grant)?.scope === auth.scope) {
          events.push({ ...original, ...correction, turn: prior.turn, at: prior.at, stage: prior.stage })
        }
        if (receipt) {
          for (const { id, kind } of observed) {
            if (observed.filter(m => m.kind === kind).length === 1) {
              events.push({ ...original, stage: receipt.stage, note: id, signal: 'match' })
            }
          }
        }
        if (events.length) await services.write(events, current)
        const outstanding = rows.filter(row => !observed.some(m => m.id === feedbackNote(row)))
        let judged = false
        if (receipt && outstanding.length && auth.enhanced && current() && judging < 2) {
          judged = true
          judging++
          try {
            const findings = await services.judge({ query, answer, rows: outstanding, signal: AbortSignal.timeout(5000) })
            if (findings.length && await validGrant() && await services.canRecord(s) && current()) {
              const votes = findings.filter(f => outstanding.includes(f.row)).map(f => ({
                ...original, stage: receipt.stage, note: feedbackNote(f.row), signal: f.signal,
              }))
              await services.write(votes, current)
              for (const vote of votes) {
                const row = outstanding.find(item => feedbackNote(item) === vote.note)
                const kind = row && judgedDimension(row)
                if (kind && vote.signal === 'adopt') receipt.observed.push({ id: vote.note, kind })
              }
              events.push(...votes)
            }
          } finally { judging-- }
        }
        if (!current()) return
        if (events.length) log.info('memory_feedback_evidence', { signals: events.map(e => e.signal) })
        if (receipt) {
          // Do not count corrections on the previous turn as evidence about
          // this one. Absence of a finding is neither approval nor failure.
          const votes = events.filter(e => e.turn === turn)
          log.info('memory_feedback_coverage', {
            stage, candidates: notes.size,
            matching: votes.filter(e => e.signal === 'match').length,
            adopted: votes.filter(e => e.signal === 'adopt').length,
            misused: votes.filter(e => e.signal === 'misuse').length,
            unknown: notes.size - new Set(votes.map(e => e.note)).size,
            semantic: !outstanding.length ? 'not_needed' : !auth.enhanced ? 'disabled' : judged ? 'screened' : 'busy',
          })
        }
      }
      // The caller never awaits this work. A failed optional write cannot turn
      // a successful task into a retry or cause a second response.
      return record().catch(() => { log.warn('memory_feedback_unavailable') })
    },
  }
}
