import { handleInternalOfficePreview, handleInternalOfficePreviewPage } from './routes/officePreviewRoute.js'
import { handleInternalSwarmCommand } from './routes/swarmCommandRoute.js'
import type { ContainerBridgeRoutes } from './contracts/containerRoutes.js'
import { paths } from '@openclaude/storage/paths'
import type { SessionRegistryPort } from './contracts/sessionRegistryPort.js'
import type { DelegateRuntimeHost } from './delegate/runtimeTypes.js'
import { baselineSkillsDirSetting } from './gatewayRuntimeSettings.js'
import type { ToolBrokerWireFrame } from '@openclaude/protocol/exec-env'
import { bindGatewayTools } from './gatewayToolHost.js'
import { personalBrowserSettings } from './settings/containerRuntime.js'
import { gatewayUploadMaintenance } from './gatewayUploadLifecycle.js'
import { type AgentsConfig, readAgentsConfig } from '@openclaude/storage'
import { stat } from 'node:fs/promises'
import { filterUserVisibleAgentsForManagement, filterUserVisibleRoutesForManagement, userVisibleDefaultAgentId } from '@openclaude/protocol'
import type { Logger } from './logger.js'
import { LiveBrowserController, handleLiveBrowserActionHttp, handleLiveBrowserLiveHttp, isPersonalStudioBrowser } from './liveBrowserController.js'
import { ContainerPreviewHandler } from './containerPreview.js'
import { buildMemoryContextView } from './contextFacade.js'
import { uploadSessionFiles } from './uploadChunkStore.js'
import { releaseStatusReader } from './releaseJobStore.js'
import { getSharedStandbyToolHostPool } from './execEnv/remoteToolHostPool.js'
import { registerGatewayPort, type GatewayDeps } from './gatewayTypes.js'
import type { ConsolidationPort, ProjectAssetIo } from './contracts/featurePorts.js'
import { parseDocument } from './documentParser.js'
import { deduplicateColdGeneratedCasFiles } from './generatedCasDedup.js'
import { observeMemoryTurnForConsolidation, runOcp07IdleConsolidationCycle } from './ocp07MemoryBridge.js'
import type { GatewayPortAuthority } from './systemHelpRelay.js'
import {
  createGatewayRemoteSwarmRuntime,
  handleGatewayRemoteSwarmHttp,
  interruptGatewayRemoteSwarmSession,
  isGatewayToolBrokerSelfhostEnabled,
  reconcileGatewayRemoteSwarmOnBoot,
  setDefaultRemoteSwarmRuntimeFactory,
  type GatewayToolBrokerRuntime,
  type RemoteSwarmRuntime,
  type ToolBrokerApprovalBridge,
} from './remoteSwarmLocal.js'
import type { createServer, IncomingMessage, ServerResponse } from 'node:http'
import type { PromptQueueCoordinator, PromptQueueTurnLifecycle } from './promptQueueCoordinator.js'
import type { PromptQueueExecutionFence } from './sessionManager.js'
import type { AskUserWaiter } from './askUserWaiter.js'
import type { AdvisorConsultStore } from './advisorConsultStore.js'
import type { AdvisorConfigStore } from './advisorConfigStore.js'
import type { WebSocket } from 'ws'
import type { PatrolEngine } from './taskboard/patrol.js'
import type { DelegateTimeoutConfig } from './delegateTimeout.js'
import type { DelegateJobStore } from './delegateJobs.js'
import type { DelegateResumeRegistry } from './delegateResume.js'
import type { DelegateInflightSurfaceStore } from './delegateInflightSurface.js'
import type { DefaultEngineNotifier } from './engineNotifier.js'
import type { acquireDelegateGrokRoute } from './delegateGrokRoute.js'
import type { acquireDelegateAntigravityRoute } from './delegateAntigravityRoute.js'
import type { DelegateEngineBillingClient } from './delegateEngineBilling.js'
import type { DelegateOwnerTurnLocator } from './delegateLateCompletion.js'
import { DEFAULT_RING_CONFIG, OutboundRingBuffer, type RingConfig } from './contracts/outboundReplay.js'
import type { SessionRepoBindFrame } from './sessionRepoWorkspace.js'
import type { ToolFailureReporter } from './v3ToolFailureReporter.js'
import type { SkillShadowReporter } from './skillShadowReporter.js'
import type { ConnectionAuthorityContext } from './modelAuthority.js'
import type { RuntimeRecycleDrainCoordinator } from './runtimeRecycleDrain.js'
import type { AdmittedClientTurnMeta } from './turnDispatch.js'
import type { PerTurnDelegationGuard } from './delegatePolicy.js'

