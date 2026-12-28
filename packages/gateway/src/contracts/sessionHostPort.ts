/**
 * Pure TypeScript internal host contract for `SessionManager` submodules
 * (`sessionLifecycle.ts`, `sessionSubmit.ts`, `sessionTurnRunner.ts`,
 * `sessionAgentGroups.ts`, `sessionTail.ts`).
 *
 * Strictly type-only (zero runtime imports, zero imports from `sessionManager.ts`
 * or its submodules), eliminating the `sessionManager <-> session*` full-import SCC.
 */
import type {
  DurableAgentGroup,
  GrokExecutionDescriptor,
  OutboundContentBlock,
  SessionWorkspaceMode,
} from '@openclaude/protocol'
import type { DelegateOwnerTurnLocator } from '../delegateLateCompletion.js'
import type { AutomaticRetryState, CollabAgentPolicy, EngineAdapter } from '../engine/engineAdapter.js'
import type {
  DurableRuntimeEvent,
  SegmentRecord,
  SessionStreamEvent,
  TurnToolEntry,
} from '../engine/engineEvents.js'
import type { resolveExecutionModel } from '../localExecution.js'
import type { RemoteTargetController } from './remoteTarget.js'
import type { ResumeStore } from '../resumeStore.js'
import type { RepoSnapshot } from '../sessionRepoWorkspace.js'
import type { AgentSession } from '../sessionTypes.js'
import type {
  ExactOwnerRunRecord,
  ExactOwnerRunState,
  GetOrCreateOpts,
  PreheatOutcome,
  PromptQueueExecutionFence,
  TailFoldItem,
  TailFoldStreamState,
  TailOwnerBudget,
  TailPersistQueueItem,
  TapePersistResult,
  TurnQueueLifecycle,
  TurnUserInput,
} from '../session/types.js'
import type { SessionRegistryPort } from './sessionRegistryPort.js'
import type { TurnModelAuthority } from './turnAuthorityTypes.js'

export interface SessionHostPort extends SessionRegistryPort {
  readonly _turnServices: typeof import('../residentTurnServices.js').residentTurnServices
  _exactOwnerRuns: Map<string, ExactOwnerRunRecord>
  _promptQueueExecutions: WeakSet<AgentSession>
  _promptQueueExecutionKeys: Set<string>
  _promptQueueDispatchFences: Map<string, symbol>
  maxIdleMsCron: number
  maxIdleMsChat: number
  _tailFoldMinIntervalMs: number
  _tailFoldStreamCap: number
  _tailFoldOwnerCap: number
  _tailPersistBatchMaxEvents: number
  _tailPersistBatchMaxBytes: number
  _terminalRequestGraceMs: number
  _tailOwnerBudgets: Map<string, TailOwnerBudget>
  _missingOwnerMetrics: { tailDropped: number; nonTailForwarded: number }
  _lastMissingOwnerWarnAt: number
  _getRepoSnapshot: ((sessionId: string) => RepoSnapshot | null) | undefined
  _sessionIdToKey: Map<string, string>
  _remoteTargetController?: RemoteTargetController
  _pendingPersistence: Set<Promise<unknown>>
  readonly _preheatInFlight: Map<string, Promise<PreheatOutcome>>
  _preheatActive: number
  readonly _resolveDefaultWorkspaceCwd: (
    workspaceMode?: SessionWorkspaceMode,
    sessionId?: string,
    env?: NodeJS.ProcessEnv,
  ) => string
  readonly _resolveExecutionModel: typeof resolveExecutionModel
  readonly _isTempSessionKey: (sessionKey: string) => boolean
  readonly _resolveEnginePreheatDeadlineMs: (env?: NodeJS.ProcessEnv) => number

