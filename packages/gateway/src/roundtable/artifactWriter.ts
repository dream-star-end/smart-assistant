/**
 * Roundtable artifact writer: persists 4-section executable resolution & full
 * transcript under `<workspaceDir>/roundtable/`, and provides strict workspace
 * path containment verification for `roundtableHandoff`.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { RoundtableWhiteboard } from '@openclaude/protocol'
import type {
  RoundtableMember,
  RoundtablePost,
  RoundtableResolutionSections,
} from './types.js'

const SAFE_ID_RE = /[^A-Za-z0-9_-]/g

function sanitizeFileToken(id: string): string {
  const cleaned = id.replace(SAFE_ID_RE, '_').slice(0, 80)
  return cleaned || 'roundtable'
}

export interface WriteRoundtableArtifactsInput {
  workspaceDir: string
  roundtableId: string
  topic: string
  title: string
  summary: string
  whiteboard: RoundtableWhiteboard
  members: readonly RoundtableMember[]
  posts: readonly RoundtablePost[]
  plannerModel?: string
  planningBriefing?: string
  judgeModel?: string
  totalCostUsd: number
  sections?: RoundtableResolutionSections
  userNote?: string
  concludedAt?: number
}

export interface WriteRoundtableArtifactsResult {
  resolutionPath: string
  transcriptPath: string
}

function renderConsensusSection(whiteboard: RoundtableWhiteboard): string {
  if (whiteboard.consensus.length === 0) return '- （暂无显式条目，详见决议摘要）'
  return whiteboard.consensus.map((item) => `- ${item}`).join('\n')
}

function renderConflictsSection(whiteboard: RoundtableWhiteboard): string {
  if (whiteboard.conflicts.length === 0) return '- 无遗留未决分歧。'
  return whiteboard.conflicts
    .map((c) => {
      const posLines = c.positions.map((p) => `  - **${p.member}**: ${p.stance}`).join('\n')
      return `- **[${c.status === 'resolved' ? '已裁决' : '待决策'}] ${c.topic}**${posLines ? `\n${posLines}` : ''}`
    })
    .join('\n')
}

function escapeMarkdownTableCell(raw: string): string {
  return raw.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

function summarizeMemberError(raw?: string): string {
  const cleaned = raw?.replace(/\s+/g, ' ').trim() ?? ''
  if (!cleaned) return ''
  return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned
}

function formatParticipantSuffix(m: RoundtableMember): string {
  if (m.status === 'killed') return ' · 已离席'
  if (m.lastOutcome === 'timeout') {
    return m.turnsCompleted === 0 ? ' · 超时缺席' : ' · 部分轮次超时'
  }
  if (m.lastOutcome === 'failed' || Boolean(m.lastError?.trim())) {
    return m.turnsCompleted === 0 ? ' · 失败缺席' : ' · 部分轮次失败'
  }
  if (m.turnsCompleted === 0) return ' · 未发言'
  return ''
}

function formatTranscriptMemberStatus(m: RoundtableMember): string {
  if (m.status === 'killed') {
    return m.turnsCompleted === 0 ? '已离席（0 发言）' : `已离席（${m.turnsCompleted} 发言）`
  }
  const err = summarizeMemberError(m.lastError)
  if (m.lastOutcome === 'timeout') {
    const detail = err ? `：${err}` : ''
    return m.turnsCompleted === 0 ? `超时缺席（0 发言${detail}）` : `超时（${m.turnsCompleted} 发言${detail}）`
  }
  if (m.lastOutcome === 'failed' || Boolean(m.lastError?.trim())) {
    const detail = err ? `：${err}` : ''
    return m.turnsCompleted === 0 ? `失败缺席（0 发言${detail}）` : `失败（${m.turnsCompleted} 发言${detail}）`
  }
  if (m.turnsCompleted === 0) return '未发言（0 发言）'
  return `正常（${m.turnsCompleted} 发言）`
}

function buildResolutionMarkdown(input: WriteRoundtableArtifactsInput): string {
  const ts = new Date(input.concludedAt ?? Date.now()).toISOString()
  const participants = input.members
    .map((m) => `${m.displayName} (\`${m.name}\` / ${m.model}${formatParticipantSuffix(m)})`)
    .join('、')

  const sec1 =
    input.sections?.conclusion ||
    input.summary ||
    input.whiteboard.summary ||
    `针对议题「${input.topic}」达成以下综合结论。`

  const sec2Parts: string[] = []
  if (input.sections?.rationaleAndTradeoffs) {
    sec2Parts.push(input.sections.rationaleAndTradeoffs)
  }
  sec2Parts.push(`### 已达成共识\n${renderConsensusSection(input.whiteboard)}`)
  sec2Parts.push(`### 分歧与取舍记录\n${renderConflictsSection(input.whiteboard)}`)
  if (input.userNote) {
    sec2Parts.push(`### 主席最终拍板补充\n${input.userNote}`)
  }

  const sec3 =
    input.sections?.actionPlan ||
    (input.whiteboard.nextFocus.length > 0
      ? input.whiteboard.nextFocus.map((step, i) => `${i + 1}. ${step}`).join('\n')
      : '1. 按上述核心决议拆分实施任务。\n2. 优先验证关键接口与风险假设。\n3. 完成后执行回归与验收检查。')

  const sec4 =
    input.sections?.risksAndVerification ||
    (input.whiteboard.decisionsNeeded.length > 0
      ? input.whiteboard.decisionsNeeded.map((d) => `- 待确认边界：${d}`).join('\n')
      : '- 确保改动严格限定在目标范围内，不破坏现有向后兼容契约。\n- 补齐核心逻辑单测与关键路径端到端验证。')

  return [
    `# 圆桌决议书：${input.title}`,
    '',
    `- **圆桌 ID**: \`${input.roundtableId}\``,
    `- **讨论议题**: ${input.topic}`,
    `- **结案时间**: ${ts}`,
    `- **参与成员**: ${participants || '无'}`,
    `- **独立裁判**: \`${input.judgeModel ?? 'auto'}\``,
    `- **累计估算成本**: $${input.totalCostUsd.toFixed(4)}`,
    '',
    '## 1. 核心决议与目标方案',
    '',
    sec1,
    '',
    '## 2. 关键共识与分歧取舍',
    '',
    sec2Parts.join('\n\n'),
    '',
    '## 3. 可执行落地方案与步骤',
    '',
    sec3,
    '',
    '## 4. 风险护栏与验收标准',
    '',
    sec4,
    '',
  ].join('\n')
}

function buildTranscriptMarkdown(input: WriteRoundtableArtifactsInput): string {
  const ts = new Date(input.concludedAt ?? Date.now()).toISOString()
  const lines: string[] = [
    `# 圆桌完整纪要：${input.title}`,
    '',
    `- **圆桌 ID**: \`${input.roundtableId}\``,
    `- **讨论议题**: ${input.topic}`,
    `- **结案时间**: ${ts}`,
    ...(input.plannerModel ? [`- **摸排组局主模型**: \`${input.plannerModel}\``] : []),
    `- **独立裁判**: \`${input.judgeModel ?? 'auto'}\``,
    `- **累计估算成本**: $${input.totalCostUsd.toFixed(4)}`,
    '',
    '## 席位名单',
    '',
    '| 成员 | 展示名 | 模型 | 家族 | 思考强度 | 视角 | 状态 | 费用 (USD) |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ]

  for (const m of input.members) {
    lines.push(
      `| \`${m.name}\` | ${escapeMarkdownTableCell(m.displayName)} | \`${m.model}\` | ${escapeMarkdownTableCell(m.family)} | ${m.effort ?? '-'} | ${escapeMarkdownTableCell(m.stance ?? '-')} | ${escapeMarkdownTableCell(formatTranscriptMemberStatus(m))} | $${m.costUsd.toFixed(4)} |`,
    )
  }

  if (input.planningBriefing?.trim()) {
    lines.push('', '## 会前共享摸排简报', '', input.planningBriefing.trim())
  }

  lines.push('', '## 讨论记录', '')
  const byRound = new Map<number, RoundtablePost[]>()
  for (const post of input.posts) {
    const list = byRound.get(post.round) ?? []
    list.push(post)
    byRound.set(post.round, list)
  }
  const rounds = [...byRound.keys()].sort((a, b) => a - b)
  for (const r of rounds) {
    lines.push(r === 0 ? '### 会前摸排与组局' : `### 第 ${r} 轮`, '')
    for (const p of byRound.get(r) ?? []) {
      const body = p._hiddenText ?? p.text
      const timeTag = p.time ? ` · ${p.time}` : ''
      lines.push(`#### [${p.tag}] ${p.agent} (#${p.seq}${timeTag})`, '', body, '')
    }
  }

  return lines.join('\n')
}

export async function writeRoundtableArtifacts(
  input: WriteRoundtableArtifactsInput,
): Promise<WriteRoundtableArtifactsResult> {
  const safeId = sanitizeFileToken(input.roundtableId)
  const dir = path.join(path.resolve(input.workspaceDir), 'roundtable')
  await mkdir(dir, { recursive: true })
  const resolutionPath = path.join(dir, `resolution-${safeId}.md`)
  const transcriptPath = path.join(dir, `transcript-${safeId}.md`)

  await Promise.all([
    writeFile(resolutionPath, buildResolutionMarkdown(input), 'utf8'),
    writeFile(transcriptPath, buildTranscriptMarkdown(input), 'utf8'),
  ])

  return { resolutionPath, transcriptPath }
}

/**
 * Resolve a candidate handoff artifact path against `workspaceDir` and verify it
 * is strictly contained inside `workspaceDir` (no `..` traversal, no symlink escape).
 * Returns the resolved safe absolute path, or `null` if rejected.
 */
export function resolveSafeWorkspaceArtifactPath(
  candidatePath: string,
  workspaceDir: string,
): string | null {
  const trimmed = candidatePath.trim()
  if (!trimmed || !workspaceDir.trim()) return null
  if (trimmed.includes('\0')) return null

  const rootResolved = path.resolve(workspaceDir)
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(rootResolved, trimmed)

  const rel = path.relative(rootResolved, resolved)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null
  }

  // If the file or workspace exists on disk, also verify realpaths to block symlink escapes.
  try {
    const realRoot = realpathSync(rootResolved)
    const stat = lstatSync(resolved)
    if (stat.isSymbolicLink()) {
      const realTarget = realpathSync(resolved)
      const realRel = path.relative(realRoot, realTarget)
      if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        return null
      }
      return realTarget
    }
    const realTarget = realpathSync(resolved)
    const realRel = path.relative(realRoot, realTarget)
    if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      return null
    }
    return realTarget
  } catch {
    // Target may not exist yet or workspaceDir may be virtual in unit tests; lexical containment already passed.
    return resolved
  }
}
