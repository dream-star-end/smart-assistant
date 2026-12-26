/**
 * Pure TypeScript DTOs shared across `Gateway`, `GatewayHostPort`, and gateway handler modules.
 *
 * Strictly type-only (zero runtime imports; imports only leaf modules and `@openclaude/*`).
 * Extracted from individual handler modules so `contracts/gatewayHostPort.ts` never imports
 * handler files, eliminating full-import cycles back through `server.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  DelegateFailureClass,
  DelegateJobState,
  DurableCodexBilling,
  GoalStateSnapshot,
  OutboundCallUsage,
  OutboundCodexBilling,
  OutboundError,
  OutboundExternalEngineBilling,
  OutboundMessage,
  OutboundSessionCompactResult,
  OutboundTurnStatus,
  OutboundTurnUsage,
  ReviewVerdict,
  SessionContextPressure,
  SysContextCompacted,
  SysContextRebuilt,
} from '@openclaude/protocol'
import type { FrozenProjectContext } from '@openclaude/storage'
import type { AdvisorConsultRecord } from '../advisorConsultStore.js'
import type { AdvisorConsultExecution, buildAdvisorSnapshot } from '../advisorMode.js'
import type { AskUserWaiter, AskUserWaiterAnswer } from '../askUserWaiter.js'
import type { AutoDreamOptimizerProposal } from '../autoDreamOptimizer.js'
import type { AutoDreamOptimizerPolicy } from '../autoDreamPolicy.js'
import type { DelegateAntigravityRouteLease } from '../delegateAntigravityRoute.js'
import type { defaultDelegateEngineBilling } from '../delegateEngineBilling.js'
import type { DelegateGateBlock } from '../delegatePolicy.js'
import type { AntigravityRouteOverride } from '../engine/antigravityAdapter.js'
import type { CodexProviderConfigOverride } from '../engine/codexShared.js'
import type { LocalExecutionRejectCode } from '../modelCatalogClient.js'
import type { AgentSession } from '../sessionTypes.js'
import type { TaskboardRunControl } from '../taskboard/runControl.js'

// ── Channel Handlers ──
export type UpdateWechatIdempotencyPatch = Partial<{
  started: boolean
  completed: boolean
  traceId: string
  sessionKey: string
  peerId: string
  agentId: string
}>

// ── HTTP Misc Handlers ──
export type ResolveMediaDirsResult =
  | { kind: 'legacy'; uploads: string; generated: string }
  | { kind: 'ok'; uid: number; uploads: string; generated: string }
  | {
      kind: 'fail'
      reason: 'remote-host'
      uid: number
      hostUuid: string
      uploads: string
      generated: string
      logCtx: Record<string, unknown>
    }
  | {
      kind: 'fail'
      reason: 'invalid-uid' | 'not-ready' | 'volume-missing' | 'ambiguous' | 'daemon-error'
      logCtx: Record<string, unknown>
    }

// ── Skill Handlers ──
export type SkillEvalTurnOpts = {
  skillEvalExclude?: string
  skillEvalDraft?: { name: string; dir: string }
}

// ── Agent Handlers ──
export type HydrateAutoDreamOptimizerProposalsInput = {
  runId: string
  agentId: string
  proposals: AutoDreamOptimizerProposal[]
}

export type LoadAutoDreamAuditDatasetInput = {
  agentId: string
  afterSeq: number | null
  policy: AutoDreamOptimizerPolicy
}

// ── Delegate Supervision / Guard / Runtime / Capacity ──
export type TouchDelegateInflightSurfaceInput = {
  jobId?: string
  progressRunId?: string
  parentSessionKey?: string
  agentId: string
  goal?: string
  state?: DelegateJobState
  liveHint?: string
  runId?: string
  userId?: string
  nested?: boolean
  ownerRunId?: string
  preserveIdentity?: boolean
  /** When true, only patch an existing row (never upsert a new/synthetic ghost row). */
  updateOnly?: boolean
}

export type CheckDelegateResourceGateOpts = {
  parentBucketKey?: string
  isReview?: boolean
}

export type CollaborationCapabilityFieldsInput = {
  sessionId?: string
  engine?: string
}

export type ConsultJobFailedStateView = {
  status: string
  state?: string
  failure_class?: string
  httpStatus?: number
}

export type FormatDelegateConcurrencyRejectOpts = {
  isReview: boolean
  parentBucketKey?: string
  waitedS?: number
  queueFull?: boolean
}

export type ParentEngineForCollabSessionInput = {
  sessionId: string
  userId: string
  req: IncomingMessage
  url: URL
}

/** `_runDelegateTask` 结果。rejected=闸/校验拒(HTTP 壳映射 4xx/429/503);error=session
 *  创建等意外(映射 500);completed=真正执行完(ok/output/error/timedOut,review 还带 verdict)。 */