/** Per-instance lifecycle state shared by the gateway and its handler adapters.
 * Keep registries and listener ownership on the gateway instance (not module singletons).
 */
export abstract class GatewayRuntimeState {
  abstract readonly deps: Pick<GatewayDeps, 'config' | 'agentsConfig' | 'toolBrokerSelfhostEnabled'>
  abstract readonly sessions: SessionRegistryPort
  abstract readonly log: Logger
  abstract extractToken(req: IncomingMessage): string
  abstract readBody(req: IncomingMessage, maxBytes?: number): Promise<string>
  protected abstract _toolBrokerApprovalBridge(): ToolBrokerApprovalBridge
  abstract sendJson(res: ServerResponse, code: number, body: unknown): void
  abstract sendError(res: ServerResponse, code: number, message: string): void

  /** @internal */ readonly containerBridgeRoutes: ContainerBridgeRoutes = Object.freeze({
    handleInternalOfficePreview,
    handleInternalOfficePreviewPage,
    handleInternalSwarmCommand,
  })
  protected _containerPreview!: ContainerPreviewHandler
  protected readonly liveBrowser = new LiveBrowserController()

  protected initContainerPreview(logger: () => Pick<Logger, 'info' | 'warn' | 'error'>): void {
    this._containerPreview = new ContainerPreviewHandler({
      log: {
        info: (m, f) => logger().info(m, f),
        warn: (m, f) => logger().warn(m, f),
        error: (m, f, err) => logger().error(m, f, err),
      },
    })
  }

  /** @internal */ handleLiveBrowserLive(req: IncomingMessage, res: ServerResponse, agentId: string, url: URL): Promise<void> {
    return handleLiveBrowserLiveHttp(this.liveBrowserHttpHost(), req, res, agentId, url)
  }
  /** @internal */ handleLiveBrowserAction(req: IncomingMessage, res: ServerResponse, agentId: string): Promise<void> {
    return handleLiveBrowserActionHttp(this.liveBrowserHttpHost(), req, res, agentId)
  }
  private liveBrowserHttpHost() {
    return {
      controller: this.liveBrowser,
      hasAgent: async (id: string) =>
        isPersonalStudioBrowser(id, personalBrowserSettings()) ||
        (await this._getAgentsConfig()).agents.some((a) => a.id === id),
      sendJson: (r: ServerResponse, c: number, b: unknown) => this.sendJson(r, c, b),
      sendError: (r: ServerResponse, c: number, m: string) => this.sendError(r, c, m),
    }
  }

  /** Stateless, per-process implementations; HTTP handlers see only their ports. */
  get uploadMaintenance() { return gatewayUploadMaintenance }
  get uploadFiles() { return uploadSessionFiles }
  get releaseStatus() { return releaseStatusReader }
  get readMemoryContext() { return buildMemoryContextView }

  /** Bind stateless adapters once at process bootstrap. Both sides of memory
   * consolidation must share the same bounded queue even across gateway instances. */
  static installFeaturePorts(): void {
    registerGatewayPort('standbyToolHostPool', getSharedStandbyToolHostPool)
    registerGatewayPort<ConsolidationPort>('memoryConsolidation', Object.freeze({
      observeMemoryTurnForConsolidation, runOcp07IdleConsolidationCycle,
    }))
    registerGatewayPort<ProjectAssetIo>('projectAssetIo', Object.freeze({
      parseDocument, deduplicateColdGeneratedCasFiles,
    }))
  }

