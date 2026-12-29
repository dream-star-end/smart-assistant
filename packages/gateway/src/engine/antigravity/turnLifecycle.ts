/**
 * Child process spawning, swarm watcher orchestration, keepalive heartbeat,
 * deadlock reclamation, and shutdown lifecycle for AntigravityAdapter (OCV5-928).
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { mergeSwarmSnapshots, type SwarmPhase, type SwarmSnapshot } from '@openclaude/protocol'
import type {
  hasProjectedDelegatesForParent, mergeProjectedDelegatesIntoSwarmSnapshot, subscribeProjectedDelegatesForParent,
} from '../../delegate/swarmProjection.js'
import { createLogger } from '../../logger.js'
import {
  detachChildStdio, killProcessGroup, killProcessTreeAsync, shutdownTimeoutMs, waitForCloseWithin,
} from '../../processGroupShutdown.js'
import type { AntigravityRouteRenewResult } from '../../delegateAntigravityRoute.js'
import { cleanupAntigravityLaunch } from '../antigravityPlatform.js'
import { writeAntigravityPromptState } from '../antigravityPromptState.js'
import { AntigravitySwarmWatcher, formatSwarmWorkingDetail, settleSwarmSnapshotTerminal } from '../antigravitySwarmWatcher.js'
import { cleanupKilledNativeSwarmWorktreesAsync, reconcileAndCleanupNativeSwarmOnTurnEndAsync } from '../antigravitySwarmAsyncCleanup.js'
import { releaseSwarmSlotAfterBoundedReap } from '../antigravitySwarmConcurrency.js'
import {
  ANTIGRAVITY_SWARM_DEADLOCKED_DETAIL, advanceAntigravityRouteHeartbeatCounters, awaitPendingTurnSettlement,
  buildAntigravitySwarmTerminalToolEntry, captureProcessTreeSnapshotAsync, dispatchAntigravitySwarmStallAlert,
  probeAntigravityRouteHeartbeat, reapClosedTurnLingeringProcessGroup, reapDeadlockedSwarmProcess,
  scheduleAbnormalExitProcessTreeReap, seedSpawnedTurnProcessIdentity,
} from '../antigravityDeadlockGuard.js'
import { createNativeAntigravityWakeHandler, registerActiveNativeSwarmWakeHandler } from '../nativeSwarmWake.js'
import { tickAntigravityTurnCredentialKeepalive } from '../antigravityTurnCredentials.js'
import {
  AUTH_PROMPT_RE, CONVERSATION_ID_RE, KEEPALIVE_INTERVAL_MS, SHUTDOWN_FINAL_DRAIN_DEFAULT_MS,
  SHUTDOWN_GRACE_DEFAULT_MS, STDERR_MAX_CHARS, type AntigravityTimingTestHooks, type TurnContext,
} from './types.js'
import {
  appendAntigravityThinking, finishAntigravityError, finishAntigravityTurn, handleAntigravityLine,
  reconcilePendingAntigravityTools,
  settleAntigravityResult, type AntigravityStreamHost,
} from './streamProtocol.js'
import { AntigravityThinkingWatcher } from './thinkingWatcher.js'

const log = createLogger({ module: 'antigravityAdapter' })

/** Read side only: the lifecycle never mutates delegate or resume state. */
export interface DelegateProjectionPort {
  readonly has: typeof hasProjectedDelegatesForParent
  readonly merge: typeof mergeProjectedDelegatesIntoSwarmSnapshot
  readonly subscribe: typeof subscribeProjectedDelegatesForParent
}

export interface AntigravityLifecycleHost extends AntigravityStreamHost {
  readonly delegates: DelegateProjectionPort
  getActive(): TurnContext | null
  clearActiveIf(ctx: TurnContext): void
  getDrain(): Promise<void>
  markActivity(): void
  injectSwarmDirective: Parameters<typeof dispatchAntigravitySwarmStallAlert>[0]['injectDirective']
  renewRouteLease: (routeToken: string) => Promise<AntigravityRouteRenewResult>
}

function clearSwarmWake(ctx: TurnContext): void {
  ctx.unregisterSwarmWake?.()
  ctx.unregisterSwarmWake = null
}

function clearProjectedDelegatesSubscription(ctx: TurnContext): void {
  ctx.unregisterProjectedDelegates?.()
  ctx.unregisterProjectedDelegates = null
}

export function stopSwarmWatcher(ctx: TurnContext): void {
  clearSwarmWake(ctx)
  clearProjectedDelegatesSubscription(ctx)
  if (!ctx.swarmWatcher) return
  ctx.swarmWatcher.stop()
  ctx.swarmWatcher = null
}

export function stopThinkingWatcher(ctx: TurnContext): void {
  if (!ctx.thinkingWatcher) return
  ctx.thinkingWatcher.stop()
  ctx.thinkingWatcher = null
}

