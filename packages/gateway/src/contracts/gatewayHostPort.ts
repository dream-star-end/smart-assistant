/**
 * Pure TypeScript internal host port contracts for `Gateway`:
 * - `GatewayRouteBuilderHost`: public/`@internal` surface of `Gateway` consumed by
 *   `routes/gatewayRouteIoHandlers.ts` and `routes/skillEvalHandlers.ts`.
 * - `GatewayHostPort`: full internal host surface of `Gateway` consumed by extracted
 *   gateway handler modules (`gatewayHttp`, `gatewayLifecycle`, `wsFrameDelivery`,
 *   `inbound/types`, `advisorHandlers`, `agentHandlers`, `skillHandlers`, etc.).
 *
 * Strictly type-only (zero runtime imports; NEVER imports `server.ts`, `sessionManager.ts`,
 * handler files, or `routes/*.ts` route tables) so all Gateway handler <-> server.ts
 * cycles are completely broken.
 */
import type { IncomingMessage, ServerResponse, createServer } from 'node:http'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import type {
  InboundFrame,
  JobTerminal,
  OutboundMessage,
  PromptQueueSnapshot,
  ServerFeatures,
} from '@openclaude/protocol'
import type { ToolBrokerWireFrame } from '@openclaude/protocol/exec-env'
import type {
  AgentDef,
  AgentsConfig,
  SkillDraftStore,
  TaskStore,
  getClientSession,
  listTurnTapeRecords,
} from '@openclaude/storage'
import type { WebSocket, WebSocketServer } from 'ws'
import type { AdvisorAdmitRouteOk } from '../advisorCodexRoute.js'
import type { AdvisorConfigStore } from '../advisorConfigStore.js'
import type { AdvisorConsultRecord, AdvisorConsultStore } from '../advisorConsultStore.js'
import type { AskUserWaiter, AskUserWaiterAnswer } from '../askUserWaiter.js'
import type { AutoDreamService } from '../autoDream.js'
import type {
  AutoDreamAuditDataset,
  AutoDreamOptimizerModelRun,
  AutoDreamOptimizerProposal,
  AutoDreamOptimizerService,
} from '../autoDreamOptimizer.js'
import type { AutoDreamOptimizerClient } from '../autoDreamOptimizerClient.js'
import type { CcbLocalAgentNotification } from '../ccbLocalAgentCallback.js'
import type { SessionStreamEvent } from '../ccbMessageParser.js'
import type { ContainerPreviewHandler } from '../containerPreview.js'
import type { CronDeliveryContext, CronJob, CronScheduler } from '../cron.js'
import type { CronProjectPorts } from '../cronProject.js'
import type { acquireDelegateAntigravityRoute } from '../delegateAntigravityRoute.js'
import type { DelegateCancelHost } from '../delegateCancel.js'
import type {
  DelegateEngineBillingClient,
  defaultDelegateEngineBilling,
} from '../delegateEngineBilling.js'
import type { acquireDelegateGrokRoute } from '../delegateGrokRoute.js'
import type { DelegateInflightSurfaceStore } from '../delegateInflightSurface.js'
import type {
  DelegateJobHttpResult,
  DelegateJobSnapshot,
  DelegateJobStore,
} from '../delegateJobs.js'
import type { DelegateOwnerTurnLocator } from '../delegateLateCompletion.js'
import type {
  DelegateGateBlock,
  PerTurnDelegationGuard,
  RunDelegateInput,
} from '../delegatePolicy.js'
import type { DelegateProgressRouting } from '../delegateProgress.js'
import type { DelegateResumeRegistry } from '../delegateResume.js'
import type { DelegateTimeoutConfig } from '../delegateTimeout.js'
import type { pendingFromDetachedAskUserMessage } from '../detachedAskUser.js'
import type { CodexProviderConfigOverride } from '../engine/codexShared.js'
import type { DefaultEngineNotifier } from '../engineNotifier.js'
import type { GatewayDeps } from '../gatewayTypes.js'
import type { parseParentEngine } from '../jobTerminal.js'
import type { LiveBrowserController } from '../liveBrowserController.js'
import type { Logger } from '../logger.js'
import type { ConnectionAuthorityContext, ModelAuthorityConsumer } from '../modelAuthority.js'
import type { LocalExecutionRejectCode } from '../modelCatalogClient.js'
import type { CronOriginFireResult } from '../originInjectBackoff.js'
import type { EvictionStats, OutboundRingBuffer } from '../outboundRing.js'
import type {
  PromptQueueCoordinator,
  PromptQueueDispatchRequest,
  PromptQueueSessionContext,
  PromptQueueTurnLifecycle,
} from '../promptQueueCoordinator.js'
import type { RateLimiter } from '../rateLimit.js'
import type { RemoteSwarmRuntime } from '../remoteSwarmLocal.js'
import type { Router } from '../router.js'
import type {
  GatewayIdempotencyEntry,
  OAuthProviderConfig,
} from '../routes/autoDreamMountHandlers.js'
import type { RunLog } from '../runLog.js'
import type { RuntimeConfigClient } from '../runtimeConfigClient.js'
import type { RuntimeRecycleDrainCoordinator } from '../runtimeRecycleDrain.js'
import type { SendToAgentIntent } from '../sendToAgentIntentStore.js'
import type { PromptQueueExecutionFence } from '../session/types.js'
import type {
  SessionRepoBindFrame,
  SessionRepoStatusOut,
  SessionRepoWorkspaceManager,
} from '../sessionRepoWorkspace.js'
import type { AgentSession } from '../sessionTypes.js'
import type { GenSessionExcerpt } from '../skillEvalGen.js'
import type { SkillEvalGenJobStore, SkillEvalGenRun } from '../skillEvalGenJobs.js'
import type { SkillEvalJobStore, SkillEvalRun } from '../skillEvalJobs.js'
import type { SkillShadowReporter } from '../skillShadowReporter.js'
import type { FeedbackScenario } from '../skillTrain.js'
import type { SkillTrainJobStore, SkillTrainRun } from '../skillTrainJobs.js'
import type {
  PatrolDelegateInput,
  PatrolDelegateResult,
  PatrolEngine,
} from '../taskboard/patrol.js'
import type {
  DispatchAuthorityConsumer,
  DispatchTurnContext,
  admitTurnDispatch,
} from '../turnDispatchInbox.js'
import type { V3MasterRetryQueue } from '../v3MasterRetryQueue.js'
import type { ToolFailureReporter } from '../v3ToolFailureReporter.js'
import type { WebhookRouter } from '../webhooks.js'
import type {
  AcquireSyntheticTurnBarrierResult,
  AdmittedClientTurnMeta,
  AdviceFromConsultRecord,
  ApplyDelegateCapacityRejectArgs,
  AutoResumeFromHelloPeers,
  BroadcastPermissionSettledPayload,
  CheckDelegateResourceGateOpts,
  CollaborationCapabilityFieldsInput,
  CompensateInWindowAskUserAnswerPending,
  ConsultJobFailedStateView,
  DelegateTaskResult,
  DeliverOut,
  FinishInWindowAskUserWaitArgs,
  FormatDelegateConcurrencyRejectOpts,
  HandlePermissionResponseFrame,
  HandleStopFrame,
  HydrateAutoDreamOptimizerProposalsInput,
  HydrateDetachedAskUserPendingFrame,
  InjectCcbLocalAgentCallbackArgs,
  InjectSendToAgentCallbackArgs,
  InvocationFromLiveConsultToolParent,
  LoadAutoDreamAuditDatasetInput,
  LookupSettlementResult,
  ParentEngineForCollabSessionInput,
  PatchDetachedAskUserResolvedPending,
  PersistDetachedAskUserCardArgs,
  PresentExistingConsultInput,
  RecordSettlementEntry,
  ReleaseDelegateSlotOpts,
  ResolveAdvisorConsultExecutionResult,
  ResolveDelegateParentArgs,
  ResolveDelegateParentResult,
  ResolveDelegateProgressTargetArgs,
  ResolveMediaDirsResult,
  SendToAgentCallbackTurnAlreadyQueuedArgs,
  SkillEvalTurnOpts,
  SpawnAdvisorConsultInput,
  SpawnAdvisorConsultResult,
  SpawnCcbAdvisorConsultInput,
  SpawnCcbAdvisorConsultResult,
  SubmitDetachedAskUserAnswerPending,
  TouchDelegateInflightSurfaceInput,
  TryReserveDelegateSlotOpts,
  UpdateWechatIdempotencyPatch,
  WaitForDelegateCapacityArgs,
  WaitForDelegateCapacityResult,
} from './gatewayHandlerTypes.js'
import type { LocalExecutionPort } from './gatewayPorts.js'
import type { SessionRegistryPort } from './sessionRegistryPort.js'

