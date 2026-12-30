import { type Static, Type } from '@sinclair/typebox'
import {
  ROUNDTABLE_HANDOFF_ID_MAX_CHARS,
  ROUNDTABLE_HANDOFF_PATH_MAX_CHARS,
  ROUNDTABLE_HANDOFF_SUMMARY_MAX_CHARS,
  ROUNDTABLE_HANDOFF_TITLE_MAX_CHARS,
} from './roundtableTypes.js'

export {
  ROUNDTABLE_HANDOFF_ID_MAX_CHARS,
  ROUNDTABLE_HANDOFF_PATH_MAX_CHARS,
  ROUNDTABLE_HANDOFF_SUMMARY_MAX_CHARS,
  ROUNDTABLE_HANDOFF_TITLE_MAX_CHARS,
  ROUNDTABLE_JUDGE_VERDICTS,
  ROUNDTABLE_MAX_POST_CHARS,
  ROUNDTABLE_POST_TAGS,
  ROUNDTABLE_STAGES,
  type RoundtableJudgeVerdict,
  type RoundtablePostTag,
  type RoundtableStage,
  compactRoundtableSnapshotMeta,
  isRoundtableJudgeVerdict,
  isRoundtablePostTag,
  isRoundtableSnapshotMeta,
  isRoundtableStage,
  sanitizeRoundtableHandoffPayload,
} from './roundtableTypes.js'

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
  leaderExecutionRequested: Type.Optional(Type.Boolean()),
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
