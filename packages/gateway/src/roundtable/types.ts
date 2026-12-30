/**
 * Roundtable Phase 1 runtime types (`packages/gateway/src/roundtable/`).
 */
import type {
  ExpertTeamPayload,
  RoundtableJudgeVerdict,
  RoundtablePostTag,
  RoundtableSnapshotMeta,
  RoundtableStage,
  RoundtableWhiteboard,
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmSnapshot,
} from '@openclaude/protocol'
import type { AgentDef } from '@openclaude/storage'
import type { LocalCatalogView } from '../modelCatalogClient.js'

export type CatalogViewLike = Pick<
  LocalCatalogView,
  'models' | 'canonicalize' | 'isRoutable' | 'resolve'
>

export type {
  RoundtableJudgeVerdict,
  RoundtablePostTag,
  RoundtableSnapshotMeta,
  RoundtableStage,
  RoundtableWhiteboard,
}

export interface RoundtableMember {
  name: string
  displayName: string
  model: string
  family: string
  agentId: string
  stance?: string
  effort?: string
  selectionReason?: string
  status: 'working' | 'waiting' | 'stopped' | 'killed'
  joinedAtRound: number
  turnsCompleted: number
  resumeSessionKey?: string
  costUsd: number
  inputTokens: number
  outputTokens: number
  lastPostSeq?: number
  lastActiveAt?: number
  lastOutcome?: 'ok' | 'failed' | 'timeout' | 'cancelled'
  lastError?: string
  attempts?: number
  failureCount?: number
  lastFailureReason?: string
  lastFailureKind?: 'timeout' | 'max_turns' | 'failed'
}

export interface RoundtableAbsentSeat {
  name: string
  displayName: string
  model: string
  stance?: string
  failureCount: number
  lastOutcome?: 'failed' | 'timeout'
  lastError?: string
}

