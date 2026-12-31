import { digest } from './contracts/engineRecallTopic.js'
import { createLogger } from './logger.js'
import { type MediaSource, sourceCurrent } from './mediaAuthority.js'
import type { MediaNote } from './mediaNotes.js'
import type { AgentSession } from './sessionTypes.js'
import { type FeedbackEvent, readFeedback, writeFeedback } from './taskFeedbackLedger.js'
import {
  type FeedbackGrant,
  type FeedbackScope,
  authorizeFeedback,
  canRecordFeedback,
  confirmedFeedback,
  stillPersonal,
} from './taskFeedbackScope.js'
import { feedbackScores } from './taskFeedbackScore.js'
import type { Goal } from './taskMemoryIntent.js'

const log = createLogger({ module: 'mediaLearning' })
const traits = [
  '深色',
  '浅色',
  '留白',
  '简洁',
  '极简',
  '扁平',
  '渐变',
  '低饱和',
  '高对比',
  '水彩',
  '写实',
  '手绘',
  '卡片式',
  '单栏',
  '双栏',
]
export type Material = { row: MediaSource; note: MediaNote }
export type Assessment = { bias: number; preferred: boolean }
type Evidence = Material & { native: boolean }
type Receipt = {
  evidence: Evidence
  key: string
  index: number
  at: number
  stage: Goal['stage']
  grant: FeedbackGrant
}
const previous = new WeakMap<AgentSession, Receipt>()
const identity = (item: Material) =>
  digest(JSON.stringify(['media52', item.row.id, item.row.digest, item.note.revision]))
const traitKey = (item: Material, trait: string) => digest(`${identity(item)}:${trait}`)

// Only attributed feedback on the sole reference actually submitted in this
// session. Never score an upload, a generated asset, silence or a generic like.
export function attributedMediaReply(input: string) {
  const text = input.trim().replace(/[！!。]+$/u, '')
  if (text.length > 80 || /这次|本次|临时|如果|假如|试试|不要记|仅限|翻译/u.test(text)) return
  const object =
    '(?:刚才|上次|之前)?(?:用的|引用的|的)?(?:这张|那张|这份|那份|这个|那个|这段|那段)?(?:历史|旧)?(?:参考图|截图|原图|图片|设计稿|参考资料|素材|文档|录音|音频|视频|论文|版本)'
  if (
    new RegExp(
      `^${object}(?:找错了|拿错了|用错了|引用错了|不是我要的|不对|过期了)(?:[,，]?请?(?:重做|重画|换掉|换一张))?$`,
      'u',
    ).test(text)
  ) {
    return { signal: /重做|重画|换/u.test(text) ? ('rework' as const) : ('misuse' as const) }
  }
  if (
    new RegExp(`^(?:以后|今后)?(?:不要|别)(?:再)?(?:参考|用|使用|引用)${object}了?$`, 'u').test(
      text,
    )
  ) {
    return { signal: 'correct' as const }
  }
  const positive = new RegExp(
    `^(?:以后|今后)?(?:就|继续|都|都继续)?(?:用|按|沿用|参考|采用)${object}(?:的(${traits.join('|')})(?:风格|设计|配色|布局)?)?(?:来做|吧)?$`,
    'u',
  ).exec(text)
  if (positive) return { signal: 'approve' as const, trait: positive[1] }
  if (
    /^(?:刚才|上次)?(?:找的|引用的|用的)?(?:参考图|截图|素材|文档|录音|视频|版本)(?:找对了|选对了|是对的)$/u.test(
      text,
    )
  ) {
    return { signal: 'adopt' as const }
  }
}

