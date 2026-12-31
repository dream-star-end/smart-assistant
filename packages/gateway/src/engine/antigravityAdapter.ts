import { contextFeature } from '../settings/contextGovernance.js'
import { promptAmounts, promptPrefix } from '../contracts/contextAccounting.js'
import { antigravityCliBin } from '../settings/toolProcesses.js'
import { denyNativeAtDepth } from './nativeAdmission.js'
import { renewAntigravityRouteLeaseDetailed } from './antigravityRouteRenewal.js'
import { residentSwarm } from './antigravity/residentSwarm.js'
import { systemHelpEnvironment } from '../contracts/engineSystemHelp.js'
import { markFirstDisplayable, startTurnTiming } from './turnTiming.js'
import { identityCompatEnvironment } from '@openclaude/storage/launch'
import { paths } from '@openclaude/storage/paths'
/**
 * Official Google Antigravity CLI adapter (OCV5-415, experimental, hidden).
 *
 * Thin facade preserving all public exports & platform bindings while delegating
 * stream-JSON protocol handling (`antigravity/streamProtocol.ts`) and child/swarm
 * lifecycle (`antigravity/turnLifecycle.ts`) to unidirectional submodules.
 */
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { antigravityCliModelId, DEFAULT_PROMPT_PRIVACY, effectivePromptPrivacy, type GoalStateSnapshot, type PromptPrivacyPolicy } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { ExecutionTarget } from '../remoteTarget.js'
import { observeForcedUnattendedPermissionMode, type EngineAdapter, type EngineCapabilities, type EngineTurnRun, type PermissionModeDegradationNotice, type TurnParams } from './engineAdapter.js'
import type { EngineEvent, PartialSnapshot, TurnSummary } from './engineEvents.js'
import { ModelProgressEmitter } from './modelProgressEmitter.js'
import { SubprocessRunner } from '../subprocessRunner.js'
import { launchPrompts, recordContextEvalEvent } from '../learningContextBuilder.js'
import { type EngineCreateOpts, registerEngine, registerEngineRemoteContext } from './registry.js'
import { buildCodexEnv } from './codexShared.js'
import { createLogger } from '../logger.js'
import { TURN_REAP_TAG_ENV } from '../processGroupShutdown.js'
import { decideEngineCwd } from '../engineCwd.js'
import { LocalTurnHints } from './localTurnHints.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'
import { prepareBoundedPrompt } from './boundedPrompt.js'
import { renderCcbGoalPrompt } from '../contracts/engineGoalPrompt.js'
import { promptPrivacyFingerprint } from '../contracts/enginePromptPrivacy.js'
import { bindRouteTrace } from '../telemetry/relayBindings.js'
import {
  ANTIGRAVITY_PREAMBLE, antigravityRoot, antigravitySessionBrainDir,
  projectAntigravityPlatform, type AntigravityPlatformProjection,
} from './antigravityPlatform.js'
import {
  buildAntigravityPromptInputsKey, buildAntigravitySlotHashes,
  clearAntigravityPromptState, decideAntigravityPromptElision,
} from './antigravityPromptState.js'
import { awaitLocalAntigravitySwarmSlotIfActive } from './antigravitySwarmConcurrency.js'
import { awaitPendingNativeRosterWriteAsync } from './antigravitySwarmAsyncCleanup.js'
import { applyRemoteSwarmMcpEnvToProfile, probeAntigravityRouteHeartbeat } from './antigravityDeadlockGuard.js'
import {
  ANTIGRAVITY_ERROR_STEP, ANTIGRAVITY_MAX_PROMPT_BYTES, ANTIGRAVITY_RELAY_PATH_PREFIX,
  ANTIGRAVITY_RESUMED_PREAMBLE, CONVERSATION_ID_RE, EMPTY_SIGNALS, KEEPALIVE_INTERVAL_MS,
  antigravityNodeOptions, antigravitySpawnPath, normalizeAntigravityErrorDetail, promptText,
  reconcileAntigravityTurnInputOnElision, snapshotOf, validateAntigravityRoute,
  type AntigravityDeliveryDependencies, type AntigravityRouteOverride,
  type AntigravityTimingTestHooks, type TurnContext,
} from './antigravity/types.js'
import { emitOmittedBinaryNotice, finishAntigravityError } from './antigravity/streamProtocol.js'
import {
  cleanupAntigravityTurnLaunch, commitTerminalSwarmBoard, ensureSwarmWatcher, ensureThinkingWatcher,
  forceEndAntigravityTurn, interruptAntigravityTurn, reapAntigravityTurnProcessGroupBounded,
  shutdownAntigravityTurn, stopAntigravityKeepalive, type AntigravityLifecycleHost,
} from './antigravity/turnLifecycle.js'
import {
  AntigravityComposeCache,
  buildComposePlatformFingerprint,
  sharedAntigravityTrajectoryBaselineCache,
  type ComposedPlatformContent,
} from './antigravity/turnPrepCache.js'
import {
  type AntigravityPersistentProcess,
  resolveAntigravityPersistentMode,
  shutdownAllPersistentAntigravityProcessesForTests,
} from './antigravity/persistentProcess.js'
import {
  buildAntigravityCliArgs,
  buildAntigravityPlatformInput,
  buildPersistentLaunchFingerprint,
  dispatchAntigravityTurnProcess,
  prepareNativeTrajectoryForTurn,
  runAntigravityPreheat,
  type AntigravityDispatchHost,
  type AntigravityPreheatOptions,
} from './antigravity/turnDispatch.js'

export type { AntigravityPreheatOptions }

export {
  ANTIGRAVITY_ERROR_STEP,
  ANTIGRAVITY_MAX_PROMPT_BYTES,
  ANTIGRAVITY_RELAY_PATH_PREFIX,
  ANTIGRAVITY_RESUMED_PREAMBLE,
  normalizeAntigravityErrorDetail,
  reconcileAntigravityTurnInputOnElision,
  validateAntigravityRoute,
  type AntigravityDeliveryDependencies,
  type AntigravityRouteOverride,
}

