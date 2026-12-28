/**
 * Pure TypeScript port contract for `SessionManager` (`SessionRegistryPort`).
 *
 * Strictly type-only (zero runtime imports). Handlers, routes, cron, delegation,
 * roundtable, remoteSwarm, and turn-capsule modules depend on this contract
 * instead of `sessionManager.ts`.
 */
import type { DurableAgentGroup, GoalStateSnapshot } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { SessionStreamEvent } from '../ccbMessageParser.js'
import type { DelegateOwnerTurnLocator } from '../delegateLateCompletion.js'
import type { RemoteTargetController } from './remoteTarget.js'
import type { ResumeStore } from '../resumeStore.js'
import type { SessionAuthorityRuntimePort, SessionCapsuleRuntimePort } from '../sessionAuthorityHook.js'
import type { RepoSnapshot } from '../sessionRepoWorkspace.js'
import type { AgentSession } from '../sessionTypes.js'
import type { PreheatPreparation } from '../engine/preheatReservations.js'
import type {
  CronBridgeEvent,
  ExternalTurnGuard,
  GetOrCreateOpts,
  PreheatOutcome,
  PromptQueueExecutionFence,
  PromptQueueExternalTurnReservation,
  SubmitOpts,
  TurnQueueLifecycle,
  TurnUserInput,
} from '../session/types.js'

export interface SessionEvictionPassResult {
  idleEvicted: number
  pressureRetired: number
  retiredKeys: string[]
}

export interface SessionSummaryRow {
  sessionKey: string
  agentId: string
  lastUsedAt: number
  ccbSessionId: string | null
  turns: number
  totalCostUSD: number
}

export interface SessionRegistryPort {
  readonly persistServerAuthoredTurnOutcome: typeof import('../sessionTurnOutcome.js').persistServerAuthoredTurnOutcome
  getTurnRuntime(): Pick<import('../session/turnGeneration.js').TurnGenerations, 'health' | 'serves'> | undefined
  snapshotPeekProjection(): import('../assistant/peekProjection.js').PeekProjection
  config: OpenClaudeConfig
  sessions: Map<string, AgentSession>
  _runtimeRecycleDrainUntil: number
  _runtimeRecycleDrainTimer: ReturnType<typeof setTimeout> | null
  _runtimeRecycleRetired: boolean
  authorityStateRuntime?: SessionAuthorityRuntimePort
  capsuleRuntime?: SessionCapsuleRuntimePort
  onCronBridge?: (event: CronBridgeEvent) => Promise<void>
  onAuthError?: () => Promise<void>
  onSessionDestroyed?: (sessionKey: string) => void
  onCcbTaskNotification?: (
    session: AgentSession,
    payload: {
      taskId: string
      status: string
      outputFile: string
      summary: string
      toolUseId?: string
    },
  ) => void
  onCcbTaskNotificationDelivered?: (
    session: AgentSession,
    payload: { taskId: string; deliveredBy: 'ccb-mid-turn' },
  ) => void

