/**
 * Deterministic zero-token stall monitor for Antigravity Swarms (OCV5-848).
 *
 * Replaces the built-in LLM `@monitor` worker (which woke on a 3-minute cron
 * inside its own growing conversation history and burned tens of millions of
 * cache-read tokens on idle ticks).
 *
 * Bounded state only (never accumulates transcript/prompt history):
 *   1. Stage boundary (`lastDoneSeq`, `doneMemberSnapshot`) — resets cleanly
 *      only on an explicit new-stage start signal (coordinator non-`[done]`
 *      post or newly recruited core worker), ignoring late worker stragglers.
 *   2. Business progress key (`lastBusinessKey`) separated from transient
 *      activity (`lastActivityKey`, `lastQuietSince`): transient wake/re-park
 *      (e.g. a member waking on `[stall]`, bumping `stepCount`, and re-entering
 *      `swarm_wait` without posting work) delays the idle clock but NEVER resets
 *      `alertCount` or `repingedMentions`.
 *   3. Alert backoff state (`alertCount`, `lastAlertAt`) — hard-capped at
 *      `maxAlerts`.
 *   4. Per-member re-ping map (`repingedMentions`) — bounded by active roster
 *      size, escalating to `@coordinator` if a direct re-ping went unanswered.
 */
import type {
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmSnapshot,
} from '@openclaude/protocol'
import {
  DEFAULT_SWARM_MEMBER_FAILED_THRESHOLD_MS,
  DEFAULT_SWARM_STALL_DIAGNOSTIC_THROTTLE_MS,
  DEFAULT_SWARM_STALL_EXHAUSTED_GRACE_MS,
  DEFAULT_SWARM_STALL_MAX_ALERTS,
  DEFAULT_SWARM_STALL_RETRY_COOLDOWN_MS,
  DEFAULT_SWARM_STALL_THRESHOLD_MS,
  DEFAULT_SWARM_UNWOKEN_DEADLOCK_GRACE_MS,
  DEFAULT_SWARM_WORKING_STALL_THRESHOLD_MS,
  GATEWAY_STALL_MONITOR_AGENT,
  effectivePostMentions,
  formatIdleMinutes,
  isCoordinatorDonePost,
  isMemberEffectivelyWaiting,
  isMonitorPost,
  isProgressUpdatePost,
  isSwarmAuxiliaryRole,
  isSwarmMonitorAgentName,
  sanitizeQuotedText,
  type SwarmStallAlert,
  type SwarmStallDiagnosticEvent,
  type SwarmStallDiagnosticKind,
  type SwarmStallExhaustion,
  type SwarmStallMonitorOptions,
  type SwarmStallReason,
} from './swarmStallTypes.js'

import { classifyWork, diagnoseBoardStall } from './swarmStallBoard.js'

function hasIncompleteMemberEvidence(liveCoreMembers: readonly SwarmMemberSnapshot[]): boolean {
  return liveCoreMembers.some(
    (m) =>
      m.livenessEvidencePartial === true ||
      (m.livenessEvidencePartial === undefined && m.telemetryPartial === true),
  )
}

export {
  DEFAULT_SWARM_MEMBER_FAILED_THRESHOLD_MS,
  DEFAULT_SWARM_STALL_DIAGNOSTIC_THROTTLE_MS,
  DEFAULT_SWARM_STALL_EXHAUSTED_GRACE_MS,
  DEFAULT_SWARM_STALL_MAX_ALERTS,
  DEFAULT_SWARM_STALL_RETRY_COOLDOWN_MS,
  DEFAULT_SWARM_STALL_THRESHOLD_MS,
  DEFAULT_SWARM_UNWOKEN_DEADLOCK_GRACE_MS,
  DEFAULT_SWARM_WORKING_STALL_THRESHOLD_MS,
  GATEWAY_STALL_MONITOR_AGENT,
  effectivePostMentions,
  isMemberEffectivelyWaiting,
  isProgressUpdatePost,
  isSwarmAuxiliaryRole,
  isSwarmMonitorAgentName,
  type SwarmStallAlert,
  type SwarmStallDiagnosticEvent,
  type SwarmStallDiagnosticKind,
  type SwarmStallExhaustion,
  type SwarmStallMonitorOptions,
  type SwarmStallReason,
}