// Cross-asset visual preferences require multiple independent confirmations.
// Recreate attribution keys only from presently eligible source versions.
export function mediaPrior(
  items: Material[],
  events: FeedbackEvent[],
  stage: Goal['stage'],
  now: number,
) {
  const weights = feedbackScores(events, stage, now)
  const result = new Map<string, Assessment>()
  for (const item of items) {
    const bias = weights.get(identity(item)) ?? 0
    if (bias) result.set(item.row.id, { bias, preferred: bias > 0 })
  }
  const learned: string[] = []
  if (events.length)
    for (const trait of traits) {
      const keys = new Map(items.map((item) => [traitKey(item, trait), item]))
      const sources = new Set<string>()
      const sessions = new Set<string>()
      for (const event of events) {
        const item = keys.get(event.note)
        if (
          !item ||
          event.stage !== stage ||
          event.signal !== 'approve' ||
          event.at <= now - 45 * 86400000 ||
          (result.get(item.row.id)?.bias ?? 0) <= 0
        )
          continue
        sources.add(item.row.digest)
        sessions.add(event.session)
      }
      if (sources.size >= 2 && sessions.size >= 2) learned.push(trait)
    }
  return { result, learned }
}

export async function learnedMedia(
  s: FeedbackScope,
  grant: FeedbackGrant,
  items: Material[],
  stage: Goal['stage'],
  current: () => boolean,
) {
  const now = Date.now()
  const notes = items.flatMap((item) => [identity(item), ...traits.map((t) => traitKey(item, t))])
  const events = await readFeedback(grant.scope, notes, now)
  if (!events.length || !current()) return
  const confirmed = await confirmedFeedback(s, events, now)
  if (!current() || (await authorizeFeedback(s))?.scope !== grant.scope) return
  return mediaPrior(items, confirmed, stage, now)
}

export function takeMediaReceipt(session: AgentSession) {
  const receipt = previous.get(session)
  previous.delete(session)
  return receipt
}

export function completeMedia(
  session: AgentSession,
  scope: FeedbackScope,
  stage: Goal['stage'],
  text: string,
  prior: Receipt | undefined,
  delivered: Evidence[],
  grant?: FeedbackGrant,
) {
  const message =
    session._runningClientMessageId ||
    session._currentDispatch?.clientMessageId ||
    session._currentTurnKey
  const index = session._currentTurnIndex
  if (!message || !index || !stillPersonal(scope)) return
  const key = digest(message)
  if (delivered.length === 1 && grant)
    previous.set(session, {
      evidence: delivered[0]!,
      stage,
      key,
      index,
      at: Date.now(),
      grant,
    })
  if (
    !prior ||
    prior.key === key ||
    prior.index + 1 !== index ||
    Date.now() - prior.at > 20 * 60_000
  )
    return
  const reply = attributedMediaReply(text)
  if (!reply) return
  // A unique delivered source is not evidence for a different medium.
  // Generic references such as “这个版本” still work for any supported type.
  const mime = prior.evidence.row.mime
  if (/录音|音频/u.test(text) && !mime.startsWith('audio/')) return
  if (/视频/u.test(text) && !mime.startsWith('video/')) return
  if (/参考图|截图|原图|图片/u.test(text) && !mime.startsWith('image/')) return
  if (/文档|论文/u.test(text) && !mime.startsWith('application/')) return
  return (async () => {
    if (
      (await authorizeFeedback(scope))?.scope !== prior.grant.scope ||
      !(await canRecordFeedback(scope)) ||
      !(await sourceCurrent(scope, prior.evidence.row))
    )
      return
    const { signal } = reply
    const event = {
      scope: prior.grant.scope,
      session: scope.session,
      turn: prior.key,
      at: prior.at,
      stage: prior.stage,
      note: identity(prior.evidence),
      signal,
    }
    const events = [event]
    if (reply.trait && prior.evidence.row.mime.startsWith('image/')) {
      events.push({ ...event, note: traitKey(prior.evidence, reply.trait) })
    }
    if ((await authorizeFeedback(scope))?.scope !== prior.grant.scope) return
    await writeFeedback(events, () => stillPersonal(scope))
    log.info('memory_media_feedback', {
      signal,
      native: prior.evidence.native,
      trait: events.length > 1,
    })
  })().catch(() => log.warn('memory_media_feedback_unavailable'))
}
