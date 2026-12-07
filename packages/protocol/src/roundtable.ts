import { type Static, Type } from '@sinclair/typebox'
import { clampSwarmText } from './swarmText.js'

export const ROUNDTABLE_MAX_POST_CHARS = 64_000
export const ROUNDTABLE_HANDOFF_ID_MAX_CHARS = 128
export const ROUNDTABLE_HANDOFF_TITLE_MAX_CHARS = 240
export const ROUNDTABLE_HANDOFF_PATH_MAX_CHARS = 512
export const ROUNDTABLE_HANDOFF_SUMMARY_MAX_CHARS = 2400

export const ROUNDTABLE_STAGES = [
  'planning',
  'opening',
  'cross_exam',
  'judging',
  'paused_for_user',
  'concluded',
] as const
export type RoundtableStage = (typeof ROUNDTABLE_STAGES)[number]

export const ROUNDTABLE_POST_TAGS = [
  'briefing',
  'position',
  'challenge',
  'support',
  'synthesis',
  'judge',
  'user',
] as const
export type RoundtablePostTag = (typeof ROUNDTABLE_POST_TAGS)[number]

export const ROUNDTABLE_JUDGE_VERDICTS = [
  'CONVERGED',
  'CONTINUE_FOCUSED',
  'NEED_USER_DECISION',
] as const
export type RoundtableJudgeVerdict = (typeof ROUNDTABLE_JUDGE_VERDICTS)[number]

export const RoundtableConflictPositionSchema = Type.Object({
  member: Type.String(),
  stance: Type.String(),
})
export type RoundtableConflictPosition = Static<typeof RoundtableConflictPositionSchema>

export const RoundtableConflictItemSchema = Type.Object({
  id: Type.String(),
  topic: Type.String(),
  positions: Type.Array(RoundtableConflictPositionSchema),
  status: Type.Union([Type.Literal('open'), Type.Literal('resolved')]),
})
export type RoundtableConflictItem = Static<typeof RoundtableConflictItemSchema>

export const RoundtableWhiteboardSchema = Type.Object({
  topic: Type.String(),
  updatedAt: Type.Number(),
  updatedByRound: Type.Number(),
  consensus: Type.Array(Type.String()),
  conflicts: Type.Array(RoundtableConflictItemSchema),
  decisionsNeeded: Type.Array(Type.String()),
  nextFocus: Type.Array(Type.String()),
  summary: Type.String(),
})
export type RoundtableWhiteboard = Static<typeof RoundtableWhiteboardSchema>

export const RoundtableSnapshotMetaSchema = Type.Object({
  roundtableId: Type.String(),
  stage: Type.Union([
    Type.Literal('planning'),
    Type.Literal('opening'),
    Type.Literal('cross_exam'),
    Type.Literal('judging'),
    Type.Literal('paused_for_user'),
    Type.Literal('concluded'),
  ]),
  round: Type.Number(),
  cycle: Type.Number(),
  roundsPerCycle: Type.Number(),
  maxCycles: Type.Number(),
  blindOpeningRevealed: Type.Boolean(),
  plannerModel: Type.Optional(Type.String()),
  planningBriefing: Type.Optional(Type.String()),
  planningRationale: Type.Optional(Type.String()),
  planningFallback: Type.Optional(Type.Boolean()),
  judgeModel: Type.Optional(Type.String()),
  lastVerdict: Type.Optional(
    Type.Union([
      Type.Literal('CONVERGED'),
      Type.Literal('CONTINUE_FOCUSED'),
      Type.Literal('NEED_USER_DECISION'),
    ]),
  ),
  lastJudgeReason: Type.Optional(Type.String()),
  totalCostUsd: Type.Optional(Type.Number()),
  whiteboard: Type.Optional(RoundtableWhiteboardSchema),
  resolutionPath: Type.Optional(Type.String()),
  transcriptPath: Type.Optional(Type.String()),
  resolutionSummary: Type.Optional(Type.String()),
  resolutionTitle: Type.Optional(Type.String()),
})
export type RoundtableSnapshotMeta = Static<typeof RoundtableSnapshotMetaSchema>

export const RoundtableHandoffPayloadSchema = Type.Object(
  {
    roundtableId: Type.String({ minLength: 1, maxLength: ROUNDTABLE_HANDOFF_ID_MAX_CHARS }),
    title: Type.String({ minLength: 1, maxLength: ROUNDTABLE_HANDOFF_TITLE_MAX_CHARS }),
    resolutionPath: Type.String({ minLength: 1, maxLength: ROUNDTABLE_HANDOFF_PATH_MAX_CHARS }),
    transcriptPath: Type.Optional(Type.String({ maxLength: ROUNDTABLE_HANDOFF_PATH_MAX_CHARS })),
    summary: Type.Optional(Type.String({ maxLength: ROUNDTABLE_HANDOFF_SUMMARY_MAX_CHARS })),
    targetMode: Type.Union([Type.Literal('swarm'), Type.Literal('solo')]),
  },
  { additionalProperties: false },
)
export type RoundtableHandoffPayload = Static<typeof RoundtableHandoffPayloadSchema>