export function ensureThinkingWatcher(
  ctx: TurnContext,
  conversationId: string,
  host: AntigravityLifecycleHost,
): void {
  // A resumed turn without a verified launch boundary must not replay old SQLite thinking.
  if (ctx.requestedConversationId && !ctx.nativeBinding) return
  if (ctx.thinkingWatcher || ctx.terminal || ctx.abandoned || !ctx.projection) return
  if (!CONVERSATION_ID_RE.test(conversationId)) return
  const conversationsDir = join(ctx.projection.root, 'home', '.gemini', 'antigravity-cli', 'conversations')
  const watcher = new AntigravityThinkingWatcher({
    conversationsDir,
    conversationId,
    pollMs: host.getTimingHooks()?.thinkingPollMs,
    getMinStepIndex: () => {
      if (ctx.firstOwnStepIndex !== null) return ctx.firstOwnStepIndex
      const baseline = ctx.nativeBinding?.baseline
      return typeof baseline === 'number' && Number.isSafeInteger(baseline) ? baseline + 1 : 0
    },
    onThinkingDelta: (_stepIndex, delta) => {
      if (ctx.terminal || ctx.abandoned) return
      host.markActivity()
      appendAntigravityThinking(ctx, delta)
    },
  })
  // Seed any thinking already received directly via stream-json before watcher creation.
  for (const [stepIdx, text] of ctx.streamThinkingByStep) {
    if (stepIdx >= 0) watcher.recordDirectThinking(stepIdx, text.length)
  }
  ctx.thinkingWatcher = watcher
  watcher.start()
}

function swarmBlockIdFor(ctx: TurnContext, swarmId: string): string {
  if (!ctx.swarmBlockId) {
    ctx.swarmBlockId = `agy-swarm-${swarmId.slice(0, 8)}-t${ctx.params.sessionTotals.turns}`
  }
  return ctx.swarmBlockId
}

function coordinatorModelOf(ctx: TurnContext): string | undefined {
  return ctx.model ?? ctx.params.modelAuthority?.executionDescriptor?.canonicalModel
}

function emitFinalizedSwarmSnapshot(
  ctx: TurnContext,
  wireSnapshot: SwarmSnapshot,
  fullSnapshot: SwarmSnapshot,
  host: AntigravityLifecycleHost,
): void {
  if (ctx.terminal || ctx.abandoned) return
  let wire = wireSnapshot
  let full = fullSnapshot
  const prev = ctx.lastEmittedSwarmSnapshot
  if (prev && prev.swarmId === wire.swarmId && wire.revision <= prev.revision) {
    const nextRev = prev.revision + 1
    wire = { ...wire, revision: nextRev }
    full = { ...full, revision: Math.max(full.revision, nextRev) }
  }
  ctx.lastEmittedSwarmSnapshot = structuredClone(full)
  if (!ctx.swarmWatcher?.isStallSuppressedAllParked()) host.markActivity()
  const blockId = swarmBlockIdFor(ctx, wire.swarmId)
  if (ctx.swarmEventOrdinal === undefined) {
    ctx.swarmEventOrdinal = ctx.params.nextDurableEventOrdinal?.()
  }
  ctx.params.onEvent({ kind: 'block', block: { kind: 'swarm_snapshot', blockId, snapshot: wire } })
  if (wire.phase === 'running' || wire.phase === 'starting') {
    ctx.params.onEvent({
      kind: 'turn_status',
      status: { status: 'working', detail: formatSwarmWorkingDetail(wire) },
    })
  }
}

export function emitSwarmSnapshot(
  ctx: TurnContext,
  snapshot: SwarmSnapshot,
  host: AntigravityLifecycleHost,
): void {
  if (ctx.terminal || ctx.abandoned) return
  ctx.projectedSessionKey = host.sessionKey
  if (host.delegates.has(host.sessionKey)) {
    const rawNativeBase =
      snapshot.postsMode === 'delta' ? (ctx.swarmWatcher?.latestSnapshot() ?? snapshot) : snapshot
    const merged = host.delegates.merge(host.sessionKey, rawNativeBase, {
      fallbackSwarmId: ctx.conversationId ?? ctx.requestedConversationId ?? snapshot.swarmId,
      coordinatorModel: coordinatorModelOf(ctx),
      now: Date.now(),
    })
    if (!merged) return
    emitFinalizedSwarmSnapshot(ctx, merged, merged, host)
    return
  }
  const fullState =
    ctx.swarmWatcher?.latestSnapshot() ??
    mergeSwarmSnapshots(ctx.lastEmittedSwarmSnapshot, snapshot) ??
    structuredClone(snapshot)
  emitFinalizedSwarmSnapshot(ctx, snapshot, fullState, host)
}

