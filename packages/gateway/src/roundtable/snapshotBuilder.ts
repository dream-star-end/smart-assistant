/**
 * Snapshot & summary text builders for `RoundtableSession`.
 */
import type {
  RoundtableJudgeVerdict,
  RoundtableSnapshotMeta,
  RoundtableStage,
  RoundtableWhiteboard,
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmSnapshot,
} from '@openclaude/protocol'
import type {
  ParsedJudgeVerdict,
  RoundtableMember,
  RoundtablePost,
  RoundtableTurnOutcome,
} from './types.js'
import { ROUNDTABLE_MEMBER_TIMEOUT_ERROR } from './planner.js'

export function formatJudgeVerdictPostText(parsed: ParsedJudgeVerdict, modelUsed: string): string {
  const verdictLines = [
    `**裁决结果**：\`${parsed.verdict}\`（裁判模型：\`${modelUsed}\`）`,
    parsed.reason,
  ]
  if (parsed.whiteboard.nextFocus.length > 0 && parsed.verdict === 'CONTINUE_FOCUSED') {
    verdictLines.push(`下周期聚焦：${parsed.whiteboard.nextFocus.map((f, i) => `${i + 1}. ${f}`).join('；')}`)
  }
  if (parsed.whiteboard.decisionsNeeded.length > 0 && parsed.verdict === 'NEED_USER_DECISION') {
    verdictLines.push(`待主席拍板：${parsed.whiteboard.decisionsNeeded.map((d, i) => `${i + 1}. ${d}`).join('；')}`)
  }
  return verdictLines.join('\n\n')
}

export function toMemberSnapshot(m: RoundtableMember): SwarmMemberSnapshot {
  const isTimedOut = m.status !== 'killed' && m.lastOutcome === 'timeout'
  const isFailed =
    m.status !== 'killed' &&
    (m.lastOutcome === 'failed' || m.lastOutcome === 'timeout' || Boolean(m.lastError?.trim()))
  const activity = isTimedOut
    ? '本轮超时'
    : isFailed
      ? '本轮失败'
      : m.status === 'working'
        ? '思考中'
        : m.turnsCompleted === 0 && m.status !== 'killed'
          ? '尚未发言'
          : undefined
  return {
    name: m.name,
    role: 'worker',
    status: m.status,
    model: m.model,
    displayName: m.displayName,
    agentId: m.agentId,
    family: m.family,
    ...(m.stance ? { stance: m.stance } : {}),
    ...(m.effort ? { effort: m.effort } : {}),
    ...(m.selectionReason ? { selectionReason: m.selectionReason } : {}),
    costUsd: Number(m.costUsd.toFixed(6)),
    stepCount: m.turnsCompleted,
    ...(activity ? { activity } : {}),
    unreadCount: 0,
    ...(m.lastPostSeq !== undefined ? { lastPostSeq: m.lastPostSeq } : {}),
    ...(m.lastActiveAt !== undefined ? { lastActiveAt: m.lastActiveAt } : {}),
    ...(m.inputTokens > 0 ? { inputTokens: m.inputTokens } : {}),
    ...(m.outputTokens > 0 ? { outputTokens: m.outputTokens } : {}),
    ...(isFailed
      ? {
          failed: true,
          lastError: m.lastError?.trim() || (isTimedOut ? ROUNDTABLE_MEMBER_TIMEOUT_ERROR : '本轮执行异常'),
        }
      : {}),
  }
}

export interface SnapshotStateView {
  roundtableId: string
  topic: string
  stage: RoundtableStage
  round: number
  cycle: number
  roundsPerCycle: number
  maxCycles: number
  blindOpeningRevealed: boolean
  plannerModel?: string
  planningBriefing?: string
  planningRationale?: string
  planningFallback?: boolean
  leaderExecutionRequested?: boolean
  judgeModel?: string
  lastVerdict?: RoundtableJudgeVerdict
  lastJudgeReason?: string
  totalCostUsd: number
  whiteboard: RoundtableWhiteboard
  resolutionPath?: string
  transcriptPath?: string
  resolutionTitle?: string
  resolutionSummary?: string
  pausedByUserStop?: boolean
  members: readonly RoundtableMember[]
  posts: readonly RoundtablePost[]
  seqCounter: number
  revision: number
  startedAt: number
  updatedAt: number
}