const log = createLogger({ module: 'antigravityAdapter' })
let timingTestHooks: AntigravityTimingTestHooks | null = null

function assemblePrompt(
  platformContent: string,
  input: string,
  goal: GoalStateSnapshot | null,
  opts?: { elidePlatformContext?: boolean },
): string {
  const goalText = renderCcbGoalPrompt(goal)
  if (opts?.elidePlatformContext) return `${ANTIGRAVITY_RESUMED_PREAMBLE}\n\n${goalText ? `${goalText}\n\n${input}` : input}`
  const body = platformContent ? `${platformContent}\n\n${input}` : input
  return `${ANTIGRAVITY_PREAMBLE}\n${goalText ? `${goalText}\n\n${body}` : body}`
}

export class AntigravityAdapter extends EventEmitter implements EngineAdapter {
  readonly engineId = 'antigravity'
  readonly capabilities: EngineCapabilities = {
    billingMode: 'external',
    supportsEffort: true,
    resumeKind: 'antigravity-session',
    needsServerRequestId: true,
    historyMode: 'native-resume',
    maxPromptBytes: ANTIGRAVITY_MAX_PROMPT_BYTES,
    permissionModel: 'forced-unattended',
    emitsCallUsage: false,
    emitsToolInputDeltas: false,
    supportsNativeCompact: false,
    nativeCompactMode: 'none',
    multimodalInput: 'text-only',
    supportsAdvisor: true,
    promptSlotProfile: 'antigravity',
    supportsLiteratureSlot: true,
    advisorConsultKind: 'antigravity_lease',
  }

  readonly supportsScopedMemoryHints = true
  private readonly turnHints = new LocalTurnHints()
  bindTurnRecall(...args: Parameters<NonNullable<EngineAdapter['bindTurnRecall']>>) {
    return this.turnHints.bind(this.opts, ...args)
  }
  private readonly opts: EngineCreateOpts
  private route: AntigravityRouteOverride | null = null
  private active: TurnContext | null = null
  private nativeId: string | null
  private currentModel: string | undefined
  private currentEffort: string | undefined
  private currentToolsets: string[] | undefined
  private currentTarget: ExecutionTarget = { kind: 'local' }
  private traceId: string | undefined
  private drain: Promise<void> = Promise.resolve()
  private platformGoal: GoalStateSnapshot | null = null
  private promptPolicy: PromptPrivacyPolicy = DEFAULT_PROMPT_PRIVACY
  private appliedPrivacy = promptPrivacyFingerprint(DEFAULT_PROMPT_PRIVACY, undefined)
  private readonly composeCache = new AntigravityComposeCache()
  private persistentProc: AntigravityPersistentProcess | null = null
  private preheatInFlight: Promise<void> | null = null
  private readonly lifecycleHost: AntigravityLifecycleHost
  private readonly dispatchHost: AntigravityDispatchHost
  readonly supportsReadOnly = true; lastActivityAt = 0; permissionModeDegradation?: PermissionModeDegradationNotice

  constructor(opts: EngineCreateOpts, private readonly deliveryDeps: AntigravityDeliveryDependencies = {}) {
    super()
    this.opts = { ...opts }
    this.nativeId = opts.resumeSessionId && CONVERSATION_ID_RE.test(opts.resumeSessionId) ? opts.resumeSessionId : null
    this.currentModel = opts.model
    this.currentEffort = opts.effortLevel
    this.currentToolsets = opts.agentToolsets
    observeForcedUnattendedPermissionMode({ adapter: this, sessionKey: opts.sessionKey, requestedMode: opts.permissionMode, warn: (m, meta) => log.warn(m, meta) })
    this.lifecycleHost = this.buildLifecycleHost()
    this.dispatchHost = this.buildDispatchHost()
  }

  private buildDispatchHost(): AntigravityDispatchHost {
    return {
      opts: this.opts,
      deliveryDeps: this.deliveryDeps,
      lifecycleHost: this.lifecycleHost,
      resolveHostBin: launchPrompts.resolveHostBin,
      getTimingHooks: () => timingTestHooks,
      getRoute: () => this.route,
      getNativeId: () => this.nativeId,
      getCurrentModel: () => this.currentModel,
      getCurrentEffort: () => this.currentEffort,
      getToolsets: () => this.currentToolsets,
      getTraceId: () => this.traceId,
      getActive: () => this.active,
      getPersistentProc: () => this.persistentProc,
      setPersistentProc: (proc) => { this.persistentProc = proc },
      retirePersistentProcess: (reason) => this.retirePersistentProcess(reason),
      cliBin: () => this.cliBin(),
      retireIfAborted: (ctx) => this.retireIfAborted(ctx),
      buildTurnProjection: (ctx, route, readOnly, hermeticNoTools, workspaceCwd) =>
        this.buildTurnProjection(ctx, route, readOnly, hermeticNoTools, workspaceCwd),
      buildTurnSpawnEnv: (projection, cloudCodeUrl, readOnly, hermeticNoTools, turnReapTag) =>
        this.buildTurnSpawnEnv(projection, cloudCodeUrl, readOnly, hermeticNoTools, turnReapTag),
      composePlatformContent: (repoSnapshot, availableMcpTools, cwdDecision, readOnly, overrides) =>
        this.composePlatformContent(repoSnapshot, availableMcpTools, cwdDecision, readOnly, overrides),
      emitSpawnEvent: (payload) => { this.emit('spawn', payload) },
    }
  }