interface FailedWorkerTracker {
  since: number
  coordBaselineSeq: number
  alerted: boolean
}

export class SwarmStallMonitor {
  private readonly stallThresholdMs: number
  private readonly workingStallThresholdMs: number
  private readonly memberFailedThresholdMs: number
  private readonly unwokenExhaustedGraceMs: number | null
  private readonly retryCooldownMs: number
  private readonly exhaustedGraceMs: number
  private readonly maxAlerts: number
  private readonly onDiagnostic?: (event: SwarmStallDiagnosticEvent) => void
  private readonly onStallExhausted?: (event: SwarmStallExhaustion) => void
  private readonly diagnosticThrottleMs: number

  private lastDoneSeq = 0
  private lastBoardHead = 0
  private lastRevision = 0
  private stageDone = false
  private doneWorkerNames = new Set<string>()
  private lastBusinessKey: string | null = null
  private lastActivityKey: string | null = null
  private lastQuietSince = 0
  private stageGeneration = 0
  private alertCount = 0
  private lastAlertAt = 0
  private prevAlertAt = 0
  private exhaustedEmitted = false
  private unwokenParkedAlertAt: number | null = null
  private lastWorkingMembers: readonly string[] = []
  private lastIncompleteEvidence = false
  private readonly repingedMentions = new Map<string, number>()
  private readonly failedWorkers = new Map<string, FailedWorkerTracker>()
  private lastAlertedFailedWorker: string | null = null
  private lastDiagnosticKind: SwarmStallDiagnosticKind | null = null
  private lastDiagnosticAt = 0

  constructor(opts?: SwarmStallMonitorOptions) {
    this.stallThresholdMs = Math.max(1_000, opts?.stallThresholdMs ?? DEFAULT_SWARM_STALL_THRESHOLD_MS)
    this.workingStallThresholdMs = Math.max(
      this.stallThresholdMs,
      opts?.workingStallThresholdMs ??
        Math.max(this.stallThresholdMs * 2, DEFAULT_SWARM_WORKING_STALL_THRESHOLD_MS),
    )
    this.memberFailedThresholdMs = Math.max(
      1_000,
      opts?.memberFailedThresholdMs ??
        Math.min(this.stallThresholdMs, DEFAULT_SWARM_MEMBER_FAILED_THRESHOLD_MS),
    )
    const explicitMultiAlertSchedule =
      opts?.retryCooldownMs !== undefined ||
      opts?.exhaustedGraceMs !== undefined ||
      opts?.maxAlerts !== undefined
    this.unwokenExhaustedGraceMs =
      opts?.unwokenExhaustedGraceMs !== undefined
        ? opts.unwokenExhaustedGraceMs >= 0
          ? opts.unwokenExhaustedGraceMs
          : null
        : explicitMultiAlertSchedule
          ? null
          : DEFAULT_SWARM_UNWOKEN_DEADLOCK_GRACE_MS
    this.retryCooldownMs = Math.max(1_000, opts?.retryCooldownMs ?? DEFAULT_SWARM_STALL_RETRY_COOLDOWN_MS)
    this.exhaustedGraceMs = Math.max(0, opts?.exhaustedGraceMs ?? this.retryCooldownMs)
    this.maxAlerts = Math.max(1, Math.floor(opts?.maxAlerts ?? DEFAULT_SWARM_STALL_MAX_ALERTS))
    this.onDiagnostic = opts?.onDiagnostic
    this.onStallExhausted = opts?.onStallExhausted
    this.diagnosticThrottleMs = Math.max(
      0,
      opts?.diagnosticThrottleMs ?? DEFAULT_SWARM_STALL_DIAGNOSTIC_THROTTLE_MS,
    )
  }