export function buildRoundtableSnapshot(state: SnapshotStateView): SwarmSnapshot {
  const phase: SwarmSnapshot['phase'] =
    state.stage === 'concluded'
      ? 'completed'
      : state.stage === 'paused_for_user'
        ? 'interrupted'
        : 'running'

  const roundtableMeta: RoundtableSnapshotMeta = {
    roundtableId: state.roundtableId,
    stage: state.stage,
    round: state.round,
    cycle: state.cycle,
    roundsPerCycle: state.roundsPerCycle,
    maxCycles: state.maxCycles,
    blindOpeningRevealed: state.blindOpeningRevealed,
    ...(state.plannerModel ? { plannerModel: state.plannerModel } : {}),
    ...(state.planningBriefing ? { planningBriefing: state.planningBriefing } : {}),
    ...(state.planningRationale ? { planningRationale: state.planningRationale } : {}),
    ...(state.planningFallback !== undefined ? { planningFallback: state.planningFallback } : {}),
    ...(state.leaderExecutionRequested ? { leaderExecutionRequested: true } : {}),
    ...(state.judgeModel ? { judgeModel: state.judgeModel } : {}),
    ...(state.lastVerdict ? { lastVerdict: state.lastVerdict } : {}),
    ...(state.lastJudgeReason ? { lastJudgeReason: state.lastJudgeReason } : {}),
    totalCostUsd: Number(state.totalCostUsd.toFixed(6)),
    whiteboard: state.whiteboard,
    ...(state.resolutionPath ? { resolutionPath: state.resolutionPath } : {}),
    ...(state.transcriptPath ? { transcriptPath: state.transcriptPath } : {}),
    ...(state.resolutionSummary ? { resolutionSummary: state.resolutionSummary } : {}),
    ...(state.resolutionTitle ? { resolutionTitle: state.resolutionTitle } : {}),
  }

  const wirePosts: SwarmBoardPost[] = state.posts.map((p) => {
    const hidden = p.blindHidden === true && !state.blindOpeningRevealed
    return {
      seq: p.seq,
      agent: p.agent,
      text: hidden ? '' : p.text,
      ...(p.time ? { time: p.time } : {}),
      ...(p.channel ? { channel: p.channel } : {}),
      ...(p.kind ? { kind: p.kind } : {}),
      mentions: [...p.mentions],
      round: p.round,
      cycle: p.cycle,
      tag: p.tag,
      ...(hidden ? { blindHidden: true } : p.round === 1 ? { blindHidden: false } : {}),
    }
  })

  return {
    swarmId: state.roundtableId,
    title: state.resolutionTitle || state.topic.slice(0, 120),
    phase,
    revision: state.revision,
    updatedAt: state.updatedAt,
    startedAt: state.startedAt,
    boardMode: 'roundtable',
    roundtable: roundtableMeta,
    members: state.members.map(toMemberSnapshot),
    channels: [
      {
        name: 'roundtable',
        topic: state.topic.slice(0, 120),
        memberCount: state.members.filter((m) => m.status !== 'killed').length,
        postCount: wirePosts.length,
      },
    ],
    posts: wirePosts,
    totalPosts: wirePosts.length,
    lastPostSeq: state.seqCounter,
  }
}

export function buildRoundtableTurnOutcome(state: SnapshotStateView): RoundtableTurnOutcome {
  const lines: string[] = []
  if (state.stage === 'concluded') {
    lines.push(`**圆桌讨论已达成决议**：${state.resolutionTitle || state.topic.slice(0, 80)}`)
    if (state.resolutionSummary || state.whiteboard.summary) {
      lines.push('', state.resolutionSummary || state.whiteboard.summary)
    }
    if (state.whiteboard.consensus.length > 0) {
      lines.push('', '**核心共识**：', ...state.whiteboard.consensus.map((c) => `- ${c}`))
    }
    if (state.resolutionPath) {
      lines.push('', state.leaderExecutionRequested
        ? '下一步由主模型按你的要求执行并验证，实际结果以主对话回报为准。'
        : `决议书已保存至 \`${state.resolutionPath}\`，可在圆桌面板一键转蜂群或单兵执行。`)
    }
  } else {
    const stageLabel =
      state.round === 0
        ? '会前摸排阶段'
        : `第 ${state.cycle} 周期 · 第 ${state.round} 轮`
    const headline = state.pausedByUserStop
      ? `**圆桌讨论已暂停**（${stageLabel}）`
      : `**圆桌讨论已暂停，等待你的拍板**（${stageLabel}）`
    lines.push(headline)
    if (state.lastJudgeReason) lines.push('', state.lastJudgeReason)
    if (state.whiteboard.summary) lines.push('', `**当前摘要**：${state.whiteboard.summary}`)
    if (state.whiteboard.decisionsNeeded.length > 0) {
      lines.push('', '**待你拍板事项**：', ...state.whiteboard.decisionsNeeded.map((d, i) => `${i + 1}. ${d}`))
    }
    lines.push('', state.round === 0
      ? '你可以在圆桌模式下直接回复，继续讨论。'
      : '你可以直接回复指示继续下一周期，或在圆桌面板中插话追问、邀人、再辩一轮或拍板结案。')
  }

  const failedMembers = state.members.filter(
    (m) => m.status !== 'killed' && typeof m.lastError === 'string' && m.lastError.trim().length > 0,
  )
  if (failedMembers.length > 0) {
    lines.push(
      '',
      '**部分席位异常提示**：',
      ...failedMembers.map((m) => {
        const rawErr = m.lastError!.trim().replace(/\s+/g, ' ')
        const errSummary = rawErr.length > 160 ? `${rawErr.slice(0, 159)}…` : rawErr
        return `- ${m.displayName}（\`${m.model}\`）：${errSummary}`
      }),
    )
  }

  return {
    roundtableId: state.roundtableId,
    stage: state.stage,
    round: state.round,
    cycle: state.cycle,
    summaryText: lines.join('\n'),
    ...(state.resolutionPath ? { resolutionPath: state.resolutionPath } : {}),
    ...(state.transcriptPath ? { transcriptPath: state.transcriptPath } : {}),
    totalCostUsd: Number(state.totalCostUsd.toFixed(6)),
    ...(state.stage === 'paused_for_user' && state.pausedByUserStop ? { pausedByUserStop: true } : {}),
  }
}
