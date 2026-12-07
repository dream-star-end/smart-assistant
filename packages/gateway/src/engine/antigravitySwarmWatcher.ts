/**
 * Read-only live watcher for Antigravity CLI 1.5.8+ native swarm directories (OCV5-809).
 *
 * Official CLI on-disk layout under `<appData>/brain/`:
 *   - `<coordinatorConv>/.system_generated/swarm/members.json`
 *   - `<coordinatorConv>/.system_generated/swarm/board.jsonl`
 *   - `<memberConv>/.system_generated/logs/transcript.jsonl`
 *
 * Security & resource bounds:
 *   - Strictly read-only, bounded file reads (`O_NOFOLLOW`), tail-only transcript reads.
 *   - Caps members/channels/posts/post-length before emitting to wire.
 *   - Deduplicates unchanged snapshots by deterministic fingerprint.
 *   - Timer is `.unref()`'d and unconditionally cleared on `stop()`.
 */
import type { SwarmPhase, SwarmSnapshot } from '@openclaude/protocol'
import {
  buildDurableSwarmBoardInput, compactSwarmSnapshotForPersistence, formatSwarmWorkingDetail,
  isSwarmActivatingToolCall, normalizeSwarmToolName, settleSwarmSnapshotTerminal, type DurableSwarmBoardInput,
} from './antigravitySwarmFormat.js'
import {
  CONVERSATION_ID_RE, IncrementalTranscriptTelemetryCache, extractStepTelemetry,
  getSwarmRealRootResolveCount, resetSwarmRealRootCache, statSignatureWithinRoot,
  statSignatureWithinRootAsync, type MemberTelemetrySnapshot,
} from './antigravitySwarmTelemetry.js'
import {
  SwarmStallMonitor, type SwarmStallAlert, type SwarmStallExhaustion, type SwarmStallMonitorOptions,
} from './swarmStallMonitor.js'
import {
  MemberTranscriptTailCache, isGhostForkedSwarmRoster, isGhostForkedSwarmRosterAsync,
} from './swarmWatcherCache.js'
import { parseMemberTranscriptTail, type TranscriptSummary } from './antigravity/swarmTranscriptParser.js'
import {
  readAntigravitySwarmSnapshot, readAntigravitySwarmSnapshotAsync, snapshotFingerprint,
  structuralFingerprint, swarmActivationFingerprint, trackedSignaturesAdvanced,
} from './antigravity/swarmSnapshotReader.js'

export {
  IncrementalTranscriptTelemetryCache, MemberTranscriptTailCache, extractStepTelemetry,
  getSwarmRealRootResolveCount, isGhostForkedSwarmRoster, isGhostForkedSwarmRosterAsync,
  resetSwarmRealRootCache, type MemberTelemetrySnapshot, isSwarmActivatingToolCall, normalizeSwarmToolName,
  parseMemberTranscriptTail, readAntigravitySwarmSnapshot, buildDurableSwarmBoardInput,
  compactSwarmSnapshotForPersistence, formatSwarmWorkingDetail, settleSwarmSnapshotTerminal,
  type DurableSwarmBoardInput,
}

function isHistoricalAllKilledSnapshot(snap: SwarmSnapshot): boolean {
  const workers = snap.members.filter((m) => m.role !== 'coordinator')
  return workers.length === 0 || workers.every((m) => m.status === 'killed')
}

const DEFAULT_POLL_MS = 750
/** Minimum interval between activity-only (`stepCount`/`activity`/`unreadCount`) emissions.
 * Structural changes (new posts, member status/role/error changes, channels, terminal phase)
 * still emit with 0ms delay (OCV5-819). */
export const SWARM_ACTIVITY_THROTTLE_MS = 2_500
/** Force a periodic full-posts keyframe when new posts accumulated since the last full frame
 *  so partial replays self-heal without bloating live_frames on activity-only churn (OCV5-837). */
export const SWARM_FULL_KEYFRAME_INTERVAL_EMITS = 120
export const SWARM_FULL_KEYFRAME_INTERVAL_MS = 300_000

