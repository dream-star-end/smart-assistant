import type { AllowedMove, Ticket, TicketMoveInfo } from '../../lib/taskboard'

export const BACKLOG_DROP_ID = 'backlog'
export const INBOX_DROP_ID = 'inbox'

export function dropIdForMove(toStageId: string | null): string {
  return toStageId === null ? BACKLOG_DROP_ID : toStageId
}

export function stageIdFromDropId(dropId: string): string | null {
  if (dropId === BACKLOG_DROP_ID || dropId === INBOX_DROP_ID) return null
  return dropId
}

export function allowedDropIds(ticket: Ticket): Set<string> {
  return new Set((ticket.allowedMoves ?? []).map((m) => dropIdForMove(m.toStageId)))
}

/** 单据当前所在列。拖动时这列是「原地」而不是非法目标。 */
export function homeDropId(ticket: Ticket): string {
  if (ticket.status === 'backlog' || ticket.stageId == null) return BACKLOG_DROP_ID
  if (ticket.status === 'waiting_human') return INBOX_DROP_ID
  return dropIdForMove(ticket.stageId)
}

export function moveForDestination(
  ticket: Ticket,
  toStageId: string | null,
): AllowedMove | undefined {
  return ticket.allowedMoves?.find((m) => m.toStageId === toStageId)
}

export function formatMoveSuccess(
  move: Pick<TicketMoveInfo, 'label' | 'toStageId'>,
  stageName?: string | null,
): string {
  if (move.toStageId === null) return `已${move.label}`
  const name = stageName?.trim()
  return name ? `已${move.label}到「${name}」站` : `已${move.label}`
}

export interface ConfirmSkipStageInfo {
  name: string
  kind?: string
  requireHumanAck?: boolean
}

export function isHumanReviewSkipStage(stage: ConfirmSkipStageInfo): boolean {
  return (
    stage.kind === 'human' ||
    stage.requireHumanAck === true ||
    /自验|审查|复核|审核|确认|review|audit/i.test(stage.name)
  )
}

export function formatConfirmSkipMessage(detail: {
  skippedStages?: ConfirmSkipStageInfo[]
  humanReviewSkippedStages?: ConfirmSkipStageInfo[]
  abandonedStage?: ConfirmSkipStageInfo | null
}): { title: string; body: string; hasHumanReview: boolean } {
  const abandoned = detail.abandonedStage?.name
  const skippedList = detail.skippedStages ?? []
  const explicitHumanReview = detail.humanReviewSkippedStages ?? []
  const humanReviewNames = Array.from(
    new Set([
      ...explicitHumanReview.map((s) => s.name),
      ...skippedList.filter(isHumanReviewSkipStage).map((s) => s.name),
    ]),
  ).filter(Boolean)
  const hasHumanReview = humanReviewNames.length > 0
  const skipped = skippedList.map((s) => s.name).filter(Boolean)
  const lines: string[] = []
  if (abandoned) {
    lines.push(`「${abandoned}」站的工作将被视为不需要。`)
  }
  if (hasHumanReview) {
    lines.push(
      `将跳过人工审核/确认阶段：${humanReviewNames.map((n) => `「${n}」`).join('、')}，确认继续？`,
    )
  }
  const otherSkipped = skipped.filter((n) => !humanReviewNames.includes(n))
  if (otherSkipped.length) {
    lines.push(`将跳过：${otherSkipped.map((n) => `「${n}」`).join('、')}。`)
  }
  if (!lines.length) {
    lines.push('这次移动会跳过中间站，需要确认后再继续。')
  }
  return {
    title: hasHumanReview ? '确认跳过人工审核阶段？' : '确认跳过阶段？',
    body: lines.join('\n'),
    hasHumanReview,
  }
}

export function formatBlockersMessage(
  blockers: Array<{ identifier?: string; title?: string }>,
): string {
  if (!blockers.length) return '存在未解除的阻塞依赖，不能往后续站移动。'
  const names = blockers.map((b) => b.identifier || b.title || '未命名单据').join('、')
  return `依赖未解除：${names}`
}

export function formatNoIntentMessage(why?: string): string {
  const detail = why?.trim()
  return detail ? `这次拖动没有可解释的语义。${detail}` : '这次拖动没有可解释的语义，已被拒绝。'
}

export function formatRunningRunMessage(runId?: string | null): string {
  return runId
    ? `单据正在执行（run ${runId}）。取消当前 run 后再移动？`
    : '单据正在执行。取消当前 run 后再移动？'
}

export function moveOptionLabel(
  move: AllowedMove,
  stageNameById: ReadonlyMap<string, string>,
): string {
  const dest = move.toStageId === null ? '积压' : (stageNameById.get(move.toStageId) ?? '目标站')
  return `${move.label} · ${dest}`
}