export function ensureSwarmWatcher(
  ctx: TurnContext,
  conversationId: string,
  host: AntigravityLifecycleHost,
): void {
  if (ctx.params.readOnly === true || ctx.swarmWatcher || ctx.terminal || ctx.abandoned) return
  if (!CONVERSATION_ID_RE.test(conversationId)) return
  ctx.projectedSessionKey = host.sessionKey
  clearProjectedDelegatesSubscription(ctx)
  ctx.unregisterProjectedDelegates = host.delegates.subscribe(host.sessionKey, () => {
    if (ctx.terminal || ctx.abandoned || ctx.swarmCommitted) return
    const rawNativeBase =
      ctx.swarmWatcher && ctx.swarmWatcher.hasTurnActivity?.() !== false
        ? ctx.swarmWatcher.latestSnapshot()
        : null
    const merged = host.delegates.merge(host.sessionKey, rawNativeBase, {
      fallbackSwarmId: conversationId,
      coordinatorModel: coordinatorModelOf(ctx),
      now: Date.now(),
    })
    if (!merged) return
    emitFinalizedSwarmSnapshot(ctx, merged, merged, host)
  })
  if (!ctx.projection) return
  const brainDir = ctx.projection.sessionBrainDir
  const watcherHooks = host.getTimingHooks()?.swarmWatcher
  const wakeHandler = createNativeAntigravityWakeHandler({
    isInactive: () => ctx.terminal || ctx.abandoned || ctx.interrupted || ctx.sawResult || ctx.procClosed || !ctx.proc,
    overrideWake: host.getTimingHooks()?.nativeSwarmWake,
  })
  clearSwarmWake(ctx)
  ctx.unregisterSwarmWake = registerActiveNativeSwarmWakeHandler(brainDir, conversationId, wakeHandler)
  const watcher = new AntigravitySwarmWatcher({
    brainDir,
    conversationId,
    ...(watcherHooks?.pollMs !== undefined ? { pollMs: watcherHooks.pollMs } : {}),
    ...(watcherHooks?.now ? { now: watcherHooks.now } : {}),
    seedBaselineOnStart: Boolean(ctx.requestedConversationId || ctx.resumedLaunch),
    onSnapshot: (snapshot) => emitSwarmSnapshot(ctx, snapshot, host),
    stallMonitor: {
      ...watcherHooks?.stallMonitor,
      onDiagnostic: (diag) => {
        watcherHooks?.stallMonitor?.onDiagnostic?.(diag)
        const logFn = diag.kind === 'skipped_working' ? log.debug : log.info
        logFn('antigravity_swarm_stall_diagnostic', {
          sessionKey: host.sessionKey, conversationId, kind: diag.kind, phase: diag.phase,
          headSeq: diag.headSeq, idleMs: diag.idleMs, alertCount: diag.alertCount,
          workingMembers: diag.workingMembers, waitingMembers: diag.waitingMembers,
          ...(diag.reason ? { reason: diag.reason } : {}),
          ...(diag.target ? { target: diag.target } : {}),
          ...(diag.detail ? { detail: diag.detail } : {}),
        })
      },
    },
    onStallExhausted: (ev) => {
      if (ctx.terminal || ctx.abandoned || ctx.interrupted) return
      void terminateDeadlockedAntigravitySwarm(ctx, {
        reason: ev.reason, swarmId: ev.swarmId, idleMs: ev.idleMs,
        alertCount: ev.alertCount, headSeq: ev.headSeq, waitingMembers: ev.waitingMembers,
      }, host)
    },
    onStallDetected: (alert) => {
      dispatchAntigravitySwarmStallAlert({
        brainDir, conversationId, sessionKey: host.sessionKey, alert,
        isAborted: () => ctx.terminal || ctx.abandoned || ctx.interrupted || ctx.procClosed,
        getWatcher: () => ctx.swarmWatcher,
        wakeTarget: async (wakeCtx) => {
          const outcome = await wakeHandler(wakeCtx)
          ctx.swarmWatcher?.recordStallAlertDelivery(alert, outcome.status)
          return outcome
        },
        injectDirective: host.injectSwarmDirective,
        log,
      })
    },
  })
  ctx.swarmWatcher = watcher
  watcher.start()
}

function mergeTerminalProjectedSwarm(
  delegates: DelegateProjectionPort,
  ctx: TurnContext,
  sessionKey: string | undefined,
  rawNativeBase: SwarmSnapshot | null,
  phase: SwarmPhase,
): SwarmSnapshot | null {
  const merged = delegates.merge(sessionKey, rawNativeBase, {
    fallbackSwarmId:
      ctx.conversationId ?? ctx.requestedConversationId ?? ctx.lastEmittedSwarmSnapshot?.swarmId,
    ...(ctx.lastEmittedSwarmSnapshot?.title ? { fallbackTitle: ctx.lastEmittedSwarmSnapshot.title } : {}),
    coordinatorModel: coordinatorModelOf(ctx),
    phase,
    now: Date.now(),
  })
  return merged ? settleSwarmSnapshotTerminal(merged, phase) : null
}

