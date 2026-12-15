/**
 * Container half of one `remote-driver-v4` lane (Facade):
 * delegates binding/lease lifecycle to `remoteLeaseManager`, AF_UNIX control transport to
 * `remotePoolTransport`, ToolHost/context lifecycle to `remoteToolHostLifecycle`, and
 * single-turn execution to `remoteTurnExecutor`.
 */
import { refreshScopedMcpCaller } from '../delegateContext.js'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  parseRemoteDriverExecutionBackend,
  sameRemoteExecutionBackend,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type PromptPrivacyPolicy,
  type RemoteDriverExecutionBackend,
  type RemoteDriverTurnContentBlock,
  type RemoteExecutionBackend,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { createLogger } from '../logger.js'
import { promptPrivacyFingerprint } from '../promptPrivacyPolicy.js'
import type { IntelligentUiApplied } from '../promptSlots.js'
import { lookupRemoteSwarmMcpContext } from '../remoteSwarmRuntime.js'
import type { RemoteLaneToolBroker, SelfhostRemoteLaneBrokerBinding } from './containerLaneBroker.js'
import { RemoteObservationGate, type RemoteObservationFenceDetail } from './observationGate.js'
import {
  assertGenerationAdvanceDetachScope, assertSameBackendReplacementDetachScope,
  readRemotePoolAuthorityKeyring, readRemotePoolBinding, refreshRemotePoolBinding,
  registerDefaultSupervisorRootJsonReader, remotePoolLanePaths, type RemoteAdmittedIdentity,
} from './remoteLeaseManager.js'
import {
  RemotePoolRelayClient, buildRemoteRelayHttpTarget, createRemotePoolHttpRelayClient,
  fetchRemotePoolBindingAndKeyringHttp, proveLocalToolStop, remotePoolControlRequest,
  remotePoolStreamRequest, resolveRemoteRelayHttpConfig, type RemotePoolHttpTarget,
} from './remotePoolTransport.js'
import {
  buildLanePlatformContext, cancelLaneInflightTools, extractCatalogSchemas,
  handleLaneHostPermission, initializeLaneToolHostAndCatalog, isDesktopExecEnvEnabled,
  propagateLaneToolCancel, resolveDesktopExecutionRoot, type ActiveLaneTurn,
  type LaneToolHost, type PlatformToolContext, type RemoteContainerLaneOptions,
  type RemoteContainerTurnOutcome, type RemoteTurnHandlers,
} from './remoteToolHostLifecycle.js'
import {
  computeLaneToolCatalogFingerprint, executePreparedRemoteTurn, preheatLaneToolCatalog,
  resolveCachedWireToolsAndInstructions, validateLaneTurnSubmission,
  type LaneWirePromptCache, type ValidatedLaneTurnSubmission,
} from './remoteTurnExecutor.js'
import type { Cc5ToolCatalog } from './toolCatalog.js'
import { remotePoolBackendOf, remotePoolNeed, type RemotePoolBinding } from './types.js'

export { toHostSessionUuid } from './toolCatalog.js'
export { readRemotePoolBinding, refreshRemotePoolBinding, remotePoolLanePaths, remotePoolMount, type RemoteAdmittedIdentity } from './remoteLeaseManager.js'
export { RemotePoolRelayClient, RemoteStreamUnsupportedError, openRemotePoolStream, remotePoolControlRequest, remotePoolStreamRequest, type RemotePoolHttpTarget, type RemotePoolStreamEvent, type RemotePoolStreamOpener, type RemotePoolStreamOptions } from './remotePoolTransport.js'
export { computeLaneToolCatalogFingerprint, preheatLaneToolCatalog, resolveCachedWireToolsAndInstructions, type LaneToolCatalogFingerprintInput, type LaneWirePromptCache } from './remoteTurnExecutor.js'
export type { LaneToolHost, RemoteContainerLaneOptions, RemoteContainerTurnOutcome, RemoteTurnHandlers } from './remoteToolHostLifecycle.js'

