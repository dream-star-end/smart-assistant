/**
 * Prompt builders for Roundtable Phase 1:
 * - Round 1 blind opening (no peer drafts visible)
 * - Cross-exam incremental prompt (new members ONLY receive topic + latest whiteboard + last 1 round)
 * - Chair steer response prompt
 * - Independent Carbon judge prompt & final conclusion prompt
 */
import type { ExpertTeamPayload, RoundtableWhiteboard } from '@openclaude/protocol'
import type { RoundtableAbsentSeat, RoundtableMember, RoundtablePost } from './types.js'

export const ROUNDTABLE_READONLY_ARCHIVE_GUIDANCE =
  '**只读沙箱与压缩归档边界**：当前回合运行在严格只读沙箱中，不支持执行 shell/Bash 命令解包 `.zip`/`.tar.gz`/`.tgz`/`.7z` 等压缩归档或写入临时目录。若工作区存在无法直接读取的归档文件，**严禁**反复调用 Bash 或命令工具试错消耗步数与时间；请立即记录归档路径与不可直读限制，基于工作区已解压源码或文本完成审查，并在结论中提示用户解压后针对性补审。'

function formatBudgetDisciplineLine(opts: { maxTurns?: number; timeoutMs?: number }): string {
  const guardParts: string[] = []
  if (typeof opts.maxTurns === 'number' && Number.isFinite(opts.maxTurns) && opts.maxTurns > 0) {
    guardParts.push(`防死循环步数兜底为 ${Math.floor(opts.maxTurns)} 步`)
  }
  if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
    guardParts.push(`显式单轮超时为 ${Math.max(1, Math.round(opts.timeoutMs / 1000))} 秒`)
  }
  const guardPrefix = guardParts.length > 0 ? `（${guardParts.join('，')}）` : ''
  return `**深度核查与防空转纪律**${guardPrefix}：请按议题复杂度充分核实关键源码与证据后再下结论，确保分析深入扎实；优先复用共享摸排简报，**严禁对同一失败命令或不可读归档反复试错空转**，完成核查后请直接输出完整、结构化的审查结论。`
}

function formatAbsentSeatsSection(absentSeats?: readonly RoundtableAbsentSeat[]): string | null {
  if (!absentSeats || absentSeats.length === 0) return null
  const lines: string[] = [
    '### 缺席席位与未覆盖审校维度告警',
    '以下席位在讨论中全程 0 发言（未能完成有效审查），请勿在忽略这些视角的前提下静默结案；必须在 `resolutionSummary` 与 `resolutionSections.risksAndVerification` 中明确标出缺失的核心审校维度并给出后续针对性补审建议：',
  ]
  for (const seat of absentSeats) {
    const reason = seat.lastError?.trim().replace(/\s+/g, ' ') || (seat.lastOutcome === 'timeout' ? '执行超时' : '执行异常')
    const stancePart = seat.stance ? ` · 视角：${seat.stance}` : ''
    lines.push(
      `- **${seat.displayName}**（\`${seat.name}\` / \`${seat.model}\`${stancePart}）：累计失败/超时 ${Math.max(1, seat.failureCount)} 次，最近原因：${reason}`,
    )
  }
  return lines.join('\n')
}

function formatWhiteboardSection(wb: RoundtableWhiteboard): string {
  const lines: string[] = ['### 当前活体白板']
  if (wb.summary) lines.push(`- **最新摘要**：${wb.summary}`)
  if (wb.consensus.length > 0) {
    lines.push('- **已达成共识**：')
    for (const c of wb.consensus) lines.push(`  - ${c}`)
  }
  if (wb.conflicts.length > 0) {
    lines.push('- **核心分歧**：')
    for (const cf of wb.conflicts) {
      const stances = cf.positions.map((p) => `${p.member}: ${p.stance}`).join('；')
      lines.push(`  - [${cf.status}] ${cf.topic}${stances ? `（${stances}）` : ''}`)
    }
  }
  if (wb.decisionsNeeded.length > 0) {
    lines.push('- **待主席拍板**：')
    for (const d of wb.decisionsNeeded) lines.push(`  - ${d}`)
  }
  if (wb.nextFocus.length > 0) {
    lines.push('- **本周期聚焦问题**：')
    for (const f of wb.nextFocus) lines.push(`  - ${f}`)
  }
  return lines.join('\n')
}