function resolveTerminalFinalSwarm(
  delegates: DelegateProjectionPort,
  ctx: TurnContext,
  watcher: AntigravitySwarmWatcher | null,
  phase: SwarmPhase,
  readDisk: boolean,
): SwarmSnapshot | null {
  const sessionKey = ctx.projectedSessionKey ?? undefined
  const hasProjected = delegates.has(sessionKey)
  if (readDisk && watcher) {
    const snap = watcher.stopAndReadFinal(phase)
    ctx.workerUsageDelta = watcher.turnWorkerUsageDelta()
    return hasProjected ? mergeTerminalProjectedSwarm(delegates, ctx, sessionKey, snap, phase) : snap
  }
  if (watcher) ctx.workerUsageDelta = watcher.turnWorkerUsageDelta()
  watcher?.stop()
  if (hasProjected) {
    const rawNativeBase =
      watcher && watcher.hasTurnActivity?.() !== false ? watcher.latestSnapshot() : null
    return mergeTerminalProjectedSwarm(delegates, ctx, sessionKey, rawNativeBase, phase)
  }
  const hadActivity = (watcher?.hasTurnActivity() ?? false) || ctx.lastEmittedSwarmSnapshot !== null
  const base = ctx.lastEmittedSwarmSnapshot ?? (hadActivity ? watcher?.latestSnapshot() ?? null : null)
  return hadActivity && base ? settleSwarmSnapshotTerminal(base, phase) : null
}

function maybeAttachTurnEndSwarmCleanup(
  ctx: TurnContext,
  finalSwarm: SwarmSnapshot,
  readDisk: boolean,
): void {
  if (!readDisk || ctx.params.readOnly === true) return
  if (ctx.turnEndSwarmCleanup && ctx.turnEndSwarmCleanup.preservedDirtyWorktrees.length > 0) {
    finalSwarm.preservedDirtyWorktrees = [...ctx.turnEndSwarmCleanup.preservedDirtyWorktrees]
  }
}

export function commitTerminalSwarmBoard(
  ctx: TurnContext,
  phase: SwarmPhase,
  opts: { emitEvent: boolean; readDisk: boolean },
  delegates: DelegateProjectionPort,
): void {
  if (ctx.swarmCommitted) {
    stopSwarmWatcher(ctx)
    return
  }
  clearSwarmWake(ctx)
  clearProjectedDelegatesSubscription(ctx)
  const watcher = ctx.swarmWatcher
  ctx.swarmWatcher = null
  let finalSwarm = resolveTerminalFinalSwarm(delegates, ctx, watcher, phase, opts.readDisk)
  if (!finalSwarm) return
  const prev = ctx.lastEmittedSwarmSnapshot
  if (prev && prev.swarmId === finalSwarm.swarmId && finalSwarm.revision <= prev.revision) {
    finalSwarm = { ...finalSwarm, revision: prev.revision + 1 }
  }
  maybeAttachTurnEndSwarmCleanup(ctx, finalSwarm, opts.readDisk)
  ctx.swarmCommitted = true
  ctx.lastEmittedSwarmSnapshot = structuredClone(finalSwarm)
  const swarmBlockId = swarmBlockIdFor(ctx, finalSwarm.swarmId)
  if (opts.emitEvent) {
    ctx.params.onEvent({
      kind: 'block',
      block: { kind: 'swarm_snapshot', blockId: swarmBlockId, snapshot: finalSwarm },
    })
  }
  ctx.tools.set(
    swarmBlockId,
    buildAntigravitySwarmTerminalToolEntry({
      swarmBlockId,
      finalSwarm,
      phase,
      turnStartedAt: ctx.startedAt,
      eventOrdinal: ctx.swarmEventOrdinal ?? ctx.params.nextDurableEventOrdinal?.(),
    }),
  )
}

export function stopAntigravityKeepalive(ctx: TurnContext): void {
  if (!ctx.keepalive) return
  clearInterval(ctx.keepalive)
  ctx.keepalive = null
}

function tickRouteHeartbeat(ctx: TurnContext, host: AntigravityLifecycleHost): void {
  const hooks = host.getTimingHooks()
  const renewIntervalMs = hooks?.routeRenewMs ?? 60_000
  const refresh = tickAntigravityTurnCredentialKeepalive(ctx, renewIntervalMs)
  if (refresh) {
    // Observe the full refresh independently; never stall route renewal on file I/O.
    const tickAt = ctx.credRenewAt
    void refresh.then(
      () => hooks?.onCredentialRefreshComplete?.(tickAt),
      () => log.warn('antigravity credential keepalive failed', { traceId: ctx.params.traceId }),
    )
  }
  if (
    ctx.interrupted || ctx.procClosed || !ctx.routeToken || ctx.routeRenewBusy ||
    Date.now() - ctx.routeRenewAt < renewIntervalMs
  ) {
    return
  }
  ctx.routeRenewAt = Date.now()
  ctx.routeRenewBusy = true
  void probeAntigravityRouteHeartbeat(ctx.routeToken, host.renewRouteLease, hooks?.renewRoute)
    .catch(() => 'transient_error' as const)
    .then((outcome) => {
      if (host.getActive() !== ctx || ctx.terminal || ctx.abandoned || ctx.interrupted) return
      const { degraded, fastKillReason } = advanceAntigravityRouteHeartbeatCounters(
        ctx, outcome, Boolean(ctx.swarmWatcher?.isStallSuppressedAllParked()),
      )
      if (degraded) {
        log.warn('antigravity route heartbeat unavailable', {
          sessionKey: host.sessionKey, traceId: ctx.params.traceId, outcome,
          revokedCount: ctx.routeRenewRevokedCount, failureCount: ctx.routeRenewFailureCount,
        })
      }
      if (fastKillReason) {
        void terminateDeadlockedAntigravitySwarm(ctx, {
          reason: fastKillReason,
          swarmId: ctx.conversationId ?? ctx.requestedConversationId ?? undefined,
          revokedCount: ctx.routeRenewRevokedCount,
          failureCount: ctx.routeRenewFailureCount,
        }, host)
      }
    })
    .finally(() => { ctx.routeRenewBusy = false })
}