  getResumeStore(): ResumeStore
  resolveAntigravitySwarmTarget(
    sessionId: string,
  ): { sessionKey: string; brainDir?: string; conversationId?: string } | null
  setRepoSnapshotProvider(fn: (sessionId: string) => RepoSnapshot | null): void
  applyUserGoalAction(
    sessionKey: string,
    action: 'set' | 'pause' | 'resume' | 'clear',
    objective: string | undefined,
  ): Promise<'applied' | 'noop' | 'rejected'>
  syncGoalState(sessionId: string, goal: GoalStateSnapshot): Promise<void>
  recyclePeerForRepoChange(sessionId: string, newSnapshot: RepoSnapshot | null): Promise<void>
  recyclePeerForRepoUnbind(sessionId: string): Promise<void>
  isRuntimeRecycleRetired(): boolean
  isRuntimeRecycleDraining(now?: number): boolean
  armRuntimeRecycleDrain(ttlMs: number): { accepted: boolean; activeTurns: number }
  retireRuntimeRecycleDrain(): { accepted: boolean; activeTurns: number }
  releaseRuntimeRecycleDrain(): void
  updateConfig(config: OpenClaudeConfig): void
  setRemoteTargetController(ctrl: RemoteTargetController | undefined): void
  awaitPendingPersistence(): Promise<void>
  flushSessionTailFolding(session: AgentSession): Promise<void>
  recordExternalTurn(
    session: AgentSession,
    args: {
      userText: string
      assistantText: string
      requestId: string
      traceId?: string
      model?: string
      chatProjectId?: string | null
    },
    reservation?: PromptQueueExternalTurnReservation,
  ): Promise<{ turnIndex: number; messageId: string }>
  reservePromptQueueExternalTurn(
    session: AgentSession,
    queueLifecycle: TurnQueueLifecycle,
    traceId?: string,
  ): Promise<PromptQueueExternalTurnReservation>
  beginExternalTurn(
    session: AgentSession,
    opts?: {
      queueTurn?: boolean
      queueExecutionFence?: PromptQueueExecutionFence
      clientMessageId?: string
    },
  ): Promise<ExternalTurnGuard>
  awaitResumeMapFlush(): Promise<void>
  getResumableKeys(filter?: (key: string) => boolean): string[]
  hasRemoteBoundResume(sessionKey: string): boolean
  beginPromptQueueExecutionFence(sessionKey: string): PromptQueueExecutionFence
  getOrCreate(opts: GetOrCreateOpts): Promise<AgentSession>
  prepareModelSwitch(
    session: AgentSession,
    expectedSourceModel: string,
    targetModel: string,
    switchId: string,
  ): Promise<{ sourceModel: string; targetModel: string }>
  cancelModelSwitch(session: AgentSession, switchId: string): boolean
  compactManualSession(
    session: AgentSession, request: { instructions?: string; requestId?: string },
  ): Promise<import('../sessionLifecycle.js').SessionCompactOutcome>
  preheatRunner(session: AgentSession, preparation?: PreheatPreparation): Promise<PreheatOutcome>
  submit(
    session: AgentSession,
    userTextOrBlocks: TurnUserInput,
    onEvent: (e: SessionStreamEvent) => void,
    effortLevel?: string | null,
    model?: string,
    requestId?: string,
    traceId?: string,
    opts?: SubmitOpts,
    legacyOpts?: SubmitOpts,
  ): Promise<void>
  interrupt(sessionKey: string, reason?: 'user' | 'system'): boolean
  interruptExact(sessionKey: string, turnKey: string): boolean
  interruptClientTurn(sessionKey: string, clientMessageId: string): boolean
  fencePreStartStop(
    peerId: string,
    clientMessageId: string,
    ttlMs?: number,
    sendAttempt?: number,
  ): void
  adoptPreStartStopOnAdmission(
    peerId: string,
    clientMessageId: string,
    sendAttempt?: number,
  ): void
  clearPreStartStop(peerId: string, clientMessageId: string): void
  consumePreStartStop?(peerId: string, clientMessageId: string): boolean
  getByKey(sessionKey: string): AgentSession | undefined
  bufferPendingAgentGroup(
    parentSessionKey: string,
    group: DurableAgentGroup,
    owner?: DelegateOwnerTurnLocator,
  ): boolean
  drainPendingAgentGroups(session: AgentSession, turnKey?: string): DurableAgentGroup[]
  deliverLateDelegateAgentGroup(args: {
    owner: DelegateOwnerTurnLocator
    group: DurableAgentGroup
    sessionKey?: string
  }): boolean
  beginClientTurn(session: AgentSession): void
  endClientTurn(
    session: AgentSession,
    outcome: 'completed' | 'errored',
    clientMessageId?: string,
    errorCode?: string,
  ): void
  setExecutionTarget(
    sessionKey: string,
    target: { kind: 'local' } | { kind: 'remote'; hostId: string },
  ): Promise<void>
  destroySession(sessionKey: string): Promise<void>
  retireKeepResume(
    sessionKey: string,
    opts?: { expectedSession?: AgentSession; onlyIfIdle?: boolean },
  ): Promise<void>
  hasLiveSession(sessionKey: string): boolean
  forgetResume(sessionKey: string): void
  quarantineSessionResume(sessionKey: string): void
  beginPlannedShutdown(): void
  shutdownAll(handoff?: 'verified-local-image'): Promise<void>
  list(): SessionSummaryRow[]
  runEvictionPass(): Promise<SessionEvictionPassResult>
  startEvictionLoop(intervalMs?: number): () => void
}
