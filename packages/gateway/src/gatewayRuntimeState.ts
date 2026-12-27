import { getSharedStandbyToolHostPool } from './execEnv/remoteToolHostPool.js'
import { registerGatewayPort } from './gatewayTypes.js'
import type { ConsolidationPort, ProjectAssetIo } from './contracts/featurePorts.js'
import { parseDocument } from './documentParser.js'
import { deduplicateColdGeneratedCasFiles } from './generatedCasDedup.js'
import { observeMemoryTurnForConsolidation, runOcp07IdleConsolidationCycle } from './ocp07MemoryBridge.js'
import type { GatewayPortAuthority } from './systemHelpRelay.js'
import type { GatewayToolBrokerRuntime, RemoteSwarmRuntime } from './remoteSwarmLocal.js'
import type { createServer } from 'node:http'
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
import { DEFAULT_RING_CONFIG, OutboundRingBuffer, type RingConfig } from './outboundRing.js'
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