  private buildLifecycleHost(): AntigravityLifecycleHost {
    return {
      delegates: residentSwarm.delegates,
      sessionKey: this.opts.sessionKey,
      deliveryDeps: this.deliveryDeps,
      getTimingHooks: () => timingTestHooks,
      ensureSwarmWatcher: (ctx, id) => ensureSwarmWatcher(ctx, id, this.lifecycleHost),
      ensureThinkingWatcher: (ctx, id) => ensureThinkingWatcher(ctx, id, this.lifecycleHost),
      stopKeepalive: (ctx) => stopAntigravityKeepalive(ctx),
      commitTerminalSwarmBoard: (ctx, phase, opts) => commitTerminalSwarmBoard(ctx, phase, opts, this.lifecycleHost.delegates),
      reapTurnProcessGroupBounded: (ctx, opts) => reapAntigravityTurnProcessGroupBounded(ctx, timingTestHooks, opts),
      commitNativeId: (conversationId) => {
        this.nativeId = conversationId
        this.emit('session_id', conversationId)
      },
      emitAdapterEvent: (event, payload) => { this.emit(event, payload) },
      getActive: () => this.active,
      clearActiveIf: (ctx) => { if (this.active === ctx) this.active = null },
      getDrain: () => this.drain,
      markActivity: () => {
        this.lastActivityAt = Date.now()
        this.emit('activity')
      },
      injectSwarmDirective: residentSwarm.postStallAlert,
      renewRouteLease: renewAntigravityRouteLeaseDetailed,
    }
  }

  start(): Promise<void> { return Promise.resolve() }

  /**
   * Optional session-open / resume preheat (OCV5-1133 Wave 2 + Wave 3):
   * - Always warms prompt-context composition, CLI binary SHA-256 verification, and
   *   resumed trajectory baseline caches with zero upstream LLM calls.
   * - When a valid route is available (via `opts.route` or prior `setAntigravityRoute`)
   *   and persistent mode is enabled, also spawns the warm persistent CLI process to
   *   complete CLI + MCP handshake ahead of turn 1.
   */
  preheat(opts?: AntigravityPreheatOptions): Promise<void> {
    if (this.active && !this.active.terminal && !this.active.abandoned) return Promise.resolve()
    if (this.preheatInFlight) return this.preheatInFlight
    const work = runAntigravityPreheat(this.dispatchHost, opts).finally(() => {
      if (this.preheatInFlight === work) this.preheatInFlight = null
    })
    this.preheatInFlight = work
    return work
  }

  private async retirePersistentProcess(reason: string): Promise<void> {
    const proc = this.persistentProc
    if (!proc || proc.isBusy) return
    this.persistentProc = null
    await proc.retireAndShutdown(reason)
  }

  get persistentProcessPid(): number | null {
    return this.persistentProc?.isAlive ? (this.persistentProc.pid ?? null) : null
  }

  setAntigravityRoute(route: AntigravityRouteOverride | null | undefined): void {
    this.route = route ? { ...route } : null
  }

  getActiveSwarmTarget(): { brainDir: string; conversationId: string } | null {
    const convId = this.active?.conversationId ?? this.active?.requestedConversationId ?? this.nativeId
    if (!convId || !CONVERSATION_ID_RE.test(convId)) return null
    const brainDir =
      this.active?.projection?.sessionBrainDir ??
      antigravitySessionBrainDir(antigravityRoot(), this.opts.sessionKey)
    return { brainDir, conversationId: convId }
  }