  /** True iff the active stage has exhausted stall alerts (or converged on unwoken deadlock), zero core members are working, and transcript evidence is complete. */
  isStallSuppressedAllParked(): boolean {
    return (
      !this.stageDone &&
      !this.lastIncompleteEvidence &&
      (this.alertCount >= this.maxAlerts || this.exhaustedEmitted) &&
      this.lastWorkingMembers.length === 0
    )
  }

  /** Record whether a dispatched stall alert woke a target or landed on an unwoken native board. */
  recordAlertWakeOutcome(
    alert: SwarmStallAlert,
    status: 'woken' | 'board_only_unwoken' | 'not_applicable',
    now: number = Date.now(),
  ): void {
    if (alert.generation !== this.stageGeneration) return
    if (status === 'woken') {
      this.unwokenParkedAlertAt = null
      return
    }
    if (
      status === 'board_only_unwoken' &&
      this.unwokenExhaustedGraceMs !== null &&
      this.lastWorkingMembers.length === 0 &&
      !this.lastIncompleteEvidence &&
      this.unwokenParkedAlertAt === null
    ) {
      this.unwokenParkedAlertAt = this.lastAlertAt > 0 ? this.lastAlertAt : now
    }
  }

  /** Clear all state on turn end, user stop, or swarm teardown. */
  reset(): void {
    this.lastDoneSeq = 0
    this.lastBoardHead = 0
    this.lastRevision = 0
    this.stageDone = false
    this.doneWorkerNames.clear()
    this.lastBusinessKey = null
    this.lastActivityKey = null
    this.lastQuietSince = 0
    this.lastWorkingMembers = []
    this.lastIncompleteEvidence = false
    this.failedWorkers.clear()
    this.lastDiagnosticKind = null
    this.lastDiagnosticAt = 0
    this.clearAlertState()
  }

  private clearAlertState(): void {
    this.stageGeneration += 1
    this.alertCount = 0
    this.lastAlertAt = 0
    this.prevAlertAt = 0
    this.exhaustedEmitted = false
    this.unwokenParkedAlertAt = null
    this.lastAlertedFailedWorker = null
    this.repingedMentions.clear()
  }

  rollbackAlert(alert: SwarmStallAlert, expectedGeneration?: number): void {
    const gen = expectedGeneration ?? alert.generation
    if (gen !== this.stageGeneration) return
    if (this.alertCount !== alert.attempt || this.alertCount <= 0) return
    this.alertCount -= 1
    this.lastAlertAt = this.prevAlertAt
    if (this.alertCount <= 0) this.unwokenParkedAlertAt = null
    if (this.alertCount < this.maxAlerts) this.exhaustedEmitted = false
    if (alert.reason === 'member_failed' && this.lastAlertedFailedWorker) {
      const tracker = this.failedWorkers.get(this.lastAlertedFailedWorker)
      if (tracker) tracker.alerted = false
      this.lastAlertedFailedWorker = null
    }
    if (alert.reason === 'unanswered_mention') {
      const targetLower = alert.target.trim().toLowerCase()
      const cited = alert.citedSeqs[0]
      if (cited !== undefined && this.repingedMentions.get(targetLower) === cited) {
        this.repingedMentions.delete(targetLower)
      }
    }
  }

  private emitDiagnostic(
    now: number,
    event: SwarmStallDiagnosticEvent,
    opts?: { immediate?: boolean },
  ): void {
    if (!this.onDiagnostic) return
    const immediate = opts?.immediate === true
    if (
      !immediate &&
      this.lastDiagnosticKind === event.kind &&
      this.diagnosticThrottleMs > 0 &&
      now - this.lastDiagnosticAt < this.diagnosticThrottleMs
    ) {
      return
    }
    this.lastDiagnosticKind = event.kind
    this.lastDiagnosticAt = now
    try {
      this.onDiagnostic(event)
    } catch (err) {
      // Diagnostic observer errors must never break stall monitoring.
      void err
    }
  }