export interface AntigravitySwarmWatcherOptions {
  brainDir: string
  conversationId: string
  pollMs?: number
  /** Coalesce window for activity-only (`stepCount`/`activity`/`unreadCount`) updates.
   * Defaults to `SWARM_ACTIVITY_THROTTLE_MS` (2500ms). Pass `0` to disable throttling. */
  activityThrottleMs?: number
  /** Emit a full-posts keyframe every N emissions (default `SWARM_FULL_KEYFRAME_INTERVAL_EMITS`). */
  fullKeyframeIntervalEmits?: number
  /** Emit a full-posts keyframe at least every T ms (default `SWARM_FULL_KEYFRAME_INTERVAL_MS`). */
  fullKeyframeIntervalMs?: number
  /** Clock override for deterministic tests. */
  now?: () => number
  /**
   * When true (resumed native conversations), an already-existing swarm directory
   * at turn start is recorded purely as a baseline without emitting or marking
   * this turn as swarm-active until either disk state changes or the turn executes
   * an explicit native swarm tool (`activateTurnSwarm()`).
   */
  seedBaselineOnStart?: boolean
  onSnapshot: (snapshot: SwarmSnapshot) => void
  /** Optional zero-token deterministic stall monitor configuration (enabled when `onStallDetected` or `onStallExhausted` is provided). */
  stallMonitor?: SwarmStallMonitorOptions
  /** Invoked when every live core member stays parked past the stall threshold without `[done]`. */
  onStallDetected?: (alert: SwarmStallAlert) => void
  /** Invoked at most once per generation when all core members remain parked past `exhaustedGraceMs` after the final stall alert. */
  onStallExhausted?: (event: SwarmStallExhaustion) => void
}

/**
 * Per-turn lifecycle watcher. Starts polling once `conversationId` is bound;
 * emits only when swarm state actually exists and changes during this turn.
 */
export class AntigravitySwarmWatcher {
  private readonly brainDir: string
  private readonly conversationId: string
  private readonly pollMs: number
  private readonly activityThrottleMs: number
  private readonly fullKeyframeIntervalEmits: number
  private readonly fullKeyframeIntervalMs: number
  private readonly now: () => number
  private readonly seedBaselineOnStart: boolean
  private readonly onSnapshot: (snapshot: SwarmSnapshot) => void
  private readonly onStallDetected?: (alert: SwarmStallAlert) => void
  private readonly stallMonitor: SwarmStallMonitor | null
  private timer: NodeJS.Timeout | null = null
  private throttleTimer: NodeJS.Timeout | null = null
  private keyframeTimer: NodeJS.Timeout | null = null
  private backlogTimer: NodeJS.Timeout | null = null
  private pendingActivitySnap: SwarmSnapshot | null = null
  private stopped = false
  private pollInFlight = false
  private pollGeneration = 0
  private revision = 0
  private startedAt: number | undefined
  private lastHash: string | null = null
  private lastStructuralHash: string | null = null
  private baselineActivationHash: string | null = null
  private lastStatSignature: string | null = null
  private trackedMemberConvIds: string[] = []
  private nonCoordinatorConvIds = new Set<string>()
  private readonly telemetryCache: IncrementalTranscriptTelemetryCache
  private readonly tailCache = new MemberTranscriptTailCache<TranscriptSummary>()
  private lastSnapshot: SwarmSnapshot | null = null
  private emittedInTurn = false
  private turnActive = false
  private lastEmitAt = 0
  private lastFullEmitAt = 0
  private emitsSinceFull = 0
  private lastFullPostSeq = 0
  private lastEmittedPostSeq = 0
  private lastEmittedTotalPosts = 0