  private createTurnContext(params: TurnParams, resolveSummary: (summary: TurnSummary | null) => void): TurnContext {
    let ctxRef: TurnContext | null = null
    const modelProgress = new ModelProgressEmitter(
      (phase) => this.emit('model_progress', phase),
      { isFinalized: () => Boolean(ctxRef && (ctxRef.terminal || ctxRef.abandoned || this.active !== ctxRef)) },
    )
    const timing = startTurnTiming('antigravity', params, this.currentModel, this.opts.sessionKey,
      fields => log.info('engine_turn_timing', { ...fields }))
    const wrappedParams: TurnParams = {
      ...params,
      onEvent: (event: EngineEvent) => {
        markFirstDisplayable(ctxRef?.timing ?? timing, event)
        if (event.kind === 'block') {
          if (event.block.kind === 'thinking') {
            modelProgress.markThinkingStart()
          } else if (
            event.block.kind === 'tool_use' ||
            (event.block.kind === 'text' && Boolean(ctxRef && (ctxRef.sawOutput || ctxRef.stdoutEvents > 0)))
          ) {
            modelProgress.markContentOrTool()
          }
        } else if (event.kind === 'tool_use_detected') {
          modelProgress.markContentOrTool()
        } else if (event.kind === 'final' || event.kind === 'error') {
          modelProgress.finalize()
        }
        params.onEvent(event)
      },
    }
    const ctx: TurnContext = {
      timing,
      params: wrappedParams, startedAt: Date.now(), proc: null, projection: null,
      assistantText: '', answerText: '', assistantSegments: [], lastWasText: false,
      thinkingText: '', thinkingSegments: [], lastWasThinking: false,
      streamThinkingByStep: new Map(), thinkingWatcher: null, maxObservedStepIndex: null,
      persistentTurn: false, persistentRelease: null, persistentRetire: null,
      tools: new Map(), toolStartedAt: new Map(), boundedFileToolStartedAt: new Map(), pendingToolIds: new Set(),
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 },
      stderr: '', conversationId: null, initConversationId: null, resultConversationId: null, requestedConversationId: null,
      settling: false, settlingDone: null, nativeBinding: null, nativeRecovery: null,
      sawResult: false, pendingResult: null, resultTimer: null, keepalive: null,
      routeToken: null, routeRenewAt: 0, credRenewAt: Date.now(), routeRenewBusy: false, routeRenewRevokedCount: 0, routeRenewFailureCount: 0,
      deadlockTerminating: false, interruptSignaled: false, interruptSnapDone: null, deadlockReapDone: null,
      processTreeSnapshot: null, turnReapTag: randomUUID(), releaseRelayTrace: null,
      sawOutput: false, terminal: false, deliveredSuccess: false, procClosed: false,
      abandoned: false, interrupted: false, interruptReason: null, errorDetail: null,
      firstOwnStepIndex: null, usageSteps: new Set(), inputBytes: 0, stdoutEvents: 0, stepEvents: 0, resultResponseBytes: 0,
      preludeErrorDetail: null, trailingErrorStep: false, trailingErrorDetail: null, ownErrorStep: false,
      resumedLaunch: false, elidedPlatformContext: false, promptInputsKey: null, promptSlotHashes: null,
      exitCode: null, awaitingExitSince: null, swarmWatcher: null, unregisterSwarmWake: null, swarmBlockId: null, swarmEventOrdinal: undefined,
      swarmCommitted: false, lastEmittedSwarmSnapshot: null,
      workerUsageDelta: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 },
      releaseSwarmSlot: null, workspaceCwd: null, toolBackfiller: null, resolveSummary, resolveDrain: null,
    }
    ctxRef = ctx
    this.turnProgressByCtx.set(ctx, modelProgress)
    return ctx
  }

  private readonly turnProgressByCtx = new WeakMap<TurnContext, ModelProgressEmitter>()

  submitTurn(params: TurnParams): EngineTurnRun {
    if (params.permissionMode !== undefined) observeForcedUnattendedPermissionMode({ adapter: this, sessionKey: this.opts.sessionKey, requestedMode: params.permissionMode, warn: (m, meta) => log.warn(m, meta) })
    let resolveSummary!: (summary: TurnSummary | null) => void
    const summary = new Promise<TurnSummary | null>((resolve) => { resolveSummary = resolve })
    const ctx = this.createTurnContext(params, resolveSummary)
    this.active = ctx
    this.lastActivityAt = Date.now()
    this.drain = new Promise<void>((resolve) => { ctx.resolveDrain = resolve })
    const submitted = this.spawnTurn(ctx).catch((err) => {
      void cleanupAntigravityTurnLaunch(ctx, this.opts.sessionKey)
      const alreadySettled = ctx.terminal || ctx.abandoned
      if (!alreadySettled) {
        this.turnProgressByCtx.get(ctx)?.finalize()
        finishAntigravityError(ctx, String((err as Error)?.message ?? err), this.lifecycleHost)
        if (this.active === ctx) this.active = null
      }
      ctx.resolveDrain?.()
      ctx.resolveDrain = null
      if (alreadySettled) return
      throw err
    })
    return {
      submitted,
      summary,
      end: () => {
        this.turnProgressByCtx.get(ctx)?.finalize()
        forceEndAntigravityTurn(ctx, this.lifecycleHost)
      },
      getPartialSnapshot: () => snapshotOf(ctx),
      getPhantomSignals: () => ({ ...EMPTY_SIGNALS }),
      get finalized() { return ctx.terminal },
      get pendingToolCalls() { return ctx.pendingToolIds.size },
    }
  }

  private cliBin(): string {
    return antigravityCliBin() ??
      (existsSync('/usr/local/bin/antigravity') ? '/usr/local/bin/antigravity' : 'antigravity')
  }

  private retireIfAborted(ctx: TurnContext): boolean {
    if (!ctx.terminal && !ctx.abandoned) return false
    void cleanupAntigravityTurnLaunch(ctx, this.opts.sessionKey)
    ctx.resolveDrain?.()
    ctx.resolveDrain = null
    return true
  }

  private buildTurnProjection(
    ctx: TurnContext,
    route: AntigravityRouteOverride,
    readOnly: boolean,
    hermeticNoTools: boolean,
    workspaceCwd: string,
  ): AntigravityPlatformProjection {
    const platformInput = buildAntigravityPlatformInput(this.dispatchHost, route, readOnly, hermeticNoTools, workspaceCwd, {
      traceId: ctx.params.traceId,
      consultTurn: ctx.params.consultTurn,
      turnKey: ctx.params.turnKey,
      swarmPlaybookPolicy: ctx.params.antigravitySwarmCompaction?.playbookPolicy,
    })
    const projection = projectAntigravityPlatform(platformInput)
    ctx.projection = projection
    log.info('antigravity CLI credential projected', {
      sessionKey: this.opts.sessionKey,
      traceId: ctx.params.traceId,
      admittedTokenExpiresAt: route.accessTokenExpiresAt,
      cliTokenFileExpiry: projection.cliTokenFileExpiry,
    })
    return projection
  }

  private async prepareBoundedTurnLine(
    ctx: TurnContext,
    projection: AntigravityPlatformProjection,
    composed: Awaited<ReturnType<AntigravityAdapter['composePlatformContent']>>,
    cwd: string,
    hermeticNoTools: boolean,
  ): Promise<string> {
    ctx.requestedConversationId = this.nativeId
    ctx.promptInputsKey = hermeticNoTools ? null : composed.inputsKey
    ctx.promptSlotHashes = hermeticNoTools ? null : composed.slotHashes
    const conversationsDir = join(projection.root, 'home', '.gemini', 'antigravity-cli', 'conversations')
    const elideDecision = hermeticNoTools
      ? { elide: false, reason: 'read_only_turn' as const, changedSlots: undefined }
      : decideAntigravityPromptElision({
          openClaudeHome: dirname(projection.root),
          antigravityRootDir: projection.root,
          conversationsDir,
          sessionKey: this.opts.sessionKey,
          requestedConversationId: ctx.requestedConversationId,
          inputsKey: composed.inputsKey,
          slotHashes: composed.slotHashes,
        })
    ctx.elidedPlatformContext = !hermeticNoTools && Boolean(ctx.requestedConversationId) && elideDecision.elide
    const decisionKind = ctx.elidedPlatformContext ? 'elide_resumed' : 'full_inject'
    const changedSlots = elideDecision.changedSlots ?? []
    log.info('antigravity_prompt_context_mode', {
      sessionKey: this.opts.sessionKey, traceId: ctx.params.traceId, conversationId: ctx.requestedConversationId,
      decision: decisionKind, reason: elideDecision.reason, changedSlots,
      savedBytes: ctx.elidedPlatformContext ? composed.totalBytes : 0,
    })
    recordContextEvalEvent({
      eventKind: 'prompt_context_decision', sessionKey: this.opts.sessionKey, agentId: this.opts.agentId,
      traceId: ctx.params.traceId, engine: this.engineId, model: this.currentModel,
      decision: decisionKind, reason: elideDecision.reason,
      ...(changedSlots.length > 0 ? { changedSlots } : {}),
      ...(contextFeature('accounting')
        ? { ...promptAmounts(composed.content), staticPrefixSha256: promptPrefix(composed.content).staticPrefixSha256 }
        : { staticPrefixSha256: composed.contentSha256 ?? undefined, totalBytes: composed.totalBytes, tokensEstimate: Math.ceil(composed.totalBytes / 4) }),
    })
    const stdinLine = (input: string): string =>
      `${JSON.stringify({
        event: 'user',
        message: { content: assemblePrompt(composed.content, input, this.platformGoal, { elidePlatformContext: ctx.elidedPlatformContext }) },
      })}\n`
    const input = reconcileAntigravityTurnInputOnElision(
      promptText(ctx.params.input), ctx.elidedPlatformContext, elideDecision.reason, ctx.params.antigravitySwarmCompaction,
    )
    return prepareBoundedPrompt({
      input: this.turnHints.append(input, ctx.params, suffix =>
        Buffer.byteLength(stdinLine(input + suffix)) <= ANTIGRAVITY_MAX_PROMPT_BYTES),
      serialize: stdinLine, maxBytes: ANTIGRAVITY_MAX_PROMPT_BYTES,
      cwd, engine: this.engineId, sessionKey: this.opts.sessionKey,
      onEvent: (event) => {
        if (event.kind === 'context_compacted') {
          recordContextEvalEvent({
            eventKind: 'context_compacted', sessionKey: this.opts.sessionKey, agentId: this.opts.agentId,
            traceId: ctx.params.traceId, engine: event.compaction.engine ?? this.engineId, model: this.currentModel,
            compactionScope: event.compaction.scope, compactionStrategy: event.compaction.strategy,
            beforeBytes: event.compaction.beforeBytes, afterBytes: event.compaction.afterBytes,
            beforeTokens: event.compaction.beforeTokens, afterTokens: event.compaction.afterTokens,
            droppedEntries: event.compaction.droppedEntries,
          })
        }
        if (!ctx.terminal) ctx.params.onEvent(event)
      },
    })
  }

  private async spawnTurn(ctx: TurnContext): Promise<void> {
    const hermeticNoTools = this.opts.hermeticNoTools === true
    const readOnly = ctx.params.readOnly === true || hermeticNoTools
    const route = validateAntigravityRoute(this.route)
    ctx.timing.once('route_validated')
    const cliModel = antigravityCliModelId(this.currentModel, this.currentEffort)
    if (!cliModel) throw new Error(`ANTIGRAVITY_MODEL_UNSUPPORTED: ${String(this.currentModel)}`)
    emitOmittedBinaryNotice(ctx)

    const repoSnapshot = this.opts.sessionId && this.opts.getRepoSnapshot ? this.opts.getRepoSnapshot(this.opts.sessionId) : null
    const cwdDecision = decideEngineCwd({
      agentBaseDir: this.opts.agentBaseDir,
      repoSnapshot,
      projectBound: Boolean(this.opts.projectId),
    })
    const bin = this.cliBin()
    const persistentEligible =
      resolveAntigravityPersistentMode() === 'on' &&
      !readOnly &&
      !hermeticNoTools &&
      !ctx.params.consultTurn
    const platformInput = buildAntigravityPlatformInput(this.dispatchHost, route, readOnly, hermeticNoTools, cwdDecision.cwd, {
      traceId: ctx.params.traceId,
      consultTurn: ctx.params.consultTurn,
      turnKey: ctx.params.turnKey,
      swarmPlaybookPolicy: ctx.params.antigravitySwarmCompaction?.playbookPolicy,
    })
    const persistentFingerprint = persistentEligible
      ? buildPersistentLaunchFingerprint(bin, cliModel, cwdDecision.cwd, platformInput)
      : null

    const reusablePersistent =
      persistentEligible && persistentFingerprint && this.persistentProc?.canServe(persistentFingerprint, this.nativeId)
        ? this.persistentProc
        : null

    if (persistentEligible && !reusablePersistent && this.persistentProc && !this.persistentProc.isBusy) {
      await this.retirePersistentProcess('launch_fingerprint_changed')
      if (this.retireIfAborted(ctx)) return
    }

    const projection = reusablePersistent
      ? reusablePersistent.projection
      : this.buildTurnProjection(ctx, route, readOnly, hermeticNoTools, cwdDecision.cwd)
    ctx.projection = projection
    ctx.timing.once('context_start')
    const composed = await this.composePlatformContent(repoSnapshot, projection.advertisedMcpTools, cwdDecision, readOnly)
    if (this.retireIfAborted(ctx)) return
    const line = await this.prepareBoundedTurnLine(ctx, projection, composed, cwdDecision.cwd, hermeticNoTools)
    if (this.retireIfAborted(ctx)) return

    const conversationsDir = join(projection.root, 'home', '.gemini', 'antigravity-cli', 'conversations')
    ctx.timing.once('context_ready')
    ctx.nativeBinding = await prepareNativeTrajectoryForTurn(this.dispatchHost, ctx, bin, conversationsDir, line)
    if (this.retireIfAborted(ctx)) return
    if (ctx.requestedConversationId && ctx.nativeBinding.baseline === null) {
      log.warn('antigravity resume baseline unavailable; using stdout only', {
        sessionKey: this.opts.sessionKey,
        reason: ctx.nativeBinding.reason,
      })
      // Never recover from unanchored SQLite rows. Stream attribution still
      // requires a user_input boundary for a resumed launch.
      ctx.nativeBinding = null
    }
    const args = buildAntigravityCliArgs(cliModel, ctx.requestedConversationId)
    ctx.workspaceCwd = cwdDecision.cwd
    ctx.routeToken = route.routeToken
    ctx.routeRenewAt = Date.now()
    ctx.releaseRelayTrace = bindRouteTrace(route.routeToken, this.traceId, () => {
      if (!ctx.terminal) ctx.generationTooLarge = true
    })
    ctx.timing.once('slot_wait')
    await awaitLocalAntigravitySwarmSlotIfActive({
      compactionMode: readOnly ? undefined : ctx.params.antigravitySwarmCompaction?.appliedMode,
      keepaliveMs: timingTestHooks?.keepaliveMs ?? KEEPALIVE_INTERVAL_MS,
      renewRouteIntervalMs: timingTestHooks?.routeRenewMs ?? 60_000,
      ...(projection.localSwarmMaxConcurrent !== undefined ? { maxConcurrent: projection.localSwarmMaxConcurrent } : {}),
      onStatus: (detail) => ctx.params.onEvent({ kind: 'turn_status', status: { status: 'working', detail } }),
      onHeartbeat: () => { this.lastActivityAt = Date.now(); this.emit('activity') },
      onRenewRoute: async () => {
        ctx.routeRenewAt = Date.now(); ctx.credRenewAt = ctx.routeRenewAt; void ctx.projection?.refreshTurnCredentials?.(ctx.routeRenewAt)
        return probeAntigravityRouteHeartbeat(route.routeToken, renewAntigravityRouteLeaseDetailed, timingTestHooks?.renewRoute)
      },
      onRenewWarn: (outcome) => {
        log.warn('antigravity queued route renewal transient failure; proceeding', {
          sessionKey: this.opts.sessionKey, traceId: ctx.params.traceId, outcome,
        })
      },
      setRelease: (fn) => { ctx.releaseSwarmSlot = fn },
    })
    if (this.retireIfAborted(ctx)) return
    ctx.timing.once('slot_ready')
    await awaitPendingNativeRosterWriteAsync(projection.sessionBrainDir, ctx.requestedConversationId)
    if (this.retireIfAborted(ctx)) return

    await dispatchAntigravityTurnProcess({
      host: this.dispatchHost,
      ctx,
      route,
      platformInput,
      bin,
      args,
      cwd: cwdDecision.cwd,
      line,
      readOnly,
      hermeticNoTools,
      persistentEligible,
      persistentFingerprint,
      reusablePersistent,
    })
  }

  private buildTurnSpawnEnv(
    projection: AntigravityPlatformProjection,
    cloudCodeUrl: string,
    readOnly: boolean,
    hermeticNoTools: boolean,
    turnReapTag: string,
  ): NodeJS.ProcessEnv {
    const isolatedEnv = buildCodexEnv()
    const stripPrefixes = ['GEMINI_', 'GOOGLE_', 'AGY_', 'CODEX_', 'OPENCLAUDE_TOOL_BROKER_', 'OC_TOOL_BROKER_']
    for (const key of Object.keys(isolatedEnv)) {
      if (stripPrefixes.some((p) => key.startsWith(p))) delete isolatedEnv[key]
    }
    return {
      ...systemHelpEnvironment(this.opts.systemHelpContextFile, this.opts.config.gateway.port),
      ...isolatedEnv,
      NODE_OPTIONS: antigravityNodeOptions(isolatedEnv.NODE_OPTIONS),
      PATH: antigravitySpawnPath(projection.hostPathDir), HOME: projection.launchHome, XDG_CACHE_HOME: projection.cacheDir,
      ...(projection.hostPathDir ? { BASH_ENV: join(projection.launchHome, '.profile') } : {}),
      OC_AGENT_ID: this.opts.agentId, OPENCLAUDE_AGENT_ID: this.opts.agentId, ...identityCompatEnvironment(this.opts.identityCompat),
      OC_SESSION_KEY: this.opts.sessionKey, OPENCLAUDE_SESSION_KEY: this.opts.sessionKey, OPENCLAUDE_ENGINE: 'antigravity',
      [TURN_REAP_TAG_ENV]: turnReapTag,
      ...(denyNativeAtDepth(this.opts.delegationDepth) ? { OC_AGY_NATIVE_LEAF: '1' } : {}),
      OPENCLAUDE_DELEGATION_DEPTH: String(this.opts.delegationDepth ?? 0), OPENCLAUDE_HOME: projection.openClaudeHome,
      ...(this.opts.projectId ? { OPENCLAUDE_PROJECT_ID: this.opts.projectId } : {}),
      ...(projection.baselineSkillsDir ? { OPENCLAUDE_BASELINE_SKILLS_DIR: projection.baselineSkillsDir } : {}),
      ...(this.opts.skillEvalExclude ? { OPENCLAUDE_SKILL_EVAL_EXCLUDE: this.opts.skillEvalExclude } : {}),
      ...(this.opts.skillEvalDraft ? { OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: this.opts.skillEvalDraft.name, OPENCLAUDE_SKILL_EVAL_DRAFT_DIR: this.opts.skillEvalDraft.dir } : {}),
      ...(projection.delegateContextFile ? { OPENCLAUDE_GATEWAY_PORT: String(this.opts.config.gateway.port), OPENCLAUDE_DELEGATE_CONTEXT_FILE: projection.delegateContextFile } : {}),
      CLOUD_CODE_URL: cloudCodeUrl, AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(readOnly ? { OC_READ_ONLY_TURN: '1' } : {}),
      ...(hermeticNoTools ? { OC_HERMETIC_NO_TOOLS: '1' } : {}),
      ...(this.traceId ? { OPENCLAUDE_TRACE_ID: this.traceId } : {}),
    }
  }

  private async composePlatformContent(
    repoSnapshot: ReturnType<NonNullable<EngineCreateOpts['getRepoSnapshot']>> | null,
    availableMcpTools: string[],
    cwdDecision: ReturnType<typeof decideEngineCwd>,
    readOnly = false,
    overrides?: { model?: string; effort?: string },
  ): Promise<ComposedPlatformContent> {
    const model = overrides?.model ?? this.currentModel
    const effort = overrides?.effort ?? this.currentEffort
    const hermeticNoTools = this.opts.hermeticNoTools === true
    const assistantOrchestrator = isRegisteredAssistantOrchestrator(this.opts.sessionKey)
    const memFp = launchPrompts.memoryFingerprint(this.opts.agentId, this.opts.sessionKey)
    const openClaudeHome = dirname(antigravityRoot())
    const promptPolicy = this.promptPolicy
    const cacheFingerprint = buildComposePlatformFingerprint({
      promptPolicy,
      assetPaths: paths,
      openClaudeHome,
      agentId: this.opts.agentId,
      sessionKey: this.opts.sessionKey,
      sessionId: typeof this.opts.sessionId === 'string' ? this.opts.sessionId : undefined,
      projectId: this.opts.projectId,
      persona: this.opts.persona,
      model,
      effort,
      readOnly,
      hermeticNoTools,
      assistantOrchestrator,
      cwd: cwdDecision.cwd,
      cwdSource: cwdDecision.source,
      sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
      availableMcpTools,
      toolsets: this.currentToolsets,
      identityCompatFingerprint: this.opts.identityCompat?.fingerprint,
      repoSnapshot,
      skillEvalMode: this.opts.skillEvalMode,
      skillEvalExclude: this.opts.skillEvalExclude,
      skillEvalDraft: this.opts.skillEvalDraft,
      memoryInstructionsFingerprint: memFp,
    })
    const cached = this.composeCache.get(cacheFingerprint)
    if (cached) {
      log.debug('prompt_context_cache_hit', {
        sessionKey: this.opts.sessionKey,
        agentId: this.opts.agentId,
        prompt_bytes: cached.totalBytes,
        prompt_sha256: cached.contentSha256?.slice(0, 12),
      })
      return cached
    }
    try {
      const { platform, persistRunContextSnapshot } = await launchPrompts.native({
        engine: 'antigravity', opts: this.opts, model, repoSnapshot, availableMcpTools, promptPolicy,
      })
      const runContextKey = createHash('sha256')
        .update(
          JSON.stringify([
            this.opts.runContext ?? null,
            platform.contentSha256 ?? null,
            cwdDecision.cwd,
            cwdDecision.source,
            cwdDecision.sessionRepoOverlay ?? null,
          ]),
          'utf8',
        )
        .digest('hex')
      if (this.composeCache.shouldPersistRunContext(runContextKey)) {
        await persistRunContextSnapshot({
          descriptor: this.opts.runContext, cwd: cwdDecision.cwd, cwdSource: cwdDecision.source,
          sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
        })
        this.composeCache.markRunContextPersisted(runContextKey)
      }
      const content = platform.content || ''
      const inputsKeyArgs = {
        agentId: this.opts.agentId, projectId: this.opts.projectId,
        sessionId: typeof this.opts.sessionId === 'string' ? this.opts.sessionId : undefined,
        cwd: cwdDecision.cwd, cwdSource: cwdDecision.source, sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
        availableMcpTools: [
          ...availableMcpTools,
          ...(this.currentToolsets ?? []).map((t) => `toolset:${t}`),
          readOnly ? 'mode:readOnly' : 'mode:rw',
          ...(assistantOrchestrator ? ['mode:assistant_orchestrator'] : []),
        ],
        identityCompatFingerprint: this.opts.identityCompat?.fingerprint, repoSnapshot,
        skillEvalMode: this.opts.skillEvalMode, skillEvalExclude: this.opts.skillEvalExclude,
        skillEvalDraft: this.opts.skillEvalDraft, intelligentUi: platform.intelligentUi,
        promptPolicyFingerprint: platform.promptPolicyFingerprint, frozenProjectContext: platform.frozenProjectContext,
        applied: platform.applied, memoryInstructionsFingerprint: memFp,
      }
      const totalBytes = Buffer.byteLength(content, 'utf8')
      const contentSha256 = platform.contentSha256 || createHash('sha256').update(content, 'utf8').digest('hex')
      log.info('prompt_context_built', {
        sessionKey: this.opts.sessionKey, agentId: this.opts.agentId, backend: 'antigravity',
        prompt_bytes: totalBytes, prompt_sha256: contentSha256.slice(0, 12),
      })
      const result: ComposedPlatformContent = {
        content,
        inputsKey: buildAntigravityPromptInputsKey(inputsKeyArgs),
        slotHashes: buildAntigravitySlotHashes(inputsKeyArgs),
        contentSha256,
        totalBytes,
      }
      // A timed-out preheat must not replace the next turn's authorized cache.
      if (this.promptPolicy === promptPolicy) {
        this.appliedPrivacy = promptPrivacyFingerprint(promptPolicy, this.opts.sessionId)
        this.composeCache.set(cacheFingerprint, result)
      }
      return result
    } catch {
      if (this.opts.identityCompat?.assets) throw new Error('COMPAT_CONFIG_CONFLICT: identity prompt assembly failed')
      let persona = ''
      if (this.opts.persona) {
        try { persona = readFileSync(this.opts.persona, 'utf8').trim() } catch { persona = '' }
      }
      return { content: persona, inputsKey: null, slotHashes: null, contentSha256: null, totalBytes: Buffer.byteLength(persona, 'utf8') }
    }
  }

  interrupt(reason: 'user' | 'system' = 'system'): boolean {
    return interruptAntigravityTurn(this.active, reason, this.lifecycleHost)
  }

  async shutdown(): Promise<void> {
    await shutdownAntigravityTurn(this.active, this.lifecycleHost)
    await this.retirePersistentProcess('adapter_shutdown')
  }

  waitForOutputDrain(): Promise<void> { return this.drain }
  get nativeSessionId(): string | null { return this.nativeId }
  isResumeIdCompatible(sessionId: string): boolean { return CONVERSATION_ID_RE.test(sessionId) }
  clearSessionId(): void {
    const prev = this.nativeId
    this.nativeId = null
    this.composeCache.invalidate()
    if (prev) sharedAntigravityTrajectoryBaselineCache.invalidate(prev)
    clearAntigravityPromptState(antigravityRoot(), this.opts.sessionKey)
    void this.retirePersistentProcess('session_cleared')
  }
  setResumeSessionId(sessionId: string): void {
    const valid = CONVERSATION_ID_RE.test(sessionId) ? sessionId : null
    if (!valid) clearAntigravityPromptState(antigravityRoot(), this.opts.sessionKey)
    if (valid !== this.nativeId) {
      if (this.nativeId) sharedAntigravityTrajectoryBaselineCache.invalidate(this.nativeId)
      this.composeCache.invalidate()
      void this.retirePersistentProcess('resume_session_changed')
    }
    this.nativeId = valid
  }
  needsRestartForConfigChange(changes: { modelChanged: boolean; toolsetsChanged: boolean; effortChanged: boolean }): boolean {
    // No --effort flag. If effort selects a different --model variant,
    // spawnTurn's effective launch fingerprint retires the old process.
    return changes.modelChanged || changes.toolsetsChanged
  }

  setModel(model: string | undefined): void {
    if (model !== this.currentModel) this.composeCache.invalidate()
    this.currentModel = model
  }
  get model(): string | undefined { return this.currentModel }
  setEffortLevel(level: string | undefined): void {
    if (level !== this.currentEffort) this.composeCache.invalidate()
    this.currentEffort = level
  }
  get effortLevel(): string | undefined { return this.currentEffort }
  get promptPolicyFingerprint(): string { return this.appliedPrivacy }
  setPromptPrivacy(policy: PromptPrivacyPolicy): void {
    // Admission is serialized. Never let an overlapping preheat retire a live turn.
    if (this.active && !this.active.terminal && !this.active.abandoned) throw new Error('SESSION_BUSY')
    this.promptPolicy = effectivePromptPrivacy(policy, this.opts.sessionId)
  }
  clearPromptPrivacy(): void { this.promptPolicy = DEFAULT_PROMPT_PRIVACY }
  assertPromptPrivacyStopped(): void {
    if (this.isRunning || this.hasWarmProcess) throw new Error('助手隐私刷新仍在等待旧进程终结，请稍后重试。')
  }
  setTraceId(traceId: string | undefined): void { this.traceId = traceId }
  setGoalState(goal: GoalStateSnapshot | null): Promise<void> {
    this.platformGoal = goal ? structuredClone(goal) : null
    return Promise.resolve()
  }
  updateConfig(config: OpenClaudeConfig): void {
    this.opts.config = config
    this.composeCache.invalidate()
  }
  setToolsets(toolsets: string[] | undefined): void {
    this.currentToolsets = toolsets
    this.composeCache.invalidate()
  }
  get toolsets(): string[] | undefined { return this.currentToolsets }
  setExecutionTarget(target: ExecutionTarget): void {
    if (target.kind !== 'local') throw new Error('Antigravity engine supports local execution only')
    this.currentTarget = target
  }
  get executionTarget(): ExecutionTarget { return this.currentTarget }
  sendPermissionResponse(_requestId: string, _response: unknown): boolean { return false }
  getPartialSnapshot(): PartialSnapshot { return snapshotOf(this.active) }
  get pendingToolCalls(): number { return this.active?.pendingToolIds.size ?? 0 }
  get idleWatchdogActivityAt(): number | undefined {
    const ctx = this.active
    if (!ctx || ctx.terminal || ctx.abandoned || ctx.sawResult || ctx.boundedFileToolStartedAt.size === 0) {
      return undefined
    }
    let at = this.lastActivityAt
    for (const startedAt of ctx.boundedFileToolStartedAt.values()) at = Math.min(at, startedAt)
    return at
  }
  get isRunning(): boolean { return !!this.active?.proc && !this.active.proc.killed && !this.active.terminal }
  get hasWarmProcess(): boolean { return Boolean(this.persistentProc?.isAlive) }
  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null { return null }
}