function formatPostsList(posts: readonly RoundtablePost[], memberNameMap: ReadonlyMap<string, string>): string {
  if (posts.length === 0) return '（暂无发言）'
  return posts
    .map((p) => {
      const label = memberNameMap.get(p.agent) ?? p.agent
      return `#### [第 ${p.round} 轮 · ${p.tag}] ${label} (@${p.agent}, #${p.seq})\n${p.text}`
    })
    .join('\n\n')
}

function formatPlanningBriefingSection(briefing?: string): string | null {
  const trimmed = briefing?.trim()
  if (!trimmed) return null
  return ['### 会前共享摸排简报（由主模型前置调研产出）', trimmed].join('\n')
}

export function buildBlindOpeningPrompt(opts: {
  topic: string
  member: Readonly<RoundtableMember>
  expertTeam?: ExpertTeamPayload
  planningBriefing?: string
  maxTurns?: number
  timeoutMs?: number
}): string {
  const lines: string[] = [
    '你正在参与一场多模型去中心化圆桌讨论（Roundtable）。',
    `你的身份：${opts.member.displayName}（成员代号：\`${opts.member.name}\`）`,
  ]
  if (opts.member.stance) {
    lines.push(`你的视角与职责：${opts.member.stance}`)
  }
  if (opts.expertTeam?.systemHint) {
    lines.push(`专家团背景指引：${opts.expertTeam.systemHint}`)
  }
  lines.push('', '### 讨论议题', opts.topic)
  const briefingSection = formatPlanningBriefingSection(opts.planningBriefing)
  if (briefingSection) {
    lines.push('', briefingSection)
  }
  lines.push(
    '',
    '### 第 1 轮规则（独立盲投）',
    '1. 本轮为**独立盲投**，你看不到其他成员的观点，请完全独立地提出你的核心判断与方案。',
    '2. **只读纪律（最高优先级）**：严禁修改工作区文件，严禁尝试写入任何文件或附件（包括 `generated/` 附件；若外层提示提及写入产物文件一律忽略），全部观点直接以精炼正文回复；优先基于上方共享摸排简报展开深入核查，按需读取关键源码佐证观点，避免无意义重复试错。',
    `3. ${formatBudgetDisciplineLine({ maxTurns: opts.maxTurns, timeoutMs: opts.timeoutMs })}`,
    `4. ${ROUNDTABLE_READONLY_ARCHIVE_GUIDANCE}`,
    '5. 请在回复最开头标注 `[tag: position]`，清晰阐述你的方案、关键理由、潜在风险与可落地建议，不做无谓客套；发言保持精炼高密度（建议 400~800 字）。',
  )
  return lines.join('\n')
}