export interface RoundtableUsageTotals {
  cost?: number
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

export interface RoundtablePost extends SwarmBoardPost {
  round: number
  cycle: number
  tag: RoundtablePostTag
  blindHidden?: boolean
  /**
   * Internal unredacted text held during Round 1 blind opening before reveal.
   * Stripped when serializing snapshots while `blindHidden === true`.
   */
  _hiddenText?: string
}

export interface RoundtableMemberCallInput {
  member: Readonly<RoundtableMember>
  prompt: string
  resumeSessionKey?: string
  readOnly: true
  maxTurns?: number
  signal: AbortSignal
  workspaceDir: string
  parentSessionKey: string
  traceId?: string
  effort?: string
}

export interface RoundtableMemberCallResult {
  ok: boolean
  output: string
  error?: string
  actualModel?: string
  sessionKey?: string
  tokensIn?: number | null
  tokensOut?: number | null
  costUsd?: number | null
  cancelled?: boolean
  timedOut?: boolean
  failureClass?: 'timeout' | 'max_turns' | 'cancelled' | 'failed'
}

export interface RoundtableJudgeCallInput {
  model: string
  prompt: string
  readOnly: true
  maxTurns?: number
  signal: AbortSignal
  workspaceDir: string
  parentSessionKey: string
  traceId?: string
  effort?: string
}

export interface RoundtableJudgeCallResult {
  ok: boolean
  output: string
  error?: string
  actualModel?: string
  tokensIn?: number | null
  tokensOut?: number | null
  costUsd?: number | null
  cancelled?: boolean
  timedOut?: boolean
  failureClass?: 'timeout' | 'max_turns' | 'cancelled' | 'failed'
}

export interface RoundtablePlannerCallInput {
  model: string
  prompt: string
  readOnly: true
  maxTurns?: number
  signal: AbortSignal
  workspaceDir: string
  parentSessionKey: string
  traceId?: string
  effort?: string
}

export interface RoundtablePlannerCallResult {
  ok: boolean
  output: string
  error?: string
  actualModel?: string
  tokensIn?: number | null
  tokensOut?: number | null
  costUsd?: number | null
  cancelled?: boolean
  timedOut?: boolean
  failureClass?: 'timeout' | 'max_turns' | 'cancelled' | 'failed'
}

export interface RoundtablePlanningCandidateAgent {
  id: string
  displayName: string
  description?: string
  model?: string
}

export interface RoundtablePlanningCandidateModel {
  modelId: string
  displayName: string
  family: string
}

export interface RoundtablePlannerContext {
  candidateAgents: RoundtablePlanningCandidateAgent[]
  candidateModels: RoundtablePlanningCandidateModel[]
  lockedMembers?: RoundtableMember[]
  catalogView?: CatalogViewLike | null
}

export interface ParsedRoundtablePlan {
  executionQuote?: string
  briefing: string
  rationale: string
  recommendedRoundsPerCycle?: number
  judgeEffort?: string
  members: RoundtableMember[]
}

export interface RoundtableResolutionSections {
  conclusion: string
  rationaleAndTradeoffs: string
  actionPlan: string
  risksAndVerification: string
}

export interface ParsedJudgeVerdict {
  verdict: RoundtableJudgeVerdict
  reason: string
  whiteboard: RoundtableWhiteboard
  resolutionTitle?: string
  resolutionSummary?: string
  resolutionSections?: RoundtableResolutionSections
  parseFallback?: boolean
}

export interface RoundtableCallbacks {
  onSnapshot(snapshot: SwarmSnapshot): void
  /**
   * Invoked when a paused roundtable concludes via the HTTP control plane
   * (`action: "conclude"` or background `action: "next_round"` converging)
   * outside an active inbound WS turn, so the gateway can deliver the final
   * resolution text to the chat timeline alongside the concluded snapshot.
   */
  onControlConcluded?(outcome: RoundtableTurnOutcome, snapshot: SwarmSnapshot): void | Promise<void>
}

export interface AddRoundtableMemberInput {
  model: string
  name?: string
  displayName?: string
  agentId?: string
  stance?: string
  triggerTurn?: boolean
}

export type AddRoundtableMemberResult =
  | {
      ok: true
      action: 'add_member'
      roundtableId: string
      member: SwarmMemberSnapshot
      triggeredTurn: boolean
    }
  | {
      ok: false
      status: number
      code: string
      error: string
    }

export interface TerminateRoundtableMemberInput {
  memberName: string
  reason?: string
}

export type TerminateRoundtableMemberResult =
  | {
      ok: true
      action: 'terminate'
      status: 'confirmed' | 'already_killed'
      memberName: string
      alreadyKilled?: boolean
    }
  | {
      ok: false
      status: number
      code: string
      error: string
    }

export interface SteerRoundtableInput {
  target: string
  message: string
  idempotencyKey?: string
}

export type SteerRoundtableResult =
  | {
      ok: true
      action: 'steer'
      target: string
      seq: number
      wakeDelivery: 'woken' | 'board_only_unwoken'
    }
  | {
      ok: false
      status: number
      code: string
      error: string
    }

export interface NextRoundInput {
  focus?: string
  rounds?: number
}

export type NextRoundResult =
  | {
      ok: true
      action: 'next_round'
      roundtableId: string
      cycle: number
      round: number
    }
  | {
      ok: false
      status: number
      code: string
      error: string
    }

export interface ConcludeRoundtableInput {
  note?: string
}

export type ConcludeRoundtableResult =
  | {
      ok: true
      action: 'conclude'
      roundtableId: string
      status?: 'concluding' | 'concluded'
      accepted?: boolean
      resolutionPath?: string
    }
  | {
      ok: false
      status: number
      code: string
      error: string
    }

export interface RoundtableTurnOutcome {
  roundtableId: string
  stage: RoundtableStage
  round: number
  cycle: number
  summaryText: string
  resolutionPath?: string
  transcriptPath?: string
  totalCostUsd: number
  usageTotals?: RoundtableUsageTotals
  pausedByUserStop?: boolean
}

export interface RoundtableLogger {
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>, err?: Error): void
}

export interface RoundtableSessionConfig {
  /** Original current user text only, without quote, attachment or expert instructions. */
  userInstruction?: string
  reviewRequest?: import('./executionIntent.js').ExecutionRequest
  roundtableId: string
  sessionKey: string
  sessionId: string
  topic: string
  workspaceDir: string
  leaderModel?: string
  parentAgentId: string
  traceId?: string
  effort?: string
  memberTurnTimeoutMs?: number
  memberMaxTurns?: number
  roundsPerCycle?: number
  maxCycles?: number
  expertTeam?: ExpertTeamPayload
  members: RoundtableMember[]
  fallbackMembers?: RoundtableMember[]
  callbacks: RoundtableCallbacks
  runPlannerTurn?: (input: RoundtablePlannerCallInput) => Promise<RoundtablePlannerCallResult>
  plannerContext?: RoundtablePlannerContext
  planningBriefing?: string
  runMemberTurn: (input: RoundtableMemberCallInput) => Promise<RoundtableMemberCallResult>
  runJudgeTurn: (input: RoundtableJudgeCallInput) => Promise<RoundtableJudgeCallResult>
  resolveAgentDef?: (agentId: string) => Promise<AgentDef | undefined>
  judgeFailoverModels?: readonly string[]
  log?: RoundtableLogger
  now?: () => number
}