export type DelegateTaskResult =
  | {
      kind: 'rejected'
      httpStatus: number
      message: string
      code?: LocalExecutionRejectCode
      failureClass?: DelegateFailureClass
      cancelled?: boolean
      /** Capacity reject lost the race to claimQueued; job is already dispatched. */
      alreadyDispatched?: boolean
    }
  | { kind: 'error'; message: string; failureClass?: DelegateFailureClass }
  | {
      kind: 'completed'
      ok: boolean
      output: string
      error?: string
      timedOut: boolean
      cancelled?: boolean
      actualModel?: string
      runId: string
      verdict?: ReviewVerdict
      /** 从内存 session 抄的用量。taskboard 回写 run;普通 delegate 可忽略。 */
      tokensIn?: number | null
      tokensOut?: number | null
      cacheRead?: number | null
      cacheWrite?: number | null
      costUsd?: number | null
      costImprecise?: boolean
      sessionKey?: string
      memberName?: string
      workspacePath?: string
      workspaceBranch?: string
    }

export type ResolveDelegateParentArgs = {
  taskboardControl?: TaskboardRunControl
  parentSessionKey?: unknown
  sourceAgent?: unknown
}

export type ResolveDelegateParentResult = {
  sessionKey: string
  repoSessionId?: string
  workspaceMode: 'legacy' | 'isolated_v1'
  billingParentTurnKey?: string
  platformGoal?: GoalStateSnapshot | null
  workspaceCwd?: string
  projectId?: string | null
  frozenProjectContext?: FrozenProjectContext | null
} | null

export type ResolveDelegateProgressTargetArgs = {
  parentSessionKey?: unknown
  sourceAgent?: unknown
}

export type TryReserveDelegateSlotOpts = {
  parentBucketKey?: string
  isReview?: boolean
}

export type ReleaseDelegateSlotOpts = {
  parentBucketKey?: string
  isReview?: boolean
}

export type WaitForDelegateCapacityResult =
  | { status: 'ok' }
  | { status: 'queue_full'; blocked: DelegateGateBlock }
  | { status: 'timeout'; blocked: DelegateGateBlock; waitedMs: number }
  | { status: 'aborted'; waitedMs: number }

export type WaitForDelegateCapacityArgs = {
  sessionKey: string
  /** P2 债C/3.5 — per-parent 分桶键(队长会话 sessionKey);缺省 → 只走全局闸。 */
  parentBucketKey?: string
  /** P2 债C — review 委派:走保留槽、豁免 per-parent 桶。 */
  isReview?: boolean
  onQueued?: (blocked: DelegateGateBlock) => void
}

export type ApplyDelegateCapacityRejectArgs = {
  httpStatus: number
  message: string
  failureClass?: DelegateFailureClass
  drop: boolean
}

// ── Advisor Handlers ──
export type AdviceFromConsultRecord = {
  advice?: string | null
  jobId?: string | null
}

export type InvocationFromLiveConsultToolParent =
  | {
      runner?: { getPartialSnapshot?: () => { completedTools?: unknown[] } }
    }
  | undefined

export type PresentExistingConsultInput = {
  record: AdvisorConsultRecord
  question: string
  concern: string
}

export type ResolveAdvisorConsultExecutionResult =
  | { ok: true; value: AdvisorConsultExecution }
  | { ok: false; error: string; status: number }

export type SpawnAdvisorConsultInput = {
  consultId: string
  parent: AgentSession
  originTurnKey: string
  snapshot: ReturnType<typeof buildAdvisorSnapshot>
  requestId: string
  engineSessionId?: string
  billingApi: typeof defaultDelegateEngineBilling
  abort?: AbortController
  unregister?: (() => void) | null
  engine?: 'codex' | 'antigravity'
  codexRoute?: CodexProviderConfigOverride
  antigravityRoute?: AntigravityRouteOverride
  antigravityRouteLease?: DelegateAntigravityRouteLease
}

export type SpawnAdvisorConsultResult = {
  state: string
  advice: string
  jobId?: string
  error?: string
  usage?: DurableCodexBilling['usage']
}

export type SpawnCcbAdvisorConsultInput = {
  consultId: string
  parent: AgentSession
  originTurnKey: string
  snapshot: ReturnType<typeof buildAdvisorSnapshot>
  execution: AdvisorConsultExecution
  abort?: AbortController
  unregister?: (() => void) | null
}

export type SpawnCcbAdvisorConsultResult = {
  state: string
  advice: string
  jobId?: string
  error?: string
}

// ── Turn Dispatch ──
/** Immutable snapshot of the blocking turn state observed synchronously when a turn was admitted. */
export interface BlockingTurnSnapshotAtAdmission {
  readonly observed: true
  readonly runningCmid?: string
  readonly persistTurnRef?: unknown
}