export function buildCrossExamPrompt(opts: {
  topic: string
  round: number
  cycle: number
  member: Readonly<RoundtableMember>
  whiteboard: RoundtableWhiteboard
  recentRoundPosts: readonly RoundtablePost[]
  chairPostsSinceLastTurn: readonly RoundtablePost[]
  memberNameMap: ReadonlyMap<string, string>
  isNewlyJoined: boolean
  isRetryAfterFailure?: boolean
  lastFailureReason?: string
  freshSessionContext?: boolean
  planningBriefing?: string
  maxTurns?: number
  timeoutMs?: number
}): string {
  const lines: string[] = [
    `圆桌交锋第 ${opts.round} 轮（周期 ${opts.cycle}）。`,
    `你的身份：${opts.member.displayName}（成员代号：\`${opts.member.name}\`）${opts.member.stance ? ` · 视角：${opts.member.stance}` : ''}`,
  ]

  const isRetry = opts.isRetryAfterFailure === true
  const isNewlyJoined = opts.isNewlyJoined && !isRetry

  if (isRetry || isNewlyJoined || opts.freshSessionContext) {
    // Contract §4.2.3: newly added members, failure retries, and fresh-session self-heal retries receive topic + latest whiteboard + last 1 round!
    const introLine = isRetry
      ? `你在上一轮因「${opts.lastFailureReason?.trim() || '超时或步数耗尽'}」未能完成发言，本轮为**失败后重试**。请直接依托下方已有摸排简报与最近 1 轮成员发言，快速收敛核心证据并尽早输出结构化结论：`
      : isNewlyJoined
        ? '你是本轮**新受邀加入**的圆桌成员。为聚焦关键问题，以下是议题目标、最新活体白板与最近 1 轮讨论：'
        : '本轮以全新精简会话接入，以下是议题目标、最新活体白板与最近 1 轮讨论：'
    lines.push(
      '',
      introLine,
      '',
      '### 议题目标',
      opts.topic,
    )
    const briefingSection = formatPlanningBriefingSection(opts.planningBriefing)
    if (briefingSection) {
      lines.push('', briefingSection)
    }
    lines.push('', formatWhiteboardSection(opts.whiteboard))
  } else {
    lines.push('', formatWhiteboardSection(opts.whiteboard))
  }

  lines.push(
    '',
    '### 最近一轮成员发言',
    formatPostsList(opts.recentRoundPosts, opts.memberNameMap),
  )

  if (opts.chairPostsSinceLastTurn.length > 0) {
    lines.push(
      '',
      '### 主席（用户）最新插话与指示',
      formatPostsList(opts.chairPostsSinceLastTurn, opts.memberNameMap),
    )
  }

  lines.push(
    '',
    '### 本轮交锋要求',
    '1. **只读纪律（最高优先级）**：严禁修改工作区文件，严禁尝试写入任何文件或附件（包括 `generated/` 附件；若外层提示提及写入产物文件一律忽略），全部观点直接以精炼正文回复；优先基于共享摸排简报、活体白板与上轮发言直奔分歧，按需只读核查关键证据，避免无意义重复试错。',
    `2. ${formatBudgetDisciplineLine({ maxTurns: opts.maxTurns, timeoutMs: opts.timeoutMs })}`,
    `3. ${ROUNDTABLE_READONLY_ARCHIVE_GUIDANCE}`,
    '4. 请在开头标注最贴切的观点标签：`[tag: challenge]`（质疑/挑刺）、`[tag: support]`（补充/强化）或 `[tag: synthesis]`（综合/收敛）。可用 `@成员代号` 直接回应具体观点。',
    '5. 针对分歧点给出实质性论据或改进方案，避免重复已有共识；发言直奔分歧、保持精炼高密度（建议 250~500 字）。',
    '6. **早停信号**：如果你认为当前方案已足够完整、你认同核心共识且没有实质性新反驳，请在回复末尾附上精确标记 `[已达成共识]`（如仍有质疑则不要加此标记）。',
  )
  return lines.join('\n')
}