  private _agentsConfigCache: AgentsConfig | null = null
  private _agentsConfigMtime = 0
  protected async _getAgentsConfig(): Promise<AgentsConfig> {
    try {
      const st = await stat(paths.agentsYaml)
      if (this._agentsConfigCache && st.mtimeMs === this._agentsConfigMtime) {
        return this._agentsConfigCache
      }
      this._agentsConfigCache = await readAgentsConfig()
      this._agentsConfigMtime = st.mtimeMs
      return this._agentsConfigCache
    } catch {
      this._agentsConfigCache = await readAgentsConfig()
      this._agentsConfigMtime = 0
      return this._agentsConfigCache
    }
  }

  private _agentsConfigUserViewSource: AgentsConfig | null = null
  private _agentsConfigUserViewCache: AgentsConfig | null = null
  /** @internal */ async _getAgentsConfigUserView(): Promise<AgentsConfig> {
    const cfg = await this._getAgentsConfig()
    if (this._agentsConfigUserViewCache && this._agentsConfigUserViewSource === cfg) {
      return this._agentsConfigUserViewCache
    }
    const view: AgentsConfig = {
      ...cfg,
      agents: filterUserVisibleAgentsForManagement(cfg.agents),
      routes: filterUserVisibleRoutesForManagement(cfg.routes),
      default: userVisibleDefaultAgentId(cfg.default),
    }
    this._agentsConfigUserViewSource = cfg
    this._agentsConfigUserViewCache = view
    return view
  }

  protected constructor(ringCfg: Partial<RingConfig>) {
    this._outboundRing = new OutboundRingBuffer({
      maxEntries: ringCfg.maxEntries ?? DEFAULT_RING_CONFIG.maxEntries,
      maxAgeMs: ringCfg.maxAgeMs ?? DEFAULT_RING_CONFIG.maxAgeMs,
      maxBytes: ringCfg.maxBytes ?? DEFAULT_RING_CONFIG.maxBytes,
    })
  }

  protected _wsKeepaliveTimer: ReturnType<typeof setInterval> | null = null
  protected _taskSchedulerTimer: ReturnType<typeof setInterval> | null = null
  protected _taskboardTickTimer: ReturnType<typeof setInterval> | null = null
  protected _taskboardPatrol: PatrolEngine | null = null
  protected _oauthRefreshTimer: ReturnType<typeof setInterval> | null = null
  protected _pendingPermissionSweepTimer: ReturnType<typeof setInterval> | null = null
  protected _stopEviction: (() => void) | null = null
  protected _stopV3RetryDrainer: (() => void) | null = null
  protected _kickV3RetryDrainer: (() => void) | null = null
  protected _turnDispatchQueue: import('./v3MasterRetryQueue.js').V3MasterRetryQueue | null = null
  /** @internal */ _durableTurnDispatchReady = false
  protected _turnDispatchRecoveryTimer: NodeJS.Timeout | null = null
  protected _turnDispatchRecoveryInFlight = false
  protected _toolFailureReporter: ToolFailureReporter | null = null
  protected _skillShadowReporter: SkillShadowReporter | null = null
  protected _shuttingDown = false
  protected _shutdownPromise: Promise<void> | null = null
  /** @internal */ _runtimeRecycleDrainUntil = 0
  /** @internal */ _runtimeRecycleIngressActive = 0
  /** @internal */ _runtimeRecycleDrainCoordinator: RuntimeRecycleDrainCoordinator | null = null
  protected _skillRegressionTimer: ReturnType<typeof setInterval> | null = null