  /**
   * Inspect the watcher's full, bounded snapshot with zero I/O and zero LLM calls.
   * Working members and accepted peer handoffs get a longer quiet window.
   */
  evaluate(snap: SwarmSnapshot, now: number = Date.now()): SwarmStallAlert | null {
    if (snap.revision < this.lastRevision) return null
    if (snap.phase !== 'running' && snap.phase !== 'starting') {
      this.emitDiagnostic(now, {
        kind: 'skipped_phase',
        swarmId: snap.swarmId,
        phase: snap.phase,
        headSeq: 0,
        idleMs: 0,
        alertCount: this.alertCount,
        workingMembers: [],
        waitingMembers: [],
      })
      this.reset()
      return null
    }

    const nonMonitorPosts = snap.posts.filter((p) => !isMonitorPost(p)).sort((a, b) => a.seq - b.seq)
    const effectiveHeadSeq = nonMonitorPosts.at(-1)?.seq ?? 0
    if (effectiveHeadSeq < this.lastBoardHead) return null
    this.lastBoardHead = effectiveHeadSeq
    this.lastRevision = snap.revision

    const liveCoreMembers = snap.members.filter(
      (m) => m.status !== 'killed' && !isSwarmAuxiliaryRole(m.role),
    )
    const liveWorkers = liveCoreMembers.filter((m) => m.role !== 'coordinator')
    if (liveWorkers.length === 0) return this.handleNoLiveWorkers(snap, liveCoreMembers, now)

    const { workingMembers, waitingMembers } = classifyWork(liveCoreMembers)
    this.lastWorkingMembers = workingMembers
    this.lastIncompleteEvidence = hasIncompleteMemberEvidence(liveCoreMembers)

    const stagePosts = this.reconcileStageBoundary({
      snap,
      nonMonitorPosts,
      liveWorkers,
      workingMembers,
      waitingMembers,
      effectiveHeadSeq,
      now,
    })
    if (!stagePosts) return null

    const sortedCore = [...liveCoreMembers].sort((a, b) => a.name.localeCompare(b.name))

    // Independent business progress key: strictly excludes `stepCount`, `unreadCount`,
    // and transient `working`/`waiting` toggles so an alert waking a member that merely
    // re-enters `swarm_wait` CANNOT reset `alertCount` or bypass the 3-alert cap.
    const businessKey = [
      effectiveHeadSeq,
      ...sortedCore.map((m) => `${m.name}:${m.failed ? 1 : 0}:${m.lastPostSeq ?? 0}`),
    ].join('|')

    // Activity key tracks transient work/step movement so we postpone alerting while
    // a member is actively stepping, without resetting the alert budget.
    const activityKey = [
      businessKey,
      ...sortedCore.map(
        (m) =>
          `${m.name}:${isMemberEffectivelyWaiting(m) ? 'parked' : m.status}:${m.stepCount}:${m.toolCalls ?? 0}:${m.lastActiveAt ?? 0}:${m.activity ?? ''}`,
      ),
    ].join('|')

    const anyWorking = workingMembers.length > 0
    if (anyWorking) this.unwokenParkedAlertAt = null
    const coordLastPostSeq = liveCoreMembers.find((m) => m.role === 'coordinator')?.lastPostSeq ?? 0
    this.syncFailedWorkerTrackers(liveWorkers, coordLastPostSeq, now)

    if (this.lastBusinessKey === null) {
      this.lastBusinessKey = businessKey
      this.lastActivityKey = activityKey
      this.lastQuietSince = now
      this.emitDiagnostic(now, {
        kind: anyWorking ? 'skipped_working' : 'quiet_waiting',
        swarmId: snap.swarmId,
        phase: snap.phase,
        headSeq: effectiveHeadSeq,
        idleMs: 0,
        alertCount: this.alertCount,
        workingMembers,
        waitingMembers,
        detail: 'baseline_seeded',
      })
      return null
    }

    if (businessKey !== this.lastBusinessKey) {
      this.lastBusinessKey = businessKey
      this.lastActivityKey = activityKey
      this.lastQuietSince = now
      this.clearAlertState()
      this.emitDiagnostic(now, {
        kind: 'progress_reset',
        swarmId: snap.swarmId,
        phase: snap.phase,
        headSeq: effectiveHeadSeq,
        idleMs: 0,
        alertCount: 0,
        workingMembers,
        waitingMembers,
      })
      return null
    }

    return this.evaluateSteadyStateStall({
      snap,
      liveCoreMembers,
      liveWorkers,
      workingMembers,
      waitingMembers,
      stagePosts,
      activityKey,
      anyWorking,
      coordLastPostSeq,
      effectiveHeadSeq,
      now,
    })
  }