interface GatewayPermissionTarget {
  sessionKey: string
  userId: string
  channel: string
  peer: { id: string; kind: 'dm' | 'group' }
}

export interface GatewayPendingPermissionEntry extends GatewayPermissionTarget {
  toolName: string
  input: Record<string, unknown>
  toolUseId?: string
  clientMessageId?: string
  peerKey: string
  expiresAt: number
  detachedAskUser?: boolean
  blockingUserInput?: boolean
}

export interface GatewayRecentSettlementEntry extends GatewayPermissionTarget {
  behavior: 'allow' | 'deny'
  answers?: Record<string, string>
  ts: number
}

export interface GatewayStaticFileCacheEntry {
  content: Buffer
  mime: string
  etag: string
  mtimeMs: number
  ino?: number
  size?: number
}

export interface GatewayNotifyDispatchHooks {
  resolveParentEngine(job: DelegateJobSnapshot): ReturnType<typeof parseParentEngine>
  resolveGoal(job: DelegateJobSnapshot): string | undefined
  resolveCallbackOrigin(job: DelegateJobSnapshot): string | undefined
  onDelivered(job: DelegateJobSnapshot): Promise<void>
}

/**
 * Public / `@internal` host surface of `Gateway` consumed by HTTP route IO builders
 * (`routes/gatewayRouteIoHandlers.ts`, `routes/skillEvalHandlers.ts`).
 */
export interface GatewayRouteBuilderHost {
  readonly verifiedSessionRoutes: import('./containerRoutes.js').VerifiedSessionRoutes
  readonly containerBridgeRoutes: import('./containerRoutes.js').ContainerBridgeRoutes
  readonly clientBackgroundWork: ReturnType<typeof import('../delegateSessionWork.js').bindClientBackgroundWork>
  readonly _localExecution: LocalExecutionPort
  readonly deps: GatewayDeps
  sessions: SessionRegistryPort
  cron: CronScheduler | null
  webhookRouter: WebhookRouter | null
  _taskStore: TaskStore
  _runLog: RunLog
  log: Logger
  rateLimiter: RateLimiter
  _durableTurnDispatchReady: boolean
  _runtimeRecycleDrainUntil: number
  _runtimeRecycleIngressActive: number
  _runtimeRecycleDrainCoordinator: RuntimeRecycleDrainCoordinator | null
  _pendingPermissions: Map<string, GatewayPendingPermissionEntry>
  _dispatchAuthority: DispatchAuthorityConsumer
  _delegateJobs: DelegateJobStore | undefined