export const _internals = {
  promptText,
  assemblePrompt,
  setTimingTestHooks(hooks: AntigravityTimingTestHooks | null): void {
    timingTestHooks = hooks
  },
  resetBaselineCache(): void {
    sharedAntigravityTrajectoryBaselineCache.invalidate()
    sharedAntigravityTrajectoryBaselineCache.resetStats()
  },
  getBaselineCacheStats() {
    return sharedAntigravityTrajectoryBaselineCache.stats()
  },
  shutdownAllPersistentProcesses: shutdownAllPersistentAntigravityProcessesForTests,
}

registerEngine('antigravity', (opts) => new AntigravityAdapter(opts))

registerEngineRemoteContext('antigravity', async ({ opts, supportsVision, promptPolicy, promptOnly }) => {
  const runner = new SubprocessRunner({ ...opts, harness: 'official-cc', boxResidentCc: true })
  if (promptPolicy !== undefined) runner.setPromptPrivacy(promptPolicy)
  const { learning, profile, env, cleanup, refreshMcpCaller, refreshBrokerHook, revokeBrokerHook } =
    await runner.prepareRemoteToolContext({ supportsVision, promptOnly })
  const mergedEnv = await applyRemoteSwarmMcpEnvToProfile({
    swarmCtx: residentSwarm.lookupMcpContext(opts.sessionKey),
    env,
    mcpConfigPath: profile.mcpConfigPath ?? undefined,
    promptOnly,
  })
  const platformPrompt = learning.extraPromptFile ? readFileSync(learning.extraPromptFile, 'utf8') : ''
  if (promptOnly) cleanup()
  return {
    profile,
    env: mergedEnv,
    platformPrompt,
    promptCwd: profile.cwd,
    promptPolicyFingerprint: runner.promptPolicyFingerprint,
    promptIntelligentUi: runner.promptIntelligentUi,
    refreshMcpCaller: promptOnly ? undefined : refreshMcpCaller,
    refreshBrokerHook: promptOnly ? undefined : refreshBrokerHook,
    revokeBrokerHook: promptOnly ? undefined : revokeBrokerHook,
    cleanup: promptOnly ? () => {} : cleanup,
  }
})