  private reconcileStageBoundary(input: {
    snap: SwarmSnapshot
    nonMonitorPosts: readonly SwarmBoardPost[]
    liveWorkers: readonly SwarmMemberSnapshot[]
    workingMembers: readonly string[]
    waitingMembers: readonly string[]
    effectiveHeadSeq: number
    now: number
  }): readonly SwarmBoardPost[] | null {
    const { snap, nonMonitorPosts, liveWorkers, workingMembers, waitingMembers, effectiveHeadSeq, now } = input
    let newestDoneSeq = this.lastDoneSeq
    for (const post of nonMonitorPosts) {
      if (isCoordinatorDonePost(post) && post.seq > newestDoneSeq) newestDoneSeq = post.seq
    }
    const currentWorkerNames = new Set(liveWorkers.map((w) => w.name.toLowerCase()))
    if (newestDoneSeq > this.lastDoneSeq) {
      this.lastDoneSeq = newestDoneSeq
      this.stageDone = true
      this.doneWorkerNames = currentWorkerNames
      this.clearAlertState()
      this.emitDiagnostic(
        now,
        {
          kind: 'stage_done_entered', swarmId: snap.swarmId, phase: snap.phase, headSeq: effectiveHeadSeq,
          idleMs: 0, alertCount: 0, workingMembers, waitingMembers, detail: `doneSeq=#${newestDoneSeq}`,
        },
        { immediate: true },
      )
    }
    const postsAfterDone = nonMonitorPosts.filter((p) => p.seq > this.lastDoneSeq)
    if (!this.stageDone) return postsAfterDone
    const coordinatorStartedNewStage = postsAfterDone.some(
      (p) => p.agent.trim().toLowerCase() === 'coordinator' && !isCoordinatorDonePost(p),
    )
    const newWorkerRecruited = [...currentWorkerNames].some((n) => !this.doneWorkerNames.has(n))
    if (!coordinatorStartedNewStage && !newWorkerRecruited) {
      this.lastQuietSince = now
      this.emitDiagnostic(now, {
        kind: 'stage_done_suppressed', swarmId: snap.swarmId, phase: snap.phase, headSeq: effectiveHeadSeq,
        idleMs: 0, alertCount: this.alertCount, workingMembers, waitingMembers,
      })
      return null
    }
    this.stageDone = false
    this.doneWorkerNames.clear()
    this.clearAlertState()
    this.emitDiagnostic(
      now,
      {
        kind: 'stage_rearmed', swarmId: snap.swarmId, phase: snap.phase, headSeq: effectiveHeadSeq,
        idleMs: 0, alertCount: 0, workingMembers, waitingMembers,
        detail: coordinatorStartedNewStage ? 'coordinator_post' : 'new_worker',
      },
      { immediate: true },
    )
    return postsAfterDone
  }