  _getAgentsConfigUserView(): Promise<AgentsConfig>
  _delegateCancelHost(): DelegateCancelHost
  extractToken(req: IncomingMessage): string
  checkHttpAuth(req: IncomingMessage): boolean
  checkBridgeBypass(req: IncomingMessage, url: URL): boolean
  checkInboundBypass(req: IncomingMessage, url: URL): boolean
  getRuntimeServerFeatures(): ServerFeatures
  getRuntimeConfigMeta(): { epoch: string; etag: string }
  refreshRuntimeConfig(): Promise<unknown>
  getRuntimeConfigHealthz(): { version: number; epoch: string }
  handleTurnCancelIfQueued(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleTurnRejectIfAbsent(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleTurnDispatchState(url: URL, res: ServerResponse): Promise<void>
  handleWechatInbound(
    req: IncomingMessage,
    res: ServerResponse,
    source?: 'wechat' | 'qqbot',
  ): Promise<void>
  handleWechatStop(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleWechatInboundCompensate(req: IncomingMessage, res: ServerResponse): Promise<void>
  getUserId(req: IncomingMessage): string
  verifyCommercialJwt(token: string): { sub: string; role: 'user' | 'admin'; exp: number } | null
  isHttps(req: IncomingMessage): boolean
  setSessionCookie(res: ServerResponse, req: IncomingMessage): boolean
  sendJson(res: ServerResponse, code: number, body: unknown): void
  _sendSessionReadFailureBridge(
    res: ServerResponse,
    error: unknown,
    sessionId: string,
    publicError: string,
  ): void
  sendError(res: ServerResponse, code: number, message: string): void
  sendInternalError(res: ServerResponse, err: unknown): void
  handleApiFile(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>
  handleMediaGet(req: IncomingMessage, res: ServerResponse, rawFilename: string): Promise<void>
  handleUpload(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleChunkedUpload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>
  handleAgentsCollection(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleAgentItem(req: IncomingMessage, res: ServerResponse, id: string): Promise<void>
  handlePersona(req: IncomingMessage, res: ServerResponse, id: string): Promise<void>
  handleLiveBrowserLive(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
    url: URL,
  ): Promise<void>
  handleLiveBrowserAction(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
  ): Promise<void>
  handleMemory(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
    target: 'memory' | 'user',
  ): Promise<void>
  handleMemoryUsage(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
    url: URL,
  ): Promise<void>
  handleMemoryContext(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void>
  handleAutoDreamReport(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void>
  handleAutoDreamOptimizer(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
  ): Promise<void>
  handleAutoDreamOptimizerCancel(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
  ): Promise<void>
  handleAutoDreamOptimizerProposal(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
    proposalId: string,
    action: 'apply' | 'dismiss',
  ): Promise<void>
  handleMemoryFile(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
    file: string,
  ): Promise<void>
  handleSkillsList(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void>
  handleSkillItem(
    req: IncomingMessage,
    res: ServerResponse,
    agentId: string,
    skillName: string,
  ): Promise<void>
  handleUserSkillsList(req: IncomingMessage, res: ServerResponse): Promise<void>
  _handleUserSkillFiles(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void>
  _handleUserSkillHistory(
    req: IncomingMessage,
    res: ServerResponse,
    skillName: string,
  ): Promise<void>
  _handleUserSkillRestore(
    req: IncomingMessage,
    res: ServerResponse,
    skillName: string,
  ): Promise<void>
  handleUserSkillItem(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void>
  _handleSkillEvalsFile(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void>
  _handleSkillEvalStart(req: IncomingMessage, res: ServerResponse, skillName: string): Promise<void>
  _handleSkillEvalRunStatus(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void>
  _handleSkillEvalGenStart(
    req: IncomingMessage,
    res: ServerResponse,
    skillName: string,
  ): Promise<void>
  _handleSkillEvalGenStatus(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void>
  _handleReleaseJobStatus(req: IncomingMessage, res: ServerResponse, id: string): void
  _handleSkillTrainStart(
    req: IncomingMessage,
    res: ServerResponse,
    skillName: string,
  ): Promise<void>
  _handleSkillTrainList(req: IncomingMessage, res: ServerResponse): Promise<void>
  _handleSkillTrainRun(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void>
  _handleSkillTrainDrafts(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void>
  _handleSkillTrainDraftItem(
    req: IncomingMessage,
    res: ServerResponse,
    runId: string,
    skillName: string,
  ): Promise<void>
  _handleSkillTrainComment(
    req: IncomingMessage,
    res: ServerResponse,
    runId: string,
    skillName: string,
  ): Promise<void>
  _handleSkillTrainMerge(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void>
  handleAgentMessage(
    req: IncomingMessage,
    res: ServerResponse,
    targetAgentId: string,
  ): Promise<void>
  _ensureDelegateJobStore(): DelegateJobStore
  _ensureDelegateInflightSurface(): DelegateInflightSurfaceStore
  _delegateRunnerIdle(job: DelegateJobSnapshot): boolean
  advisorConfigStore(): AdvisorConfigStore
  handleConsultAdvisor(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleCollaborationConfig(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>
  handleDelegateTask(
    req: IncomingMessage,
    res: ServerResponse,
    targetAgentId: string,
  ): Promise<void>
  handleDelegateWait(req: IncomingMessage, res: ServerResponse): Promise<void>
  _handleWebhooksApi(req: IncomingMessage, res: ServerResponse): Promise<void>
  _handleWebhook(req: IncomingMessage, res: ServerResponse, whId: string): Promise<void>
  _handleWebhookTest(req: IncomingMessage, res: ServerResponse, whId: string): Promise<void>
  _handleWechat(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void>
  _handleTasksApi(req: IncomingMessage, res: ServerResponse): Promise<void>
  _handleTaskItem(req: IncomingMessage, res: ServerResponse, taskId: string): Promise<void>
  handleSearch(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>
  handleCronChannels(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleCronApi(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleCronItem(req: IncomingMessage, res: ServerResponse, id: string): Promise<void>
  handleCronRun(req: IncomingMessage, res: ServerResponse, id: string): Promise<void>
  handleCronRuns(req: IncomingMessage, res: ServerResponse, id: string): Promise<void>
  handleOAuthStart(req: IncomingMessage, res: ServerResponse): Promise<void>
  handleOAuthCallback(req: IncomingMessage, res: ServerResponse): Promise<void>
  readBody(req: IncomingMessage, maxBytes?: number): Promise<string>
  handleEngineAskUser(
    req: IncomingMessage,
    res: ServerResponse,
    targetAgentId: string,
  ): Promise<void>
  _preheatSessionOnOpen(
    sessId: string,
    userId: string,
    row: { agentId?: string; modelId?: string },
  ): void
  handleEnginePreheat(req: IncomingMessage, res: ServerResponse): Promise<void>
}

/**
 * Full internal host contract of `Gateway` consumed by extracted handler modules.
 * Excludes the 7 `*RoutesIo` fields (typed directly in `gatewayHttp.ts` from `./routes/*.js`).
 */
export interface GatewayHostPort extends GatewayRouteBuilderHost {
  readonly _hasContainerCatalogEnv: (env?: NodeJS.ProcessEnv) => boolean
  readonly OAUTH_PROVIDERS: Record<string, OAuthProviderConfig>
  readonly liveBrowser: LiveBrowserController
  readonly _activeTurnReplaysServed: WeakMap<object, Set<string>>
  readonly _activeSendToAgentCallbacks: Map<
    string,
    { originSessionKey: string; userId?: string; agentId: string; goal: string }
  >

  wss: WebSocketServer
  httpServer: ReturnType<typeof createServer>
  router: Router
  autoDream: AutoDreamService
  autoDreamOptimizer: AutoDreamOptimizerService
  skillTrainJobs: SkillTrainJobStore
  skillEvalJobs: SkillEvalJobStore
  skillEvalGenJobs: SkillEvalGenJobStore
  skillDrafts: SkillDraftStore
  channels: Map<string, ChannelAdapter>
  _containerPreview: ContainerPreviewHandler
  _wsKeepaliveTimer: ReturnType<typeof setInterval> | null
  _taskSchedulerTimer: ReturnType<typeof setInterval> | null
  _taskboardTickTimer: ReturnType<typeof setInterval> | null
  _taskboardPatrol: PatrolEngine | null
  _oauthRefreshTimer: ReturnType<typeof setInterval> | null
  _pendingPermissionSweepTimer: ReturnType<typeof setInterval> | null
  _stopEviction: (() => void) | null
  _stopV3RetryDrainer: (() => void) | null
  _kickV3RetryDrainer: (() => void) | null
  _turnDispatchQueue: V3MasterRetryQueue | null
  _turnDispatchRecoveryTimer: NodeJS.Timeout | null
  _turnDispatchRecoveryInFlight: boolean
  _toolFailureReporter: ToolFailureReporter | null
  _skillShadowReporter: SkillShadowReporter | null
  _runtimeConfigClient: RuntimeConfigClient
  _shuttingDown: boolean
  _shutdownPromise: Promise<void> | null
  _seenIdempotencyKeys: Map<string, GatewayIdempotencyEntry>
  _agentsConfigCache: AgentsConfig | null
  _agentsConfigMtime: number
  _staticFileCache: Map<string, GatewayStaticFileCacheEntry>
  clientsByPeer: Map<string, Set<WebSocket>>
  _bridgeConnections: WeakSet<WebSocket>
  _promptQueueCoordinator: PromptQueueCoordinator | null
  _remoteSwarmRuntime: RemoteSwarmRuntime | null
  _promptQueueLifecycleByFrame: WeakMap<object, PromptQueueTurnLifecycle>
  _promptQueueExecutionFenceByFrame: WeakMap<object, PromptQueueExecutionFence>
  _promptQueueClientSessions: WeakMap<WebSocket, Set<string>>
  _askUserWaiters: Map<string, AskUserWaiter>
  _recentSettlements: Map<string, GatewayRecentSettlementEntry>
  lastActiveChannel: Map<
    string,
    { channel: string; peerId: string; sessionKey: string; at: number; userId: string }
  >
  _outboundRing: OutboundRingBuffer
  _modelAuthority: ModelAuthorityConsumer
  _authorityConns: WeakMap<WebSocket, ConnectionAuthorityContext>
  _recentHelloPeers: WeakMap<WebSocket, Map<string, number>>
  _pendingRepoBinds: Map<
    string,
    { ws: WebSocket; frame: SessionRepoBindFrame; timer: ReturnType<typeof setTimeout> }
  >
  _repoWorkspace: SessionRepoWorkspaceManager
  _skillRegressionTimer: ReturnType<typeof setInterval> | null
  _activeDelegations: number
  _activeDelegationsByParent: Map<string, Set<string>>
  _runningDelegationsByParent: Map<string, number> | undefined
  _turnDelegatedNonHiddenByParent: Set<string> | undefined
  _delegateModelByRunId: Map<string, string> | undefined
  _delegateOwnerByRunId: Map<string, DelegateOwnerTurnLocator> | undefined
  _hiddenDelegateGuard: PerTurnDelegationGuard
  _memberDelegateGuard: PerTurnDelegationGuard | undefined
  _delegateQueueWaiters: Map<string, () => void> | undefined
  _advisorConsultAborts: Map<string, AbortController> | undefined
  _delegateQueuePollMs: number | undefined
  _delegateMonotonicMs: (() => number) | undefined
  _advisorConsults: AdvisorConsultStore | undefined
  _consultBillingProjecting: boolean | undefined
  _consultBillingRetryTimer: ReturnType<typeof setTimeout> | undefined
  _consultBillingRetryMs: number | undefined
  _advisorConsultWaitMs: number | undefined
  _advisorConfig: AdvisorConfigStore | undefined
  _delegateEngineBilling: DelegateEngineBillingClient | undefined
  _acquireDelegateGrokRoute: typeof acquireDelegateGrokRoute | undefined
  _acquireDelegateAntigravityRoute: typeof acquireDelegateAntigravityRoute | undefined
  _delegateTimeoutConfig: DelegateTimeoutConfig | undefined
  _delegateReconcileReady: boolean
  _delegateDurablePath: string | undefined
  _delegateReconcileTimer: ReturnType<typeof setTimeout> | undefined
  _delegateReapTimer: ReturnType<typeof setInterval> | undefined
  _notifyRetryTimer: ReturnType<typeof setTimeout> | undefined
  _engineNotifier: DefaultEngineNotifier | undefined
  _delegateInflightSurface: DelegateInflightSurfaceStore | undefined
  _syntheticTurnBarriers:
    | Map<string, { owner: string; done: Promise<void>; release: () => void }>
    | undefined
  _admittedClientTurns: Map<string, number> | undefined
  _admittedClientTurnMeta: Map<string, AdmittedClientTurnMeta> | undefined
  _delegateResume: DelegateResumeRegistry | undefined
  _markingDelegateAncestorActivity: boolean
  oauthPending: Map<string, { codeVerifier: string; createdAt: number; provider: string }>
  _refreshPromise: Promise<void> | null
  _refreshForced: boolean
  wsClients: Set<WebSocket>
  trustedGoalFrames: WeakSet<object>
  _sessionOpenPreheatAt: Map<string, number>

  _isIdempotencyDuplicate(key: string): boolean
  _getIdempotencyEntry(key: string): GatewayIdempotencyEntry | null
  _markIdempotencyKey(key: string, wechat?: GatewayIdempotencyEntry['wechat']): void
  _updateWechatIdempotency(key: string, patch: UpdateWechatIdempotencyPatch): void
  _getCachedTasks(): Promise<Awaited<ReturnType<TaskStore['list']>>>
  _invalidateTaskCache(): void
  _getAgentsConfig(): Promise<AgentsConfig>
  _ensureRemoteSwarmRuntime(): RemoteSwarmRuntime
  _handleToolBrokerBridgeFrame(ws: WebSocket, frame: ToolBrokerWireFrame): void
  _detachToolBrokerBridgeSocket(ws: WebSocket): void
  _cancelToolBrokerSession(sessionKey: string, reason?: string): void
  _interruptRemoteSwarmForSession(sessionKey: string, reason?: string): Promise<boolean>
  _recordRingEvictions(stats: EvictionStats): void
  shutdown(exit?: boolean): Promise<void>
  _doShutdown(exit: boolean): Promise<void>
  handleHttp(req: IncomingMessage, res: ServerResponse): void
  _handleHttpAfterCommercial(req: IncomingMessage, res: ServerResponse): void
  _serveStaticCached(
    filePath: string,
    cacheHeader: string,
    req: IncomingMessage,
    res: ServerResponse,
    mime: string,
  ): boolean
  _staticCacheFreshOnDisk(
    filePath: string,
    entry: { mtimeMs: number; ino?: number; size?: number },
  ): boolean
  _isDelegateHttpPath(pathname: string): boolean
  _hasValidDelegateContext(req: IncomingMessage): boolean
  openFileHardened(
    res: ServerResponse,
    realPath: string,
    agentCwds: string[],
    extraAllowed?: (p: string) => boolean,
  ): number | null
  _resolveMediaDirs(userId: string): Promise<ResolveMediaDirsResult>
  _sendMediaResolveError(
    res: ServerResponse,
    fail: {
      reason: 'invalid-uid' | 'not-ready' | 'remote-host' | 'volume-missing' | 'ambiguous' | 'daemon-error'
      logCtx: Record<string, unknown>
    },
    context: 'upload' | 'media' | 'file',
  ): void
  getWsUserId(ws: WebSocket): string
  _mapLocalExecutionError(
    err: unknown,
  ): { code: LocalExecutionRejectCode; httpStatus: number; message: string } | undefined
  readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T>
  syncMarketplaceHubForManagement(): Promise<void>
  validateSkillAgentScopeInput(input: unknown): Promise<string[] | { error: string }>
  _collectGenSessionExcerpts(name: string, description: string): Promise<GenSessionExcerpt[]>
  _runSkillEvalGen(
    run: SkillEvalGenRun,
    input: { skillMd: string; description: string },
  ): Promise<void>
  _skillEvalTurn(
    sessionKey: string,
    userId: string,
    prompt: string,
    model: string,
    opts: SkillEvalTurnOpts,
  ): Promise<{
    text: string
    usage?: {
      inputTokens?: number
      outputTokens?: number
      cacheReadTokens?: number
      cacheCreationTokens?: number
    }
  }>
  _loadAutoDreamAuditDataset(input: LoadAutoDreamAuditDatasetInput): Promise<AutoDreamAuditDataset>
  _runAutoDreamOptimizerModel(
    input: AutoDreamOptimizerModelRun,
    client: AutoDreamOptimizerClient,
  ): Promise<string>
  _hydrateAutoDreamOptimizerProposals(
    input: HydrateAutoDreamOptimizerProposalsInput,
  ): Promise<AutoDreamOptimizerProposal[]>
  _runSkillEval(run: SkillEvalRun, opts: { draftDir?: string }): Promise<void>
  _skillAutoRegressionTick(minGapMs: number): Promise<void>
  _trainingAgent(): Promise<AgentDef | null>
  _ownedTrainRun(
    req: IncomingMessage,
    res: ServerResponse,
    runId: string,
  ): SkillTrainRun | null
  _onTrainEvent(runId: string, e: SessionStreamEvent): void
  _maybeAutoEvalTrainRun(trainRunId: string): Promise<void>
  _collectSkillFeedbackScenarios(
    skillName: string,
  ): Promise<{ scenarios: FeedbackScenario[]; total: number }>
  _projectDelegateInflightFromJob(job: DelegateJobSnapshot): void
  _forgetDelegateInflight(jobId: string): void
  _dropDelegateInflightSurface(jobId: string): void
  _touchDelegateInflightSurface(input: TouchDelegateInflightSurfaceInput): void
  _armDelegateReconcileFollowup(store: DelegateJobStore, queueWaitMs: number): void
  _armDelegateReaper(store: DelegateJobStore): void
  _delegateChildAlive(sessionKey: string | undefined): boolean | undefined
  _resolveDelegateParentEngine(sessionKey?: string): ReturnType<typeof parseParentEngine>
  _notifyDispatchHooks(): GatewayNotifyDispatchHooks
  _ensureEngineNotifier(): DefaultEngineNotifier | undefined
  _dispatchDelegateNotify(job: DelegateJobSnapshot): Promise<void>
  _adoptOrphanedStdoutWaitDelegates(
    parentSessionKey: string | undefined,
    meta: { userId?: string; turnStartedAt?: number },
  ): void
  _retryDelegateNotifies(opts?: { dueOnly?: boolean }): Promise<void>
  _drainFlagOffCronOriginNotifies(opts?: { dueOnly?: boolean }): Promise<void>
  _armNotifyRetryScheduler(): void
  _readDelegateMemoryPressure(): { current: number; max: number; ratio: number } | null
  _checkDelegateResourceGate(opts?: CheckDelegateResourceGateOpts): DelegateGateBlock | null
  _tryReserveDelegateSlot(opts?: TryReserveDelegateSlotOpts): DelegateGateBlock | null
  _releaseDelegateSlot(opts?: ReleaseDelegateSlotOpts): void
  _waitForDelegateCapacity(args: WaitForDelegateCapacityArgs): Promise<WaitForDelegateCapacityResult>
  _releasePreadmittedDelegateCapacity(input: RunDelegateInput): void
  _admitDelegateCreate(
    sessionKey: string,
    opts: { parentBucketKey?: string; isReview?: boolean },
  ): 'slot' | 'wait' | 'full'
  _formatDelegateConcurrencyReject(opts: FormatDelegateConcurrencyRejectOpts): string
  _applyDelegateCapacityReject(
    input: RunDelegateInput,
    args: ApplyDelegateCapacityRejectArgs,
  ): DelegateTaskResult
  _resolveDelegateProgressTarget(
    args: ResolveDelegateProgressTargetArgs,
  ): DelegateProgressRouting | null
  _resolveDelegateParent(args: ResolveDelegateParentArgs): ResolveDelegateParentResult
  _registerActiveDelegation(
    parentSessionKey: string | undefined,
    childSessionKey: string,
  ): (() => void) | null
  _markDelegateAncestorActivity(parentSessionKey: string | undefined): void
  _interruptDelegationsForParent(parentSessionKey: string, visited?: Set<string>): boolean
  advisorConsultStore(): AdvisorConsultStore
  _ensureConsultBillingProjection(
    store: AdvisorConsultStore,
    billing: typeof defaultDelegateEngineBilling,
  ): void
  _liveMainSessionForClient(
    sessionId: string,
    userId: string,
    agentId?: string,
  ): AgentSession | undefined
  _catalogEngineForModel(modelId: string | undefined): Promise<string | undefined>
  _loadClientSession(
    sessionId: string,
    userId: string,
  ): Promise<ReturnType<typeof getClientSession>>
  _parentEngineForCollabSession(
    input: ParentEngineForCollabSessionInput,
  ): Promise<{ missing: boolean; agentId?: string; engine?: string }>
  _collaborationCapabilityFields(
    input: CollaborationCapabilityFieldsInput,
  ): Record<string, unknown>
  _consultWaitMs(): number
  _adviceFromConsult(record: AdviceFromConsultRecord): string
  _consultJobFailedState(view: ConsultJobFailedStateView): 'failed' | 'cancelled' | null
  _advisorSessionKey(record: { originTurnKey: string; consultId: string }): string
  _consultStillLive(record: {
    originTurnKey: string
    consultId: string
    jobId?: string | null
  }): boolean
  _closeStaleConsult(record: AdvisorConsultRecord): AdvisorConsultRecord
  _presentConsultBody(
    current: AdvisorConsultRecord,
    extra?: Record<string, unknown>,
  ): Record<string, unknown>
  _presentExistingConsult(
    input: PresentExistingConsultInput,
  ): Promise<{ status: number; body: Record<string, unknown> }>
  _freezeAdvisorTurn(
    requested: string,
  ): Promise<{ ok: true; advisorModel: string } | { ok: false; error: string }>
  _invocationFromLiveConsultTool(
    parent: InvocationFromLiveConsultToolParent,
  ): Promise<{ ok: true; invocationId: string } | { ok: false; reason: 'none' | 'ambiguous' }>
  _loadConsultHistoryTape(
    peerId: string,
    userId: string,
    turnKey: string,
  ): Promise<ReturnType<typeof listTurnTapeRecords>>
  _resolveAdvisorConsultExecution(
    advisorModel: string,
  ): Promise<ResolveAdvisorConsultExecutionResult>
  _spawnCcbAdvisorConsult(
    input: SpawnCcbAdvisorConsultInput,
  ): Promise<SpawnCcbAdvisorConsultResult>
  _advisorConsultRouteOverride(
    route: AdvisorAdmitRouteOk,
    model: string,
  ): CodexProviderConfigOverride | null
  _spawnAdvisorConsult(input: SpawnAdvisorConsultInput): Promise<SpawnAdvisorConsultResult>
  _delegateResultToHttp(result: DelegateTaskResult, targetAgentId: string): DelegateJobHttpResult
  _forgetEvictedDelegateResumes(keys: string[]): void
  _completeDelegateResumeClaim(input: RunDelegateInput, sessionSpawned: boolean): Promise<void>
  _runDelegateTask(input: RunDelegateInput): Promise<DelegateTaskResult>
  _runDelegateTaskCore(
    input: RunDelegateInput,
    hooks?: { onSessionSpawned?: () => void },
  ): Promise<DelegateTaskResult>
  _runTaskboardDelegate(input: PatrolDelegateInput): Promise<PatrolDelegateResult>
  _tickScheduledTasks(): Promise<void>
  _triggerTask(taskId: string): Promise<void>
  injectCronOriginFromTerminal(event: JobTerminal): Promise<CronOriginFireResult>
  injectCronOriginSession(
    job: CronJob,
    delivery: CronDeliveryContext,
    override?: { text?: string; clientMessageId?: string; idempotencyKey?: string },
  ): Promise<CronOriginFireResult>
  _acquireSyntheticTurnBarrier(sessionKey: string): Promise<AcquireSyntheticTurnBarrierResult>
  _persistSendToAgentIntent(intent: SendToAgentIntent): Promise<void>
  _deliverInterruptedSendToAgentIntent(intent: SendToAgentIntent): Promise<boolean>
  _persistAndCloseDelegateJobs(): Promise<void>
  _persistInterruptedSendToAgentCallbacks(): Promise<void>
  _ensureDurableSendToAgentCallback(
    job: DelegateJobSnapshot,
    intent: SendToAgentIntent,
  ): Promise<boolean>
  handleCcbLocalAgentNotification(
    session: {
      sessionKey: string
      userId?: string
      _activeTurnCount?: number
      _activeClientTurnCount?: number
    },
    payload: CcbLocalAgentNotification,
  ): void
  handleCcbLocalAgentDelivered(sessionKey: string, taskId: string): void
  flushCcbLocalAgentPendingOnFinalize(session: { sessionKey: string; userId?: string }): void
  queueCcbLocalAgentInject(
    sessionKey: string,
    payload: CcbLocalAgentNotification,
    userId?: string,
  ): void
  injectCcbLocalAgentCallback(args: InjectCcbLocalAgentCallbackArgs): Promise<CronOriginFireResult>
  tryCcbLocalAgentCallbackDispatch(args: {
    origin: {
      sessionKey: string
      agentId: string
      channel: 'webchat'
      peerKind: 'dm'
      peerId: string
    }
    userId: string
    text: string
    clientMessageId: string
    taskId: string
    sessionKey: string
    barrierOwner?: string
    onQueued?: () => void
  }): Promise<CronOriginFireResult>
  _queueSendToAgentCallback(
    runInput: RunDelegateInput,
    args: { jobId: string; agentId: string; goal: string; output?: string; error?: string },
  ): void
  injectSendToAgentCallback(args: InjectSendToAgentCallbackArgs): Promise<CronOriginFireResult>
  trySendToAgentCallbackDispatch(args: {
    origin: {
      sessionKey: string
      agentId: string
      channel: 'webchat'
      peerKind: 'dm'
      peerId: string
    }
    userId: string
    text: string
    clientMessageId: string
    jobId: string
    barrierOwner?: string
    onQueued?: () => void
  }): Promise<CronOriginFireResult>
  _sendToAgentCallbackTurnAlreadyQueued(
    args: SendToAgentCallbackTurnAlreadyQueuedArgs,
  ): Promise<boolean>
  cronProjectPorts(): CronProjectPorts
  stampCronProject(
    parsed: { projectMode?: unknown; boardProjectId?: unknown },
    originPeerId?: string,
  ): Promise<{ projectMode: 'follow_session' | 'fixed'; boardProjectId: string | null } | { error: string }>
  refreshClaudeOAuthIfNeeded(force?: boolean): Promise<void>
  _refreshClaudeOAuthImpl(force: boolean): Promise<void>
  _consumeFrameAuthority(
    ws: WebSocket,
    frame: Record<string, unknown>,
    isFromBridge: boolean,
  ): boolean
  _rejectAuthority(ws: WebSocket, code: string, detail: string, frame?: Record<string, unknown>): void
  _recoverTurnDispatchInbox(queue: V3MasterRetryQueue): Promise<void>
  _runTurnDispatchRecoverySweep(queue: V3MasterRetryQueue): Promise<void>
  _startTurnDispatchRecoveryLoop(queue: V3MasterRetryQueue): void
  _sendTurnDispatchReceipt(
    ws: WebSocket,
    ctx: DispatchTurnContext,
    row: Awaited<ReturnType<typeof admitTurnDispatch>>['row'],
  ): void
  _consumeDispatchAuthority(
    ws: WebSocket,
    frame: Record<string, unknown>,
    isFromBridge: boolean,
  ): boolean
  handleWsConnection(ws: WebSocket, req: IncomingMessage): void
  _checkRepoBindSession(ws: WebSocket, sessionId: string): 'authorized' | 'queued'
  _handleSessionRepoBind(ws: WebSocket, frame: SessionRepoBindFrame): Promise<void>
  _buildStatusCallback(ws: WebSocket, sessionId: string): (frame: SessionRepoStatusOut) => void
  _handleSessionRepoUnbind(
    ws: WebSocket,
    frame: { sessionId: string; selectionVersion?: number },
  ): Promise<void>
  _flushPendingRepoBinds(ws: WebSocket, peerIds: Set<string>): void
  _sendStatusFrame(ws: WebSocket, frame: SessionRepoStatusOut): void
  _dispatchAdmittedClientTurn(frame: InboundFrame): Promise<void>
  handleStop(frame: HandleStopFrame): Promise<boolean>
  handlePermissionResponse(frame: HandlePermissionResponseFrame): Promise<void>
  _broadcastPermissionSettled(peerKey: string, payload: BroadcastPermissionSettledPayload): void
  _sendStampedSessionFrame(
    sessionKey: string,
    peerKey: string,
    wireFrame: Record<string, unknown>,
  ): void
  _promptQueueContext(userId: string, peerId: string, agentId: string): PromptQueueSessionContext
  _registerPromptQueueClient(
    ws: WebSocket,
    context: PromptQueueSessionContext,
    browserConnected?: boolean,
  ): void
  _sendPromptQueueGrantCancellation(
    ws: WebSocket,
    context: PromptQueueSessionContext,
    markerValue: unknown,
    reasonCode: string,
  ): boolean
  _broadcastPromptQueueSnapshot(
    context: PromptQueueSessionContext,
    snapshot: PromptQueueSnapshot,
  ): void
  _sendPromptQueueSnapshotToClient(
    _context: PromptQueueSessionContext,
    ws: WebSocket,
    snapshot: PromptQueueSnapshot,
  ): void
  _sendPromptQueueDispatch(
    context: PromptQueueSessionContext,
    frame: PromptQueueDispatchRequest,
  ): boolean
  _recordSettlement(requestId: string, entry: RecordSettlementEntry): void
  _lookupSettlement(requestId: string): LookupSettlementResult
  _finishInWindowAskUserWait(args: FinishInWindowAskUserWaitArgs): Promise<void>
  _compensateInWindowAskUserAnswer(
    pending: CompensateInWindowAskUserAnswerPending,
    requestId: string,
    answer: AskUserWaiterAnswer,
  ): Promise<void>
  _persistDetachedAskUserCard(args: PersistDetachedAskUserCardArgs): Promise<boolean>
  _patchDetachedAskUserResolved(
    pending: PatchDetachedAskUserResolvedPending,
    requestId: string,
    patch: Record<string, unknown>,
    userAnswer?: { id: string; text: string; ts?: number },
  ): Promise<void>
  _loadDetachedAskUserCard(
    sessionId: string,
    userId: string,
    requestId: string,
  ): Promise<Record<string, unknown> | null>
  _hydrateDetachedAskUserPending(
    frame: HydrateDetachedAskUserPendingFrame,
  ): Promise<ReturnType<typeof pendingFromDetachedAskUserMessage>>
  _submitDetachedAskUserAnswer(
    pending: SubmitDetachedAskUserAnswerPending,
    text: string,
    requestId: string,
    clientMessageId?: string,
  ): Promise<void>
  _forceDenyPendingPermission(
    requestId: string,
    reason: 'disconnect' | 'timeout' | 'crashed' | 'user_stop',
    denyMessage: string,
  ): boolean
  _reapCrashedSessionPendingPermissions(sessionKey: string): void
  _settlePendingPermissionsForStop(sessionKey: string, clientMessageId?: string): number
  _autoDenyPendingPermissions(peerKey: string): void
  _handlePeerBrowserPresence(
    ws: object,
    peerKey: string | null,
    browserConnected: boolean,
  ): void
  _sweepStalePendingPermissions(): void
  bootAutoResume(): Promise<void>
  autoResumeFromHello(peers: AutoResumeFromHelloPeers, ws: WebSocket): Promise<void>
  dispatchInbound(frame: InboundFrame, adapter?: ChannelAdapter): Promise<void>
  _sendAdapterOutboundMessage(out: OutboundMessage, adapter: ChannelAdapter): Promise<void>
  deliver(out: DeliverOut, adapter?: ChannelAdapter): void
}