  constructor(opts: AntigravitySwarmWatcherOptions) {
    this.brainDir = opts.brainDir
    this.conversationId = opts.conversationId
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS
    this.activityThrottleMs = opts.activityThrottleMs ?? SWARM_ACTIVITY_THROTTLE_MS
    this.fullKeyframeIntervalEmits = opts.fullKeyframeIntervalEmits ?? SWARM_FULL_KEYFRAME_INTERVAL_EMITS
    this.fullKeyframeIntervalMs = opts.fullKeyframeIntervalMs ?? SWARM_FULL_KEYFRAME_INTERVAL_MS
    this.now = opts.now ?? Date.now
    this.seedBaselineOnStart = opts.seedBaselineOnStart === true
    this.onSnapshot = opts.onSnapshot
    this.onStallDetected = opts.onStallDetected
    this.stallMonitor = this.createStallMonitor(opts)
    // When resuming an existing swarm (`seedBaselineOnStart`), anchor window token
    // deltas at turn start (minus 1s clock skew margin) so historical worker steps
    // are not re-counted in `turnWorkerUsageDelta()`.
    const windowStart = this.seedBaselineOnStart ? Math.max(0, this.now() - 1_000) : undefined
    this.telemetryCache = new IncrementalTranscriptTelemetryCache(undefined, undefined, windowStart)
  }

  private createStallMonitor(opts: AntigravitySwarmWatcherOptions): SwarmStallMonitor | null {
    const watcherExhausted = opts.onStallExhausted
    const monitorExhausted = opts.stallMonitor?.onStallExhausted
    const combinedExhausted =
      watcherExhausted || monitorExhausted
        ? (ev: SwarmStallExhaustion) => {
            if (this.stopped || !this.turnActive) return
            try { monitorExhausted?.(ev) } catch (err) { void err }
            if (watcherExhausted && watcherExhausted !== monitorExhausted) {
              try { watcherExhausted(ev) } catch (err) { void err }
            }
          }
        : undefined
    if (!opts.onStallDetected && !combinedExhausted) return null
    return new SwarmStallMonitor({
      ...opts.stallMonitor,
      ...(combinedExhausted ? { onStallExhausted: combinedExhausted } : {}),
    })
  }

  start(): void {
    if (this.stopped || this.timer) return
    if (this.seedBaselineOnStart) this.captureBaseline()
    else this.pollOnce(true)
    this.timer = setInterval(() => {
      void this.pollOnceAsync(false)
    }, this.pollMs)
    this.timer.unref()
  }

  /** Trigger an immediate poll (e.g., right after a `swarm` / `post_message` tool step). */
  kick(): void {
    if (this.stopped) return
    this.pollGeneration += 1
    this.pollOnce(true)
  }

  /**
   * Mark this turn as actively engaging the swarm (e.g. an own native swarm tool
   * executed in this turn). If a baseline board already exists and has not yet
   * been emitted for this turn, emit it immediately and refresh from disk.
   */
  activateTurnSwarm(): void {
    if (this.stopped) return
    this.pollGeneration += 1
    // When a resumed turn sits on a dormant all-killed historical board (e.g. a
    // completed swarm from an earlier task), never eagerly resurrect that stale
    // snapshot as `phase: 'running'`. Poll disk instead and only activate once
    // on-disk swarm state actually mutates (new title / worker / board post).
    if (
      this.isDormantBaselineMode() &&
      !this.emittedInTurn &&
      this.lastSnapshot &&
      isHistoricalAllKilledSnapshot(this.lastSnapshot)
    ) {
      this.pollOnce(true)
      return
    }
    this.turnActive = true
    if (!this.emittedInTurn && this.lastSnapshot) {
      const nextRev = this.revision + 1
      const snap: SwarmSnapshot = {
        ...structuredClone(this.lastSnapshot),
        phase: 'running',
        revision: nextRev,
        updatedAt: this.now(),
      }
      this.revision = nextRev
      this.lastSnapshot = snap
      this.lastHash = snapshotFingerprint(snap)
      this.lastStructuralHash = structuralFingerprint(snap)
      this.emitWireSnapshot(snap, true)
    }
    this.pollOnce(true)
  }