  private evaluateSteadyStateStall(input: {
    snap: SwarmSnapshot
    liveCoreMembers: readonly SwarmMemberSnapshot[]
    liveWorkers: readonly SwarmMemberSnapshot[]
    workingMembers: readonly string[]
    waitingMembers: readonly string[]
    stagePosts: readonly SwarmBoardPost[]
    activityKey: string
    anyWorking: boolean
    coordLastPostSeq: number
    effectiveHeadSeq: number
    now: number
  }): SwarmStallAlert | null {
    const {
      snap, liveCoreMembers, liveWorkers, workingMembers, waitingMembers,
      stagePosts, activityKey, anyWorking, coordLastPostSeq, effectiveHeadSeq, now,
    } = input
    // Decoupled Rule 1 (`member_failed`): alert `@coordinator` within `memberFailedThresholdMs`
    // even while sibling workers are stepping (`activityKey` changing) or under the 40-min working threshold.
    const urgentFailedAlert = this.tryEmitUrgentFailedWorkerAlert({
      snap, liveWorkers, workingMembers, waitingMembers, coordLastPostSeq, effectiveHeadSeq, now,
    })
    if (urgentFailedAlert) return urgentFailedAlert

    if (activityKey !== this.lastActivityKey) {
      this.lastActivityKey = activityKey
      this.lastQuietSince = now
      this.unwokenParkedAlertAt = null
      this.emitDiagnostic(now, {
        kind: anyWorking ? 'skipped_working' : 'activity_postponed',
        swarmId: snap.swarmId, phase: snap.phase, headSeq: effectiveHeadSeq, idleMs: 0,
        alertCount: this.alertCount, workingMembers, waitingMembers,
      })
      return null
    }

    const idleMs = Math.max(0, now - this.lastQuietSince)
    const unwokenGrace = this.checkUnwokenParkedGrace(
      snap, anyWorking, idleMs, effectiveHeadSeq, workingMembers, waitingMembers, now,
    )
    if (unwokenGrace !== 'continue') return unwokenGrace

    const activeThresholdMs = anyWorking ? this.workingStallThresholdMs : this.stallThresholdMs
    if (idleMs < activeThresholdMs) {
      this.emitDiagnostic(now, {
        kind: anyWorking ? 'skipped_working' : 'quiet_waiting',
        swarmId: snap.swarmId, phase: snap.phase, headSeq: effectiveHeadSeq, idleMs,
        alertCount: this.alertCount, workingMembers, waitingMembers,
      })
      return null
    }
    if (this.alertCount >= this.maxAlerts || this.exhaustedEmitted) {
      return this.handleMaxAlertsReached(snap, now, idleMs, effectiveHeadSeq, workingMembers, waitingMembers)
    }
    if (this.alertCount > 0 && now - this.lastAlertAt < this.retryCooldownMs) {
      this.emitDiagnostic(now, {
        kind: 'suppressed_cooldown',
        swarmId: snap.swarmId, phase: snap.phase, headSeq: effectiveHeadSeq, idleMs,
        alertCount: this.alertCount, workingMembers, waitingMembers,
      })
      return null
    }

    const attempt = this.alertCount + 1
    const diagnosis = diagnoseBoardStall({
      snap, liveCoreMembers, liveWorkers, workingMembers, stagePosts,
      repingedMentions: this.repingedMentions, workingStallThresholdMs: this.workingStallThresholdMs,
      effectiveHeadSeq, idleMs, attempt,
    })
    if (!diagnosis) return null
    return this.commitAndEmitAlert(snap, diagnosis, attempt, idleMs, effectiveHeadSeq, workingMembers, waitingMembers, now)
  }