export function ensureAntigravityKeepalive(ctx: TurnContext, host: AntigravityLifecycleHost): void {
  if (ctx.keepalive) return
  ctx.keepalive = setInterval(() => {
    if (host.getActive() !== ctx || ctx.terminal || ctx.abandoned || !ctx.proc || ctx.proc.exitCode !== null) {
      stopAntigravityKeepalive(ctx)
      return
    }
    if (!ctx.swarmWatcher?.isStallSuppressedAllParked()) host.markActivity()
    tickRouteHeartbeat(ctx, host)
  }, host.getTimingHooks()?.keepaliveMs ?? KEEPALIVE_INTERVAL_MS)
  ctx.keepalive.unref()
}

export function reapAntigravityTurnProcessGroupBounded(
  ctx: TurnContext,
  hooks: AntigravityTimingTestHooks | null,
  opts?: { naturalExitGraceMs?: number },
): Promise<boolean> {
  const release = ctx.releaseSwarmSlot
  ctx.releaseSwarmSlot = null
  const treeOpts = {
    ...hooks?.reapTreeOpts,
    ...(ctx.turnReapTag ? { turnReapTag: ctx.turnReapTag } : {}),
  }
  const settlementBudgetMs = hooks?.reapSettlementBudgetMs ?? 4_500
  if (ctx.procClosed) ctx.reapAttemptedAfterClose = true
  if (release) {
    return releaseSwarmSlotAfterBoundedReap(ctx.proc, () => ctx.procClosed, release, {
      naturalExitGraceMs: opts?.naturalExitGraceMs ?? 0,
      termGraceMs: hooks?.reapTermGraceMs ?? 800,
      killGraceMs: hooks?.reapKillGraceMs ?? 400,
      initialReapBudgetMs: settlementBudgetMs,
      ...(hooks?.maxDeferredSlotReleaseMs !== undefined
        ? { maxDeferredReleaseMs: hooks.maxDeferredSlotReleaseMs }
        : {}),
      ...(hooks?.onForcedSwarmSlotRelease
        ? { onForcedRelease: hooks.onForcedSwarmSlotRelease }
        : {}),
      snapshot: ctx.processTreeSnapshot,
      treeOpts,
    })
  }
  if (!ctx.proc) return Promise.resolve(!ctx.abandoned)
  if (ctx.abandoned) return Promise.resolve(false)
  return reapClosedTurnLingeringProcessGroup(ctx.proc, ctx.processTreeSnapshot, {
    naturalExitGraceMs: opts?.naturalExitGraceMs ?? 0,
    termGraceMs: hooks?.reapTermGraceMs ?? 300,
    killGraceMs: hooks?.reapKillGraceMs ?? 300,
    maxWaitMs: settlementBudgetMs,
    turnReapTag: ctx.turnReapTag,
    treeOpts,
    isClosed: () => ctx.procClosed,
  })
}

export function cleanupAntigravityTurnLaunch(
  ctx: TurnContext,
  sessionKey: string,
  opts?: { persistSummaryCache?: boolean; timingHooks?: AntigravityTimingTestHooks | null; preserveProjection?: boolean },
): Promise<void> {
  stopSwarmWatcher(ctx)
  stopThinkingWatcher(ctx)
  const hooks = opts?.timingHooks ?? null
  let reapDone: Promise<boolean>
  if (opts?.preserveProjection) {
    const release = ctx.releaseSwarmSlot
    ctx.releaseSwarmSlot = null
    release?.()
    reapDone = Promise.resolve(true)
  } else if (
    !ctx.releaseSwarmSlot &&
    ctx.reapConfirmed !== undefined &&
    (ctx.reapAttemptedAfterClose || ctx.reapConfirmed === false)
  ) {
    reapDone = Promise.resolve(!ctx.abandoned && ctx.reapConfirmed)
  } else {
    reapDone = reapAntigravityTurnProcessGroupBounded(ctx, hooks, { naturalExitGraceMs: 0 })
  }
  ctx.toolBackfiller?.dispose()
  ctx.toolBackfiller = null
  ctx.releaseRelayTrace?.()
  ctx.releaseRelayTrace = null
  if (opts?.preserveProjection) {
    ctx.projection = null
    return reapDone.then(() => undefined)
  }
  const projection = ctx.projection
  ctx.projection = null
  projection?.revokeTurnTokens?.()
  const convId = ctx.conversationId ?? ctx.requestedConversationId
  const swarmCommitted = ctx.swarmCommitted
  const workspaceCwd = ctx.workspaceCwd
  const readOnly = ctx.params.readOnly === true
  return reapDone
    .catch(() => false)
    .then(async (reapedOk) => {
      if (!reapedOk) {
        log.warn('antigravity_process_tree_reap_incomplete', { sessionKey, turnReapTag: ctx.turnReapTag })
      }
      if (!projection) return
      const canSweepWorktrees =
        reapedOk === true && (!ctx.proc || ctx.procClosed) && !ctx.abandoned && !readOnly
      if (canSweepWorktrees && !ctx.turnEndSwarmCleanup?.allowRemoveApplied) {
        ctx.reapConfirmed = true
        const asyncOpts = {
          allowRemove: true,
          totalBudgetMs: hooks?.turnEndCleanupBudgetMs,
          gitBin: hooks?.gitBin,
        }
        if (swarmCommitted) {
          await reconcileAndCleanupNativeSwarmOnTurnEndAsync(
            projection.sessionBrainDir, convId, workspaceCwd, asyncOpts,
          )
        } else {
          await cleanupKilledNativeSwarmWorktreesAsync(
            projection.sessionBrainDir, convId, workspaceCwd, asyncOpts,
          )
        }
      }
      cleanupAntigravityLaunch(projection, opts)
    })
}

