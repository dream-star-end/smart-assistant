/**
 * Member response parsing (post tag + early-stop consensus signal) and robust
 * Carbon judge JSON verdict extraction.
 */
import {
  isRoundtableJudgeVerdict,
  isRoundtablePostTag,
  type RoundtableConflictItem,
  type RoundtableConflictPosition,
  type RoundtableJudgeVerdict,
  type RoundtablePostTag,
  type RoundtableWhiteboard,
} from '@openclaude/protocol'
import type { ParsedJudgeVerdict, RoundtableResolutionSections } from './types.js'

export interface ParsedMemberResponse {
  text: string
  tag: RoundtablePostTag
  consensusSignaled: boolean
  mentions: string[]
}

const CONSENSUS_MARKER_RE = /\[已达成共识\]/i

const LEADING_TAG_PATTERNS: ReadonlyArray<{ re: RegExp; tag: RoundtablePostTag }> = [
  { re: /^\s*\[(?:tag\s*[:：]\s*)?(?:position|立论|观点)\]\s*/i, tag: 'position' },
  { re: /^\s*\[(?:tag\s*[:：]\s*)?(?:challenge|质疑|反驳|挑刺)\]\s*/i, tag: 'challenge' },
  { re: /^\s*\[(?:tag\s*[:：]\s*)?(?:support|补充|支持|赞同)\]\s*/i, tag: 'support' },
  { re: /^\s*\[(?:tag\s*[:：]\s*)?(?:synthesis|综合|收敛|总结)\]\s*/i, tag: 'synthesis' },
]

function inferTagFromContent(text: string, round: number): RoundtablePostTag {
  if (round <= 1) return 'position'
  if (/^(?:质疑|反对|反驳|不同意|风险点)/m.test(text)) return 'challenge'
  if (/^(?:补充|赞同|同意|支持)/m.test(text)) return 'support'
  if (/^(?:综合|收敛|整合|折中)/m.test(text)) return 'synthesis'
  return 'synthesis'
}

export function extractMentions(text: string, knownMembers?: readonly string[]): string[] {
  const found = new Set<string>()
  const re = /@([a-zA-Z0-9_\u4e00-\u9fff-]{1,48})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const token = m[1]
    if (!token) continue
    if (token === 'all' || !knownMembers || knownMembers.includes(token)) {
      found.add(token)
    }
  }
  return [...found]
}

export function parseMemberResponse(
  rawText: string,
  round: number,
  knownMembers?: readonly string[],
): ParsedMemberResponse {
  const trimmed = rawText.trim()
  let tag: RoundtablePostTag | null = null
  let body = trimmed

  for (const pat of LEADING_TAG_PATTERNS) {
    if (pat.re.test(body)) {
      tag = pat.tag
      body = body.replace(pat.re, '').trim()
      break
    }
  }
  if (!tag) {
    const genericTagMatch = /^\s*\[tag\s*[:：]\s*([a-z_]+)\]\s*/i.exec(body)
    const candidate = genericTagMatch?.[1]?.toLowerCase()
    if (
      candidate &&
      isRoundtablePostTag(candidate) &&
      candidate !== 'judge' &&
      candidate !== 'user' &&
      candidate !== 'briefing'
    ) {
      tag = candidate
      body = body.slice(genericTagMatch![0].length).trim()
    }
  }

  const resolvedTag = tag ?? inferTagFromContent(body, round)
  const hasConsensusMarker = CONSENSUS_MARKER_RE.test(trimmed)
  // Per contract §4.2.3: early stop requires `[已达成共识]` AND no new objection (not a challenge post).
  const consensusSignaled = round > 1 && hasConsensusMarker && resolvedTag !== 'challenge'
  const mentions = extractMentions(body, knownMembers)

  return {
    text: body || trimmed,
    tag: resolvedTag,
    consensusSignaled,
    mentions,
  }
}

function tryJsonParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore parse error
  }
  return null
}

export function extractBalancedJsonObject(raw: string): Record<string, unknown> | null {
  const direct = tryJsonParseObject(raw.trim())
  if (direct) return direct

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let fenceMatch: RegExpExecArray | null
  while ((fenceMatch = fenceRe.exec(raw)) !== null) {
    const inner = fenceMatch[1]?.trim()
    if (!inner) continue
    const parsed = tryJsonParseObject(inner)
    if (parsed) return parsed
  }

  const firstBrace = raw.indexOf('{')
  if (firstBrace < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = firstBrace; i < raw.length; i++) {
    const ch = raw[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        const candidate = raw.slice(firstBrace, i + 1)
        const parsed = tryJsonParseObject(candidate)
        if (parsed) return parsed
      }
    }
  }
  return null
}

function normalizeStringArray(raw: unknown, maxItems = 24): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const s = item.trim()
      if (s) out.push(s)
    }
    if (out.length >= maxItems) break
  }
  return out
}

function normalizeConflictPositions(raw: unknown): RoundtableConflictPosition[] {
  if (!Array.isArray(raw)) return []
  const out: RoundtableConflictPosition[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const member = typeof rec.member === 'string' ? rec.member.trim() : ''
    const stance = typeof rec.stance === 'string' ? rec.stance.trim() : ''
    if (member && stance) {
      out.push({ member, stance })
    }
  }
  return out
}