const STAGE_SET: ReadonlySet<unknown> = new Set<RoundtableStage>(ROUNDTABLE_STAGES)
const POST_TAG_SET: ReadonlySet<unknown> = new Set<RoundtablePostTag>(ROUNDTABLE_POST_TAGS)
const JUDGE_VERDICT_SET: ReadonlySet<unknown> = new Set<RoundtableJudgeVerdict>(ROUNDTABLE_JUDGE_VERDICTS)

export function isRoundtableStage(v: unknown): v is RoundtableStage {
  return STAGE_SET.has(v)
}

export function isRoundtablePostTag(v: unknown): v is RoundtablePostTag {
  return POST_TAG_SET.has(v)
}

export function isRoundtableJudgeVerdict(v: unknown): v is RoundtableJudgeVerdict {
  return JUDGE_VERDICT_SET.has(v)
}

export function isRoundtableSnapshotMeta(v: unknown): v is RoundtableSnapshotMeta {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const rt = v as Record<string, unknown>
  if (typeof rt.roundtableId !== 'string' || rt.roundtableId.length === 0) return false
  if (!isRoundtableStage(rt.stage)) return false
  if (rt.round !== undefined && (typeof rt.round !== 'number' || !Number.isFinite(rt.round))) return false
  if (rt.cycle !== undefined && (typeof rt.cycle !== 'number' || !Number.isFinite(rt.cycle))) return false
  if (rt.lastVerdict !== undefined && !isRoundtableJudgeVerdict(rt.lastVerdict)) return false
  return true
}

const HANDOFF_BOUNDARY_TAG_RE = /<\/?\s*roundtable_resolution_handoff[^>]*>/gi

function hasAnyControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function stripControlChars(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      continue
    }
    out += input[i]
  }
  return out
}

function stripHandoffBoundaryTags(input: string): string {
  let prev = input
  let next = prev.replace(HANDOFF_BOUNDARY_TAG_RE, '')
  while (next !== prev) {
    prev = next
    next = prev.replace(HANDOFF_BOUNDARY_TAG_RE, '')
  }
  return next
}

function sanitizeBoundedText(raw: unknown, maxChars: number, singleLine: boolean): string {
  if (typeof raw !== 'string') return ''
  let text = stripHandoffBoundaryTags(stripControlChars(raw.replace(/\r\n?/g, '\n')))
  if (singleLine) {
    text = text.replace(/\s+/g, ' ').trim()
  } else {
    text = text.replace(/\n{3,}/g, '\n\n').trim()
  }
  if (!text) return ''
  return text.length > maxChars ? text.slice(0, maxChars).trimEnd() : text
}

function sanitizeHandoffPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (hasAnyControlChar(raw)) return undefined
  if (stripHandoffBoundaryTags(raw) !== raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > ROUNDTABLE_HANDOFF_PATH_MAX_CHARS) return undefined
  const segments = trimmed.split(/[\\/]+/)
  if (segments.some((seg) => seg === '..')) return undefined
  return trimmed
}

/**
 * Validate and sanitize an inbound roundtable resolution handoff payload.
 * Rejects empty values, control characters / tag injection in identifiers or paths,
 * path-traversal (`..`) segments, and invalid `targetMode`.
 */
export function sanitizeRoundtableHandoffPayload(raw: unknown): RoundtableHandoffPayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>

  if (typeof obj.roundtableId !== 'string') return undefined
  if (hasAnyControlChar(obj.roundtableId)) return undefined
  if (stripHandoffBoundaryTags(obj.roundtableId) !== obj.roundtableId) return undefined
  const roundtableId = obj.roundtableId.trim()
  if (!roundtableId || roundtableId.length > ROUNDTABLE_HANDOFF_ID_MAX_CHARS) return undefined

  const title = sanitizeBoundedText(obj.title, ROUNDTABLE_HANDOFF_TITLE_MAX_CHARS, true)
  if (!title) return undefined

  const resolutionPath = sanitizeHandoffPath(obj.resolutionPath)
  if (!resolutionPath) return undefined

  let transcriptPath: string | undefined
  if (obj.transcriptPath !== undefined) {
    transcriptPath = sanitizeHandoffPath(obj.transcriptPath)
    if (!transcriptPath) return undefined
  }

  let summary: string | undefined
  if (obj.summary !== undefined) {
    if (typeof obj.summary !== 'string') return undefined
    const cleaned = sanitizeBoundedText(obj.summary, ROUNDTABLE_HANDOFF_SUMMARY_MAX_CHARS, false)
    if (cleaned) summary = cleaned
  }

  const targetMode = obj.targetMode
  if (targetMode !== 'swarm' && targetMode !== 'solo') return undefined

  return {
    roundtableId,
    title,
    resolutionPath,
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(summary ? { summary } : {}),
    targetMode,
  }
}