  hasSwarm(): boolean {
    return this.lastSnapshot !== null
  }

  hasTurnActivity(): boolean {
    return this.turnActive
  }

  latestSnapshot(): SwarmSnapshot | null {
    return this.lastSnapshot ? structuredClone(this.lastSnapshot) : null
  }

  /** Roll back a stall alert's quota consumption when lock contention prevented board delivery. */
  rollbackStallAlert(alert: SwarmStallAlert): void {
    this.stallMonitor?.rollbackAlert(alert)
  }

  /** Record whether a dispatched stall alert woke a target or landed on an unwoken native board. */
  recordStallAlertDelivery(
    alert: SwarmStallAlert,
    status: 'woken' | 'board_only_unwoken' | 'not_applicable',
  ): void {
    this.stallMonitor?.recordAlertWakeOutcome(alert, status, this.now())
  }

  /** Diagnostic statistics for the `(dev, ino, size, mtimeMs)` transcript tail cache. */
  tailCacheStats(): { hits: number; misses: number; entries: number } {
    return this.tailCache.stats()
  }

  /** True iff this active swarm is stuck in `suppressed_max_alerts` with zero working core members. */
  isStallSuppressedAllParked(): boolean {
    if (this.stopped || !this.turnActive || !this.stallMonitor) return false
    return this.stallMonitor.isStallSuppressedAllParked()
  }