  private checkUnwokenParkedGrace(
    snap: SwarmSnapshot,
    anyWorking: boolean,
    idleMs: number,
    effectiveHeadSeq: number,
    workingMembers: readonly string[],
    waitingMembers: readonly string[],
    now: number,
  ): SwarmStallAlert | null | 'continue' {
    if (
      anyWorking ||
      this.lastIncompleteEvidence ||
      this.unwokenExhaustedGraceMs === null ||
      this.unwokenParkedAlertAt === null
    ) {
      return 'continue'
    }
    if (now - this.unwokenParkedAlertAt >= this.unwokenExhaustedGraceMs) {
      return this.emitStallExhaustion(
        snap, now, idleMs, effectiveHeadSeq, workingMembers, waitingMembers, 'unwoken_all_parked',
      )
    }
    this.emitDiagnostic(now, {
      kind: 'suppressed_cooldown',
      swarmId: snap.swarmId, phase: snap.phase, headSeq: effectiveHeadSeq, idleMs,
      alertCount: this.alertCount, workingMembers, waitingMembers, detail: 'unwoken_grace_pending',
    })
    return null
  }

  private syncFailedWorkerTrackers(
    liveWorkers: readonly SwarmMemberSnapshot[],
    coordLastPostSeq: number,
    now: number,
  ): void {
    const activeFailed = new Set<string>()
    for (const w of liveWorkers) {
      if (w.failed !== true) continue
      const key = w.name.toLowerCase()
      activeFailed.add(key)
      if (!this.failedWorkers.has(key)) {
        this.failedWorkers.set(key, { since: now, coordBaselineSeq: coordLastPostSeq, alerted: false })
      }
    }
    for (const key of this.failedWorkers.keys()) {
      if (!activeFailed.has(key)) this.failedWorkers.delete(key)
    }
  }

  private tryEmitUrgentFailedWorkerAlert(input: {
    snap: SwarmSnapshot
    liveWorkers: readonly SwarmMemberSnapshot[]
    workingMembers: readonly string[]
    waitingMembers: readonly string[]
    coordLastPostSeq: number
    effectiveHeadSeq: number
    now: number
  }): SwarmStallAlert | null {
    const { snap, liveWorkers, workingMembers, waitingMembers, coordLastPostSeq, effectiveHeadSeq, now } = input
    if (this.alertCount >= this.maxAlerts || this.exhaustedEmitted) return null
    if (this.alertCount > 0 && now - this.lastAlertAt < this.retryCooldownMs) return null
    for (const w of liveWorkers) {
      if (w.failed !== true) continue
      const key = w.name.toLowerCase()
      const tracker = this.failedWorkers.get(key)
      if (!tracker || tracker.alerted || coordLastPostSeq > tracker.coordBaselineSeq) continue
      const failedMs = Math.max(0, now - tracker.since)
      if (failedMs < this.memberFailedThresholdMs) continue
      tracker.alerted = true
      this.lastAlertedFailedWorker = key
      const attempt = this.alertCount + 1
      const safeName = sanitizeQuotedText(w.name, 64, 'worker')
      const errSummary = sanitizeQuotedText(w.lastError, 120, '执行出错')
      const idleMins = formatIdleMinutes(failedMs)
      const cited = w.lastPostSeq ? [w.lastPostSeq] : []
      const message = workingMembers.length > 0
        ? `@coordinator [stall] 成员 \`${safeName}\` 执行异常（${errSummary}），距异常已 ${idleMins} 分钟且协调者尚未发新进展，请检查是否需要重试、切换模型或回收。`
        : `@coordinator [stall] 成员 \`${safeName}\` 执行异常（${errSummary}），全员已静默 ${idleMins} 分钟，请检查是否需要重试、切换模型或回收。`
      return this.commitAndEmitAlert(
        snap,
        { target: 'coordinator', channel: 'main', reason: 'member_failed', message, attempt, idleMs: failedMs, headSeq: effectiveHeadSeq, citedSeqs: cited },
        attempt, failedMs, effectiveHeadSeq, workingMembers, waitingMembers, now,
      )
    }
    return null
  }

