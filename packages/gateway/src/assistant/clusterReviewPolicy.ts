import type { ClusterOutcomeReview, ClusterWorkEntry } from '@openclaude/protocol'
import { evaluateExperience } from './clusterExperience.js'
import type { OutcomeRecord } from './clusterOutcomes.js'
import { redactTraceText } from './clusterRunsStore.js'

export interface ExperiencePlan {
  review?: ClusterOutcomeReview
  jobId?: string
  verified?: string
  repeated?: boolean
}

export type ReviewRecord = {
  experience?: boolean
  review?: ClusterOutcomeReview
  reviewNodeId?: string
  reviewRunId?: string
  reviewJobId?: string
  decision?: { action: 'accept' | 'return'; change: ClusterOutcomeReview }
}

type Report = Pick<ClusterWorkEntry, 'topic' | 'nodeId' | 'kind' | 'text'>

// The clock, wording of the impact and the role doing the reporting don't
// make a previously presented change a new decision.
function sameChange(a: ClusterOutcomeReview | undefined, b: ClusterOutcomeReview) {
  if (!a) return false
  if (a.kind === 'ui') return b.kind === 'ui' && a.before === b.before && a.after === b.after
  return (
    b.kind === 'metric' &&
    a.name === b.name &&
    a.unit === b.unit &&
    a.better === b.better &&
    a.after === b.after &&
    a.target === b.target &&
    a.missed === b.missed &&
    a.regressed === b.regressed
  )
}

// RESOLVED is a classification, not evidence. Only the responsible role's
// check can settle a technical observation, never a user decision or ticket.
export function recoveryEvidence(text: string): string | undefined {
  if (/体验[：:]\s*\{|\[\[(?:ALERT|UPDATE|RESOLVED|ESCALATE):/u.test(text)) return
  const body = text.replace(/\*\*|`/g, '')
  const proof = /(?:^|\n)\s*(?:[-•]\s*)?(?:复验)?证据\s*[:：]\s*([^\n]+)/u.exec(body)?.[1]?.trim()
  if (
    !proof ||
    proof.length < 6 ||
    /(?:待复验|需复验|未解决|无法核验|未恢复|未通过|未达标|未完成|待核实|缺少证据|证据不足|仍未|未知|尚未|暂无|不确定|未验证)/u.test(
      body,
    )
  )
    return
  if (!/\d|复测|实测|验证通过|恢复正常|核对一致|回放成功|探针正常/u.test(proof)) return
  return redactTraceText(proof, 300)
}

export function planExperience(
  entry: Report,
  prior: OutcomeRecord | undefined,
  ticketAllowsClosure: boolean,
): ExperiencePlan {
  if (!entry.topic || !['alert', 'update', 'escalate', 'resolved'].includes(entry.kind)) return {}
  const { review, passed, metric } = evaluateExperience(entry.text)
  const last = prior?.review ?? prior?.decision?.change
  if (review) {
    if (sameChange(last, review) && (!prior?.review || prior.reviewJobId)) return { repeated: true }
    // An update for a different measurement must not silently accept a UI change.
    if (prior?.review?.kind === 'ui' && review.kind !== 'ui') return {}
    return { review }
  }
  if (!ticketAllowsClosure || (prior && prior.owner !== entry.nodeId)) return {}
  if (entry.kind === 'alert' || entry.kind === 'escalate') return {}
  if (last?.kind === 'ui' && (prior?.review || prior?.decision?.action === 'return')) return {}
  if (last?.kind === 'metric') {
    if (
      !metric ||
      metric.name !== last.name ||
      metric.unit !== last.unit ||
      metric.better !== last.better
    )
      return {}
    if (
      last.regressed &&
      (last.better === 'lower' ? metric.after > last.before : metric.after < last.before)
    )
      return {}
    if (
      last.target !== undefined &&
      (last.better === 'lower' ? metric.after > last.target : metric.after < last.target)
    )
      return {}
  }
  if (passed) return { verified: redactTraceText(passed, 320) }
  if (entry.kind === 'resolved' && !prior?.review) return { verified: recoveryEvidence(entry.text) }
  return {}
}

export function clearReview(row: OutcomeRecord) {
  row.review = undefined
  row.reviewJobId = undefined
  row.reviewRunId = undefined
  row.reviewNodeId = undefined
}

// This projection owns incident state only. It never writes an approval,
// executes a task, or acknowledges a message as having been read.
export function applyExperience(
  row: OutcomeRecord,
  plan: ExperiencePlan,
  source: Pick<ClusterWorkEntry, 'nodeId' | 'runId'>,
) {
  row.experience = true
  if (plan.review) {
    row.review = plan.review
    row.reviewRunId = source.runId
    row.reviewNodeId = source.nodeId
    row.reviewJobId = plan.jobId
    row.decision = undefined
    row.evidence = undefined
    row.state = 'following'
    return plan.review.kind === 'ui' ? '界面变化 · 等待反馈' : '使用体验 · 等待反馈'
  }
  if (plan.verified) {
    row.state = 'closed'
    row.evidence = plan.verified
    clearReview(row)
    row.decision = undefined
    return '责任岗复验通过 · 自动销项'
  }
  if (row.state === 'open') row.state = 'following'
  return undefined
}