export function maybePersistPromptState(ctx: TurnContext, sessionKey: string, persistPromptState: boolean): void {
  if (
    !persistPromptState || ctx.elidedPlatformContext || ctx.conversationId === null ||
    ctx.promptInputsKey === null || ctx.nativeBinding?.baseline === null ||
    ctx.nativeBinding?.baseline === undefined || !ctx.projection
  ) return
  try {
    writeAntigravityPromptState(ctx.projection.root, {
      v: 1,
      sessionKey,
      conversationId: ctx.conversationId,
      inputsKey: ctx.promptInputsKey,
      ...(ctx.promptSlotHashes ? { slotHashes: ctx.promptSlotHashes } : {}),
      injectedAfterBaseline: ctx.nativeBinding.baseline,
      updatedAt: Date.now(),
    })
  } catch (err) {
    // Best-effort cache state must never block launch cleanup or drain resolution.
    void err
  }
}

async function closeAntigravityTurn(
  ctx: TurnContext,
  code: number | null,
  signal: string | null,
  tail: string,
  host: AntigravityLifecycleHost,
): Promise<void> {
  stopAntigravityKeepalive(ctx)
  stopThinkingWatcher(ctx)
  ctx.procClosed = true
  ctx.exitCode = code
  try {
    if (ctx.abandoned) return
    if (tail.trim()) handleAntigravityLine(ctx, tail.trim(), host)
    if (ctx.pendingResult) await settleAntigravityResult(ctx, host)
    await awaitPendingTurnSettlement(ctx, host.getTimingHooks()?.reapSettlementBudgetMs ?? 5_000)
    if (!ctx.terminal && !ctx.settling) {
      const detail = ctx.errorDetail || ctx.stderr.trim() || `antigravity exited with code ${String(code)}`
      finishAntigravityError(ctx, detail, host)
    }
  } catch {
    if (!ctx.abandoned) {
      finishAntigravityError(ctx, 'ANTIGRAVITY_DELIVERY_FAILED: terminal delivery could not be verified', host)
    }
  } finally {
    const cleanSuccess =
      ctx.deliveredSuccess && code === 0 && !ctx.interrupted && !ctx.abandoned && ctx.errorDetail === null
    const persistSummaryCache = ctx.params.readOnly !== true && cleanSuccess
    maybePersistPromptState(ctx, host.sessionKey, cleanSuccess)
    await cleanupAntigravityTurnLaunch(ctx, host.sessionKey, {
      persistSummaryCache,
      timingHooks: host.getTimingHooks(),
    })
    ctx.resolveDrain?.()
    ctx.resolveDrain = null
    host.emitAdapterEvent('exit', { code, signal, crashed: !ctx.interrupted && code !== 0 })
    host.clearActiveIf(ctx)
  }
}