function normalizeConflicts(raw: unknown): RoundtableConflictItem[] {
  if (!Array.isArray(raw)) return []
  const out: RoundtableConflictItem[] = []
  for (let i = 0; i < raw.length && out.length < 16; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const topic = typeof rec.topic === 'string' ? rec.topic.trim() : ''
    if (!topic) continue
    const id =
      typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : `conflict-${i + 1}`
    const status = rec.status === 'resolved' ? 'resolved' : 'open'
    out.push({
      id,
      topic,
      positions: normalizeConflictPositions(rec.positions),
      status,
    })
  }
  return out
}

function normalizeResolutionSections(raw: unknown): RoundtableResolutionSections | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const conclusion = typeof rec.conclusion === 'string' ? rec.conclusion.trim() : ''
  const rationaleAndTradeoffs =
    typeof rec.rationaleAndTradeoffs === 'string' ? rec.rationaleAndTradeoffs.trim() : ''
  const actionPlan = typeof rec.actionPlan === 'string' ? rec.actionPlan.trim() : ''
  const risksAndVerification =
    typeof rec.risksAndVerification === 'string' ? rec.risksAndVerification.trim() : ''
  if (!conclusion && !rationaleAndTradeoffs && !actionPlan && !risksAndVerification) {
    return undefined
  }
  return {
    conclusion,
    rationaleAndTradeoffs,
    actionPlan,
    risksAndVerification,
  }
}

export function createInitialWhiteboard(topic: string, now: number): RoundtableWhiteboard {
  return {
    topic,
    updatedAt: now,
    updatedByRound: 0,
    consensus: [],
    conflicts: [],
    decisionsNeeded: [],
    nextFocus: [],
    summary: '',
  }
}

export function parseJudgeVerdictJson(
  rawText: string,
  fallback: {
    topic: string
    round: number
    prevWhiteboard?: RoundtableWhiteboard
    now: number
    defaultVerdict?: RoundtableJudgeVerdict
  },
): ParsedJudgeVerdict {
  const prev = fallback.prevWhiteboard ?? createInitialWhiteboard(fallback.topic, fallback.now)
  const obj = extractBalancedJsonObject(rawText)
  if (!obj) {
    const snippet = rawText.trim().slice(0, 1200)
    return {
      verdict: fallback.defaultVerdict ?? 'CONTINUE_FOCUSED',
      reason: snippet || '裁判返回非结构化内容，保留当前白板状态。',
      whiteboard: {
        ...prev,
        updatedAt: fallback.now,
        updatedByRound: fallback.round,
        summary: snippet || prev.summary,
      },
      parseFallback: true,
    }
  }

  const rawVerdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : ''
  const verdict: RoundtableJudgeVerdict = isRoundtableJudgeVerdict(rawVerdict)
    ? rawVerdict
    : (fallback.defaultVerdict ?? 'CONTINUE_FOCUSED')

  const reason =
    typeof obj.reason === 'string' && obj.reason.trim().length > 0
      ? obj.reason.trim()
      : '裁判已完成本周期评估。'

  const rawWb =
    obj.whiteboard && typeof obj.whiteboard === 'object' && !Array.isArray(obj.whiteboard)
      ? (obj.whiteboard as Record<string, unknown>)
      : {}

  const consensus =
    Array.isArray(rawWb.consensus) ? normalizeStringArray(rawWb.consensus) : prev.consensus
  const conflicts =
    Array.isArray(rawWb.conflicts) ? normalizeConflicts(rawWb.conflicts) : prev.conflicts
  const decisionsNeeded = Array.isArray(rawWb.decisionsNeeded)
    ? normalizeStringArray(rawWb.decisionsNeeded)
    : prev.decisionsNeeded
  const nextFocus = Array.isArray(rawWb.nextFocus)
    ? normalizeStringArray(rawWb.nextFocus)
    : prev.nextFocus
  const summary =
    typeof rawWb.summary === 'string' && rawWb.summary.trim().length > 0
      ? rawWb.summary.trim()
      : prev.summary || reason

  const whiteboard: RoundtableWhiteboard = {
    topic: fallback.topic,
    updatedAt: fallback.now,
    updatedByRound: fallback.round,
    consensus,
    conflicts,
    decisionsNeeded,
    nextFocus,
    summary,
  }

  const resolutionTitle =
    typeof obj.resolutionTitle === 'string' && obj.resolutionTitle.trim().length > 0
      ? obj.resolutionTitle.trim()
      : undefined
  const resolutionSummary =
    typeof obj.resolutionSummary === 'string' && obj.resolutionSummary.trim().length > 0
      ? obj.resolutionSummary.trim()
      : undefined
  const resolutionSections = normalizeResolutionSections(obj.resolutionSections)

  return {
    verdict,
    reason,
    whiteboard,
    ...(!isRoundtableJudgeVerdict(rawVerdict) ? { parseFallback: true } : {}),
    ...(resolutionTitle ? { resolutionTitle } : {}),
    ...(resolutionSummary ? { resolutionSummary } : {}),
    ...(resolutionSections ? { resolutionSections } : {}),
  }
}
