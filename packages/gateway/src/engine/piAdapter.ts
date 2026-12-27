/**
 * Pi coding agent CLI adapter (`@earendil-works/pi-coding-agent`, `--mode rpc`).
 *
 * Thin EngineAdapter facade composing `PiRpcProcess` (JSONL RPC subprocess with strict
 * LF framing), `piProtocol.ts` (session event translation & settlement), and `piPlatform.ts`.
 */
import { piTimeoutMs } from '../gatewayRuntimeSettings.js'
import { EventEmitter } from 'node:events'
import {
  ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS,
  DEFAULT_PI_ENGINE_MODEL,
  type GoalStateSnapshot,
  piTransportModelId,
  piTransportProviderId,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { decideEngineCwd } from '../engineCwd.js'
import { createLogger } from '../logger.js'
import type { buildPromptContext } from '../promptSlots.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'
import { projectedMcpServersFingerprint, resolveProjectedMcpServers } from './mcpProjectionHelper.js'
import type { ExecutionTarget } from '../remoteTarget.js'
import type { persistRunContextSnapshot } from '../runContextPersist.js'
import {
  observeForcedUnattendedPermissionMode,
  type EngineAdapter,
  getEngineCapabilities,
  type EngineTurnRun,
  type NativeModelHandoffArtifact,
  type PermissionModeDegradationNotice,
  type TurnParams,
} from './engineAdapter.js'
import type { PartialSnapshot, TurnSummary } from './engineEvents.js'
import { refreshScopedMcpCaller } from '../callerIdentity.js'
import { ModelProgressEmitter } from './modelProgressEmitter.js'
import {
  EMPTY_PI_SIGNALS,
  type PiImageContent,
  type PiTurnContext,
  type PiTurnSettlementHost,
  classifyPiUnavailable,
  clearPiAbortTimer,
  clearPiStreamStallTimer,
  emptyUsage,
  extractPiPromptInput,
  isPiDifferentProjectResumeError,
  isPiStaleResumeError,
  normalizePiEffort,
  parsePiUsage,
  recordOf,
  renderPiToolResult,
  snapshotPiTurn,
} from './piHelpers.js'
import {
  PI_AUTH_MISSING_MESSAGE,
  PI_MEMORY_MCP_TOOLS,
  type PiPlatformProjection,
  type PiPlatformInput,
  shouldForkPiSessionForCwd,
} from './piPlatform.js'
import { finishPiTurnError, finishPiTurnSuccess, handlePiSessionEvent } from './piProtocol.js'
import { PiRpcProcess } from './piRpcProcess.js'
import type { EngineCreateOpts } from './registry.js'
import { markFirstDisplayable, startTurnTiming } from './turnTiming.js'

export { extractPiPromptInput, normalizePiEffort, type PiImageContent }

const log = createLogger({ module: 'piAdapter' })

const PI_ABORT_GRACE_DEFAULT_MS = 3_000
const PI_COMPACT_TIMEOUT_DEFAULT_MS = 60_000
const PI_STREAM_STALL_TIMEOUT_DEFAULT_MS = 150_000
const PI_FIRST_CHUNK_TIMEOUT_DEFAULT_MS = 240_000

export interface PiPreheatOptions {
  readonly reason?: string
  readonly model?: string
  readonly effort?: string
}

export interface PiSessionServices {
  readonly buildPromptContext: typeof buildPromptContext
  readonly persistRunContextSnapshot: typeof persistRunContextSnapshot
  readonly projectPiPlatform: (input: PiPlatformInput) => PiPlatformProjection
  readonly classifyError: PiTurnSettlementHost['classifyError']
}

export class PiEngineAdapter extends EventEmitter implements EngineAdapter {
  readonly engineId = 'pi'
  readonly capabilities = getEngineCapabilities(this.engineId)!

  private readonly opts: EngineCreateOpts
  private currentModel: string | undefined
  private currentEffort: string | undefined
  private currentToolsets: string[] | undefined
  private currentTarget: ExecutionTarget = { kind: 'local' }
  private traceId: string | undefined
  private platformGoal: GoalStateSnapshot | null = null

  private nativeId: string | null
  private unannouncedPreheatSessionId: string | null = null
  private preheatInFlight: Promise<string | undefined> | null = null
  private preheatGeneration = 0
  private readonly rpc: PiRpcProcess
  private projection: PiPlatformProjection | null = null
  private boundRepoBinding: { selectionVersion: number; workspaceDir: string } | null = null
  private turnSeq = 0
  private spawning = false
  private active: PiTurnContext | null = null
  private readonly settlementHost: PiTurnSettlementHost
  private readonly skipAuthPrecheck: boolean
  lastActivityAt = 0; permissionModeDegradation?: PermissionModeDegradationNotice

  constructor(opts: EngineCreateOpts, private readonly services: PiSessionServices, deps: { skipAuthPrecheck?: boolean } = {}) {
    super()
    this.opts = { ...opts }
    this.skipAuthPrecheck = deps.skipAuthPrecheck === true
    this.nativeId =
      typeof opts.resumeSessionId === 'string' && opts.resumeSessionId.trim().length > 0
        ? opts.resumeSessionId.trim()
        : null
    this.currentModel = opts.model
    this.currentEffort = opts.effortLevel
    this.currentToolsets = opts.agentToolsets
    observeForcedUnattendedPermissionMode({ adapter: this, sessionKey: opts.sessionKey, requestedMode: opts.permissionMode, warn: (m, meta) => log.warn(m, meta) })
    this.settlementHost = {
      classifyError: services.classifyError,
      clearActiveIf: (ctx) => {
        if (this.active === ctx) this.active = null
      },
      emitExternalBilling: (event) => {
        this.emit('external_billing', event)
      },
      syncStreamWatchdog: (ctx) => {
        this.syncStreamWatchdog(ctx)
      },
    }
    const onActivity = () => {
      this.lastActivityAt = Date.now()
      this.emit('activity')
    }
    this.rpc = new PiRpcProcess({
      sessionKey: opts.sessionKey,
      onActivity,
      onEvent: (type, record) => {
        const ctx = this.active
        if (!ctx || ctx.terminal || ctx.abandoned) return
        if (ctx.promptDispatched) {
          ctx.timing.once('first_rpc_event')
          if (type === 'message_update') ctx.timing.once('first_message_update')
        }
        handlePiSessionEvent(ctx, type, record, this.settlementHost, onActivity)
      },
      onParseError: (payload) => this.emit('parse_error', payload),
      onOverflow: (info) => this.emit('overflow', info),
      onProcessError: (err) => {
        if (this.spawning) return
        this.emit('error', err)
        const turn = this.active
        if (turn && !turn.terminal && !turn.abandoned) {
          finishPiTurnError(turn, `Pi process spawn error: ${err.message}`, this.settlementHost)
        }
      },
      onProcessClose: ({ code, signal, crashed, exitMessage }) => {
        if (this.spawning) return
        this.emit('exit', { code, signal, crashed })
        const turn = this.active
        if (turn && !turn.terminal && !turn.abandoned) {
          const msg = turn.streamStallDetail
            ? turn.streamStallDetail
            : turn.interrupted
              ? turn.interruptReason === 'user'
                ? 'Pi turn cancelled'
                : 'Pi turn interrupted by system'
              : exitMessage
          finishPiTurnError(turn, msg, this.settlementHost)
        }
      },
    })
  }

  start(): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Optional session-open / composer preheat (OCV5-1200):
   * Spawns the long-lived `oc-pi --mode rpc` subprocess and completes `get_state` + MCP
   * startup ahead of turn 1 with zero upstream LLM calls and zero billing.
   * Fresh session IDs remain unannounced until turn 1 claims the warm process so
   * unused preheats never pollute `_resumeMap` or `hasNativeConversationHistory`.
   */
  preheat(opts?: PiPreheatOptions): Promise<string | undefined> {
    if (this.active && !this.active.terminal && !this.active.abandoned) {
      return Promise.resolve('skipped_busy')
    }
    if (this.preheatInFlight) return this.preheatInFlight
    const generation = this.preheatGeneration
    const work = this.runPreheat(generation, opts).finally(() => {
      if (this.preheatInFlight === work) this.preheatInFlight = null
    })
    this.preheatInFlight = work
    return work
  }

  private resolveEffectiveModel(overrideModel?: string): string {
    return overrideModel?.trim() || this.currentModel?.trim() || DEFAULT_PI_ENGINE_MODEL
  }

  private async resolveLaunchContext(opts?: { model?: string; effort?: string }) {
    const model = this.resolveEffectiveModel(opts?.model)
    const provider = piTransportProviderId(model)
    const upstreamModel = piTransportModelId(model)
    const effort = normalizePiEffort(opts?.effort !== undefined ? opts.effort : this.currentEffort)

    const snapshot =
      this.opts.sessionId && this.opts.getRepoSnapshot
        ? this.opts.getRepoSnapshot(this.opts.sessionId)
        : null
    const cwdDecision = decideEngineCwd({
      agentBaseDir: this.opts.agentBaseDir,
      repoSnapshot: snapshot,
      projectBound: Boolean(this.opts.projectId),
    })
    const cwd = cwdDecision.cwd

    const assistantOrchestrator = isRegisteredAssistantOrchestrator(this.opts.sessionKey)
    const platform = await this.services.buildPromptContext({
      agentId: this.opts.agentId,
      sessionKey: this.opts.sessionKey,
      persona: this.opts.persona,
      identityCompat: this.opts.identityCompat?.assets,
      provider: 'pi',
      model,
      availableMcpTools: this.opts.config?.gateway?.accessToken
        ? assistantOrchestrator
          ? [...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS]
          : [...PI_MEMORY_MCP_TOOLS]
        : [],
      skillEvalExclude: this.opts.skillEvalExclude,
      skillEvalDraft: this.opts.skillEvalDraft,
      sessionId: typeof this.opts.sessionId === 'string' ? this.opts.sessionId : undefined,
      projectId: this.opts.projectId,
    })

    const platformContext = platform.content || ''
    // buildPromptContext already hashes these exact UTF-8 bytes.
    const contextHash = platform.contentSha256.slice(0, 16)
    const configuredMcpFp = projectedMcpServersFingerprint(
      resolveProjectedMcpServers({
        config: this.opts.config,
        effectiveProvider: this.opts.agentProvider ?? this.opts.config?.provider ?? 'pi',
        agentToolsets: this.currentToolsets,
        agentMcpServers: this.opts.agentMcpServers,
        assistantOrchestrator,
      }),
    )
    const desiredFingerprint = [
      provider,
      upstreamModel,
      effort ?? '',
      cwd,
      contextHash,
      ...(configuredMcpFp ? [`mcp:${configuredMcpFp}`] : []),
      ...(assistantOrchestrator ? ['assistant_orchestrator'] : []),
    ].join('|')

    return {
      model,
      provider,
      upstreamModel,
      effort,
      snapshot,
      cwdDecision,
      cwd,
      platform,
      platformContext,
      desiredFingerprint,
    }
  }

  private async runPreheat(
    generation: number,
    opts?: PiPreheatOptions,
  ): Promise<string | undefined> {
    const launch = await this.resolveLaunchContext({
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.effort !== undefined ? { effort: opts.effort } : {}),
    })
    if (generation !== this.preheatGeneration) return 'skipped_teardown'
    if (this.active && !this.active.terminal && !this.active.abandoned) return 'skipped_busy'

    if (this.rpc.isAlive && this.rpc.fingerprint === launch.desiredFingerprint) {
      if (!this.skipAuthPrecheck && this.projection && !this.projection.hasAuth) {
        return 'skipped_engine'
      }
      return 'already_running'
    }

    const ready = await this.ensureSpawnedProcess({
      provider: launch.provider,
      upstreamModel: launch.upstreamModel,
      effort: launch.effort,
      cwd: launch.cwd,
      platformContext: launch.platformContext,
      fingerprint: launch.desiredFingerprint,
      snapshot: launch.snapshot,
      preheat: true,
    })

    if (generation !== this.preheatGeneration) {
      if (this.rpc.isAlive) {
        await this.teardownProcess().catch(() => {})
      }
      return 'skipped_teardown'
    }
    if (ready === 'auth_missing') return 'skipped_engine'

    log.info('pi_preheated', {
      sessionKey: this.opts.sessionKey,
      reason: opts?.reason ?? 'unspecified',
      model: launch.model,
      effort: launch.effort ?? null,
      resumed: Boolean(this.nativeId),
    })
    return undefined
  }

  private createTurnContext(
    params: TurnParams,
    resolveSummary: (summary: TurnSummary | null) => void,
  ): PiTurnContext {
    let ctxRef: PiTurnContext | null = null
    const modelProgress = new ModelProgressEmitter((phase) => this.emit('model_progress', phase), {
      isFinalized: () =>
        Boolean(ctxRef && (ctxRef.terminal || ctxRef.abandoned || this.active !== ctxRef)),
    })
    const timing = startTurnTiming('pi', params, this.currentModel, this.opts.sessionKey,
      fields => log.info('engine_turn_timing', { ...fields }))
    const ctx: PiTurnContext = {
      timing,
      params: {
        ...params,
        onEvent(event) {
          markFirstDisplayable(timing, event)
          params.onEvent(event)
        },
      },
      startedAt: Date.now(),
      turnSeq: ++this.turnSeq,
      assistantText: '',
      thinkingText: '',
      assistantSegments: [],
      thinkingSegments: [],
      lastWasText: false,
      lastWasThinking: false,
      messageSeq: 0,
      streamedTextByIndex: new Map(),
      streamedThinkingByIndex: new Map(),
      toolIdByContentIndex: new Map(),
      currentCallTargetIds: new Set(),
      completedUsage: emptyUsage(),
      currentMessageUsage: emptyUsage(),
      lastEmittedTurnUsageKey: '',
      lastEmittedCallUsageKey: '',
      tools: new Map(),
      pendingToolIds: new Set(),
      executingToolIds: new Set(),
      currentMessageToolIds: new Set(),
      numTurns: 0,
      stopReason: null,
      sawAgentEnd: false,
      promptDispatched: false,
      terminal: false,
      abandoned: false,
      interrupted: false,
      interruptReason: null,
      abortFallbackTimer: null,
      inCompaction: false,
      inAutoRetryBackoff: false,
      awaitingModelStream: false,
      streamChunkSeenInMessage: false,
      streamStallTimer: null,
      streamStallDetail: null,
      errorDetail: null,
      errorKindOverride: null,
      errorClassOverride: null,
      modelProgress,
      resolveSummary,
    }
    ctxRef = ctx
    return ctx
  }

  submitTurn(params: TurnParams): EngineTurnRun {
    if (params.permissionMode !== undefined) observeForcedUnattendedPermissionMode({ adapter: this, sessionKey: this.opts.sessionKey, requestedMode: params.permissionMode, warn: (m, meta) => log.warn(m, meta) })
    let resolveSummary!: (summary: TurnSummary | null) => void
    const summary = new Promise<TurnSummary | null>((resolve) => {
      resolveSummary = resolve
    })
    const ctx = this.createTurnContext(params, resolveSummary)
    this.active = ctx
    this.lastActivityAt = Date.now()

    const submitted = this.dispatchTurn(ctx).catch((err) => {
      if (!ctx.terminal && !ctx.abandoned) {
        const message = ctx.interrupted
          ? ctx.interruptReason === 'user'
            ? 'Pi turn cancelled'
            : 'Pi turn interrupted by system'
          : err instanceof Error
            ? err.message
            : String(err)
        finishPiTurnError(ctx, message, this.settlementHost)
      }
    })

    return {
      submitted,
      summary,
      end: () => this.forceEnd(ctx),
      getPartialSnapshot: () => snapshotPiTurn(ctx),
      getPhantomSignals: () => ({ ...EMPTY_PI_SIGNALS }),
      get finalized() {
        return ctx.terminal
      },
      get pendingToolCalls() {
        return ctx.pendingToolIds.size
      },
    }
  }

  private async ensureSpawnedProcess(args: {
    provider: string
    upstreamModel: string
    effort?: string
    cwd: string
    platformContext?: string
    traceId?: string
    fingerprint: string
    snapshot: { selectionVersion: number; workspaceDir: string | null } | null
    preheat?: boolean
  }): Promise<'ok' | 'auth_missing'> {
    const skipAuthPrecheck = this.skipAuthPrecheck
    if (this.rpc.isAlive && this.rpc.fingerprint === args.fingerprint) {
      if (!skipAuthPrecheck && this.projection && !this.projection.hasAuth) return 'auth_missing'
      if (!args.preheat) refreshScopedMcpCaller(this.projection?.refreshMcpCaller)
      if (!args.preheat && this.unannouncedPreheatSessionId) {
        const pendingId = this.unannouncedPreheatSessionId
        this.unannouncedPreheatSessionId = null
        this.nativeId = pendingId
        this.emit('session_id', pendingId)
      }
      return 'ok'
    }

    if (this.rpc.isAlive) await this.teardownProcess()

    const projection = this.services.projectPiPlatform({
      sessionKey: this.opts.sessionKey,
      agentId: this.opts.agentId,
      projectId: this.opts.projectId,
      traceId: args.traceId ?? this.traceId,
      gatewayPort: this.opts.config?.gateway?.port ?? 0,
      gatewayToken: this.opts.config?.gateway?.accessToken ?? '',
      delegationDepth: this.opts.delegationDepth ?? 0,
      identityCompat: this.opts.identityCompat,
      systemHelpContextFile: this.opts.systemHelpContextFile,
      claudeCodePath: this.opts.config?.auth?.claudeCodePath,
      platformContext: args.platformContext,
      skillEvalMode: this.opts.skillEvalMode,
      skillEvalExclude: this.opts.skillEvalExclude,
      skillEvalDraft: this.opts.skillEvalDraft,
      skillTrainRunId: this.opts.skillTrainRunId,
      providerId: args.provider,
      assistantOrchestrator: isRegisteredAssistantOrchestrator(this.opts.sessionKey),
      config: this.opts.config,
      effectiveProvider: this.opts.agentProvider ?? this.opts.config?.provider ?? 'pi',
      agentToolsets: this.currentToolsets,
      agentMcpServers: this.opts.agentMcpServers,
    })

    if (!skipAuthPrecheck && !projection.hasAuth) {
      projection.cleanup()
      return 'auth_missing'
    }

    this.projection = projection
    this.boundRepoBinding =
      args.snapshot && typeof args.snapshot.workspaceDir === 'string'
        ? { selectionVersion: args.snapshot.selectionVersion, workspaceDir: args.snapshot.workspaceDir }
        : null

    const resumeId = this.nativeId
    const initialResumeMode: 'session' | 'fork' =
      resumeId && shouldForkPiSessionForCwd(projection.sessionDir, resumeId, args.cwd)
        ? 'fork'
        : 'session'
    let resumeMode: 'session' | 'fork' = initialResumeMode
    let sessionId: string | null = null
    this.spawning = true
    try {
      try {
        const started = await this.rpc.start({
          provider: args.provider,
          upstreamModel: args.upstreamModel,
          effort: args.effort,
          resumeId,
          resumeMode,
          cwd: args.cwd,
          projection,
          fingerprint: args.fingerprint,
        })
        sessionId = started.sessionId
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        if (resumeId && resumeMode === 'session' && isPiDifferentProjectResumeError(errMsg)) {
          log.warn('pi_resume_cross_cwd_fork_retry', {
            sessionKey: this.opts.sessionKey,
            resumeId,
            cwd: args.cwd,
          })
          await this.rpc.teardown().catch(() => {})
          resumeMode = 'fork'
          const retried = await this.rpc.start({
            provider: args.provider,
            upstreamModel: args.upstreamModel,
            effort: args.effort,
            resumeId,
            resumeMode,
            cwd: args.cwd,
            projection,
            fingerprint: args.fingerprint,
          })
          sessionId = retried.sessionId
        } else {
          throw err
        }
      }
    } catch (err) {
      await this.teardownProcess().catch(() => {})
      throw err
    } finally {
      this.spawning = false
    }
    if (resumeId && resumeMode === 'fork' && initialResumeMode === 'fork') {
      log.info('pi_resume_cross_cwd_forked', {
        sessionKey: this.opts.sessionKey,
        sourceResumeId: resumeId,
        forkedSessionId: sessionId,
        cwd: args.cwd,
      })
    }
    if (sessionId) {
      if (args.preheat || (!args.preheat && this.active?.interrupted)) {
        if (!resumeId || sessionId !== this.nativeId) {
          this.unannouncedPreheatSessionId = sessionId
        }
      } else {
        this.unannouncedPreheatSessionId = null
        this.nativeId = sessionId
        this.emit('session_id', sessionId)
      }
    }
    this.emit('spawn', { resumed: Boolean(resumeId), ...(args.preheat ? { preheated: true } : {}) })
    return 'ok'
  }

  private settleIfInterrupted(ctx: PiTurnContext): boolean {
    if (ctx.terminal || ctx.abandoned || this.active !== ctx) return true
    if (!ctx.interrupted) return false
    finishPiTurnError(
      ctx,
      ctx.interruptReason === 'user' ? 'Pi turn cancelled' : 'Pi turn interrupted by system',
      this.settlementHost,
    )
    return true
  }

  private async dispatchTurn(ctx: PiTurnContext): Promise<void> {
    if (this.preheatInFlight) {
      ctx.timing.once('preheat_wait')
      await this.preheatInFlight.catch(() => {})
      ctx.timing.once('preheat_done')
    }
    if (this.settleIfInterrupted(ctx)) return

    ctx.timing.once('context_start')
    const launch = await this.resolveLaunchContext()
    ctx.timing.once('context_ready')
    if (this.settleIfInterrupted(ctx)) return
    await this.services.persistRunContextSnapshot({
      descriptor: this.opts.runContext,
      applied: launch.platform.applied,
      promptContentSha256: launch.platform.contentSha256,
      frozen: launch.platform.frozenProjectContext,
      cwd: launch.cwd,
      cwdSource: launch.cwdDecision.source,
      sessionRepoOverlay: launch.cwdDecision.sessionRepoOverlay,
    })
    if (this.settleIfInterrupted(ctx)) return

    ctx.timing.once(this.rpc.isAlive && this.rpc.fingerprint === launch.desiredFingerprint
      ? 'process_reused' : 'process_cold')
    const ready = await this.ensureSpawnedProcess({
      provider: launch.provider,
      upstreamModel: launch.upstreamModel,
      effort: launch.effort,
      cwd: launch.cwd,
      platformContext: launch.platformContext,
      traceId: ctx.params.traceId,
      fingerprint: launch.desiredFingerprint,
      snapshot: launch.snapshot,
    })
    if (this.settleIfInterrupted(ctx)) return

    if (ready === 'auth_missing') {
      ctx.errorKindOverride = 'auth'
      ctx.errorClassOverride = 'auth_error'
      finishPiTurnError(ctx, PI_AUTH_MISSING_MESSAGE, this.settlementHost)
      return
    }

    ctx.timing.once('process_ready')
    const { message, images } = extractPiPromptInput(ctx.params.input, this.platformGoal)
    ctx.toolWaitBudgetMs = this.projection?.toolWaitBudgetMs
    ctx.promptDispatched = true
    ctx.timing.once('prompt_requested')
    const promptResp = await this.rpc.sendCommand(
      { type: 'prompt', message, ...(images.length > 0 ? { images } : {}) },
      piTimeoutMs('OC_PI_PROMPT_ACK_TIMEOUT_MS', 30_000),
    )
    if (ctx.terminal || ctx.abandoned || this.active !== ctx) return

    ctx.timing.once('prompt_response')
    if (promptResp.success === false) {
      if (this.settleIfInterrupted(ctx)) return
      const errMsg =
        typeof promptResp.error === 'string' && promptResp.error.trim()
          ? promptResp.error.trim()
          : 'Pi prompt command rejected'
      finishPiTurnError(ctx, errMsg, this.settlementHost)
      return
    }
    if (recordOf(promptResp.data)?.disposition === 'handled') {
      if (this.settleIfInterrupted(ctx)) return
      finishPiTurnSuccess(ctx, this.settlementHost)
      return
    }
    if (
      ctx.messageSeq === 0 &&
      ctx.executingToolIds.size === 0 &&
      !ctx.inCompaction &&
      !ctx.inAutoRetryBackoff &&
      !ctx.sawAgentEnd
    ) {
      ctx.awaitingModelStream = true
    }
    this.syncStreamWatchdog(ctx)
  }

  private syncStreamWatchdog(ctx: PiTurnContext): void {
    clearPiStreamStallTimer(ctx)
    if (ctx.terminal || ctx.abandoned || this.active !== ctx) return
    if (
      !ctx.awaitingModelStream ||
      ctx.executingToolIds.size > 0 ||
      ctx.inCompaction ||
      ctx.inAutoRetryBackoff ||
      ctx.streamStallDetail !== null
    ) {
      return
    }
    const phase: 'mid_stream' | 'awaiting_first_chunk' = ctx.streamChunkSeenInMessage
      ? 'mid_stream'
      : 'awaiting_first_chunk'
    const timeoutMs =
      phase === 'mid_stream'
        ? piTimeoutMs('OC_PI_STREAM_STALL_TIMEOUT_MS', PI_STREAM_STALL_TIMEOUT_DEFAULT_MS)
        : piTimeoutMs('OC_PI_FIRST_CHUNK_TIMEOUT_MS', PI_FIRST_CHUNK_TIMEOUT_DEFAULT_MS)
    ctx.streamStallTimer = setTimeout(() => {
      ctx.streamStallTimer = null
      this.handleStreamStallTimeout(ctx, timeoutMs, phase)
    }, timeoutMs)
  }

  private handleStreamStallTimeout(
    ctx: PiTurnContext,
    timeoutMs: number,
    phase: 'mid_stream' | 'awaiting_first_chunk',
  ): void {
    if (ctx.terminal || ctx.abandoned || this.active !== ctx) return
    if (
      !ctx.awaitingModelStream ||
      ctx.executingToolIds.size > 0 ||
      ctx.inCompaction ||
      ctx.inAutoRetryBackoff
    ) {
      return
    }
    const secs = Math.max(1, Math.round(timeoutMs / 1000))
    const detail = `UPSTREAM_TIMEOUT: Pi upstream stream timed out (${phase}, no chunks for ${secs}s)`
    ctx.streamStallDetail = detail
    ctx.errorClassOverride = 'upstream_timeout'
    log.warn('pi_stream_stall_timeout', {
      sessionKey: this.opts.sessionKey,
      phase,
      timeoutMs,
      messageSeq: ctx.messageSeq,
    })
    if (!this.rpc.isAlive) {
      finishPiTurnError(ctx, detail, this.settlementHost)
      return
    }
    this.rpc.sendAbort()
    if (!ctx.abortFallbackTimer) {
      const graceMs = piTimeoutMs('OC_PI_ABORT_GRACE_MS', PI_ABORT_GRACE_DEFAULT_MS)
      ctx.abortFallbackTimer = setTimeout(() => {
        ctx.abortFallbackTimer = null
        if (!ctx.terminal && this.rpc.isAlive) {
          log.warn('pi stream stall abort grace elapsed — escalating to process group SIGTERM', {
            sessionKey: this.opts.sessionKey,
            graceMs,
          })
          this.rpc.escalateTerminate()
        }
      }, graceMs)
    }
  }

  private forceEnd(ctx: PiTurnContext): void {
    if (ctx.terminal) return
    clearPiAbortTimer(ctx)
    clearPiStreamStallTimer(ctx)
    ctx.modelProgress.finalize()
    ctx.terminal = true
    if (this.active === ctx) this.active = null
    ctx.resolveSummary(null)
  }

  interrupt(reason: 'user' | 'system' = 'system'): boolean {
    const ctx = this.active
    if (!ctx || ctx.terminal || ctx.abandoned) return false
    clearPiStreamStallTimer(ctx)
    if (ctx.streamStallDetail) {
      ctx.streamStallDetail = null
      if (ctx.errorClassOverride === 'upstream_timeout') {
        ctx.errorClassOverride = null
      }
    }
    ctx.interrupted = true
    ctx.interruptReason = reason
    if (!ctx.promptDispatched) {
      // Do not send a no-op RPC abort or arm a SIGTERM escalation timer before `prompt`
      // has been sent. If not mid-spawn, settle immediately; if mid-spawn, `dispatchTurn`
      // will observe `ctx.interrupted` right after spawn completes and settle without prompting.
      if (!this.spawning) {
        finishPiTurnError(
          ctx,
          reason === 'user' ? 'Pi turn cancelled' : 'Pi turn interrupted by system',
          this.settlementHost,
        )
      }
      return true
    }
    if (this.rpc.isAlive) {
      this.rpc.sendAbort()
      if (!ctx.abortFallbackTimer) {
        const graceMs = piTimeoutMs('OC_PI_ABORT_GRACE_MS', PI_ABORT_GRACE_DEFAULT_MS)
        ctx.abortFallbackTimer = setTimeout(() => {
          ctx.abortFallbackTimer = null
          if (!ctx.terminal && this.rpc.isAlive) {
            log.warn('pi abort grace elapsed — escalating to process group SIGTERM', {
              sessionKey: this.opts.sessionKey,
              graceMs,
            })
            this.rpc.escalateTerminate()
          }
        }, graceMs)
      }
    } else {
      finishPiTurnError(
        ctx,
        reason === 'user' ? 'Pi turn cancelled' : 'Pi turn interrupted by system',
        this.settlementHost,
      )
    }
    return true
  }

  isUserCancellationResult(summary: TurnSummary): boolean {
    return summary.stopReason === 'interrupted' || summary.stopReason === 'aborted'
  }

  async compactForHandoff(): Promise<NativeModelHandoffArtifact> {
    if (this.active && !this.active.terminal && !this.active.abandoned) {
      throw new Error('PI_NATIVE_COMPACTION_BUSY')
    }
    if (!this.rpc.isAlive) {
      if (!this.nativeId) {
        throw new Error('MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE: no active Pi session')
      }
      const model = this.resolveEffectiveModel()
      const provider = piTransportProviderId(model)
      const upstreamModel = piTransportModelId(model)
      const effort = normalizePiEffort(this.currentEffort)
      const cwd = decideEngineCwd({
        agentBaseDir: this.opts.agentBaseDir,
        repoSnapshot: null,
        projectBound: Boolean(this.opts.projectId),
      }).cwd
      const ready = await this.ensureSpawnedProcess({
        provider,
        upstreamModel,
        effort,
        cwd,
        fingerprint: [provider, upstreamModel, effort ?? '', cwd, 'compact'].join('|'),
        snapshot: null,
      })
      if (ready === 'auth_missing') {
        throw new Error(`MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE: ${PI_AUTH_MISSING_MESSAGE}`)
      }
    }

    const compactStartedAt = Date.now()
    const resp = await this.rpc.sendCommand(
      { type: 'compact' },
      piTimeoutMs('OC_PI_COMPACT_TIMEOUT_MS', PI_COMPACT_TIMEOUT_DEFAULT_MS),
    )
    if (resp.success === false) {
      const errMsg =
        typeof resp.error === 'string' && resp.error.trim() ? resp.error.trim() : 'compact failed'
      throw new Error(`MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE: ${errMsg}`)
    }
    const summaryText =
      typeof recordOf(resp.data)?.summary === 'string'
        ? (recordOf(resp.data)!.summary as string).trim()
        : ''
    if (!summaryText) {
      throw new Error('MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE: empty compaction summary')
    }
    return { summaryText, source: 'pi', compactStartedAt }
  }

  private async teardownProcess(): Promise<void> {
    const projection = this.projection
    this.boundRepoBinding = null
    this.unannouncedPreheatSessionId = null
    await this.rpc.teardown()
    if (projection && this.projection === projection) {
      this.projection = null
      projection.cleanup()
    }
  }

  async shutdown(): Promise<void> {
    this.preheatGeneration += 1
    const turn = this.active
    if (turn) {
      turn.abandoned = true
      clearPiAbortTimer(turn)
      clearPiStreamStallTimer(turn)
    }
    await this.teardownProcess()
    if (turn && !turn.terminal) this.forceEnd(turn)
    log.debug('pi shutdown', { sessionKey: this.opts.sessionKey })
  }

  waitForOutputDrain(): Promise<void> {
    return this.rpc.waitForOutputDrain()
  }

  get nativeSessionId(): string | null {
    return this.nativeId
  }

  get hasNativeConversationHistory(): boolean {
    return Boolean(this.nativeId)
  }

  clearSessionId(): void {
    this.preheatGeneration += 1
    this.nativeId = null
    this.unannouncedPreheatSessionId = null
    this.rpc.fingerprint = null
  }

  setResumeSessionId(sessionId: string): void {
    this.preheatGeneration += 1
    const trimmed = sessionId.trim()
    this.nativeId = trimmed.length > 0 ? trimmed : null
    this.unannouncedPreheatSessionId = null
    this.rpc.fingerprint = null
  }

  needsRestartForConfigChange(changes: {
    modelChanged: boolean
    toolsetsChanged: boolean
    effortChanged: boolean
    prevEffort?: string
    nextEffort?: string
    prevModel?: string
    nextModel?: string
  }): boolean {
    const previous = changes.prevModel?.trim() || DEFAULT_PI_ENGINE_MODEL
    const next = changes.nextModel?.trim() || DEFAULT_PI_ENGINE_MODEL
    return changes.toolsetsChanged || (changes.modelChanged && previous !== next) ||
      (changes.effortChanged && normalizePiEffort(changes.prevEffort) !== normalizePiEffort(changes.nextEffort))
  }

  setModel(model: string | undefined): void {
    if (model !== this.currentModel) this.preheatGeneration += 1
    this.currentModel = model
  }

  get model(): string | undefined {
    return this.currentModel
  }

  setEffortLevel(level: string | undefined): void {
    if (level !== this.currentEffort) this.preheatGeneration += 1
    this.currentEffort = level
  }

  get effortLevel(): string | undefined {
    return this.currentEffort
  }

  setTraceId(traceId: string | undefined): void {
    this.traceId = traceId
  }

  async setGoalState(goal: GoalStateSnapshot | null): Promise<void> {
    this.platformGoal = goal
  }

  updateConfig(config: OpenClaudeConfig): void {
    this.opts.config = config
  }

  setToolsets(toolsets: string[] | undefined): void {
    this.currentToolsets = toolsets
  }

  get toolsets(): string[] | undefined {
    return this.currentToolsets
  }

  setExecutionTarget(target: ExecutionTarget): void {
    if (target.kind !== 'local') {
      log.warn('pi engine does not support remote execution target; keeping local', {
        requested: target.kind,
      })
      return
    }
    this.currentTarget = target
  }

  get executionTarget(): ExecutionTarget {
    return this.currentTarget
  }

  sendPermissionResponse(_requestId: string, _response: unknown): boolean {
    return false
  }

  getPartialSnapshot(): PartialSnapshot {
    return snapshotPiTurn(this.active)
  }

  get pendingToolCalls(): number {
    return this.active?.pendingToolIds.size ?? 0
  }

  get toolWaitUntil(): number | undefined {
    const ctx = this.active
    if (!ctx || ctx.terminal || ctx.abandoned || ctx.interrupted || !this.rpc.isAlive) return undefined
    let latest: number | undefined
    for (const id of ctx.executingToolIds) {
      const until = ctx.tools.get(id)?.waitUntil
      if (until != null && (latest === undefined || until > latest)) latest = until
    }
    return latest
  }

  get isRunning(): boolean {
    return Boolean(this.active && !this.active.terminal && !this.active.abandoned)
  }

  get hasWarmProcess(): boolean {
    return this.rpc.isAlive
  }

  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null {
    return this.boundRepoBinding
  }
}

export const _internals = {
  extractPiPromptInput,
  normalizePiEffort,
  parsePiUsage,
  renderPiToolResult,
  classifyPiUnavailable,
  isPiDifferentProjectResumeError,
  isPiStaleResumeError,
}
