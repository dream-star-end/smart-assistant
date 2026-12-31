/**
 * Container half of one `remote-driver-v4` lane (Facade):
 * delegates binding/lease lifecycle to `remoteLeaseManager`, AF_UNIX control transport to
 * `remotePoolTransport`, ToolHost/context lifecycle to `remoteToolHostLifecycle`, and
 * single-turn execution to `remoteTurnExecutor`.
 */
import { desktopComputerTurnSettings, desktopNativeProbeSettings, remoteRelayHttpSettings } from '../gatewayRuntimeSettings.js'
import { isValidConsultReceipt, refreshScopedMcpCaller } from '../callerIdentity.js'
import { randomUUID } from 'node:crypto'
import {
  parseRemoteDriverExecutionBackend, remoteCanonicalSha256,
  type ModelAuthorityPayload, type PromptPrivacyPolicy,
  type RemoteDriverExecutionBackend, type RemoteDriverTurnContentBlock, type RemoteExecutionBackend,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { isRegisteredAssistantOrchestrator } from '../engine/assistantOrchestratorHook.js'
import { createLogger } from '../logger.js'
import { promptPrivacyFingerprint } from '../contracts/enginePromptPrivacy.js'
import type { IntelligentUiApplied } from '../promptSlots.js'
import { lookupRemoteSwarmMcpContext } from './swarmMcpContext.js'
import type { RemoteLaneToolBroker, SelfhostRemoteLaneBrokerBinding } from './containerLaneBroker.js'
import { RemoteObservationGate, type RemoteObservationFenceDetail } from './observationGate.js'
import {
  assertGenerationAdvanceDetachScope, assertSameBackendReplacementDetachScope,
  type RemoteAdmittedIdentity,
} from './remoteLeaseManager.js'
import {
  buildLanePlatformContext, cancelLaneInflightTools, desktopComputerPortForTurn, extractCatalogSchemas,
  handleLaneHostPermission, initializeLaneToolHostAndCatalog, isDesktopExecEnvEnabled,
  propagateLaneToolCancel, resolveDesktopExecutionRoot, type ActiveLaneTurn,
  type LaneToolHost, type PlatformToolContext, type RemoteContainerLaneOptions,
  type RemoteContainerTurnOutcome, type RemoteTurnHandlers,
} from './remoteToolHostLifecycle.js'
import {
  computeLaneToolCatalogFingerprint, executePreparedRemoteTurn, laneToolsetsKey, preheatLaneToolCatalog,
  resolveCachedWireToolsAndInstructions, validateLaneTurnSubmission,
  type LaneWirePromptCache, type ValidatedLaneTurnSubmission,
} from './remoteTurnExecutor.js'
import type { Cc5ToolCatalog } from './toolCatalog.js'
import { RemoteLaneConnection } from './remoteLaneConnection.js'
import { proveLocalToolStop, type RemotePoolRelayClient } from './remotePoolTransport.js'
import { remotePoolNeed, type RemotePoolBinding } from './types.js'

export { toHostSessionUuid } from './toolCatalog.js'
export { readRemotePoolBinding, refreshRemotePoolBinding, remotePoolLanePaths, remotePoolMount, type RemoteAdmittedIdentity } from './remoteLeaseManager.js'
export { RemotePoolRelayClient, RemoteStreamUnsupportedError, openRemotePoolStream, remotePoolControlRequest, remotePoolStreamRequest, type RemotePoolHttpTarget, type RemotePoolStreamEvent, type RemotePoolStreamOpener, type RemotePoolStreamOptions } from './remotePoolTransport.js'
export { computeLaneToolCatalogFingerprint, preheatLaneToolCatalog, resolveCachedWireToolsAndInstructions, type LaneToolCatalogFingerprintInput, type LaneWirePromptCache } from './remoteTurnExecutor.js'
export type { LaneToolHost, RemoteContainerLaneOptions, RemoteContainerTurnOutcome, RemoteTurnHandlers } from './remoteToolHostLifecycle.js'

const log = createLogger({ module: 'remoteContainerLane' })
const DEFAULT_EXECUTION_ROOT = '/home/agent/.openclaude/.cc5-native-tools'

export class RemoteContainerLane {
  private readonly connection: RemoteLaneConnection
  readonly backend: RemoteDriverExecutionBackend
  private readonly opts: EngineCreateOpts
  private readonly laneOptions: RemoteContainerLaneOptions
  private readonly executionRoot: string
  private readonly allowedAliases = new Set<string>()
  private readonly toolInputSchemas = new Map<string, Record<string, unknown>>()
  private readonly observation: RemoteObservationGate
  private readonly seenAuthorityTurnIds = new Set<string>()
  private readonly activeBrokerCallIds = new Set<string>()
  private defaultBroker?: RemoteLaneToolBroker
  private selfhostBrokerBinding?: SelfhostRemoteLaneBrokerBinding

  private host?: LaneToolHost
  private cleanupContext?: () => void
  private refreshMcpCaller?: PlatformToolContext['refreshMcpCaller']
  private refreshBrokerHook?: (opts?: { readonly force?: boolean; readonly readOnly?: boolean }) => Promise<void>
  private revokeBrokerHook?: () => void
  private toolsInitFromPreheat = false
  // Comparison only, never a grant or evidence that the remote app is live.
  private preheatRevision = 0
  private preparedPrompt?: { privacy: string; ui?: IntelligentUiApplied }
  private resolvedPlatformPrompt = ''
  private resolvedPromptCwd?: string
  private catalog?: Cc5ToolCatalog
  private clientNameByRemoteName: Readonly<Record<string, string>> = {}
  private toolsInit?: Promise<Cc5ToolCatalog>
  private toolsReset?: Promise<void>
  private appliedToolCatalogFingerprint?: string
  private readonly wirePromptCache: LaneWirePromptCache = {}
  private lastAdmittedWarmSessionReused = false
  private admittedCatalogHash?: string

  private stagedPromptPrivacy?: PromptPrivacyPolicy
  private appliedPromptPolicyFingerprint?: string
  private appliedPromptIntelligentUi?: IntelligentUiApplied
  private lastBuiltFingerprint?: string
  private lastBuiltIntelligentUi?: IntelligentUiApplied
  private promptInitialized = false
  private promptRefreshRequired = false
  private remoteAdmissionAttempted = false
  private remoteAppStoppedProven = true
  private laneStopCompleted = false
  private configEpoch = 0

  private admitted?: RemoteAdmittedIdentity
  private activeTurn?: ActiveLaneTurn
  private readonly pendingTurns = new Set<ActiveLaneTurn>()
  private turnMutex: Promise<void> = Promise.resolve()
  private failure?: Error
  // A failed proof may be retried, but an already retired generation must
  // never answer a concurrent preheat or start another turn.
  private retiring = false
  private stopRun?: Promise<void>
  private boundNativeSessionId?: string

  constructor(opts: EngineCreateOpts, laneOptions: RemoteContainerLaneOptions = {}) {
    const scope = parseRemoteDriverExecutionBackend(opts.executionBackend)
    remotePoolNeed(scope.sessionKey === opts.sessionKey, 'REMOTE_BINDING_SCOPE_MISMATCH')
    this.opts = { ...opts, agentToolsets: opts.agentToolsets?.slice() }
    this.laneOptions = laneOptions
    this.backend = scope
    const desktop = desktopNativeProbeSettings()
    this.executionRoot =
      laneOptions.executionRoot ??
      (isDesktopExecEnvEnabled(desktop) ? resolveDesktopExecutionRoot(desktop) : DEFAULT_EXECUTION_ROOT)
    this.connection = new RemoteLaneConnection(opts, scope, laneOptions, remoteRelayHttpSettings())
    if (laneOptions.observationOptions?.toolInputSchemas) {
      for (const [alias, schema] of laneOptions.observationOptions.toolInputSchemas) {
        this.toolInputSchemas.set(alias, schema)
      }
    }
    this.observation = new RemoteObservationGate(
      { operationId: scope.operationId, generation: scope.generation, profileId: scope.profileId, authEpoch: scope.authEpoch },
      this.allowedAliases,
      (reason, detail) => this.fence(reason, detail),
      { ...laneOptions.observationOptions, toolInputSchemas: this.toolInputSchemas },
    )
  }

  get isBindingLoaded(): boolean { return this.connection.isBindingLoaded }
  get binding(): Readonly<RemotePoolBinding> { return this.connection.binding }
  private get client(): RemotePoolRelayClient { return this.connection.client }
  ensureBindingLoaded(): Promise<Readonly<RemotePoolBinding>> { return this.connection.ensureBindingLoaded() }

  get stopped(): boolean {
    return this.retiring
  }
  get fenceError(): Error | undefined {
    return this.failure
  }
  get nativeSessionId(): string | undefined {
    return this.boundNativeSessionId
  }
  get promptPolicyFingerprint(): string | undefined {
    return this.appliedPromptPolicyFingerprint ?? (this.toolCatalogWarm ? this.preparedPrompt?.privacy : undefined)
  }
  get promptIntelligentUi(): IntelligentUiApplied | undefined {
    return this.appliedPromptIntelligentUi ?? (this.toolCatalogWarm ? this.preparedPrompt?.ui : undefined)
  }
  get toolCatalogWarm(): boolean {
    return this.catalog !== undefined && this.host !== undefined && !this.host.closed && !this.toolsReset &&
      this.appliedToolCatalogFingerprint !== undefined && !this.failure && !this.retiring
  }
  private needsToolReset(fingerprint: string): boolean {
    return this.toolsReset !== undefined || this.host?.closed === true ||
      (this.host !== undefined && !this.toolsInit) ||
      (this.catalog !== undefined && this.appliedToolCatalogFingerprint !== fingerprint)
  }
  get lastTurnReusedWarmSession(): boolean {
    return this.lastAdmittedWarmSessionReused
  }
  get hasWarmRemoteSession(): boolean {
    return (
      this.remoteAdmissionAttempted &&
      !this.remoteAppStoppedProven &&
      !this.laneStopCompleted &&
      !this.retiring &&
      this.failure === undefined &&
      !this.promptRefreshRequired &&
      this.boundNativeSessionId !== undefined
    )
  }

  /**
   * Non-destructive container-side preheat: warms ToolHost + compiled `Cc5ToolCatalog`
   * without tearing down the lane or touching any active turn.
   */
  async preheatTools(opts?: { readonly supportsVision?: boolean }): Promise<boolean> {
    const epoch = this.configEpoch
    const policy = this.stagedPromptPrivacy
    const revision = this.preheatRevision
    const isCurrent = () => epoch === this.configEpoch && revision === this.preheatRevision &&
      policy === this.stagedPromptPrivacy
    if (!this.isBindingLoaded) await this.ensureBindingLoaded()
    if (!isCurrent()) return false
    const desiredFp = this.computeCurrentToolCatalogFingerprint(opts?.supportsVision)
    const warmed = await preheatLaneToolCatalog({
      isStopped: () => this.retiring,
      isFenced: () => this.failure !== undefined,
      hasActiveTurn: () => this.activeTurn !== undefined,
      isCatalogWarm: () => this.toolCatalogWarm && this.appliedToolCatalogFingerprint === desiredFp,
      ensureTools: async () => {
        if (this.needsToolReset(desiredFp)) {
          if (this.remoteAdmissionAttempted && !this.remoteAppStoppedProven) this.promptRefreshRequired = true
          await this.resetToolsInternal()
        }
        if (!isCurrent() || this.activeTurn || this.pendingTurns.size) return undefined
        // Only the owner of a complete, current build can offer its catalog
        // to the next turn. Never promote a timed-out or joined preheat.
        if (!this.toolsInit) this.toolsInitFromPreheat = true
        let built: PlatformToolContext | undefined
        const compiled = await this.ensureTools(opts?.supportsVision, policy, context => { built = context })
        // Preheat runs outside any turn (no active systemHelpAttempt); release the
        // idle hook token immediately so Turn 1 always mints a fresh turn-bound token.
        if (!this.activeTurn) this.revokeBrokerHook?.()
        if (
          built?.promptPolicyFingerprint && policy && isCurrent() && !this.remoteAdmissionAttempted &&
          !this.activeTurn && !this.pendingTurns.size && this.toolCatalogWarm && this.catalog === compiled &&
          this.appliedToolCatalogFingerprint === desiredFp &&
          built.promptPolicyFingerprint === promptPrivacyFingerprint(policy, this.opts.sessionId)
        ) {
          this.preparedPrompt = { privacy: built.promptPolicyFingerprint, ui: built.promptIntelligentUi }
          // Rebuild this turn's prompt even on a match. Only the ToolHost
          // survives; caller identity and broker hooks rotate at submission.
          this.promptRefreshRequired = true
        }
        return compiled
      },
    })
    return warmed && isCurrent() && this.toolCatalogWarm && this.appliedToolCatalogFingerprint === desiredFp
  }

  get toolsets(): string[] | undefined {
    return this.opts.agentToolsets?.slice()
  }

  setToolsets(toolsets: string[] | undefined): void {
    if (laneToolsetsKey(this.opts.agentToolsets) !== laneToolsetsKey(toolsets)) {
      this.opts.agentToolsets = toolsets ? [...toolsets] : undefined
      this.preparedPrompt = undefined
      this.preheatRevision += 1
      if (this.promptInitialized) this.promptRefreshRequired = true
    }
  }

  resolveClientToolName(remoteAlias: string): string {
    return this.clientNameByRemoteName[`mcp__ocbridge__${remoteAlias}`] ?? remoteAlias
  }

  setPromptPrivacy(policy: PromptPrivacyPolicy): void {
    const cloned = structuredClone(policy)
    const nextFp = promptPrivacyFingerprint(cloned, this.opts.sessionId)
    if (this.promptInitialized && nextFp !== this.appliedPromptPolicyFingerprint) {
      this.promptRefreshRequired = true
    }
    if (this.preparedPrompt?.privacy !== nextFp) this.preparedPrompt = undefined
    this.stagedPromptPrivacy = cloned
  }

  clearPromptPrivacy(): void {
    this.stagedPromptPrivacy = undefined
    this.configEpoch += 1
  }

  isPromptPrivacyStopped(): boolean {
    if (this.failure && !this.laneStopCompleted) return false
    if (this.activeTurn !== undefined) return false
    return this.laneStopCompleted || this.remoteAppStoppedProven
  }

  async recycleForConfigChange(): Promise<void> {
    this.configEpoch += 1
    await this.recycleInternal(false)
    await this.resetToolsInternal()
  }

  private resetAppliedPromptState(): void {
    this.remoteAppStoppedProven = true
    this.preparedPrompt = undefined
    this.appliedPromptPolicyFingerprint = undefined
    this.appliedPromptIntelligentUi = undefined
  }

  private async recycleInternal(allowPreAdmitTurn = false): Promise<void> {
    this.promptRefreshRequired = true
    if (this.laneStopCompleted) {
      this.resetAppliedPromptState()
      return
    }
    remotePoolNeed(!this.failure && !this.retiring, this.failure?.message ?? 'REMOTE_LANE_CLOSED')
    remotePoolNeed(
      !this.activeTurn || (allowPreAdmitTurn && !this.activeTurn.dispatched),
      'REMOTE_CONFIG_RESTART_DURING_ACTIVE_TURN',
    )
    if (!this.remoteAdmissionAttempted) {
      this.resetAppliedPromptState()
      return
    }
    this.remoteAppStoppedProven = false
    this.appliedPromptPolicyFingerprint = undefined
    this.appliedPromptIntelligentUi = undefined
    const reply = await this.client.recycle()
    remotePoolNeed(reply.appStopped === true, 'REMOTE_APP_STOP_UNPROVEN')
    this.remoteAppStoppedProven = true
    this.admittedCatalogHash = undefined
  }

  setEffortLevel(level: string | undefined): void {
    if (this.opts.effortLevel !== level) {
      this.opts.effortLevel = level
      this.preparedPrompt = undefined
      this.preheatRevision += 1
      if (this.promptInitialized) this.promptRefreshRequired = true
    }
  }

  updateConfig(config: OpenClaudeConfig): void {
    if (this.opts.config !== config) {
      this.opts.config = config
      this.preparedPrompt = undefined
      this.preheatRevision += 1
      if (this.promptInitialized) this.promptRefreshRequired = true
    }
  }

  private fence(reason: string | Error, detail?: RemoteObservationFenceDetail): void {
    if (this.failure) return
    const err = reason instanceof Error ? reason : new Error(reason)
    const effectiveDetail =
      detail ?? (this.observation.fenceCode === err.message ? this.observation.fenceDetail : undefined)
    log.warn('remote-driver-v4 container lane fenced', {
      sessionKey: this.opts.sessionKey,
      driverId: this.connection.driverId,
      reason: err.message,
      ...(effectiveDetail?.itemType ? { disallowedItemType: effectiveDetail.itemType } : {}),
      ...(effectiveDetail?.itemReason ? { disallowedItemReason: effectiveDetail.itemReason } : {}),
    })
    this.failure = err
    this.activeTurn?.abort.abort(this.failure)
    void this.stopLane().catch((stopErr) => {
      log.warn('remote_fenced_lane_stop_failed', { errorType: stopErr instanceof Error ? stopErr.name : typeof stopErr })
    })
  }

  private applyBuiltPlatformPrompt(
    context: PlatformToolContext,
    frozenPolicy: PromptPrivacyPolicy | undefined,
  ): void {
    this.resolvedPlatformPrompt = context.platformPrompt ?? ''
    this.resolvedPromptCwd = context.promptCwd ?? context.profile.cwd ?? this.opts.agentBaseDir
    this.lastBuiltFingerprint =
      context.promptPolicyFingerprint ??
      (frozenPolicy ? promptPrivacyFingerprint(frozenPolicy, this.opts.sessionId) : undefined)
    this.lastBuiltIntelligentUi = context.promptIntelligentUi
    this.promptInitialized = true
  }

  private async refreshPlatformPrompt(
    supportsVision: boolean | undefined,
    frozenPolicy: PromptPrivacyPolicy | undefined,
  ): Promise<void> {
    if (this.laneOptions.platformPrompt !== undefined) {
      this.lastBuiltFingerprint = frozenPolicy
        ? promptPrivacyFingerprint(frozenPolicy, this.opts.sessionId)
        : undefined
      this.promptInitialized = true
      return
    }
    const context = await buildLanePlatformContext({
      opts: this.opts,
      laneOptions: this.laneOptions,
      authorityEngine: this.binding.authorityEngine,
      supportsVision,
      frozenPolicy,
      promptOnly: true,
    })
    try {
      this.applyBuiltPlatformPrompt(context, frozenPolicy)
    } finally {
      context.cleanup()
    }
  }

  private currentRemoteSwarmMcpKey(): string {
    if (this.binding.authorityEngine !== 'antigravity') return ''
    const ctx = lookupRemoteSwarmMcpContext(this.opts.sessionKey)
    return ctx ? `${ctx.coordinatorSessionKey}:${ctx.memberName}:${ctx.callerToken}` : ''
  }

  private currentComputerPort() {
    if (this.activeTurn && !this.activeTurn.onPermission) return
    return desktopComputerPortForTurn(this.opts, this.laneOptions, this.activeTurn?.readOnly, desktopComputerTurnSettings())
  }

  private computeCurrentToolCatalogFingerprint(supportsVision?: boolean): string {
    const fingerprint = computeLaneToolCatalogFingerprint({
      supportsVision,
      swarmMcpKey: this.currentRemoteSwarmMcpKey(),
      agentToolsets: this.opts.agentToolsets,
      assistantOrchestrator: isRegisteredAssistantOrchestrator(this.opts.sessionKey),
    })
    // Never overwrite a previous actor's immutable consult caller file.
    if (this.activeTurn?.consult) return `${fingerprint}|advisor:${this.activeTurn.authorityTurnId}`
    return this.currentComputerPort() ? `${fingerprint}|desktop-computer` : fingerprint
  }

  private clearWirePromptCache(): void {
    this.wirePromptCache.catalogRef = undefined
    this.wirePromptCache.wireTools = undefined
    this.wirePromptCache.instructionsCatalogRef = undefined
    this.wirePromptCache.instructionsBasePrompt = undefined
    this.wirePromptCache.instructionsPromptCwd = undefined
    this.wirePromptCache.instructions = undefined
  }

  private resetToolsInternal(): Promise<void> {
    // A preheat and a foreground turn may notice the same crash. Neither
    // may clear a successor's catalog or create a second host.
    return (this.toolsReset ??= this.releaseTools().finally(() => {
      this.toolsReset = undefined
    }))
  }

  private async releaseTools(): Promise<void> {
    this.preparedPrompt = undefined
    await this.toolsInit?.catch(() => { /* best-effort: initialization reports its own failure */ })
    // Do not reuse the old catalog, or forget its host before proof arrives.
    this.appliedToolCatalogFingerprint = undefined
    this.defaultBroker?.dispose('tools_reset')
    if (this.defaultBroker && this.selfhostBrokerBinding?.broker === this.defaultBroker) {
      this.selfhostBrokerBinding = undefined
    }
    this.defaultBroker = undefined
    await this.host?.close()
    this.host = undefined
    this.cleanupContext?.()
    this.cleanupContext = undefined
    this.refreshMcpCaller = undefined
    this.refreshBrokerHook = undefined
    this.revokeBrokerHook = undefined
    this.toolsInitFromPreheat = false
    this.toolsInit = undefined
    this.catalog = undefined
    this.clientNameByRemoteName = {}
    this.allowedAliases.clear()
    this.toolInputSchemas.clear()
    this.clearWirePromptCache()
  }

  private async ensureTools(
    supportsVision?: boolean,
    frozenPolicy?: PromptPrivacyPolicy,
    onBuilt?: (context: PlatformToolContext) => void,
  ): Promise<Cc5ToolCatalog> {
    if (this.toolsReset) await this.toolsReset
    remotePoolNeed(!this.retiring && !this.failure, 'REMOTE_LANE_CLOSED')
    return (this.toolsInit ??= (async () => {
      const fingerprintAtBuild = this.computeCurrentToolCatalogFingerprint(supportsVision)
      try {
        const init = await initializeLaneToolHostAndCatalog({
          advisorParent: this.activeTurn?.consult !== undefined,
          computerPort: this.currentComputerPort(),
          opts: this.opts,
          laneOptions: this.laneOptions,
          executionRoot: this.executionRoot,
          binding: this.binding,
          supportsVision,
          frozenPolicy,
          existingSelfhostBinding: this.selfhostBrokerBinding,
          existingDefaultBroker: this.defaultBroker,
          onHostAttached: (host) => {
            this.host = host
          },
          onContextBuilt: (context) => {
            this.refreshMcpCaller = context.refreshMcpCaller
            this.refreshBrokerHook = context.refreshBrokerHook
            this.revokeBrokerHook = context.revokeBrokerHook
            this.applyBuiltPlatformPrompt(context, frozenPolicy)
          },
          onContextCleanupAttached: (cleanup) => {
            this.cleanupContext = cleanup
          },
          onHostResetNeeded: (abortedHost) => {
            if (this.host === abortedHost) {
              this.host = undefined
              this.toolsInit = undefined
              this.appliedToolCatalogFingerprint = undefined
            }
          },
          getPermissionHandler: () => this.activeTurn?.onPermission,
          onPermission: (raw) =>
            handleLaneHostPermission({
              raw,
              turn: this.activeTurn,
              isStopping: () => this.retiring,
            }),
        })
        this.selfhostBrokerBinding = init.selfhostBrokerBinding
        this.defaultBroker = init.defaultBroker
        this.catalog = init.compiled
        this.clientNameByRemoteName = init.compiled.clientNameByRemoteName
        const { aliases, schemas } = extractCatalogSchemas(init.compiled)
        this.allowedAliases.clear()
        for (const alias of aliases) this.allowedAliases.add(alias)
        this.toolInputSchemas.clear()
        for (const [name, schema] of schemas) this.toolInputSchemas.set(name, schema)
        this.appliedToolCatalogFingerprint = fingerprintAtBuild
        onBuilt?.(init.context)
        return init.compiled
      } catch (err) {
        this.appliedToolCatalogFingerprint = undefined
        throw err
      }
    })().catch((err) => {
      this.toolsInit = undefined
      throw err
    }))
  }

  validateTurnSubmission(params: TurnParams): ValidatedLaneTurnSubmission {
    return validateLaneTurnSubmission({
      params,
      hermeticNoTools: this.opts.hermeticNoTools,
      parent: isRegisteredAssistantOrchestrator(this.opts.sessionKey) ? undefined : this.opts,
      failure: this.failure,
      isStopping: this.retiring,
      keyring: this.connection.keyring,
      binding: this.binding,
      backend: this.backend,
      seenAuthorityTurnIds: this.seenAuthorityTurnIds,
    })
  }

  async executeTurn(
    validated: {
      readonly authority: string
      readonly lease: string
      readonly turnKey: string
      readonly payload: ModelAuthorityPayload
      readonly prompt: string
      readonly effort?: string
      readonly consult?: ValidatedLaneTurnSubmission['consult']
      readonly codexTurnEffort?: ValidatedLaneTurnSubmission['codexTurnEffort']
      readonly serviceTier?: 'standard' | 'fast' | 'ultrafast'
      readonly content?: readonly RemoteDriverTurnContentBlock[]
      readonly readOnly?: boolean
    },
    handlers: RemoteTurnHandlers,
  ): Promise<RemoteContainerTurnOutcome> {
    const turn: ActiveLaneTurn = {
      turnKey: validated.turnKey,
      authority: validated.authority,
      authorityTurnId: validated.payload.authorityTurnId,
      payload: validated.payload,
      lease: { leaseEnvelope: validated.lease },
      readOnly: Boolean(validated.readOnly),
      ...(validated.consult ? { consult: { ...validated.consult } } : {}),
      onPermission: handlers.onPermissionRequest,
      dispatched: false,
      cancelRequested: false,
      interruptSent: false,
      abort: new AbortController(),
    }
    this.pendingTurns.add(turn)

    let releaseMutex!: () => void
    const prev = this.turnMutex
    this.turnMutex = new Promise<void>((res) => {
      releaseMutex = res
    })

    try {
      await prev
      this.pendingTurns.delete(turn)
      if (turn.cancelRequested || turn.abort.signal.aborted) {
        return { kind: 'abandoned', nativeSessionId: this.boundNativeSessionId ?? 'unassigned' }
      }
      this.preparedPrompt = undefined
      this.activeTurn = turn
      return await executePreparedRemoteTurn({
        turn,
        validated,
        handlers,
        binding: this.binding,
        opts: this.opts,
        laneOptions: this.laneOptions,
        keyring: this.connection.keyring,
        client: this.client,
        observation: this.observation,
        activeBrokerCallIds: this.activeBrokerCallIds,
        getFailure: () => this.failure,
        isStopping: () => this.retiring,
        isActiveTurn: () => this.activeTurn === turn,
        getConfigEpoch: () => this.configEpoch,
        getStagedPromptPrivacy: () => this.stagedPromptPrivacy,
        getResolvedPromptCwd: () => this.resolvedPromptCwd,
        getBoundNativeSessionId: () => this.boundNativeSessionId,
        setBoundNativeSessionId: (nativeId) => {
          this.boundNativeSessionId = nativeId
        },
        isRemoteAdmissionAttempted: () => this.remoteAdmissionAttempted,
        isRemoteAppStoppedProven: () => this.remoteAppStoppedProven,
        prepareCatalogAndPrompt: (supportsVision, frozenPolicy) =>
          this.prepareCatalogAndPromptForTurn(supportsVision, frozenPolicy),
        admitTurnOnRelay: (activeTurn, catalog, effort) =>
          this.admitTurnOnRelay(activeTurn, catalog, effort),
        getAdmitted: () => this.admitted,
        setAdmitted: (next) => {
          this.admitted = next
        },
        getClientToolName: (alias) => this.clientNameByRemoteName[`mcp__ocbridge__${alias}`],
        getToolInputSchema: (alias) => this.toolInputSchemas.get(alias),
        getSelfhostBrokerBinding: () => this.selfhostBrokerBinding,
        getDefaultBroker: () => this.defaultBroker,
        getHost: () => this.host,
        ensureToolsForRecovery: async () => {
          await this.ensureTools(
            turn.payload.executionDescriptor.supportsVision,
            this.stagedPromptPrivacy,
          )
          remotePoolNeed(this.activeTurn === turn, 'REMOTE_CONSULT_TURN_STALE')
          this.refreshTurnCaller()
          await this.refreshBrokerHook?.({ force: true, readOnly: this.activeTurn?.readOnly })
        },
        sendInterrupt: (activeTurn) => this.sendInterrupt(activeTurn),
        propagateToolCancel: (callId, reason) =>
          propagateLaneToolCancel({
            callId,
            reason,
            externalTransport:
              this.laneOptions.brokerTransport ?? this.selfhostBrokerBinding?.externalTransport,
            defaultBroker: this.defaultBroker,
            host: this.host,
          }),
        fence: (reason) => this.fence(reason),
      })
    } finally {
      this.pendingTurns.delete(turn)
      turn.stopLease?.()
      if (this.activeTurn === turn) {
        try {
          this.revokeBrokerHook?.()
        } catch {
          this.fence('REMOTE_TOOL_CALLER_REVOCATION_FAILED')
        }
        this.activeTurn = undefined
      }
      releaseMutex()
    }
  }

  private refreshTurnCaller(): void {
    const consult = this.activeTurn?.consult
    if (!consult) {
      refreshScopedMcpCaller(this.refreshMcpCaller)
      return
    }
    const receipt = this.refreshMcpCaller?.(consult.traceId, consult)
    remotePoolNeed(isValidConsultReceipt(receipt) && (!consult.receipt || receipt === consult.receipt),
      'REMOTE_CONSULT_CALLER_UNAVAILABLE')
    consult.receipt = receipt
  }

  private async prepareCatalogAndPromptForTurn(
    supportsVision: boolean | undefined,
    frozenPolicy: PromptPrivacyPolicy | undefined,
  ): Promise<{ readonly catalog: Cc5ToolCatalog; readonly requiresStopProof: boolean }> {
    const desiredFingerprint = frozenPolicy
      ? promptPrivacyFingerprint(frozenPolicy, this.opts.sessionId)
      : undefined
    const policyChanged =
      frozenPolicy !== undefined && desiredFingerprint !== this.appliedPromptPolicyFingerprint
    // A preheated interactive desktop must not leak Computer into a read-only
    // turn that arrived while the host was still starting up.
    if (this.toolsInitFromPreheat && this.toolsInit && !this.catalog) await this.toolsInit
    const desiredToolCatalogFp = this.computeCurrentToolCatalogFingerprint(supportsVision)
    const toolsRefreshRequired = this.needsToolReset(desiredToolCatalogFp)

    if (
      this.remoteAdmissionAttempted &&
      !this.remoteAppStoppedProven &&
      (this.promptRefreshRequired || policyChanged || toolsRefreshRequired)
    ) {
      await this.recycleInternal(true)
    }
    if (toolsRefreshRequired) await this.resetToolsInternal()
    const hadToolsBefore = this.catalog !== undefined
    const catalog = await this.ensureTools(supportsVision, frozenPolicy)
    // Tool hosts may have preheated outside a turn, or survived a prior turn.
    // Rotate both the MCP caller and the ToolBroker hook token in the local host
    // so every turn binds to its live SystemHelp attempt without restarting cc5-toolhost.
    this.refreshTurnCaller()
    const forceBrokerHookRefresh = hadToolsBefore || this.toolsInitFromPreheat
    this.toolsInitFromPreheat = false
    await this.refreshBrokerHook?.({
      force: forceBrokerHookRefresh,
      readOnly: this.activeTurn?.readOnly,
    })
    if (hadToolsBefore && (this.promptRefreshRequired || policyChanged || !this.promptInitialized)) {
      await this.refreshPlatformPrompt(supportsVision, frozenPolicy)
    }
    return {
      catalog,
      requiresStopProof: policyChanged || this.promptRefreshRequired || toolsRefreshRequired,
    }
  }

  private async admitTurnOnRelay(
    turn: ActiveLaneTurn,
    catalog: Cc5ToolCatalog,
    effort?: string,
  ): Promise<{
    admittedReply: Awaited<ReturnType<RemotePoolRelayClient['admit']>>
    instructions: string
  }> {
    const basePrompt = this.laneOptions.platformPrompt ?? this.resolvedPlatformPrompt
    const promptCwd = this.resolvedPromptCwd ?? this.opts.agentBaseDir
    const { wireTools, instructions } = resolveCachedWireToolsAndInstructions(this.wirePromptCache, {
      catalog,
      basePrompt,
      promptCwd,
    })
    const catalogHash = remoteCanonicalSha256({ tools: wireTools })
    if (this.admittedCatalogHash !== undefined && this.admittedCatalogHash !== catalogHash) {
      const driftErr = new Error('REMOTE_CATALOG_DRIFT_ON_LANE')
      this.fence(driftErr)
      throw driftErr
    }
    const lease = turn.lease.leaseEnvelope
    this.admitted = {
      authority: turn.authority,
      lease,
      turnKey: turn.turnKey,
      authorityTurnId: turn.authorityTurnId,
      acceptedLeases: [lease],
    }
    this.remoteAdmissionAttempted = true
    this.remoteAppStoppedProven = false
    let admittedReply: Awaited<ReturnType<RemotePoolRelayClient['admit']>>
    try {
      admittedReply = await this.client.admit({
        authority: turn.authority,
        lease,
        turnKey: turn.turnKey,
        catalog: { tools: wireTools },
        instructions,
        ...(effort ? { effort } : {}),
      })
    } catch (err) {
      this.fence(err instanceof Error ? err : 'REMOTE_ADMIT_FAILED')
      throw err
    }
    this.admittedCatalogHash = catalogHash
    this.lastAdmittedWarmSessionReused = admittedReply.warmSessionReused === true
    this.appliedPromptPolicyFingerprint = this.lastBuiltFingerprint
    this.appliedPromptIntelligentUi = this.lastBuiltIntelligentUi
    this.promptRefreshRequired = false
    return { admittedReply, instructions }
  }

  private async sendInterrupt(turn: ActiveLaneTurn): Promise<void> {
    if (!turn.nativeSessionId || this.retiring) return
    await this.client.command({
      kind: 'interrupt',
      commandId: `interrupt-${randomUUID()}`,
      nativeSessionId: turn.nativeSessionId,
    })
  }

  private cancelInflightTools(reason: string): void {
    cancelLaneInflightTools({
      reason,
      activeBrokerCallIds: this.activeBrokerCallIds,
      externalTransport: this.laneOptions.brokerTransport ?? this.selfhostBrokerBinding?.externalTransport,
      defaultBroker: this.defaultBroker,
      host: this.host,
    })
  }

  interrupt(): boolean {
    let hit = false
    this.cancelInflightTools('TURN_INTERRUPTED')
    for (const pending of this.pendingTurns) {
      if (!pending.cancelRequested) {
        pending.cancelRequested = true
        pending.abort.abort(new Error('USER_CANCELLED'))
      }
      hit = true
    }
    const turn = this.activeTurn
    if (turn) {
      hit = true
      turn.cancelRequested = true
      if (!turn.dispatched) {
        turn.abort.abort(new Error('USER_CANCELLED'))
      } else if (!turn.interruptSent) {
        turn.interruptSent = true
        void this.sendInterrupt(turn).catch((err) => {
          this.fence(err instanceof Error ? err.message : 'REMOTE_INTERRUPT_FAILED')
        })
      }
    }
    return hit
  }

  private cancelLocalActivity(reason: string): void {
    this.retiring = true
    this.cancelInflightTools(reason)
    this.defaultBroker?.dispose(reason)
    this.selfhostBrokerBinding = undefined
    for (const pending of this.pendingTurns) {
      pending.cancelRequested = true
      pending.abort.abort(new Error(reason))
    }
    this.activeTurn?.abort.abort(new Error(reason))
    this.activeTurn?.stopLease?.()
  }

  private async closeLocalToolResources(): Promise<unknown> {
    try {
      await this.resetToolsInternal()
      return undefined
    } catch (err) {
      return err
    }
  }

  private markLaneTeardownComplete(): void {
    this.laneStopCompleted = true
    this.admittedCatalogHash = undefined
    this.resetAppliedPromptState()
    this.appliedToolCatalogFingerprint = undefined
    this.clearWirePromptCache()
  }

  stopLane(): Promise<void> {
    this.cancelLocalActivity('REMOTE_LANE_STOPPING')
    return (this.stopRun ??= (async () => {
      const client = this.connection.attachedClient
      if (!client) {
        const localErr = await this.closeLocalToolResources()
        if (localErr) throw localErr
        this.markLaneTeardownComplete()
        return
      }
      const stopping = client.stop()
      stopping.catch(() => { /* observed below after local stop proof */ })
      const localErr = await this.closeLocalToolResources()
      const toolStoppedAcked = !localErr
        ? await proveLocalToolStop(client, this.admitted ?? { authorityTurnId: '', turnKey: '' }, stopping)
        : false
      await (toolStoppedAcked ? stopping.catch(() => client.stop()) : stopping)
      if (localErr) throw localErr
      this.markLaneTeardownComplete()
    })().catch((err) => {
      this.stopRun = undefined
      throw err
    }))
  }

  private detachLocalOnly(reason: string): Promise<void> {
    this.cancelLocalActivity(reason)
    this.connection.attachedClient?.markClosed()
    return (this.stopRun ??= (async () => {
      const localErr = await this.closeLocalToolResources()
      if (localErr) throw localErr
      this.markLaneTeardownComplete()
    })().catch((err) => {
      this.stopRun = undefined
      throw err
    }))
  }

  detachSupersededGeneration(nextBackend: RemoteExecutionBackend): Promise<void> {
    assertGenerationAdvanceDetachScope(this.backend, nextBackend)
    return this.detachLocalOnly('REMOTE_LANE_SUPERSEDED')
  }

  detachForSameBackendReplacement(nextBackend: RemoteExecutionBackend): Promise<void> {
    assertSameBackendReplacementDetachScope(this.backend, nextBackend)
    remotePoolNeed(this.activeTurn === undefined, 'REMOTE_DETACH_DURING_ACTIVE_TURN')
    return this.detachLocalOnly('REMOTE_LANE_REPLACED')
  }
}