  _resumeMap: ResumeStore['ids']
  _resumeMapProvider: ResumeStore['provider']
  _resumeMapHistory: ResumeStore['history']
  _resumeRejectedIds: ResumeStore['rejected']
  _resumeHeadPromotedFromHistory: ResumeStore['promotedFromHistory']
  _resumeMapTimestamps: ResumeStore['timestamps']
  _resumeMapLastCost: ResumeStore['lastCost']
  _resumeMapCostImprecise: ResumeStore['costImprecise']
  _resumeMapWrite: ResumeStore['write']

  markPlannedServiceRestart(session: AgentSession): void
  shouldClassifyExitAsServiceRestart(
    session: AgentSession,
    info?: { signal: string | null; crashed?: boolean },
  ): boolean
  _trackPersistence(p: Promise<unknown>): void
  _chainTailPersist(session: AgentSession, task: () => Promise<void>): void
  _getOwnerBudget(ownerTurnKey: string): TailOwnerBudget
  _runOnOwnerChain(ownerTurnKey: string, task: () => Promise<void>): Promise<void>
  _buildTailCapMarker(item: TailFoldItem, reason: 'cap' | 'owner_cap'): DurableRuntimeEvent
  _enqueueTailPersist(session: AgentSession, st: TailFoldStreamState, item: TailFoldItem): void
  _scheduleTailPersistWorker(session: AgentSession): void
  _drainTailPersistQueue(session: AgentSession): Promise<void>
  _persistTailBatch(session: AgentSession, batch: TailPersistQueueItem[]): Promise<void>
  _foldPostTerminalTail(session: AgentSession, item: TailFoldItem, streamKey: string): void
  _warnMissingPostTerminalOwner(kind: 'tail_dropped' | 'non_tail_forwarded'): void
  _dispatchPostTerminalRuntimeEvent(
    session: AgentSession,
    event: DurableRuntimeEvent,
    block: OutboundContentBlock,
    ctx: {
      ownerTurnKey: string | undefined | null
      ownerSessionId: string | undefined | null
      turnIndex: number
      onEvent: (e: SessionStreamEvent) => void
    },
  ): void
  _flushTailFolding(session: AgentSession): Promise<void>
  _pushResumeHistory(key: string, prev: string | undefined | null): void
  _markResumeRejectedFromError(
    key: string,
    errorDetail: string | undefined,
    liveId: string | null | undefined,
  ): string[]
  _markResumeRejected(key: string, id: string | undefined | null): void
  _forgetResumeEntry(key: string): void
  _resolveDurableResumeId(
    sessionKey: string,
    provider: string,
    head: string | undefined,
    workspacePath?: string,
    opts?: { exclude?: string; syncRunner?: boolean },
  ): string | undefined
  _resumeIdFor(sessionKey: string, wantProvider: string, workspacePath?: string): string | undefined
  _releaseGrokResumeHead(sessionKey: string): void
  _cursorWorkspacePath(agentBaseDir: string, repoSessionId?: string, projectBound?: boolean): string
  _cursorWorkspacePathForSession(session: AgentSession): string | undefined
  _ccbJsonlExists(resumeId: string): boolean
  _lastCostFor(sessionKey: string, wantProvider: string): number | undefined
  _costImpreciseFor(sessionKey: string, wantProvider: string): boolean
  _saveResumeMap(handoff?: 'verified-local-image'): void
  _ownsPromptQueueExecutionFence(
    sessionKey: string,
    fence: PromptQueueExecutionFence | undefined,
  ): boolean
  _enterSessionCreateGate<T>(sessionKey: string, work: () => Promise<T>): Promise<T>
  _getOrCreateExclusive(opts: GetOrCreateOpts): Promise<AgentSession>
  finishIdleUnderLock(
    session: AgentSession,
    source: { sessionId: string; turnKey: string },
    recoveryDir?: string,
    mode?: 'after_turn' | 'pre_expiry',
  ): Promise<'deferred' | undefined>
  scheduleIdleDrain(session: AgentSession, attempt?: number): void
  applyIdleResetIfRequested(session: AgentSession): Promise<void>
  _promptQueueHolds(session: AgentSession): boolean
  runOneTurnWithRetry(
    session: AgentSession,
    userTextOrBlocks: TurnUserInput,
    onEvent: (e: SessionStreamEvent) => void,
    requestId?: string,
    traceId?: string,
    collabAgentPolicy?: CollabAgentPolicy,
    modelAuthority?: TurnModelAuthority,
    clientMessageId?: string,
    dispatchContext?: AgentSession['_currentDispatch'],
    queueLifecycle?: TurnQueueLifecycle,
    logicalTurnSignal?: AbortSignal,
    contextOverflowRetryInputs?: string[],
    automaticRetryState?: AutomaticRetryState,
    modelSwitchTransition?: AgentSession['_modelSwitchTransition'],
    grokExecutionDescriptor?: GrokExecutionDescriptor,
    onZeroSubmitCancelled?: () => void,
  ): Promise<void>
  _transientRetryDelayMs(attempt: number): number
  _awaitBoundedOutputDrain(
    runner: Pick<EngineAdapter, 'waitForOutputDrain'>,
    session: AgentSession,
  ): Promise<void>
  _runOneTurn(
    session: AgentSession,
    userTextOrBlocks: TurnUserInput,
    onEvent: (e: SessionStreamEvent) => void,
    requestId?: string,
    traceId?: string,
    collabAgentPolicy?: CollabAgentPolicy,
    assistantMessageId?: string,
    thinkingMessageId?: string,
    toolMessageIdFactory?: (blockId: string) => string,
    turnKey?: string,
    clientMessageId?: string,
    modelAuthority?: TurnModelAuthority,
    retryRuntimeEvents?: DurableRuntimeEvent[],
    retryAssistantSegments?: SegmentRecord[],
    retryThinkingSegments?: SegmentRecord[],
    retryTools?: TurnToolEntry[],
    retryStructuredBlocks?: Array<Record<string, unknown>>,
    queueTurn?: boolean,
    retryAuthErrors?: boolean,
    retryPhantomErrors?: boolean,
    retryTransientErrors?: boolean,
    attemptOrdinal?: number,
    automaticRetryState?: AutomaticRetryState,
    modelSwitchTransition?: AgentSession['_modelSwitchTransition'],
    grokExecutionDescriptor?: GrokExecutionDescriptor,
    attemptOutcome?: { terminalPersisted: boolean; terminalPromise?: Promise<void> },
  ): Promise<void>
  _takePreStartStop(peerId: string, clientMessageId: string): boolean
  _exactOwnerRunKey(ownerTurnKey: string, runId: string): string
  _trimExactOwnerRuns(): void
  _ownerLocatorForSession(session: AgentSession, turnKey: string): DelegateOwnerTurnLocator
  _admitExactOwnerRun(
    owner: DelegateOwnerTurnLocator,
    group: DurableAgentGroup,
    next: ExactOwnerRunState,
  ): 'accept' | 'duplicate' | 'conflict' | 'session_deleted'
  _claimDrainedOwnerGroups(
    session: AgentSession,
    turnKey: string,
    groups: DurableAgentGroup[],
  ): void
  _settleDrainedOwnerGroups(
    session: AgentSession,
    turnKey: string,
    groups: DurableAgentGroup[],
    outcome: TapePersistResult,
  ): void
  _compareOwnerRunIdentity(
    seenIdentity: string,
    owner: DelegateOwnerTurnLocator,
    group: DurableAgentGroup,
  ): 'duplicate' | 'conflict'
  _matchLiveOwnerRun(
    session: AgentSession,
    owner: DelegateOwnerTurnLocator,
    group: DurableAgentGroup,
  ): 'accept' | 'duplicate' | 'conflict' | 'session_deleted'
  _matchLiveSessionsOwnerRun(
    owner: DelegateOwnerTurnLocator,
    group: DurableAgentGroup,
    sessionKey?: string,
  ): 'accept' | 'duplicate' | 'conflict' | 'session_deleted'
  _sealOwnerTurn(session: AgentSession, turnKey: string): void
  _pruneResumeMap(): void
}