const log = createLogger({ module: 'remoteContainerLane' })
const DEFAULT_EXECUTION_ROOT = '/home/agent/.openclaude/.cc5-native-tools'

function readSupervisorRootJson(path: string, maxSize: number, errCode: string): unknown {
  const dir = lstatSync(dirname(path))
  remotePoolNeed(dir.isDirectory() && dir.uid === 0 && (dir.mode & 0o027) === 0, errCode)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const meta = fstatSync(fd)
    const link = lstatSync(path)
    remotePoolNeed(
      meta.isFile() && !link.isSymbolicLink() && meta.ino === link.ino && meta.dev === link.dev &&
        meta.uid === 0 && meta.nlink === 1 && (meta.mode & 0o027) === 0 && meta.size > 0 && meta.size <= maxSize,
      errCode,
    )
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

registerDefaultSupervisorRootJsonReader(readSupervisorRootJson)

export class RemoteContainerLane {
  private _binding?: Readonly<RemotePoolBinding>
  readonly backend: RemoteDriverExecutionBackend
  private readonly opts: EngineCreateOpts
  private readonly laneOptions: RemoteContainerLaneOptions
  private _keyring?: AuthorityKeyring
  private readonly executionRoot: string
  private readonly socketPath?: string
  private readonly httpRelayTarget?: RemotePoolHttpTarget
  private _client?: RemotePoolRelayClient
  private bindingInitPromise?: Promise<Readonly<RemotePoolBinding>>
  private readonly allowedAliases = new Set<string>()
  private readonly toolInputSchemas = new Map<string, Record<string, unknown>>()
  private readonly observation: RemoteObservationGate
  private readonly seenAuthorityTurnIds = new Set<string>()
  private readonly activeBrokerCallIds = new Set<string>()
  private defaultBroker?: RemoteLaneToolBroker
  private selfhostBrokerBinding?: SelfhostRemoteLaneBrokerBinding

  private host?: LaneToolHost
  private cleanupContext?: () => void
  private refreshMcpCaller?: (traceId?: string) => void
  private resolvedPlatformPrompt = ''
  private resolvedPromptCwd?: string
  private catalog?: Cc5ToolCatalog
  private clientNameByRemoteName: Readonly<Record<string, string>> = {}
  private toolsInit?: Promise<Cc5ToolCatalog>
  private toolsReset?: Promise<void>
  private appliedToolCatalogFingerprint?: string
  private readonly wirePromptCache: LaneWirePromptCache = {}
  private lastAdmittedWarmSessionReused = false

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
    this.opts = opts
    this.laneOptions = laneOptions
    this.backend = scope
    this.executionRoot =
      laneOptions.executionRoot ??
      (isDesktopExecEnvEnabled(process.env) ? resolveDesktopExecutionRoot(process.env) : DEFAULT_EXECUTION_ROOT)
    const httpCfg =
      !laneOptions.socketPath && !laneOptions.call ? resolveRemoteRelayHttpConfig(process.env) : null
    this.httpRelayTarget =
      laneOptions.httpRelayTarget ??
      (httpCfg ? buildRemoteRelayHttpTarget(httpCfg, scope.operationId) : undefined)
    if (this.httpRelayTarget) {
      if (laneOptions.binding && laneOptions.keyring) {
        this.attachVerifiedBinding(laneOptions.binding, laneOptions.keyring)
      }
    } else {
      const binding =
        laneOptions.binding ?? readRemotePoolBinding(remotePoolLanePaths(scope.operationId).binding)
      const keyring = laneOptions.keyring ?? readRemotePoolAuthorityKeyring()
      this.socketPath =
        laneOptions.socketPath ??
        (laneOptions.call ? undefined : remotePoolLanePaths(binding.operationId).socket)
      this.attachVerifiedBinding(binding, keyring)
    }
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

  private attachVerifiedBinding(binding: Readonly<RemotePoolBinding>, keyring: AuthorityKeyring): void {
    remotePoolNeed(
      binding.sessionKey === this.opts.sessionKey &&
        binding.sessionKey === this.backend.sessionKey &&
        sameRemoteExecutionBackend(remotePoolBackendOf(binding), this.backend),
      'REMOTE_BINDING_SCOPE_MISMATCH',
    )
    this._binding = binding
    this._keyring = keyring
    this._client = this.httpRelayTarget
      ? createRemotePoolHttpRelayClient(binding, this.httpRelayTarget, this.laneOptions)
      : new RemotePoolRelayClient(
          binding,
          this.laneOptions.call ?? ((path, body) => remotePoolControlRequest(path, body, this.socketPath!)),
          this.socketPath && !this.laneOptions.binding
            ? () => refreshRemotePoolBinding(this.binding, this.socketPath!)
            : () => this.binding,
          this.laneOptions.openStream ??
            (this.socketPath ? (path, body, streamOpts) => remotePoolStreamRequest(path, body, this.socketPath!, streamOpts) : undefined),
        )
  }

  get isBindingLoaded(): boolean { return this._binding !== undefined && this._keyring !== undefined && this._client !== undefined }
  get binding(): Readonly<RemotePoolBinding> { remotePoolNeed(this._binding !== undefined, 'REMOTE_BINDING_NOT_LOADED'); return this._binding }
  private get keyring(): AuthorityKeyring { remotePoolNeed(this._keyring !== undefined, 'REMOTE_BINDING_NOT_LOADED'); return this._keyring }
  private get client(): RemotePoolRelayClient { remotePoolNeed(this._client !== undefined, 'REMOTE_BINDING_NOT_LOADED'); return this._client }

  async ensureBindingLoaded(): Promise<Readonly<RemotePoolBinding>> {
    if (this._binding && this._keyring && this._client) return this._binding
    remotePoolNeed(this.httpRelayTarget !== undefined, 'REMOTE_BINDING_NOT_LOADED')
    return (this.bindingInitPromise ??= (async () => {
      const { binding, keyring } = await fetchRemotePoolBindingAndKeyringHttp(this.httpRelayTarget!)
      this.attachVerifiedBinding(binding, keyring)
      return binding
    })().catch((err) => {
      this.bindingInitPromise = undefined
      throw err
    }))
  }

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
    return this.appliedPromptPolicyFingerprint
  }
  get promptIntelligentUi(): IntelligentUiApplied | undefined {
    return this.appliedPromptIntelligentUi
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
    if (!this.isBindingLoaded) await this.ensureBindingLoaded()
    const desiredFp = this.computeCurrentToolCatalogFingerprint(opts?.supportsVision)
    return await preheatLaneToolCatalog({
      isStopped: () => this.retiring,
      isFenced: () => this.failure !== undefined,
      hasActiveTurn: () => this.activeTurn !== undefined,
      isCatalogWarm: () => this.toolCatalogWarm && this.appliedToolCatalogFingerprint === desiredFp,
      ensureTools: async () => {
        if (this.needsToolReset(desiredFp)) {
          if (this.remoteAdmissionAttempted && !this.remoteAppStoppedProven) this.promptRefreshRequired = true
          await this.resetToolsInternal()
        }
        return await this.ensureTools(opts?.supportsVision, this.stagedPromptPrivacy)
      },
    })
  }

  setToolsets(toolsets: string[] | undefined): void {
    const prev = this.opts.agentToolsets ? [...this.opts.agentToolsets].sort().join(',') : ''
    const next = toolsets ? [...toolsets].sort().join(',') : ''
    if (prev !== next) {
      this.opts.agentToolsets = toolsets ? [...toolsets] : undefined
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
  }

  setEffortLevel(level: string | undefined): void {
    if (this.opts.effortLevel !== level) {
      this.opts.effortLevel = level
      if (this.promptInitialized) this.promptRefreshRequired = true
    }
  }

  updateConfig(config: OpenClaudeConfig): void {
    if (this.opts.config !== config) {
      this.opts.config = config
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
      driverId: this._binding?.driverId ?? this.backend.driverId,
      reason: err.message,
      ...(effectiveDetail?.itemType ? { disallowedItemType: effectiveDetail.itemType } : {}),
      ...(effectiveDetail?.itemReason ? { disallowedItemReason: effectiveDetail.itemReason } : {}),
    })
    this.failure = err
    this.activeTurn?.abort.abort(this.failure)
    void this.stopLane().catch((stopErr) => {
      void stopErr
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

  private computeCurrentToolCatalogFingerprint(supportsVision?: boolean): string {
    return computeLaneToolCatalogFingerprint({
      supportsVision,
      swarmMcpKey: this.currentRemoteSwarmMcpKey(),
      agentToolsets: this.opts.agentToolsets,
    })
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
    await this.toolsInit?.catch((err) => { void err })
    // Do not reuse the old catalog, or forget its host before proof arrives.
    this.appliedToolCatalogFingerprint = undefined
    this.defaultBroker?.dispose('tools_reset')
    this.defaultBroker = undefined
    await this.host?.close()
    this.host = undefined
    this.cleanupContext?.()
    this.cleanupContext = undefined
    this.refreshMcpCaller = undefined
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
  ): Promise<Cc5ToolCatalog> {
    if (this.toolsReset) await this.toolsReset
    remotePoolNeed(!this.retiring && !this.failure, 'REMOTE_LANE_CLOSED')
    return (this.toolsInit ??= (async () => {
      const fingerprintAtBuild = this.computeCurrentToolCatalogFingerprint(supportsVision)
      try {
        const init = await initializeLaneToolHostAndCatalog({
          opts: this.opts,
          laneOptions: this.laneOptions,
          executionRoot: this.executionRoot,
          binding: this.binding,
          baseEnv: process.env,
          supportsVision,
          frozenPolicy,
          existingSelfhostBinding: this.selfhostBrokerBinding,
          existingDefaultBroker: this.defaultBroker,
          onHostAttached: (host) => {
            this.host = host
          },
          onContextBuilt: (context) => {
            this.refreshMcpCaller = context.refreshMcpCaller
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
      failure: this.failure,
      isStopping: this.retiring,
      keyring: this.keyring,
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
      this.activeTurn = turn
      return await executePreparedRemoteTurn({
        turn,
        validated,
        handlers,
        binding: this.binding,
        opts: this.opts,
        laneOptions: this.laneOptions,
        keyring: this.keyring,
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
          refreshScopedMcpCaller(this.refreshMcpCaller)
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
      if (this.activeTurn === turn) this.activeTurn = undefined
      releaseMutex()
    }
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
    // Rotate the caller in the local host only, never on the inference node.
    refreshScopedMcpCaller(this.refreshMcpCaller)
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
    this.resetAppliedPromptState()
    this.appliedToolCatalogFingerprint = undefined
    this.clearWirePromptCache()
  }

  stopLane(): Promise<void> {
    this.cancelLocalActivity('REMOTE_LANE_STOPPING')
    return (this.stopRun ??= (async () => {
      if (!this._client) {
        const localErr = await this.closeLocalToolResources()
        if (localErr) throw localErr
        this.markLaneTeardownComplete()
        return
      }
      const stopping = this._client.stop()
      stopping.catch((err) => { void err })
      const localErr = await this.closeLocalToolResources()
      const toolStoppedAcked = !localErr
        ? await proveLocalToolStop(this._client, this.admitted ?? { authorityTurnId: '', turnKey: '' }, stopping)
        : false
      await (toolStoppedAcked ? stopping.catch(() => this._client!.stop()) : stopping)
      if (localErr) throw localErr
      this.markLaneTeardownComplete()
    })().catch((err) => {
      this.stopRun = undefined
      throw err
    }))
  }

  private detachLocalOnly(reason: string): Promise<void> {
    this.cancelLocalActivity(reason)
    this._client?.markClosed()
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