  /** Non-coordinator worker token delta observed during this turn (for tape display accuracy). */
  turnWorkerUsageDelta(): {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    thinkingTokens: number
  } {
    if (!this.turnActive) {
      return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 }
    }
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let thinkingTokens = 0
    for (const convId of this.nonCoordinatorConvIds) {
      const snap = this.telemetryCache.peek(convId)
      if (!snap) continue
      inputTokens += snap.windowInputTokens ?? snap.inputTokens
      outputTokens += snap.windowOutputTokens ?? snap.outputTokens
      cacheReadTokens += snap.windowCacheReadTokens ?? snap.cacheReadTokens
      thinkingTokens += snap.windowThinkingTokens ?? snap.thinkingTokens
    }
    return { inputTokens, outputTokens, cacheReadTokens, thinkingTokens }
  }

  private computeStatSignature(): string {
    const parts: string[] = [
      statSignatureWithinRoot(this.brainDir, [this.conversationId, '.system_generated', 'swarm', 'members.json']),
      statSignatureWithinRoot(this.brainDir, [this.conversationId, '.system_generated', 'swarm', 'board.jsonl']),
    ]
    for (const memberConvId of this.trackedMemberConvIds) {
      parts.push(
        statSignatureWithinRoot(this.brainDir, [memberConvId, '.system_generated', 'logs', 'transcript.jsonl']),
      )
    }
    return parts.join('|')
  }

  private async computeStatSignatureAsync(): Promise<string> {
    const probes: Array<Promise<string>> = [
      statSignatureWithinRootAsync(this.brainDir, [this.conversationId, '.system_generated', 'swarm', 'members.json']),
      statSignatureWithinRootAsync(this.brainDir, [this.conversationId, '.system_generated', 'swarm', 'board.jsonl']),
    ]
    for (const memberConvId of this.trackedMemberConvIds) {
      probes.push(
        statSignatureWithinRootAsync(this.brainDir, [memberConvId, '.system_generated', 'logs', 'transcript.jsonl']),
      )
    }
    return (await Promise.all(probes)).join('|')
  }

  private setTrackedMembers(ids: string[]): void {
    const uniq = Array.from(new Set(ids.filter((id) => CONVERSATION_ID_RE.test(id)))).sort()
    this.trackedMemberConvIds = uniq
    this.nonCoordinatorConvIds = new Set(
      uniq.filter((id) => id.toLowerCase() !== this.conversationId.toLowerCase()),
    )
    const activeSet = new Set(uniq)
    this.telemetryCache.prune(activeSet)
    this.tailCache.prune(activeSet)
  }

  private captureBaseline(): void {
    this.lastStatSignature = this.computeStatSignature()
    const memberConvIds: string[] = []
    // Intentionally omit `telemetryCache` while capturing a dormant baseline:
    // incremental 128 KB chunk draining on historical >128 KB worker transcripts
    // would otherwise create backlog ticks and burn I/O on non-swarm follow-ups.
    const snap = readAntigravitySwarmSnapshot({
      brainDir: this.brainDir,
      conversationId: this.conversationId,
      phase: 'running',
      revision: 0,
      now: this.now(),
      outMemberConvIds: memberConvIds,
      tailCache: this.tailCache,
    })
    if (!snap) return
    this.setTrackedMembers(memberConvIds)
    this.lastStatSignature = this.computeStatSignature()
    this.lastHash = snapshotFingerprint(snap)
    this.lastStructuralHash = structuralFingerprint(snap)
    this.baselineActivationHash = swarmActivationFingerprint(snap)
    this.lastSnapshot = snap
  }

  private clearThrottleTimer(): void {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer)
      this.throttleTimer = null
    }
    this.pendingActivitySnap = null
  }

  private clearKeyframeTimer(): void {
    if (this.keyframeTimer) {
      clearTimeout(this.keyframeTimer)
      this.keyframeTimer = null
    }
  }

  private scheduleQuietKeyframe(): void {
    this.clearKeyframeTimer()
    if (this.stopped || this.fullKeyframeIntervalMs <= 0) return
    if (this.lastEmittedPostSeq <= this.lastFullPostSeq) return
    const delayMs = Math.max(10, this.fullKeyframeIntervalMs)
    this.keyframeTimer = setTimeout(() => {
      this.keyframeTimer = null
      if (this.stopped || !this.lastSnapshot || this.lastEmittedPostSeq <= this.lastFullPostSeq) return
      const nextRev = this.revision + 1
      const snap: SwarmSnapshot = {
        ...structuredClone(this.lastSnapshot),
        revision: nextRev,
        updatedAt: this.now(),
      }
      this.revision = nextRev
      this.lastSnapshot = snap
      this.emitWireSnapshot(snap, true)
    }, delayMs)
    this.keyframeTimer.unref()
  }

  private emitWireSnapshot(fullSnap: SwarmSnapshot, forceFull: boolean): void {
    this.clearThrottleTimer()
    this.clearKeyframeTimer()
    const ts = this.now()
    const headSeq = fullSnap.posts.length > 0 ? fullSnap.posts[fullSnap.posts.length - 1]!.seq : 0
    const postsShrank =
      fullSnap.totalPosts < this.lastEmittedTotalPosts || headSeq < this.lastEmittedPostSeq
    const hasUnkeyframedPosts = headSeq > this.lastFullPostSeq
    const keyframeDue =
      !this.emittedInTurn ||
      forceFull ||
      postsShrank ||
      (hasUnkeyframedPosts &&
        (this.emitsSinceFull >= this.fullKeyframeIntervalEmits ||
          ts - this.lastFullEmitAt >= this.fullKeyframeIntervalMs))

    let wireSnap: SwarmSnapshot
    if (keyframeDue) {
      wireSnap = { ...structuredClone(fullSnap), postsMode: 'full' }
      this.lastFullEmitAt = ts
      this.lastFullPostSeq = headSeq
      this.emitsSinceFull = 0
    } else {
      const deltaPosts = fullSnap.posts.filter((p) => p.seq > this.lastEmittedPostSeq)
      wireSnap = {
        ...structuredClone(fullSnap),
        posts: structuredClone(deltaPosts),
        postsMode: 'delta',
        deltaBaseSeq: this.lastEmittedPostSeq,
      }
      this.emitsSinceFull += 1
    }

    this.lastEmitAt = ts
    this.lastEmittedPostSeq = Math.max(this.lastEmittedPostSeq, headSeq)
    this.lastEmittedTotalPosts = fullSnap.totalPosts
    this.emittedInTurn = true
    if (!keyframeDue && this.lastEmittedPostSeq > this.lastFullPostSeq) {
      this.scheduleQuietKeyframe()
    }
    try {
      this.onSnapshot(wireSnap)
    } catch (err) {
      // Observer errors must never crash the adapter timer loop.
      void err
    }
  }

  private scheduleThrottledActivityEmit(snap: SwarmSnapshot, delayMs: number): void {
    this.pendingActivitySnap = snap
    if (this.throttleTimer) return
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null
      if (this.stopped) {
        this.pendingActivitySnap = null
        return
      }
      const queued = this.pendingActivitySnap
      this.pendingActivitySnap = null
      if (!queued) return
      const nextRev = this.revision + 1
      const toEmit: SwarmSnapshot = { ...queued, revision: nextRev, updatedAt: this.now() }
      this.revision = nextRev
      this.lastSnapshot = toEmit
      this.emitWireSnapshot(toEmit, false)
    }, Math.max(1, delayMs))
    this.throttleTimer.unref()
  }

  private clearBacklogTimer(): void {
    if (this.backlogTimer) {
      clearTimeout(this.backlogTimer)
      this.backlogTimer = null
    }
  }

  private scheduleBacklogCatchup(): void {
    if (this.stopped || this.backlogTimer || !this.telemetryCache.hasAnyBacklog()) return
    this.backlogTimer = setTimeout(() => {
      this.backlogTimer = null
      if (!this.stopped && this.telemetryCache.hasAnyBacklog()) void this.pollOnceAsync(false)
    }, 15)
    this.backlogTimer.unref()
  }

  private evaluateStall(snap: SwarmSnapshot, now: number): void {
    if (this.stopped || !this.turnActive || !this.stallMonitor) return
    const alert = this.stallMonitor.evaluate(snap, now)
    if (!alert || !this.onStallDetected) return
    try {
      this.onStallDetected(alert)
    } catch (err) {
      // Observer errors must never crash the adapter timer loop.
      void err
    }
  }

  private isDormantBaselineMode(): boolean {
    return !this.turnActive && this.seedBaselineOnStart && this.baselineActivationHash !== null
  }

  private shouldSkipUnchangedPoll(force: boolean, isDormantBaseline: boolean, statSig: string): boolean {
    const hasBacklog = !isDormantBaseline && this.telemetryCache.hasAnyBacklog()
    if (force || hasBacklog || this.lastStatSignature === null || statSig !== this.lastStatSignature) return false
    if (this.turnActive && this.lastSnapshot) this.evaluateStall(this.lastSnapshot, this.now())
    return true
  }

  private keepDormantBaselineIfUnchanged(snap: SwarmSnapshot): boolean {
    if (swarmActivationFingerprint(snap) !== this.baselineActivationHash) return false
    this.lastHash = snapshotFingerprint(snap)
    this.lastStructuralHash = structuralFingerprint(snap)
    this.lastSnapshot = snap
    return true
  }

  private finishPollEmit(snap: SwarmSnapshot, ts: number): void {
    if (this.telemetryCache.hasAnyBacklog()) this.scheduleBacklogCatchup()
    const hash = snapshotFingerprint(snap)
    const structHash = structuralFingerprint(snap)
    if (this.startedAt === undefined) {
      this.startedAt = snap.updatedAt
      snap.startedAt = this.startedAt
    }
    if (hash === this.lastHash) {
      if (!this.turnActive || !this.stallMonitor) return
      // Wire dedup ignores lastActiveAt; keep the quiet-tick input fresh anyway.
      this.lastSnapshot = { ...snap, revision: this.revision }
      if (this.pendingActivitySnap) this.pendingActivitySnap = this.lastSnapshot
      this.evaluateStall(this.lastSnapshot, ts)
      return
    }
    const isStructuralChange = !this.emittedInTurn || structHash !== this.lastStructuralHash
    this.turnActive = true
    this.lastHash = hash
    this.lastStructuralHash = structHash

    if (!isStructuralChange && this.activityThrottleMs > 0) {
      const elapsed = ts - this.lastEmitAt
      if (elapsed < this.activityThrottleMs) {
        this.lastSnapshot = { ...snap, revision: this.revision }
        this.scheduleThrottledActivityEmit(snap, this.activityThrottleMs - elapsed)
        this.evaluateStall(this.lastSnapshot, ts)
        return
      }
    }

    const nextRev = this.revision + 1
    const toEmit: SwarmSnapshot = snap.revision === nextRev ? snap : { ...snap, revision: nextRev }
    this.revision = nextRev
    this.lastSnapshot = toEmit
    this.emitWireSnapshot(toEmit, false)
    this.evaluateStall(toEmit, ts)
  }

  private buildReadOpts(
    phase: SwarmPhase,
    revision: number,
    now: number,
    extra?: { outMemberConvIds?: string[]; withTelemetry?: boolean; drainTelemetry?: boolean; startedAt?: number },
  ) {
    return {
      brainDir: this.brainDir,
      conversationId: this.conversationId,
      phase,
      revision,
      now,
      tailCache: this.tailCache,
      ...(extra?.startedAt !== undefined ? { startedAt: extra.startedAt } : {}),
      ...(extra?.outMemberConvIds ? { outMemberConvIds: extra.outMemberConvIds } : {}),
      ...(extra?.withTelemetry ? { telemetryCache: this.telemetryCache } : {}),
      ...(extra?.drainTelemetry ? { drainTelemetry: true } : {}),
    }
  }

  private rereadActiveSnapshotSync(ts: number): SwarmSnapshot | null {
    const prevTracked = this.trackedMemberConvIds
    const preSig = this.computeStatSignature()
    const memberConvIds: string[] = []
    const activeSnap = readAntigravitySwarmSnapshot(
      this.buildReadOpts('running', this.revision + 1, ts, {
        startedAt: this.startedAt, outMemberConvIds: memberConvIds, withTelemetry: true,
      }),
    )
    if (!activeSnap) return null
    this.setTrackedMembers(memberConvIds)
    const postSig = this.computeStatSignature()
    this.lastStatSignature = trackedSignaturesAdvanced(prevTracked, preSig, this.trackedMemberConvIds, postSig)
      ? null
      : postSig
    return activeSnap
  }

  private pollOnce(force: boolean): void {
    if (this.stopped) return
    const isDormantBaseline = this.isDormantBaselineMode()
    const prevTracked = this.trackedMemberConvIds
    const statSig = this.computeStatSignature()
    if (this.shouldSkipUnchangedPoll(force, isDormantBaseline, statSig)) return
    const memberConvIds: string[] = []
    const ts = this.now()
    let snap = readAntigravitySwarmSnapshot(
      this.buildReadOpts('running', this.revision + 1, ts, {
        startedAt: this.startedAt, outMemberConvIds: memberConvIds, withTelemetry: !isDormantBaseline,
      }),
    )
    if (!snap) return
    this.setTrackedMembers(memberConvIds)
    const postSig = this.computeStatSignature()
    this.lastStatSignature = trackedSignaturesAdvanced(prevTracked, statSig, this.trackedMemberConvIds, postSig)
      ? null
      : postSig
    if (isDormantBaseline) {
      if (this.keepDormantBaselineIfUnchanged(snap)) return
      this.turnActive = true
      snap = this.rereadActiveSnapshotSync(ts) ?? snap
    }
    this.finishPollEmit(snap, ts)
  }

  private async rereadActiveSnapshotAsync(gen: number, ts: number): Promise<SwarmSnapshot | null | 'aborted'> {
    const prevTracked = this.trackedMemberConvIds
    const preSig = await this.computeStatSignatureAsync()
    if (this.stopped || gen !== this.pollGeneration) return 'aborted'
    const memberConvIds: string[] = []
    const activeSnap = await readAntigravitySwarmSnapshotAsync(
      this.buildReadOpts('running', this.revision + 1, ts, {
        startedAt: this.startedAt, outMemberConvIds: memberConvIds, withTelemetry: true,
      }),
    )
    if (this.stopped || gen !== this.pollGeneration) return 'aborted'
    if (!activeSnap) return null
    this.setTrackedMembers(memberConvIds)
    const postSig = await this.computeStatSignatureAsync()
    if (this.stopped || gen !== this.pollGeneration) return 'aborted'
    this.lastStatSignature = trackedSignaturesAdvanced(prevTracked, preSig, this.trackedMemberConvIds, postSig)
      ? null
      : postSig
    return activeSnap
  }

  private async pollOnceAsync(force: boolean): Promise<void> {
    if (this.stopped || this.pollInFlight) return
    this.pollInFlight = true
    const gen = this.pollGeneration
    try {
      const isDormantBaseline = this.isDormantBaselineMode()
      const prevTracked = this.trackedMemberConvIds
      const statSig = await this.computeStatSignatureAsync()
      if (this.stopped || gen !== this.pollGeneration) return
      if (this.shouldSkipUnchangedPoll(force, isDormantBaseline, statSig)) return
      const memberConvIds: string[] = []
      const ts = this.now()
      let snap = await readAntigravitySwarmSnapshotAsync(
        this.buildReadOpts('running', this.revision + 1, ts, {
          startedAt: this.startedAt, outMemberConvIds: memberConvIds, withTelemetry: !isDormantBaseline,
        }),
      )
      if (this.stopped || gen !== this.pollGeneration || !snap) return
      this.setTrackedMembers(memberConvIds)
      const postSig = await this.computeStatSignatureAsync()
      if (this.stopped || gen !== this.pollGeneration) return
      this.lastStatSignature = trackedSignaturesAdvanced(prevTracked, statSig, this.trackedMemberConvIds, postSig)
        ? null
        : postSig
      if (isDormantBaseline) {
        if (this.keepDormantBaselineIfUnchanged(snap)) return
        this.turnActive = true
        const activeSnap = await this.rereadActiveSnapshotAsync(gen, ts)
        if (activeSnap === 'aborted') return
        if (activeSnap) snap = activeSnap
      }
      this.finishPollEmit(snap, ts)
    } finally {
      this.pollInFlight = false
    }
  }

  /** Stop polling and capture one final authoritative snapshot with terminal phase. */
  stopAndReadFinal(phase: SwarmPhase): SwarmSnapshot | null {
    this.stop()
    if (!this.turnActive) {
      const probe = readAntigravitySwarmSnapshot(
        this.buildReadOpts('running', this.revision + 1, this.now(), { startedAt: this.startedAt }),
      )
      if (!probe) return null
      if (
        this.seedBaselineOnStart &&
        this.baselineActivationHash !== null &&
        swarmActivationFingerprint(probe) === this.baselineActivationHash
      ) {
        return null
      }
      this.turnActive = true
    }
    const nextRev = this.revision + 1
    const finalMemberConvIds: string[] = []
    const snap = readAntigravitySwarmSnapshot(
      this.buildReadOpts(phase, nextRev, this.now(), {
        startedAt: this.startedAt, outMemberConvIds: finalMemberConvIds, withTelemetry: true, drainTelemetry: true,
      }),
    )
    if (finalMemberConvIds.length > 0) this.setTrackedMembers(finalMemberConvIds)
    if (!snap) {
      if (!this.lastSnapshot) return null
      const fallback = settleSwarmSnapshotTerminal(this.lastSnapshot, phase)
      this.revision = fallback.revision
      this.lastSnapshot = fallback
      return structuredClone(fallback)
    }
    this.revision = nextRev
    this.lastSnapshot = snap
    return structuredClone(snap)
  }

  stop(): void {
    this.stopped = true
    this.pollGeneration += 1
    this.stallMonitor?.reset()
    this.clearThrottleTimer()
    this.clearKeyframeTimer()
    this.clearBacklogTimer()
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