  private commitAndEmitAlert(
    snap: SwarmSnapshot,
    diagnosis: Omit<SwarmStallAlert, 'generation'>,
    attempt: number,
    idleMs: number,
    effectiveHeadSeq: number,
    workingMembers: readonly string[],
    waitingMembers: readonly string[],
    now: number,
  ): SwarmStallAlert {
    const alert: SwarmStallAlert = { ...diagnosis, generation: this.stageGeneration }
    this.prevAlertAt = this.lastAlertAt
    this.alertCount = attempt
    this.lastAlertAt = now
    this.emitDiagnostic(
      now,
      {
        kind: 'alert_emitted',
        swarmId: snap.swarmId,
        phase: snap.phase,
        headSeq: effectiveHeadSeq,
        idleMs,
        alertCount: attempt,
        workingMembers,
        waitingMembers,
        reason: alert.reason,
        target: alert.target,
      },
      { immediate: true },
    )
    return alert
  }

  private emitStallExhaustion(
    snap: SwarmSnapshot,
    now: number,
    idleMs: number,
    effectiveHeadSeq: number,
    workingMembers: readonly string[],
    waitingMembers: readonly string[],
    reason: SwarmStallExhaustion['reason'],
  ): null {
    if (this.exhaustedEmitted) {
      this.emitDiagnostic(now, {
        kind: 'suppressed_max_alerts',
        swarmId: snap.swarmId,
        phase: snap.phase,
        headSeq: effectiveHeadSeq,
        idleMs,
        alertCount: this.alertCount,
        workingMembers,
        waitingMembers,
      })
      return null
    }
    this.exhaustedEmitted = true
    this.emitDiagnostic(
      now,
      {
        kind: 'stall_exhausted',
        swarmId: snap.swarmId,
        phase: snap.phase,
        headSeq: effectiveHeadSeq,
        idleMs,
        alertCount: this.alertCount,
        workingMembers,
        waitingMembers,
        detail: reason,
      },
      { immediate: true },
    )
    if (this.onStallExhausted) {
      try {
        this.onStallExhausted({
          swarmId: snap.swarmId,
          generation: this.stageGeneration,
          idleMs,
          alertCount: this.alertCount,
          headSeq: effectiveHeadSeq,
          waitingMembers: [...waitingMembers],
          reason,
        })
      } catch (err) {
        void err
      }
    }
    return null
  }

  private handleMaxAlertsReached(
    snap: SwarmSnapshot,
    now: number,
    idleMs: number,
    effectiveHeadSeq: number,
    workingMembers: readonly string[],
    waitingMembers: readonly string[],
  ): null {
    if (
      workingMembers.length === 0 &&
      !this.lastIncompleteEvidence &&
      now - this.lastAlertAt >= this.exhaustedGraceMs &&
      !this.exhaustedEmitted
    ) {
      return this.emitStallExhaustion(
        snap, now, idleMs, effectiveHeadSeq, workingMembers, waitingMembers, 'max_alerts_exhausted',
      )
    }
    this.emitDiagnostic(now, {
      kind: 'suppressed_max_alerts',
      swarmId: snap.swarmId,
      phase: snap.phase,
      headSeq: effectiveHeadSeq,
      idleMs,
      alertCount: this.alertCount,
      workingMembers,
      waitingMembers,
    })
    return null
  }

  private handleNoLiveWorkers(
    snap: SwarmSnapshot,
    liveCoreMembers: readonly SwarmMemberSnapshot[],
    now: number,
  ): null {
    this.lastBusinessKey = null
    this.lastActivityKey = null
    this.lastQuietSince = now
    this.lastWorkingMembers = []
    this.lastIncompleteEvidence = false
    this.clearAlertState()
    this.emitDiagnostic(now, {
      kind: 'skipped_no_workers',
      swarmId: snap.swarmId,
      phase: snap.phase,
      headSeq: 0,
      idleMs: 0,
      alertCount: 0,
      workingMembers: [],
      waitingMembers: liveCoreMembers.map((m) => m.name),
    })
    return null
  }
}
