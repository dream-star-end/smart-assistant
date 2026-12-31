/**
 * Unified `EngineAdapter` Facade for all `remote-driver-v4` remote-pool drivers (`cc`, `codex`,
 * `antigravity`, and future 5-duty drivers such as `example_echo`).
 *
 * Delegates:
 * - Container tool execution, observation gating, lease renewal, and dual-proof stop to `RemoteContainerLane`,
 * - SwarmBoard watcher & sleep/wake activation filtering to `remoteSwarmBridge`,
 * - Usage normalization, event translation, and terminal receipt settlement to `remoteAdapterHelpers`.
 */
import { desktopNativeProbeSettings, hasRemoteStandbyIdentity, standbyToolHostSettings } from '../gatewayRuntimeSettings.js'
import { RenewTurnLeaseError } from '../masterTurnLease.js'
import { EventEmitter } from 'node:events'
import { createLogger } from '../logger.js'
import { existsSync } from 'node:fs'
import {
  parseRemoteDriverExecutionBackend,
  sameRemoteExecutionBackend,
  type GoalStateSnapshot,
  type PromptPrivacyPolicy,
  type RemoteDriverExecutionBackend,
  type RemoteExecutionBackend,
  type RemoteReceiptV4,
  type RemoteSecurityEvent,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { isCcbSlashCommandPrompt } from '../ccbNativeCompaction.js'
import { renderCcbGoalPrompt } from '../contracts/engineGoalPrompt.js'
import { isStandbyCc5ToolHostEnabled, prewarmStandbyCc5ToolHost } from '../execEnv/standbyPrewarm.js'
import { CreditBudgetGuard } from '../execEnv/creditBudget.js'
import type {
  EngineAdapter,
  EngineCapabilities,
  EngineTurnRun,
  TurnParams,
} from '../engine/engineAdapter.js'
import type { EngineEvent, PartialSnapshot, PermissionRequest, TurnSummary } from '../engine/engineEvents.js'
import { engineSessionId } from '../engine/engineSessionId.js'
import { ModelProgressEmitter } from '../engine/modelProgressEmitter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import type { IntelligentUiApplied } from '../promptSlots.js'
import type { ExecutionTarget } from '../remoteTarget.js'
import { RemoteContainerLane, type RemoteContainerLaneOptions } from './containerLane.js'
import { isDesktopExecEnvEnabled } from './remoteToolHostLifecycle.js'
import { resolveRemoteDriverCapabilities } from './driverContract.js'
import {
  DEFAULT_PHANTOM_SIGNALS, ZERO_RAW_USAGE, applyPresentationItemEvent, applyTextDeltaEvent,
  applyToolCallObservedStarted, applyUsageSecurityEvent, clearRemoteCompacting, clonePartialSnapshotFromState,
  reconcileUnsubmittedObservedTools,
  completeAdapterToolResult, createAdapterTurnStreamState, formatOrthogonalCapsuleToken,
  markAdapterToolExecuting, parseOrthogonalResumeToken, rawUsageFromCounters,
  resolveAdapterSupportsVision, settleTurnWithReceipt,
  type ParsedOrthogonalResumeToken, type RawUsageCounters,
} from './remoteAdapterHelpers.js'
import { createRemoteSwarmBoardBridge, resolveActiveRemoteSwarmTarget } from './remoteSwarmBridge.js'
import { createRemoteTurnSignals, observeRemoteModelProgress } from './remoteTurnSignals.js'
import { remoteV4ResumeId } from './resumeId.js'
import { remotePoolNeed } from './types.js'

export { formatOrthogonalCapsuleToken, parseOrthogonalResumeToken, type ParsedOrthogonalResumeToken }

const log = createLogger({ module: 'remoteEngineAdapter' })

export class RemoteEngineAdapter extends EventEmitter implements EngineAdapter {
  readonly executionBackend: RemoteDriverExecutionBackend
  readonly engineId: string
  readonly capabilities: EngineCapabilities

  private readonly lane: RemoteContainerLane
  private readonly _agentId: string
  private goalPrompt = ''
  private readonly _engineSessionId: string
  private readonly _initialResumeNativeId?: string
  private _nativeId: string | null
  private _capsuleDigest: string | null
  private _spawnEmitted = false
  private _model: string | undefined
  private _effortLevel: string | undefined
  private _executionTarget: ExecutionTarget = { kind: 'local' }
  private _shuttingDown = false
  private _threadCumulativeBaseline: RawUsageCounters = { ...ZERO_RAW_USAGE }
  private _activeRun?: {
    readonly getPartialSnapshot: () => PartialSnapshot
    readonly getPendingTools: () => number
    readonly hasPendingPermissions: () => boolean
    readonly resolvePermission: (requestId: string, response: Record<string, unknown>) => boolean
    readonly markInterrupted: (reason?: 'user' | 'system') => void
    readonly finalizeNull: () => void
    drainPromise: Promise<void>
  }

  lastActivityAt = Date.now()

  constructor(opts: EngineCreateOpts, laneOptions: RemoteContainerLaneOptions = {}) {
    super()
    const backend = parseRemoteDriverExecutionBackend(opts.executionBackend)
    const parsedResume = opts.resumeSessionId ? parseOrthogonalResumeToken(opts.resumeSessionId) : null
    const resumeAllowed =
      !opts.resumeSessionId ||
      (parsedResume !== null &&
        (parsedResume.legacyOperationId === null ||
          parsedResume.legacyOperationId === backend.operationId))
    remotePoolNeed(
      backend.sessionKey === opts.sessionKey &&
        !opts.hermeticNoTools &&
        !opts.advisorExecutionLock &&
        opts.executionTarget?.kind !== 'remote' &&
        resumeAllowed,
      'REMOTE_ADAPTER_PROFILE_UNSUPPORTED',
    )

    this.executionBackend = backend
    this.engineId = backend.authorityEngine
    this._agentId = opts.agentId
    this._engineSessionId = engineSessionId(opts.sessionKey)
    this._initialResumeNativeId = parsedResume?.nativeSessionId
    this._nativeId = parsedResume?.nativeSessionId ?? null
    this._capsuleDigest = parsedResume?.capsuleDigest ?? null
    this._model = opts.model
    this._effortLevel = opts.effortLevel

    this.lane = new RemoteContainerLane(
      { ...opts, resumeSessionId: parsedResume?.nativeSessionId },
      laneOptions,
    )
    if (this.lane.isBindingLoaded) {
      remotePoolNeed(this.lane.binding.canonicalModel === opts.model, 'REMOTE_MODEL_BINDING_MISMATCH')
    }
    const supportsVision = resolveAdapterSupportsVision(
      opts,
      this.lane.isBindingLoaded ? this.lane.binding : undefined,
    )
    this.capabilities = resolveRemoteDriverCapabilities(backend.authorityEngine, supportsVision)
  }

  get fenceReason(): string | undefined {
    return this.lane.fenceError?.message
  }

  get remoteBindingUid(): string {
    return this.lane.isBindingLoaded ? this.lane.binding.uid : ''
  }

  /** Expose active container-side Remote Swarm board location for `POST /internal/swarm/command`. */
  getActiveSwarmTarget(): { brainDir: string; conversationId: string } | null {
    return resolveActiveRemoteSwarmTarget(
      this.executionBackend.authorityEngine,
      this.executionBackend.sessionKey,
      existsSync,
    )
  }

  async start(): Promise<void> {
    if (!this.lane.isBindingLoaded && typeof this.lane.ensureBindingLoaded === 'function') {
      await this.lane.ensureBindingLoaded()
      remotePoolNeed(this.lane.binding.canonicalModel === this._model, 'REMOTE_MODEL_BINDING_MISMATCH')
    }
  }

  /** Non-destructive container-side preheat for `remote-driver-v4` lanes. */
  async preheat(_opts?: { reason?: string; model?: string; effort?: string }): Promise<void> {
    if (this._shuttingDown || this.lane.stopped || this.lane.fenceError || this._activeRun !== undefined) {
      return
    }
    const preheatableLane = this.lane as RemoteContainerLane & {
      preheatTools?: (opts?: { readonly supportsVision?: boolean }) => Promise<boolean>
    }
    if (typeof preheatableLane.preheatTools === 'function') {
      const warmed = await preheatableLane.preheatTools({
        supportsVision: this.capabilities.multimodalInput === 'native',
      })
      if (warmed) this.lastActivityAt = Date.now()
      return
    }
    if (
      !isDesktopExecEnvEnabled(desktopNativeProbeSettings()) &&
      isStandbyCc5ToolHostEnabled(standbyToolHostSettings()) &&
      hasRemoteStandbyIdentity()
    ) {
      await prewarmStandbyCc5ToolHost('/home/agent/.openclaude/.cc5-native-tools').catch(
        () => false,
      )
    }
    this.lastActivityAt = Date.now()
  }

  submitTurn(params: TurnParams): EngineTurnRun {
    remotePoolNeed(
      params.modelAuthority?.executionDescriptor !== undefined &&
        sameRemoteExecutionBackend(
          params.modelAuthority.executionDescriptor.executionBackend,
          this.executionBackend,
        ),
      'REMOTE_TURN_BACKEND_MISMATCH',
    )
    const timingStart = performance.now()
    const catalogWarmAtEntry = this.lane.toolCatalogWarm
    const preValidated = this.lane.isBindingLoaded ? this.lane.validateTurnSubmission(params) : undefined
    // Snapshot before lazy lane startup. Never put user-authored goals in cached instructions.
    const goal = isCcbSlashCommandPrompt(params.input) ? '' : this.goalPrompt
    this.lastActivityAt = Date.now()

    const state = createAdapterTurnStreamState(this._threadCumulativeBaseline)
    const {
      pendingPermissions, rejectPendingPermissions,
      submitted, resolveSubmitted, rejectSubmitted, summary, resolveSummary,
    } = createRemoteTurnSignals()
    let finalized = false
    let leaseRejected = false
    const terminalCause = (error: Error) =>
      leaseRejected && error.message === 'REMOTE_LEASE_EXPIRED'
        ? new Error('REMOTE_LEASE_REVOKED', { cause: error })
        : error
    let userCancelled = false
    let interruptReason: 'user' | 'system' | null = null
    const startedAtMs = Date.now()
    let localOrdinal = 0
    const nextOrdinal = () =>
      params.nextDurableEventOrdinal ? params.nextDurableEventOrdinal() : ++localOrdinal

    const touchActivity = (): void => {
      this.lastActivityAt = Date.now()
      this.emit('activity')
    }

    const modelProgress = new ModelProgressEmitter(
      (phase) => this.emit('model_progress', phase),
      { isFinalized: () => finalized || this._activeRun !== activeHandle },
    )
    // /command acceptance is local to the relay. The following interval also
    // includes network, tools and generation; it is NOT a native provider TTFT.
    let admittedMs: number | undefined
    let submittedMs: number | undefined
    let sawAnswer = false
    const recordTiming = (stage: 'submitted' | 'first_text', elapsedMs: number) => {
      if (!params.traceId || !/^[a-f0-9]{32}$/.test(params.traceId)) return
      log.info('remote_turn_timing', {
        traceId: params.traceId, engine: this.engineId, stage, elapsedMs,
        attemptNo: params.timingDispatch?.attemptNo, engineAttempt: params.engineAttempt,
        catalogWarmAtEntry, warmSessionReused: this.lane.lastTurnReusedWarmSession,
        admittedMs, submittedMs,
      })
    }
    const emitEvent = (event: EngineEvent): void => {
      if (!sawAnswer && !finalized && !userCancelled && interruptReason === null &&
          event.kind === 'block' && event.block.kind === 'text' && event.block.text.trim()) {
        sawAnswer = true
        recordTiming('first_text', performance.now() - timingStart)
      }
      observeRemoteModelProgress(modelProgress, event)
      params.onEvent(event)
    }
    const turnParams: TurnParams = { ...params, onEvent: emitEvent }

    const swarmBridge = createRemoteSwarmBoardBridge({
      authorityEngine: this.executionBackend.authorityEngine,
      sessionKey: this.executionBackend.sessionKey,
      turnNumber: params.sessionTotals.turns,
      coordinatorModel: this._model,
      startedAtMs,
      effortLevel: this._effortLevel,
      availableRemoteSwarmModels: params.antigravitySwarmCompaction?.availableRemoteSwarmModels,
      toolsById: state.toolsById,
      pathExists: existsSync,
      nextOrdinal,
      isFinalized: () => finalized,
      isCancelledOrInterrupted: () => userCancelled || interruptReason !== null,
      onActivity: touchActivity,
      onEvent: emitEvent,
    })

    const getPartialSnapshot = (): PartialSnapshot => {
      if (userCancelled || interruptReason !== null) {
        swarmBridge.commitTerminal('interrupted', { emitEvent: false, readDisk: false })
      }
      return clonePartialSnapshotFromState(state)
    }

    const reconcileTerminalDanglingTools = (includeExecuting: boolean): void => {
      reconcileUnsubmittedObservedTools({
        state,
        params: turnParams,
        nextOrdinal,
        finalized,
        includeExecuting,
      })
    }

    const finalizeWith = (
      value: TurnSummary | null,
      opts?: { readonly includeExecuting?: boolean },
    ): void => {
      if (finalized) return
      clearRemoteCompacting(state, emitEvent)
      reconcileTerminalDanglingTools(opts?.includeExecuting ?? false)
      state.pendingToolCalls = 0
      modelProgress.finalize()
      swarmBridge.finalizeOnTurnEnd(userCancelled || interruptReason !== null)
      finalized = true
      rejectPendingPermissions('TURN_FINALIZED')
      if (this._activeRun === activeHandle) {
        this._activeRun = undefined
      }
      resolveSummary(value)
    }

    const creditGuard = new CreditBudgetGuard({
      budgetFen: params.creditBudgetFen,
      modelId: () => this._model ?? (this.lane.isBindingLoaded ? this.lane.binding.canonicalModel : ''),
      agentId: this._agentId,
      composeAgentMultiplier: false,
      codexServiceTier:
        params.readOnly || params.serviceTier === null || params.serviceTier === undefined
          ? null
          : params.serviceTier,
      isLive: () => this._activeRun === activeHandle && !finalized,
      onExhausted: () => {
        this.interrupt('system')
      },
    })

    const handleSecurityEvent = (ev: RemoteSecurityEvent): void => {
      touchActivity()
      if (finalized) return
      const payload = ev.payload
      if (
        payload.kind === 'turnTerminal' &&
        typeof payload.errorCode === 'string' &&
        payload.errorCode.length > 0
      ) {
        if (payload.status === 'error' && !userCancelled && !interruptReason) {
          params.onEngineFailure?.({
            stage: 'remote_terminal', code: payload.errorCode, secondaryCode: state.presentationErrorCode,
          })
        }
        state.terminalErrorCode = payload.errorCode
      }
      if (payload.kind === 'usage') {
        applyUsageSecurityEvent({
          payload,
          billingMode: this.capabilities.billingMode,
          state,
          params: turnParams,
          creditGuard,
          onThreadBaselineUpdate: (next) => {
            this._threadCumulativeBaseline = next
          },
        })
        return
      }
      if (payload.kind === 'toolCallObserved' && payload.phase === 'started') {
        const toolName = this.lane.resolveClientToolName(payload.name)
        swarmBridge.activateIfSwarmTool(toolName, payload.arguments)
        applyToolCallObservedStarted({
          callId: payload.callId,
          toolName,
          arguments: payload.arguments,
          state,
          params: turnParams,
          nextOrdinal,
        })
        return
      }
      if (payload.kind === 'textDelta' && payload.delta.length > 0) {
        applyTextDeltaEvent({
          channel: payload.channel,
          delta: payload.delta,
          state,
          params: turnParams,
          nextOrdinal,
        })
      }
    }

    const settleWithReceipt = (receipt: RemoteReceiptV4, durationMs: number): void => {
      if (finalized) return
      this.emit('remote_receipt_v4', receipt)
      const turnSummary = settleTurnWithReceipt({
        receipt,
        durationMs,
        userCancelled,
        billingMode: this.capabilities.billingMode,
        engineSessionId: this._engineSessionId,
        currentThreadBaseline: this._threadCumulativeBaseline,
        state,
        params: turnParams,
        creditGuard,
        nextOrdinal,
        commitSwarmBoard: (phase) =>
          swarmBridge.commitTerminal(phase, { emitEvent: true, readDisk: true }),
        emitBilling: (event) => {
          this.emit('billing', event)
        },
        onThreadBaselineUpdate: (next) => {
          this._threadCumulativeBaseline = next
        },
      })
      finalizeWith(turnSummary)
    }

    const activeHandle: NonNullable<RemoteEngineAdapter['_activeRun']> = {
      getPartialSnapshot,
      getPendingTools: () => state.pendingToolCalls,
      hasPendingPermissions: () => pendingPermissions.size > 0,
      resolvePermission: (requestId: string, response: Record<string, unknown>) => {
        const waiter = pendingPermissions.get(requestId)
        if (!waiter || finalized) return false
        pendingPermissions.delete(requestId)
        waiter.resolve(response)
        return true
      },
      markInterrupted: (reason?: 'user' | 'system') => {
        interruptReason = reason ?? 'system'
        if (reason === 'user') userCancelled = true
        rejectPendingPermissions('TURN_INTERRUPTED')
      },
      finalizeNull: () => {
        interruptReason = 'user'
        userCancelled = true
        finalizeWith(null, { includeExecuting: true })
      },
      drainPromise: Promise.resolve(),
    }
    this._activeRun = activeHandle

    const drainPromise = (async () => {
      try {
        let validated = preValidated
        if (!validated) {
          if (typeof this.lane.ensureBindingLoaded === 'function') {
            await this.lane.ensureBindingLoaded()
          }
          remotePoolNeed(this.lane.binding.canonicalModel === this._model, 'REMOTE_MODEL_BINDING_MISMATCH')
          validated = this.lane.validateTurnSubmission(params)
        }
        // Validate the original input first (including the empty-prompt guard). Text and
        // multimodal drivers consume different fields; keep the same goal in either path.
        if (goal) {
          const content = validated.content?.slice()
          if (content) {
            // Keep full-size block lists valid, and preserve image identity for the
            // materializer's optional/inferred-MIME markers.
            const index = content.findIndex(block => block.type === 'text')
            const block = content[index]
            if (block?.type === 'text') content[index] = { type: 'text', text: `${goal}\n\n${block.text}` }
            else content.unshift({ type: 'text', text: goal })
          }
          validated = { ...validated, prompt: `${goal}\n\n${validated.prompt}`, content }
        }
        const effectiveServiceTier =
          validated.serviceTier ??
          (params.serviceTier === 'fast' || params.serviceTier === 'ultrafast'
            ? params.serviceTier
            : undefined)
        const outcome = await this.lane.executeTurn(
          {
            ...validated,
            ...(this._effortLevel ? { effort: this._effortLevel } : {}),
            ...(effectiveServiceTier ? { serviceTier: effectiveServiceTier } : {}),
          },
          {
            onNativeSession: (nativeId) => {
              admittedMs = performance.now() - timingStart
              touchActivity()
              if (!this._spawnEmitted) {
                this._spawnEmitted = true
                this.emit('spawn', { resumed: Boolean(this._initialResumeNativeId || this._nativeId) })
              }
              if (this._nativeId !== nativeId) {
                this._nativeId = nativeId
              }
              this.emit(
                'session_id',
                remoteV4ResumeId(this.executionBackend.operationId, nativeId),
              )
            },
            onAdmittedBaseline: (countersBaseline) => {
              const admittedRaw = rawUsageFromCounters(countersBaseline)
              state.turnStartBaseline = { ...admittedRaw }
              this._threadCumulativeBaseline = { ...admittedRaw }
            },
            onSubmitted: () => {
              submittedMs = performance.now() - timingStart
              resolveSubmitted()
              recordTiming('submitted', submittedMs)
              modelProgress.markCallStart()
            },
            onRenewalFailure: (error) => {
              if (!finalized && !userCancelled && !interruptReason) {
                if (error instanceof RenewTurnLeaseError && error.code === 'MODEL_CONFIG_CHANGED' &&
                    !error.retryable) leaseRejected = true
                params.onEngineFailure?.({ stage: 'renew', error })
              }
            },
            onSecurityEvent: handleSecurityEvent,
            onPermissionRequest: (request: PermissionRequest) => {
              touchActivity()
              if (finalized || userCancelled || interruptReason !== null) {
                return Promise.reject(new Error('TURN_NOT_ACTIVE'))
              }
              return new Promise<Record<string, unknown>>((resolve, reject) => {
                pendingPermissions.set(request.requestId, { resolve, reject })
                emitEvent({ kind: 'permission_request', request })
              })
            },
            onPresentationItem: (item) => {
              touchActivity()
              if (finalized) return
              applyPresentationItemEvent({
                item,
                engineName: this.engineId,
                nativeId: this._nativeId,
                requestId: params.requestId,
                state,
                params: turnParams,
                nextOrdinal,
                onEvent: emitEvent,
              })
            },
            onToolExecuting: ({ callId }) => {
              touchActivity()
              markAdapterToolExecuting(state, callId)
            },
            onToolExecuted: ({
              callId,
              clientToolName,
              result,
              queueMs,
              execMs,
              terminationReason,
            }) => {
              touchActivity()
              completeAdapterToolResult({
                callId,
                toolName: clientToolName,
                content: result.content,
                isError: result.isError,
                meta: { queueMs, execMs, terminationReason },
                state,
                finalized,
                nextOrdinal,
                onEvent: emitEvent,
              })
              swarmBridge.kickIfSwarmTool(clientToolName)
            },
          },
        )
        if (outcome.kind === 'abandoned') {
          if (this._shuttingDown) {
            reconcileTerminalDanglingTools(true)
            if (!finalized) {
              this.emit('exit', { code: 0, signal: 'SIGTERM', crashed: false })
            }
            resolveSubmitted()
            finalizeWith(null, { includeExecuting: true })
            return
          }
          if (userCancelled || interruptReason !== null) {
            reconcileTerminalDanglingTools(true)
            resolveSubmitted()
            if (!finalized) {
              emitEvent({
                kind: 'error',
                error: userCancelled ? 'Turn cancelled by user' : 'Turn cancelled before dispatch',
                ...(userCancelled ? { errorCode: 'user_cancelled' as const } : {}),
              })
            }
            finalizeWith(null, { includeExecuting: true })
            return
          }
          reconcileTerminalDanglingTools(false)
          const fenceErr = terminalCause(this.lane.fenceError ?? new Error('REMOTE_TURN_ABORTED'))
          rejectSubmitted(fenceErr)
          if (!finalized) {
            this.emit('error', fenceErr)
          }
          finalizeWith(null, { includeExecuting: false })
          return
        }
        resolveSubmitted()
        settleWithReceipt(outcome.receipt, Math.max(0, Date.now() - startedAtMs))
      } catch (err) {
        const error = terminalCause(
          this.lane.fenceError ?? (err instanceof Error ? err : new Error('REMOTE_TURN_FAILED')),
        )
        if (this._shuttingDown) {
          reconcileTerminalDanglingTools(true)
          if (!finalized) {
            this.emit('exit', { code: 0, signal: 'SIGTERM', crashed: false })
          }
          rejectSubmitted(error)
          finalizeWith(null, { includeExecuting: true })
          return
        }
        const includeExecuting = userCancelled || interruptReason !== null
        reconcileTerminalDanglingTools(includeExecuting)
        rejectSubmitted(error)
        if (!finalized) {
          this.emit('error', error)
        }
        finalizeWith(null, { includeExecuting })
      }
    })()
    activeHandle.drainPromise = drainPromise

    return {
      submitted,
      summary,
      end: () => {
        if (!finalized) {
          interruptReason ??= 'system'
          this.lane.interrupt()
          finalizeWith(null, { includeExecuting: true })
        }
      },
      getPartialSnapshot,
      getPhantomSignals: () => ({ ...DEFAULT_PHANTOM_SIGNALS }),
      get finalized() {
        return finalized
      },
      get pendingToolCalls() {
        return state.pendingToolCalls
      },
    }
  }

  interrupt(reason?: 'user' | 'system'): boolean {
    this._activeRun?.markInterrupted(reason)
    return this.lane.interrupt()
  }

  beginPlannedShutdown(): void {
    this._shuttingDown = true
    void this.lane.stopLane().catch(() => {
      // best-effort: shutdown() awaits the authoritative lane stop
    })
  }

  async shutdown(): Promise<void> {
    this._shuttingDown = true
    await this.lane.stopLane()
  }

  async detachSupersededGeneration(nextBackend: RemoteExecutionBackend): Promise<void> {
    const prev = this._shuttingDown
    this._shuttingDown = true
    try {
      await this.lane.detachSupersededGeneration(nextBackend)
    } catch (err) {
      this._shuttingDown = prev
      throw err
    }
  }

  async detachForSameBackendReplacement(nextBackend: RemoteExecutionBackend): Promise<void> {
    const prev = this._shuttingDown
    this._shuttingDown = true
    try {
      await this.lane.detachForSameBackendReplacement(nextBackend)
    } catch (err) {
      this._shuttingDown = prev
      throw err
    }
  }

  async waitForOutputDrain(): Promise<void> {
    await this._activeRun?.drainPromise.catch(() => {
      // best-effort: submission already reports failures; drain only waits for settlement
    })
  }

  get nativeSessionId(): string | null {
    return this._nativeId ? remoteV4ResumeId(this.executionBackend.operationId, this._nativeId) : null
  }

  /** Credential-decoupled pure native session ID (without `remotev4:<operationId>:` prefix). */
  get pureNativeSessionId(): string | null {
    return this._nativeId
  }

  /** Optional 64-hex capsule digest bound when restored from an orthogonal `EngineStateCapsule`. */
  get capsuleDigest(): string | null {
    return this._capsuleDigest
  }

  isResumeIdCompatible(sessionId: string): boolean {
    const parsed = parseOrthogonalResumeToken(sessionId)
    if (!parsed) return false
    if (
      parsed.legacyOperationId !== null &&
      parsed.legacyOperationId !== this.executionBackend.operationId
    ) {
      return false
    }
    return !this._nativeId || parsed.nativeSessionId === this._nativeId
  }

  clearSessionId(): void {
    this._nativeId = null
    this._capsuleDigest = null
    this._spawnEmitted = false
    this._threadCumulativeBaseline = { ...ZERO_RAW_USAGE }
  }

  setResumeSessionId(sessionId: string): void {
    const parsed = parseOrthogonalResumeToken(sessionId)
    remotePoolNeed(
      parsed !== null &&
        (parsed.legacyOperationId === null ||
          parsed.legacyOperationId === this.executionBackend.operationId) &&
        (!this._nativeId || parsed.nativeSessionId === this._nativeId),
      'REMOTE_RESUME_ID_INCOMPATIBLE',
    )
    this._nativeId ??= parsed.nativeSessionId
    if (parsed.capsuleDigest) this._capsuleDigest = parsed.capsuleDigest
  }

  setResumeUsageBaseline(countersBaseline: Readonly<Record<string, number>>): void {
    this._threadCumulativeBaseline = rawUsageFromCounters(countersBaseline)
  }

  allowMigratedResume(
    nextNativeId: string,
    baselineCounters?: Readonly<Record<string, number>>,
  ): string {
    const parsed = parseOrthogonalResumeToken(nextNativeId)
    remotePoolNeed(parsed !== null, 'REMOTE_MIGRATED_RESUME_ID_INVALID')
    this._nativeId = parsed.nativeSessionId
    this._capsuleDigest = parsed.capsuleDigest
    this._threadCumulativeBaseline = baselineCounters
      ? rawUsageFromCounters(baselineCounters)
      : { ...ZERO_RAW_USAGE }
    return remoteV4ResumeId(this.executionBackend.operationId, parsed.nativeSessionId)
  }

  requiresReopenForModel(model: string | undefined): boolean {
    const bound = this.lane.isBindingLoaded ? this.lane.binding.canonicalModel : this._model
    return model !== bound
  }

  isUserCancellationResult(summary: TurnSummary): boolean {
    return summary.terminalReason === 'aborted_streaming' || summary.stopReason === 'aborted'
  }

  setModel(model: string | undefined): void {
    const bound = this.lane.isBindingLoaded ? this.lane.binding.canonicalModel : this._model
    remotePoolNeed(model === bound, 'REMOTE_ROUTE_CHANGED_REOPEN_SESSION')
    this._model = model
  }

  get model(): string | undefined {
    return this._model
  }

  setEffortLevel(level: string | undefined): void {
    this._effortLevel = level
    this.lane.setEffortLevel(level)
  }

  get effortLevel(): string | undefined {
    return this._effortLevel
  }

  get promptPolicyFingerprint(): string | undefined {
    return this.lane.promptPolicyFingerprint
  }

  get promptIntelligentUi(): IntelligentUiApplied | undefined {
    return this.lane.promptIntelligentUi
  }

  setPromptPrivacy(policy: PromptPrivacyPolicy): void {
    this.lane.setPromptPrivacy(policy)
  }

  clearPromptPrivacy(): void {
    this.lane.clearPromptPrivacy()
  }

  assertPromptPrivacyStopped(): void {
    if (!this.lane.isPromptPrivacyStopped()) {
      throw new Error('助手隐私刷新仍在等待旧进程终结，请稍后重试。')
    }
  }

  restartForConfigChange(): Promise<void> {
    this._spawnEmitted = false
    return this.lane.recycleForConfigChange()
  }

  setTraceId(_traceId: string | undefined): void {}

  async setGoalState(goal: GoalStateSnapshot | null): Promise<void> {
    // A repository parent can differ from the actual peer. Bind to the signed DM
    // session, never a parent/delegate's ID. Paused/cleared snapshots remove the hint.
    this.goalPrompt = goal && this.executionBackend.sessionKey === `agent:${this._agentId}:webchat:dm:${goal.sessionId}`
      ? renderCcbGoalPrompt(goal)
      : ''
  }

  updateConfig(config: OpenClaudeConfig): void {
    this.lane.updateConfig(config)
  }

  setToolsets(toolsets: string[] | undefined): void {
    this.lane.setToolsets(toolsets)
  }

  get toolsets(): string[] | undefined {
    return this.lane.toolsets
  }

  setExecutionTarget(target: ExecutionTarget): void {
    remotePoolNeed(target.kind === 'local', 'REMOTE_NESTED_TARGET_UNSUPPORTED')
    this._executionTarget = target
  }

  get executionTarget(): ExecutionTarget {
    return this._executionTarget
  }

  get waitingForUserInput(): boolean {
    return this._activeRun?.hasPendingPermissions() ?? false
  }

  sendPermissionResponse(requestId: string, response: unknown): boolean {
    if (
      !this._activeRun ||
      !response ||
      typeof response !== 'object' ||
      Array.isArray(response)
    ) {
      return false
    }
    const behavior = (response as { behavior?: unknown }).behavior
    if (behavior !== 'allow' && behavior !== 'deny') {
      return false
    }
    const sent = this._activeRun.resolvePermission(requestId, response as Record<string, unknown>)
    if (sent) {
      this.lastActivityAt = Date.now()
      this.emit('activity')
    }
    return sent
  }

  getPartialSnapshot(): PartialSnapshot {
    return (
      this._activeRun?.getPartialSnapshot() ?? {
        assistantText: '',
        thinkingText: '',
        completedTools: [],
        assistantSegments: [],
        thinkingSegments: [],
        runtimeEvents: [],
      }
    )
  }

  get pendingToolCalls(): number {
    return this._activeRun?.getPendingTools() ?? 0
  }

  get isRunning(): boolean {
    return this._activeRun !== undefined && !this.lane.stopped
  }

  get hasWarmProcess(): boolean {
    return !this._shuttingDown && this._spawnEmitted && this.lane.hasWarmRemoteSession === true
  }

  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null {
    return null
  }
}