  // Connection, replay and permission registries.
  protected _staticFileCache = new Map<
    string,
    { content: Buffer; mime: string; etag: string; mtimeMs: number; ino?: number; size?: number }
  >()
  protected clientsByPeer = new Map<string, Set<WebSocket>>()
  protected _bridgeConnections = new WeakSet<WebSocket>()
  protected _promptQueueCoordinator: PromptQueueCoordinator | null = null
  protected _remoteSwarmRuntime: RemoteSwarmRuntime | null = null
  protected _promptQueueLifecycleByFrame = new WeakMap<object, PromptQueueTurnLifecycle>()
  protected _promptQueueExecutionFenceByFrame = new WeakMap<object, PromptQueueExecutionFence>()
  protected _promptQueueClientSessions = new WeakMap<WebSocket, Set<string>>()
  /** @internal */ _pendingPermissions = new Map<
    string,
    {
      sessionKey: string
      toolName: string
      input: Record<string, unknown>
      toolUseId?: string
      clientMessageId?: string
      peerKey: string
      userId: string
      channel: string
      peer: { id: string; kind: 'dm' | 'group' }
      expiresAt: number
      detachedAskUser?: boolean
      blockingUserInput?: boolean
    }
  >()
  protected _askUserWaiters = new Map<string, AskUserWaiter>()
  protected _recentSettlements = new Map<
    string,
    {
      behavior: 'allow' | 'deny'
      channel: string
      peer: { id: string; kind: 'dm' | 'group' }
      sessionKey: string
      userId: string
      answers?: Record<string, string>
      ts: number
    }
  >()
  protected lastActiveChannel = new Map<
    string,
    { channel: string; peerId: string; sessionKey: string; at: number; userId: string }
  >()
  protected _outboundRing: OutboundRingBuffer
  protected readonly _activeTurnReplaysServed = new WeakMap<object, Set<string>>()
  protected _authorityConns = new WeakMap<WebSocket, ConnectionAuthorityContext>()
  protected _recentHelloPeers = new WeakMap<WebSocket, Map<string, number>>()
  protected _pendingRepoBinds = new Map<
    string,
    { ws: WebSocket; frame: SessionRepoBindFrame; timer: ReturnType<typeof setTimeout> }
  >()
  protected wsClients = new Set<WebSocket>()
  protected trustedGoalFrames = new WeakSet<object>()
  protected _sessionOpenPreheatAt = new Map<string, number>()

  // Delegation and advisor lifecycles.
  protected _activeDelegations = 0
  protected _activeDelegationsByParent = new Map<string, Set<string>>()
  protected _runningDelegationsByParent: Map<string, number> | undefined
  protected _turnDelegatedNonHiddenByParent: Set<string> | undefined
  protected _delegateModelByRunId: Map<string, string> | undefined
  protected _delegateOwnerByRunId: Map<string, DelegateOwnerTurnLocator> | undefined
  protected _memberDelegateGuard: PerTurnDelegationGuard | undefined
  protected _delegateQueueWaiters: Map<string, () => void> | undefined
  protected _advisorConsultAborts: Map<string, AbortController> | undefined
  protected _delegateQueuePollMs: number | undefined
  protected _delegateMonotonicMs: (() => number) | undefined
  /** @internal */ _delegateJobs: DelegateJobStore | undefined
  protected _advisorConsults: AdvisorConsultStore | undefined
  protected _consultBillingHookBound: boolean | undefined
  protected _consultBillingProjecting: boolean | undefined
  protected _consultBillingRetryTimer: ReturnType<typeof setTimeout> | undefined
  protected _consultBillingRetryMs: number | undefined
  protected _advisorConsultWaitMs: number | undefined
  protected _advisorConfig: AdvisorConfigStore | undefined
  protected _delegateEngineBilling: DelegateEngineBillingClient | undefined
  protected _acquireDelegateGrokRoute: typeof acquireDelegateGrokRoute | undefined
  protected _acquireDelegateAntigravityRoute: typeof acquireDelegateAntigravityRoute | undefined
  protected _delegateTimeoutConfig: DelegateTimeoutConfig | undefined
  protected _delegateReconcileReady = false
  protected _delegateDurablePath: string | undefined
  protected _delegateReconcileTimer: ReturnType<typeof setTimeout> | undefined
  protected _delegateReapTimer: ReturnType<typeof setInterval> | undefined
  protected _notifyRetryTimer: ReturnType<typeof setTimeout> | undefined
  protected _engineNotifier: DefaultEngineNotifier | undefined
  protected _delegateInflightSurface: DelegateInflightSurfaceStore | undefined
  protected readonly _activeSendToAgentCallbacks = new Map<string, { originSessionKey: string; userId?: string; agentId: string; goal: string }>()
  protected _syntheticTurnBarriers: Map<string, { owner: string; done: Promise<void>; release: () => void }> | undefined
  protected _admittedClientTurns: Map<string, number> | undefined
  protected _admittedClientTurnMeta: Map<string, AdmittedClientTurnMeta> | undefined
  protected _delegateResume: DelegateResumeRegistry | undefined
  protected _markingDelegateAncestorActivity = false