export function spawnAntigravityChild(
  ctx: TurnContext,
  spec: { bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; line: string },
  host: AntigravityLifecycleHost,
): void {
  ctx.inputBytes = Buffer.byteLength(spec.line, 'utf8')
  ctx.timing.once('spawn_requested')
  ctx.resumedLaunch = spec.args.includes('--conversation')
  const proc = spawn(spec.bin, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  })
  ctx.timing.once('spawned')
  ctx.proc = proc
  seedSpawnedTurnProcessIdentity(proc, ctx.turnReapTag, (s) => { if (!ctx.processTreeSnapshot) ctx.processTreeSnapshot = s })
  host.emitAdapterEvent('spawn', { resumed: spec.args.includes('--conversation'), argv: [...spec.args] })
  ensureAntigravityKeepalive(ctx, host)
  proc.stdin.on('error', (err) => { void err })
  ctx.timing.once('prompt_requested')
  proc.stdin.write(spec.line)

  let stdoutBuffer = ''
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk: string) => {
    if (ctx.abandoned) return
    if (chunk.length > 0) ctx.timing.once('first_stdout')
    host.markActivity()
    stdoutBuffer += chunk
    for (;;) {
      const newline = stdoutBuffer.indexOf('\n')
      if (newline < 0) break
      const text = stdoutBuffer.slice(0, newline).trim()
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      if (text) handleAntigravityLine(ctx, text, host)
    }
  })
  proc.stderr.setEncoding('utf8')
  proc.stderr.on('data', (chunk: string) => {
    if (ctx.abandoned) return
    if (ctx.stderr.length < STDERR_MAX_CHARS) ctx.stderr += chunk.slice(0, STDERR_MAX_CHARS - ctx.stderr.length)
    if (!ctx.terminal && AUTH_PROMPT_RE.test(ctx.stderr)) {
      ctx.errorDetail = 'ANTIGRAVITY_AUTH_REQUIRED: CLI fell back to interactive Google sign-in'
      void killProcessTreeAsync(proc, 'SIGKILL', { snapshot: ctx.processTreeSnapshot, turnReapTag: ctx.turnReapTag })
        .then((s) => { ctx.processTreeSnapshot = s })
    }
  })
  proc.once('error', (err) => {
    stopAntigravityKeepalive(ctx)
    void cleanupAntigravityTurnLaunch(ctx, host.sessionKey, { timingHooks: host.getTimingHooks() })
    if (ctx.abandoned) return
    if (!ctx.terminal) finishAntigravityError(ctx, String(err), host)
    host.emitAdapterEvent('error', err)
  })
  proc.once('exit', (code, signal) => {
    if (code === 0 && signal === null && !ctx.interrupted && !ctx.deadlockTerminating) return
    const hooks = host.getTimingHooks()
    scheduleAbnormalExitProcessTreeReap({
      proc, isClosed: () => ctx.procClosed, getSnapshot: () => ctx.processTreeSnapshot,
      setSnapshot: (s) => { ctx.processTreeSnapshot = s }, getReapPromise: () => ctx.deadlockReapDone,
      setReapPromise: (p) => { ctx.deadlockReapDone = p }, turnReapTag: ctx.turnReapTag,
      termGraceMs: hooks?.deadlockTermGraceMs, killGraceMs: hooks?.deadlockKillGraceMs,
    })
  })
  proc.once('close', (code, signal) => { void closeAntigravityTurn(ctx, code, signal, stdoutBuffer, host) })
}

export async function terminateDeadlockedAntigravitySwarm(
  ctx: TurnContext,
  meta: Record<string, unknown>,
  host: AntigravityLifecycleHost,
): Promise<void> {
  if (ctx.deadlockTerminating || ctx.terminal || ctx.abandoned || ctx.interrupted) return
  ctx.deadlockTerminating = true
  log.warn('antigravity_swarm_deadlock_terminate', {
    sessionKey: host.sessionKey, traceId: ctx.params.traceId,
    conversationId: ctx.conversationId ?? ctx.requestedConversationId, ...meta,
  })
  stopAntigravityKeepalive(ctx)
  stopThinkingWatcher(ctx)
  if (ctx.persistentTurn && ctx.persistentRetire) {
    ctx.persistentRetire('swarm_deadlock')
  }
  if (ctx.resultTimer) { clearTimeout(ctx.resultTimer); ctx.resultTimer = null }
  ctx.pendingResult = null
  ctx.deliveredSuccess = false
  ctx.errorDetail = ANTIGRAVITY_SWARM_DEADLOCKED_DETAIL
  commitTerminalSwarmBoard(ctx, 'error', { emitEvent: true, readDisk: true }, host.delegates)
  let resolveReap!: () => void
  ctx.deadlockReapDone = new Promise<void>((r) => { resolveReap = r })
  try {
    const hooks = host.getTimingHooks()
    await reapDeadlockedSwarmProcess(
      ctx.proc, () => ctx.procClosed, ctx.processTreeSnapshot, (s) => { ctx.processTreeSnapshot = s },
      { termGraceMs: hooks?.deadlockTermGraceMs, killGraceMs: hooks?.deadlockKillGraceMs, turnReapTag: ctx.turnReapTag },
    )
  } finally {
    resolveReap()
  }
  if (!ctx.terminal && !ctx.abandoned) abandonAntigravityTurn(ctx, ctx.proc, ctx.errorDetail, host)
}

export function forceEndAntigravityTurn(ctx: TurnContext, host: AntigravityLifecycleHost): void {
  stopAntigravityKeepalive(ctx)
  stopThinkingWatcher(ctx)
  reconcilePendingAntigravityTools(ctx, false)
  commitTerminalSwarmBoard(ctx, ctx.interrupted ? 'interrupted' : 'error', { emitEvent: false, readDisk: false }, host.delegates)
  const hooks = host.getTimingHooks()
  if (ctx.terminal) {
    if (ctx.releaseSwarmSlot) {
      void reapAntigravityTurnProcessGroupBounded(ctx, hooks, { naturalExitGraceMs: 150 })
    }
    return
  }
  if (ctx.persistentTurn && ctx.persistentRetire) {
    ctx.persistentRetire('force_end')
  }
  ctx.deliveredSuccess = false
  ctx.terminal = true
  if (ctx.proc && !ctx.procClosed) {
    void killProcessTreeAsync(ctx.proc, 'SIGTERM', { ...hooks?.reapTreeOpts, snapshot: ctx.processTreeSnapshot, turnReapTag: ctx.turnReapTag })
      .then((s) => { ctx.processTreeSnapshot = s })
  }
  void reapAntigravityTurnProcessGroupBounded(ctx, hooks, { naturalExitGraceMs: 0 })
  ctx.resolveSummary(null)
}