function compactRoundtableWhiteboard(
  wb: RoundtableWhiteboard,
  tier: 'slim' | 'minimal',
): RoundtableWhiteboard {
  if (tier === 'slim') {
    return {
      topic: clampSwarmText(wb.topic, 160),
      updatedAt: wb.updatedAt,
      updatedByRound: wb.updatedByRound,
      consensus: wb.consensus.slice(0, 8).map((item) => clampSwarmText(item, 160)),
      conflicts: wb.conflicts.slice(0, 6).map((c) => ({
        id: c.id,
        topic: clampSwarmText(c.topic, 120),
        positions: c.positions.slice(0, 4).map((p) => ({
          member: p.member,
          stance: clampSwarmText(p.stance, 100),
        })),
        status: c.status,
      })),
      decisionsNeeded: wb.decisionsNeeded.slice(0, 6).map((item) => clampSwarmText(item, 160)),
      nextFocus: wb.nextFocus.slice(0, 6).map((item) => clampSwarmText(item, 160)),
      summary: clampSwarmText(wb.summary, 400),
    }
  }
  return {
    topic: clampSwarmText(wb.topic, 80),
    updatedAt: wb.updatedAt,
    updatedByRound: wb.updatedByRound,
    consensus: wb.consensus.slice(0, 3).map((item) => clampSwarmText(item, 80)),
    conflicts: wb.conflicts.slice(0, 2).map((c) => ({
      id: c.id,
      topic: clampSwarmText(c.topic, 60),
      positions: c.positions.slice(0, 2).map((p) => ({
        member: p.member,
        stance: clampSwarmText(p.stance, 48),
      })),
      status: c.status,
    })),
    decisionsNeeded: wb.decisionsNeeded.slice(0, 2).map((item) => clampSwarmText(item, 80)),
    nextFocus: wb.nextFocus.slice(0, 2).map((item) => clampSwarmText(item, 80)),
    summary: clampSwarmText(wb.summary, 120),
  }
}

/** Produce a compact copy of `RoundtableSnapshotMeta` for tight byte budgets without dropping roundtable identity or whiteboard structure. */
export function compactRoundtableSnapshotMeta(
  rt: RoundtableSnapshotMeta,
  tier: 'slim' | 'minimal' | 'bare',
): RoundtableSnapshotMeta {
  const core: RoundtableSnapshotMeta = {
    roundtableId: rt.roundtableId,
    stage: rt.stage,
    round: rt.round,
    cycle: rt.cycle,
    roundsPerCycle: rt.roundsPerCycle,
    maxCycles: rt.maxCycles,
    blindOpeningRevealed: rt.blindOpeningRevealed,
  }
  if (tier === 'bare') {
    return {
      ...core,
      ...(rt.plannerModel !== undefined ? { plannerModel: rt.plannerModel } : {}),
      ...(rt.lastVerdict !== undefined ? { lastVerdict: rt.lastVerdict } : {}),
      ...(rt.totalCostUsd !== undefined ? { totalCostUsd: rt.totalCostUsd } : {}),
    }
  }
  const summaryCap = tier === 'slim' ? 600 : 180
  const reasonCap = tier === 'slim' ? 240 : 100
  const titleCap = tier === 'slim' ? 160 : 80
  const briefingCap = tier === 'slim' ? 1200 : 320
  const rationaleCap = tier === 'slim' ? 300 : 120
  return {
    ...core,
    ...(rt.plannerModel !== undefined ? { plannerModel: rt.plannerModel } : {}),
    ...(rt.planningBriefing !== undefined
      ? { planningBriefing: clampSwarmText(rt.planningBriefing, briefingCap) }
      : {}),
    ...(rt.planningRationale !== undefined
      ? { planningRationale: clampSwarmText(rt.planningRationale, rationaleCap) }
      : {}),
    ...(rt.planningFallback !== undefined ? { planningFallback: rt.planningFallback } : {}),
    ...(rt.judgeModel !== undefined ? { judgeModel: rt.judgeModel } : {}),
    ...(rt.lastVerdict !== undefined ? { lastVerdict: rt.lastVerdict } : {}),
    ...(rt.lastJudgeReason !== undefined ? { lastJudgeReason: clampSwarmText(rt.lastJudgeReason, reasonCap) } : {}),
    ...(rt.totalCostUsd !== undefined ? { totalCostUsd: rt.totalCostUsd } : {}),
    ...(rt.whiteboard !== undefined ? { whiteboard: compactRoundtableWhiteboard(rt.whiteboard, tier) } : {}),
    ...(rt.resolutionPath !== undefined ? { resolutionPath: rt.resolutionPath } : {}),
    ...(rt.transcriptPath !== undefined ? { transcriptPath: rt.transcriptPath } : {}),
    ...(rt.resolutionSummary !== undefined
      ? { resolutionSummary: clampSwarmText(rt.resolutionSummary, summaryCap) }
      : {}),
    ...(rt.resolutionTitle !== undefined ? { resolutionTitle: clampSwarmText(rt.resolutionTitle, titleCap) } : {}),
  }
}