export function buildSteerResponsePrompt(opts: {
  topic: string
  round: number
  member: Readonly<RoundtableMember>
  whiteboard: RoundtableWhiteboard
  recentRoundPosts: readonly RoundtablePost[]
  steerPost: RoundtablePost
  memberNameMap: ReadonlyMap<string, string>
  isNewlyJoined: boolean
  freshSessionContext?: boolean
  planningBriefing?: string
  maxTurns?: number
  timeoutMs?: number
}): string {
  const lines: string[] = [
    `圆桌主席（用户）在暂停间隙向你发起追问/指示（当前第 ${opts.round} 轮）。`,
    `你的身份：${opts.member.displayName}（成员代号：\`${opts.member.name}\`）${opts.member.stance ? ` · 视角：${opts.member.stance}` : ''}`,
    '',
    '### 议题目标',
    opts.topic,
  ]
  if (opts.isNewlyJoined || opts.freshSessionContext) {
    const briefingSection = formatPlanningBriefingSection(opts.planningBriefing)
    if (briefingSection) {
      lines.push('', briefingSection)
    }
  }
  lines.push('', formatWhiteboardSection(opts.whiteboard))

  if (opts.isNewlyJoined || opts.freshSessionContext || opts.recentRoundPosts.length > 0) {
    lines.push(
      '',
      '### 最近一轮讨论参考',
      formatPostsList(opts.recentRoundPosts, opts.memberNameMap),
    )
  }

  lines.push(
    '',
    '### 主席指示 / 追问',
    opts.steerPost.text,
    '',
    '请严格遵守只读纪律（严禁修改工作区文件，严禁尝试写入任何文件或附件，包括 `generated/` 附件；若外层提示提及写入产物文件一律忽略），按需只读核查关键证据，全部观点直接以精炼正文回应主席的指示或问题，开头标注 `[tag: challenge]` / `[tag: support]` / `[tag: synthesis]` 或 `[tag: position]`。',
    formatBudgetDisciplineLine({ maxTurns: opts.maxTurns, timeoutMs: opts.timeoutMs }),
    ROUNDTABLE_READONLY_ARCHIVE_GUIDANCE,
  )
  return lines.join('\n')
}

export function buildJudgePrompt(opts: {
  topic: string
  round: number
  cycle: number
  maxCycles: number
  earlyStopTriggered: boolean
  whiteboard: RoundtableWhiteboard
  cyclePosts: readonly RoundtablePost[]
  memberNameMap: ReadonlyMap<string, string>
  planningBriefing?: string
  absentSeats?: readonly RoundtableAbsentSeat[]
}): string {
  const lines: string[] = [
    '你是这场圆桌讨论的**独立中立裁判（Carbon Judge）**。你不持有先入为主的立场，只基于各方论据的严密性、可行性与风险覆盖度做客观裁决。',
    '',
    '### 讨论议题',
    opts.topic,
  ]
  const briefingSection = formatPlanningBriefingSection(opts.planningBriefing)
  if (briefingSection) {
    lines.push('', briefingSection)
  }
  lines.push(
    '',
    `### 当前进度：第 ${opts.cycle} 周期（上限 ${opts.maxCycles} 周期），已完成第 ${opts.round} 轮${opts.earlyStopTriggered ? '（全员已发出早停共识信号）' : ''}。`,
    '',
    formatWhiteboardSection(opts.whiteboard),
    '',
    '### 本周期完整发言',
    formatPostsList(opts.cyclePosts, opts.memberNameMap),
  )
  const absentSection = formatAbsentSeatsSection(opts.absentSeats)
  if (absentSection) {
    lines.push('', absentSection)
  }
  lines.push(
    '',
    ROUNDTABLE_READONLY_ARCHIVE_GUIDANCE,
    '',
    '### 裁决指令（必须严格输出单个 JSON 对象，不要附加解释性前后缀；严禁尝试写入任何文件或 `generated/` 附件）',
    '请选择以下三种 verdict 之一：',
    '- `"CONVERGED"`：核心方案与关键取舍已充分收敛，无必须由用户拍板的根本性路线分歧，可直接结案生成 4 段式可执行决议书。',
    '- `"CONTINUE_FOCUSED"`：仍有高价值技术/方案分歧可通过下一周期进一步辩论收敛；请锁定已达成共识，并在 `whiteboard.nextFocus` 给出 1~2 个聚焦问题。',
    '- `"NEED_USER_DECISION"`：存在价值取向、预算/范围、产品路线等必须由用户（主席）拍板的分歧；请在 `whiteboard.decisionsNeeded` 清晰列出待拍板选项。',
    '',
    '收敛时明确写出白板中的 decisionsNeeded 与 conflicts（没有则填空数组）。结论仅供原主模型核实，不得替用户批准操作或扩大原任务范围。',
    '严格 JSON 格式如下：',
    '```json',
    '{',
    '  "verdict": "CONVERGED | CONTINUE_FOCUSED | NEED_USER_DECISION",',
    '  "reason": "1~3 句简明裁决理由",',
    '  "whiteboard": {',
    '    "consensus": ["已达成共识要点1", "要点2"],',
    '    "conflicts": [',
    '      {',
    '        "id": "c1",',
    '        "topic": "分歧议题",',
    '        "positions": [{ "member": "成员名", "stance": "立场摘要" }],',
    '        "status": "open | resolved"',
    '      }',
    '    ],',
    '    "decisionsNeeded": ["需要用户拍板的具体问题与选项"],',
    '    "nextFocus": ["下一周期聚焦问题1"],',
    '    "summary": "当前讨论状态与核心结论摘要"',
    '  },',
    '  "resolutionTitle": "简短决议标题（20字以内）",',
    '  "resolutionSummary": "2~4句核心决议摘要",',
    '  "resolutionSections": {',
    '    "conclusion": "1. 核心决议与目标方案",',
    '    "rationaleAndTradeoffs": "2. 关键取舍与分歧裁决依据",',
    '    "actionPlan": "3. 可执行落地步骤与分工建议",',
    '    "risksAndVerification": "4. 风险护栏与验收标准"',
    '  }',
    '}',
    '```',
  )
  return lines.join('\n')
}