/** OCV5-923 — metadata for admitted webchat turns awaiting or running dispatch. */
export interface AdmittedClientTurnMeta {
  peerId: string
  clientMessageId: string
  /** Browser resend identity, independent of the durable dispatch attemptNo. */
  readonly sendAttempt?: number
  targetSessionKey?: string
  /** Immutable blocking-turn identity observed synchronously at admission (distinguishes observed-empty from unbound). */
  admissionSnapshot?: BlockingTurnSnapshotAtAdmission
  /** Synchronous admission-time snapshots across live sessions (used when route binds after async pre-checks). */
  peerSnapshotsAtAdmission?: ReadonlyMap<string, BlockingTurnSnapshotAtAdmission>
  /** Monotonic admission order sequence on this gateway instance. */
  seq: number
}

export type AcquireSyntheticTurnBarrierResult = {
  owner: string
  release: () => void
}

export type LookupSettlementResult = {
  behavior: 'allow' | 'deny'
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  sessionKey: string
  userId: string
  answers?: Record<string, string>
} | null

export type RecordSettlementEntry = {
  behavior: 'allow' | 'deny'
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  sessionKey: string
  userId: string
  answers?: Record<string, string>
}

// ── Delegate Callbacks ──
export type InjectCcbLocalAgentCallbackArgs = {
  sessionKey: string
  userId?: string
  taskId: string
  status?: string
  outputFile?: string
  summary?: string
}

export type InjectSendToAgentCallbackArgs = {
  parentSessionKey?: string
  jobId: string
  agentId: string
  goal: string
  output?: string
  error?: string
  userId?: string
  clientMessageId?: string
  /** Stage 2 notifier: one try, BUSY returns to pending instead of 12-then-fallback. */
  once?: boolean
}

export type SendToAgentCallbackTurnAlreadyQueuedArgs = {
  jobId: string
  userId: string
  sessionKey: string
  sessionId: string
  clientMessageId: string
}

// ── WebSocket Delivery & Auto-Resume ──
export type AutoResumeFromHelloPeers = Array<{
  peerId: string
  agentId: string
  inFlight?: boolean
  lastFrameSeq?: number
  resumeActiveTurnCandidateMessageIds?: unknown
  inFlightClientMessageId?: string
  recoveryOnly?: boolean
}>

export type DeliverOut =
  | OutboundMessage
  | OutboundError
  | OutboundCodexBilling
  | OutboundExternalEngineBilling
  | OutboundTurnStatus
  | OutboundTurnUsage
  | OutboundCallUsage
  | OutboundSessionCompactResult
  | SysContextRebuilt
  | SessionContextPressure
  | SysContextCompacted

export type HandleStopFrame = {
  type: 'inbound.control.stop'
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  agentId?: string
  sessionKey?: string
  clientMessageId?: string
  controlId?: string
}

// ── AskUser & Permissions ──
export type BroadcastPermissionSettledPayload = {
  sessionKey: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  requestId: string
  behavior: 'allow' | 'deny'
  reason: 'remote' | 'already_settled' | 'disconnect' | 'timeout' | 'crashed' | 'user_stop'
  answers?: Record<string, string>
}

export type CompensateInWindowAskUserAnswerPending = {
  sessionKey: string
  userId: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
}

export type FinishInWindowAskUserWaitArgs = {
  req: IncomingMessage
  res: ServerResponse
  waiter: AskUserWaiter
  result: { status: 'answered'; answer: AskUserWaiterAnswer }
  requestId: string
  pending: {
    sessionKey: string
    userId: string
    channel: string
    peer: { id: string; kind: 'dm' | 'group' }
  }
  clientGone: boolean
}

export type HandlePermissionResponseFrame = {
  type: 'inbound.permission_response'
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  agentId?: string
  requestId: string
  behavior: 'allow' | 'deny'
  message?: string
  /** Optional client-supplied tool input override (currently only used by
   *  AskUserQuestion to carry user-selected `answers` + `annotations`).
   *  Sanitized via `sanitizeAskUserQuestionUpdatedInput` before being
   *  forwarded to CCB; untrusted client fields are dropped. */
  updatedInput?: Record<string, unknown>
}

export type HydrateDetachedAskUserPendingFrame = {
  requestId: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  /** Stashed by the WS entrypoint from the authenticated connection, never
   *  from the client frame — this is the only user identity we can trust
   *  once the in-memory pending entry is gone (restart / TTL rebuild). */
  _userId?: unknown
}

export type SubmitDetachedAskUserAnswerPending = {
  sessionKey: string
  userId: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
}

export type PatchDetachedAskUserResolvedPending = {
  peer: { id: string; kind?: 'dm' | 'group' }
  userId: string
  sessionKey: string
  channel?: string
}

export type PersistDetachedAskUserCardArgs = {
  requestId: string
  questions: Array<Record<string, unknown>>
  sessionKey: string
  userId: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
  expiresAt: number
  agentId: string
}