export function interruptAntigravityTurn(
  ctx: TurnContext | null,
  reason: 'user' | 'system',
  host: AntigravityLifecycleHost,
): boolean {
  if (!ctx || ctx.terminal || ctx.abandoned) return false
  if (!ctx.proc) {
    ctx.interruptReason ??= reason
    ctx.interrupted = true
    void cleanupAntigravityTurnLaunch(ctx, host.sessionKey, { timingHooks: host.getTimingHooks() })
    finishAntigravityTurn(ctx, 0, host)
    ctx.resolveDrain?.()
    ctx.resolveDrain = null
    host.clearActiveIf(ctx)
    return true
  }
  if ((ctx.proc.killed || ctx.interruptSignaled) && !ctx.procClosed) return false
  if (ctx.persistentTurn && ctx.persistentRetire) {
    ctx.persistentRetire(`interrupt_${reason}`)
  }
  ctx.interruptReason ??= reason
  ctx.interrupted = true
  ctx.interruptSignaled = true
  clearSwarmWake(ctx)
  if (!ctx.procClosed) {
    const proc = ctx.proc
    ctx.interruptSnapDone = captureProcessTreeSnapshotAsync(proc, ctx.processTreeSnapshot, ctx.turnReapTag)
      .then((snap) => {
        ctx.processTreeSnapshot = snap
        if (!ctx.procClosed) killProcessGroup(proc, 'SIGINT')
      })
      .catch((err) => { void err })
  }
  return true
}

export async function shutdownAntigravityTurn(
  ctx: TurnContext | null,
  host: AntigravityLifecycleHost,
): Promise<void> {
  if (!ctx) return
  if (ctx.procClosed) {
    await host.getDrain()
    return
  }
  const grace = shutdownTimeoutMs('OPENCLAUDE_ANTIGRAVITY_SHUTDOWN_GRACE_MS', SHUTDOWN_GRACE_DEFAULT_MS)
  const barrier = host.getDrain()
  let proc = ctx.proc
  if (!proc) {
    if (await waitForCloseWithin(barrier, grace)) return
    proc = ctx.proc
    if (!proc) {
      abandonAntigravityTurn(ctx, null, 'antigravity never started', host)
      return
    }
  }
  ctx.deliveredSuccess = false
  const preTermSnap = await captureProcessTreeSnapshotAsync(proc, ctx.processTreeSnapshot, ctx.turnReapTag)
  const snapBeforeTerm = await killProcessTreeAsync(proc, 'SIGTERM', { snapshot: preTermSnap, turnReapTag: ctx.turnReapTag })
  ctx.processTreeSnapshot = snapBeforeTerm
  let closed = await waitForCloseWithin(barrier, grace)
  if (!closed) {
    const merged = await captureProcessTreeSnapshotAsync(proc, snapBeforeTerm, ctx.turnReapTag)
    ctx.processTreeSnapshot = await killProcessTreeAsync(proc, 'SIGKILL', { snapshot: merged, turnReapTag: ctx.turnReapTag })
    closed = await waitForCloseWithin(
      barrier,
      shutdownTimeoutMs('OPENCLAUDE_ANTIGRAVITY_SHUTDOWN_FINAL_DRAIN_MS', SHUTDOWN_FINAL_DRAIN_DEFAULT_MS),
    )
  }
  if (closed) return
  log.error('antigravity stdout never closed after process-group SIGKILL', { sessionKey: host.sessionKey, pid: proc.pid })
  abandonAntigravityTurn(ctx, proc, 'antigravity did not exit after SIGKILL', host)
}

export function abandonAntigravityTurn(
  ctx: TurnContext,
  proc: ChildProcessByStdio<Writable, Readable, Readable> | null,
  detail: string,
  host: AntigravityLifecycleHost,
): void {
  stopAntigravityKeepalive(ctx)
  stopThinkingWatcher(ctx)
  if (ctx.persistentTurn && ctx.persistentRetire) {
    ctx.persistentRetire('abandoned')
  }
  ctx.deliveredSuccess = false
  ctx.abandoned = true
  reconcilePendingAntigravityTools(ctx, !ctx.terminal)
  commitTerminalSwarmBoard(ctx, ctx.interrupted ? 'interrupted' : 'error', { emitEvent: !ctx.terminal, readDisk: false }, host.delegates)
  void cleanupAntigravityTurnLaunch(ctx, host.sessionKey, { timingHooks: host.getTimingHooks() })
  if (proc) detachChildStdio(proc)
  if (!ctx.terminal) finishAntigravityError(ctx, detail, host)
  ctx.resolveDrain?.()
  ctx.resolveDrain = null
  host.clearActiveIf(ctx)
  if (proc) {
    try { proc.unref() } catch (err) { void err }
  }
}