  protected localTools!: ReturnType<typeof bindGatewayTools>

  protected attachLocalTools(owner: DelegateRuntimeHost): void {
    this.localTools = bindGatewayTools(owner, () => this.sessions, () => this.log)
  }
  /** @internal */ _hasSystemHelpRelay(): boolean { return this.localTools.hasSystemHelpRelay() }

  protected enableSwarmRuntime(): void {
    setDefaultRemoteSwarmRuntimeFactory(() => this._ensureRemoteSwarmRuntime())
  }
  protected prepareLocalTools(): Promise<void> {
    if (this._isToolBrokerEnabled()) this._ensureToolBrokerRuntime()
    return reconcileGatewayRemoteSwarmOnBoot({ agentsConfig: this.deps.agentsConfig, log: this.log })
  }
  protected onLocalToolsListening(): void {
    this._resolveToolBrokerGatewayPortAuthority()
    this.localTools.prewarmStandbyIfContainer(paths.home)
  }
  protected disposeLocalTools(): Promise<void> {
    this._toolBrokerRuntime?.dispose()
    return this.localTools.disposeStandby()
  }
  protected serveRemoteSwarm(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    return handleGatewayRemoteSwarmHttp({
      req, res, url,
      extractToken: (r) => this.extractToken(r),
      accessToken: this.deps.config.gateway.accessToken,
      readBody: (r, m) => this.readBody(r, m),
      sendJson: (r, c, b) => this.sendJson(r, c, b),
      runtime: this._ensureRemoteSwarmRuntime(),
      sessions: this.sessions,
    })
  }

  protected _ensureRemoteSwarmRuntime(): RemoteSwarmRuntime {
    return (this._remoteSwarmRuntime ??= createGatewayRemoteSwarmRuntime({
      sessions: this.sessions,
      getAgentsConfig: () => this._getAgentsConfig(),
      defaultModel: this.deps.config.defaults.model,
      log: this.log,
    }))
  }