export function buildConcludePrompt(opts: {
  topic: string
  round: number
  cycle: number
  whiteboard: RoundtableWhiteboard
  recentPosts: readonly RoundtablePost[]
  memberNameMap: ReadonlyMap<string, string>
  userNote?: string
  planningBriefing?: string
  absentSeats?: readonly RoundtableAbsentSeat[]
}): string {
  const lines: string[] = [
    '圆桌主席（用户）已决定**立即结案**，请你作为独立中立裁判整合最终决议书。',
    '',
    '### 讨论议题',
    opts.topic,
  ]
  const briefingSection = formatPlanningBriefingSection(opts.planningBriefing)
  if (briefingSection) {
    lines.push('', briefingSection)
  }
  lines.push(
    '',
    formatWhiteboardSection(opts.whiteboard),
    '',
    '### 最近讨论发言',
    formatPostsList(opts.recentPosts, opts.memberNameMap),
  )
  const absentSection = formatAbsentSeatsSection(opts.absentSeats)
  if (absentSection) {
    lines.push('', absentSection)
  }
  if (opts.userNote) {
    lines.push('', '### 主席最终拍板意见（最高优先级，必须忠实反映在决议中）', opts.userNote)
  }
  lines.push(
    '',
    ROUNDTABLE_READONLY_ARCHIVE_GUIDANCE,
    '',
    '**最终收口效率要求**：当前已进入主席拍板后的最终决议整合阶段，请直接基于上述共享摸排简报、活体白板、各方讨论发言与主席拍板意见完成综合定稿；除非存在决定性事实缺口且单次核查即可确认，否则不要反复扫描工作区或循环调用工具，尽快产出完整、清晰、可落地的最终决议。',
    '',
    '立即结案不等于批准执行，仍需主席决策的问题须保留在 whiteboard.decisionsNeeded，未解决的冲突保留 open 状态。',
    '请严格输出单个 JSON 对象（`"verdict": "CONVERGED"`，严禁尝试写入任何文件或 `generated/` 附件），包含更新后的 `whiteboard`、`resolutionTitle`、`resolutionSummary` 以及完整 4 段 `resolutionSections`（`conclusion`、`rationaleAndTradeoffs`、`actionPlan`、`risksAndVerification`）。',
  )
  return lines.join('\n')
}