  protected _isToolBrokerEnabled(): boolean {
    return isGatewayToolBrokerSelfhostEnabled(this.deps.toolBrokerSelfhostEnabled)
  }
  protected _ensureToolBrokerRuntime(): GatewayToolBrokerRuntime {
    const baselineSkillsDir = baselineSkillsDirSetting()
    return (this._toolBrokerRuntime ??= this.localTools.createBroker({
      homeDir: paths.home,
      defaultMainModel: this.deps.config.defaults.model,
      approvalBridge: this._toolBrokerApprovalBridge(),
      resolveGatewayPort: () => this._resolveToolBrokerGatewayPort(),
      resolveGatewayPortAuthority: () => this._resolveToolBrokerGatewayPortAuthority(),
      ...(baselineSkillsDir ? { baselineSkillsDir } : {}),
      log: this.log,
    }))
  }
  protected _ensureToolBrokerRuntimeOrNull(): GatewayToolBrokerRuntime | null {
    return this._isToolBrokerEnabled() ? this._ensureToolBrokerRuntime() : null
  }
  protected _handleToolBrokerBridgeFrame(ws: WebSocket, frame: ToolBrokerWireFrame): void {
    this._ensureToolBrokerRuntimeOrNull()?.handleBridgeWireFrame(ws, frame, (raw) => {
      if (ws.readyState === ws.OPEN) ws.send(raw)
    })
  }
  protected _detachToolBrokerBridgeSocket(ws: WebSocket): void {
    this._toolBrokerRuntime?.detachBridgeSocket(ws)
  }
  protected _cancelToolBrokerSession(sessionKey: string, reason = 'user_stop'): void {
    if (reason === 'user_stop') {
      this._toolBrokerRuntime?.cancelActiveTurnCalls(sessionKey, reason)
      return
    }
    this._toolBrokerRuntime?.cancelSessionCalls(sessionKey, reason)
  }
  protected _interruptRemoteSwarmForSession(sessionKey: string, reason = 'user_stop'): Promise<boolean> {
    return interruptGatewayRemoteSwarmSession(this._remoteSwarmRuntime, sessionKey, reason)
  }

  // HTTP bind generations fence tool credentials across server rebinds.
  protected httpServer!: ReturnType<typeof createServer>
  protected _toolBrokerRuntime: GatewayToolBrokerRuntime | null = null
  protected _gatewayPortGeneration = 0
  protected _lastObservedGatewayPort: number | undefined = undefined
  protected _hasObservedGatewayPortBind = false
  protected _observedHttpServers = new WeakSet<object>()

  protected _readLiveHttpListeningPort(): number | undefined {
    const server = this.httpServer
    if (!server) return undefined
    if ('listening' in server && server.listening === false) return undefined
    let addr: ReturnType<typeof server.address>
    try {
      addr = server.address()
    } catch {
      // best-effort: no listening port is available during server teardown
      return undefined
    }
    if (
      addr &&
      typeof addr === 'object' &&
      typeof addr.port === 'number' &&
      Number.isInteger(addr.port) &&
      addr.port >= 1 &&
      addr.port <= 65535
    ) {
      return addr.port
    }
    return undefined
  }
  protected _attachHttpServerPortListeners(): void {
    const server = this.httpServer
    if (!server || this._observedHttpServers.has(server)) return
    this._observedHttpServers.add(server)
    if (typeof server.on === 'function') {
      server.on('listening', () => {
        this._resolveToolBrokerGatewayPortAuthority()
      })
      server.on('close', () => {
        this._resolveToolBrokerGatewayPortAuthority()
      })
    }
  }
  protected _resolveToolBrokerGatewayPortAuthority(): GatewayPortAuthority {
    this._attachHttpServerPortListeners()
    const livePort = this._readLiveHttpListeningPort()
    if (livePort !== this._lastObservedGatewayPort) {
      const wasBoundBefore = this._hasObservedGatewayPortBind
      this._lastObservedGatewayPort = livePort
      this._gatewayPortGeneration += 1
      if (livePort !== undefined) this._hasObservedGatewayPortBind = true
      if (wasBoundBefore) {
        this._toolBrokerRuntime?.handleGatewayPortRebound?.(livePort, this._gatewayPortGeneration)
      }
    }
    return livePort !== undefined
      ? { ready: true, port: livePort, generation: this._gatewayPortGeneration }
      : { ready: false, port: undefined, generation: this._gatewayPortGeneration }
  }
  protected _resolveToolBrokerGatewayPort(): number | undefined {
    const authority = this._resolveToolBrokerGatewayPortAuthority()
    return authority.ready ? authority.port : undefined
  }
}
