/**
 * Core Roundtable Phase 1 runtime state machine (`RoundtableSession`).
 */
import type { RoundtableJudgeVerdict, RoundtableStage, RoundtableWhiteboard, SwarmSnapshot } from '@openclaude/protocol'
import {
  type SlotYieldCoordinator,
  type SlotYieldSnapshot,
  formatRoundtableSlotGroupId,
  getDefaultSlotYieldCoordinator,
  normalizeSlotGroupId,
} from '@openclaude/protocol/collaboration'
import { writeRoundtableArtifacts } from './artifactWriter.js'
import {
  executeAddRoundtableMember, executeSteerRoundtable, executeTerminateRoundtableMember,
  type RoundtableControlOpsContext,
} from './controlOps.js'
import { collectAbsentSeats, formatAbsentSeatsAlertBanner, runJudgeWithFailover } from './judgeRunner.js'
import { executeRoundtableMemberTurn } from './memberRunner.js'
import { type ExecutionRequest, readyForLeader, requestedExecution, withholdsExecution } from './executionIntent.js'
import { createInitialWhiteboard } from './parser.js'
import {
  DEFAULT_ROUNDTABLE_HIGH_EFFORT_MEMBER_TIMEOUT_MS,
  DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS,
  DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS,
  DEFAULT_ROUNDTABLE_MEMBER_TIMEOUT_MS,
  DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS,
  executeRoundtablePhase0Planning,
  formatPlanningBriefingPostText,
  resolveRoundtableJudgeEffort,
  resolveRoundtableMemberEffort,
  resolveRoundtableMemberTurnTimeoutMs,
  resolveRoundtablePlannerEffort,
  ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
  ROUNDTABLE_PLANNER_AGENT,
  ROUNDTABLE_PLANNER_FALLBACK_RATIONALE,
} from './planner.js'
import { buildBlindOpeningPrompt, buildConcludePrompt, buildCrossExamPrompt, buildJudgePrompt } from './prompts.js'
import { ROUNDTABLE_PREFERRED_MODELS } from './rosterBuilder.js'
import {
  buildRoundtableSnapshot, buildRoundtableTurnOutcome, formatJudgeVerdictPostText, type SnapshotStateView,
} from './snapshotBuilder.js'
import type {
  AddRoundtableMemberInput, AddRoundtableMemberResult, ConcludeRoundtableInput,
  ConcludeRoundtableResult, NextRoundInput, NextRoundResult, ParsedJudgeVerdict,
  RoundtableCallbacks, RoundtableMember, RoundtablePost, RoundtableSessionConfig,
  RoundtableTurnOutcome, RoundtableUsageTotals, SteerRoundtableInput, SteerRoundtableResult,
  TerminateRoundtableMemberInput, TerminateRoundtableMemberResult,
} from './types.js'

export {
  DEFAULT_ROUNDTABLE_HIGH_EFFORT_MEMBER_TIMEOUT_MS,
  DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS,
  DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS,
  DEFAULT_ROUNDTABLE_MEMBER_TIMEOUT_MS,
  DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS,
  ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
  resolveRoundtableJudgeEffort,
  resolveRoundtableMemberEffort,
  resolveRoundtableMemberTurnTimeoutMs,
  resolveRoundtablePlannerEffort,
}

const DEFAULT_ROUNDS_PER_CYCLE = 3
const DEFAULT_MAX_CYCLES = 3

export interface RoundtableSlotYieldOptions {
  readonly slotGroupId?: string
  readonly rootTurnId?: string
  readonly slotYieldCoordinator?: SlotYieldCoordinator
}

function formatIsoTime(ts: number): string {
  return new Date(ts).toISOString().slice(11, 19)
}

export class RoundtableSession {
  readonly roundtableId: string
  readonly sessionKey: string
  readonly sessionId: string
  readonly slotGroupId: string
  readonly topic: string
  readonly workspaceDir: string
  readonly leaderModel?: string
  readonly parentAgentId: string
  readonly traceId?: string
  readonly effort?: string
  readonly memberTurnTimeoutMs?: number
  readonly memberMaxTurns: number
  roundsPerCycle: number
  maxCycles: number

  private stage: RoundtableStage = 'opening'
  private round = 0
  private cycle = 1
  private blindOpeningRevealed = false
  private plannerModel?: string
  private planningBriefing?: string
  private planningRationale?: string
  private planningFallback?: boolean
  private executionRequest?: ExecutionRequest
  private leaderExecutionRequested = false
  private executionClaimed = false
  private plannedJudgeEffort?: string
  private judgeModel?: string
  private lastVerdict?: RoundtableJudgeVerdict
  private lastJudgeReason?: string
  private totalCostUsd = 0
  private totalInputTokens = 0
  private totalOutputTokens = 0
  private whiteboard: RoundtableWhiteboard
  private resolutionPath?: string
  private transcriptPath?: string
  private resolutionTitle?: string
  private resolutionSummary?: string
  private pausedByUserStop = false

  private members: RoundtableMember[]
  private readonly fallbackMembers: RoundtableMember[]
  private posts: RoundtablePost[] = []
  private seqCounter = 0
  private revision = 0
  private readonly startedAt: number
  private updatedAt: number
  private callbacks: RoundtableCallbacks
  private readonly config: RoundtableSessionConfig
  private readonly now: () => number

  private activeAbortController: AbortController | null = null
  private memberAbortControllers = new Map<string, AbortController>()
  private activeRunPromise: Promise<RoundtableTurnOutcome> | null = null
  private concludeAbortController: AbortController | null = null
  private concludePromise: Promise<ConcludeRoundtableResult> | null = null
  private steerIdempotencySeqs = new Map<string, number>()
  private readonly slotYieldCoordinator: SlotYieldCoordinator
  private readonly baseRootTurnId: string
  private readonly baseParentSpanId: string
  private currentRootTurnId: string
  private currentParentSpanId: string
  private executionGeneration = 1

  constructor(config: RoundtableSessionConfig & RoundtableSlotYieldOptions) {
    this.config = config
    this.now = config.now ?? (() => Date.now())
    this.roundtableId = config.roundtableId
    this.sessionKey = config.sessionKey
    this.sessionId = config.sessionId
    this.slotGroupId = normalizeSlotGroupId(config.slotGroupId) ?? formatRoundtableSlotGroupId(config.roundtableId)
    this.baseRootTurnId = config.rootTurnId?.trim() || config.traceId?.trim() || `rt-root-${config.roundtableId}`
    this.baseParentSpanId = `rt-span-${config.roundtableId}`
    this.currentRootTurnId = this.baseRootTurnId
    this.currentParentSpanId = this.baseParentSpanId
    this.slotYieldCoordinator = config.slotYieldCoordinator ?? getDefaultSlotYieldCoordinator()
    this.slotYieldCoordinator.registerParentSpan({
      parentSpanId: this.currentParentSpanId,
      rootTurnId: this.currentRootTurnId,
      sessionKey: this.sessionKey,
      slotGroupId: this.slotGroupId,
    })
    this.topic = config.topic
    this.workspaceDir = config.workspaceDir
    this.leaderModel = config.leaderModel
    this.parentAgentId = config.parentAgentId
    this.traceId = config.traceId
    this.effort = config.effort
    this.memberTurnTimeoutMs = resolveRoundtableMemberTurnTimeoutMs(config.memberTurnTimeoutMs)
    this.memberMaxTurns =
      typeof config.memberMaxTurns === 'number' && Number.isFinite(config.memberMaxTurns) && config.memberMaxTurns > 0
        ? Math.max(1, Math.floor(config.memberMaxTurns))
        : DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS
    this.roundsPerCycle = Math.max(1, Math.floor(config.roundsPerCycle ?? DEFAULT_ROUNDS_PER_CYCLE))
    this.maxCycles = Math.max(1, Math.floor(config.maxCycles ?? DEFAULT_MAX_CYCLES))
    this.members = config.members.map((m) => ({ ...m }))
    this.fallbackMembers = (config.fallbackMembers ?? config.members).map((m) => ({ ...m }))
    this.planningBriefing = config.planningBriefing?.trim() || undefined
    if (config.runPlannerTurn) this.stage = 'planning'
    this.callbacks = config.callbacks
    this.startedAt = this.now()
    this.updatedAt = this.startedAt
    this.whiteboard = createInitialWhiteboard(config.topic, this.startedAt)
  }

  get rootTurnId(): string { return this.currentRootTurnId }
  get parentSpanId(): string { return this.currentParentSpanId }
  getExecutionGeneration(): number { return this.executionGeneration }
  getStage(): RoundtableStage { return this.stage }
  claimLeaderExecution(): ExecutionRequest | undefined {
    if (this.stage !== 'concluded' || !this.leaderExecutionRequested || this.executionClaimed) return
    this.executionClaimed = true
    return this.executionRequest
  }
  getRound(): number { return this.round }
  getCycle(): number { return this.cycle }
  isRunning(): boolean { return this.activeRunPromise !== null || this.concludePromise !== null }
  getMembers(): readonly RoundtableMember[] { return this.members }
  getPosts(): readonly RoundtablePost[] { return this.posts }
  setCallbacks(callbacks: RoundtableCallbacks): void { this.callbacks = callbacks }
  getSlotYieldSnapshot(): SlotYieldSnapshot | null {
    return this.slotYieldCoordinator.getSnapshotBySessionKey(this.sessionKey)
  }

  private advanceExecutionGeneration(): void {
    this.executionGeneration += 1
    this.currentRootTurnId = `${this.baseRootTurnId}:g${this.executionGeneration}`
    this.currentParentSpanId = `${this.baseParentSpanId}:g${this.executionGeneration}`
    this.slotYieldCoordinator.registerParentSpan({
      parentSpanId: this.currentParentSpanId,
      rootTurnId: this.currentRootTurnId,
      sessionKey: this.sessionKey,
      slotGroupId: this.slotGroupId,
    })
  }

  private advanceExecutionGenerationIfCancelled(): void {
    const snap = this.slotYieldCoordinator.getSnapshotBySessionKey(this.sessionKey)
    if (!snap || snap.cancelled || this.slotYieldCoordinator.isRootTurnCancelled(this.currentRootTurnId)) {
      this.advanceExecutionGeneration()
    }
  }

  private async withYieldedParentSlot<T>(fn: () => Promise<T>): Promise<T> {
    const lease = this.slotYieldCoordinator.beginParentYield({
      parentSpanId: this.parentSpanId,
      rootTurnId: this.rootTurnId,
      sessionKey: this.sessionKey,
      slotGroupId: this.slotGroupId,
    })
    try {
      return await fn()
    } finally {
      lease.release()
    }
  }

  getUsageTotals(): RoundtableUsageTotals {
    const inputTokens = Math.max(0, Math.round(this.totalInputTokens))
    const outputTokens = Math.max(0, Math.round(this.totalOutputTokens))
    const totalTokens = inputTokens + outputTokens
    const cost = Number(this.totalCostUsd.toFixed(6))
    return {
      ...(cost > 0 ? { cost } : {}),
      ...(inputTokens > 0 ? { inputTokens } : {}),
      ...(outputTokens > 0 ? { outputTokens } : {}),
      ...(totalTokens > 0 ? { totalTokens } : {}),
    }
  }

  private resolveEffectiveMemberTimeoutMs(member: RoundtableMember): number | undefined {
    const effectiveEffort = resolveRoundtableMemberEffort(this.effort, member.effort)
    return resolveRoundtableMemberTurnTimeoutMs(
      this.config.memberTurnTimeoutMs,
      undefined,
      effectiveEffort,
    )
  }

  private buildOutcome(): RoundtableTurnOutcome {
    const base = buildRoundtableTurnOutcome(this.stateView())
    const usageTotals = this.getUsageTotals()
    const hasUsage =
      (usageTotals.cost ?? 0) > 0 ||
      (usageTotals.inputTokens ?? 0) > 0 ||
      (usageTotals.outputTokens ?? 0) > 0 ||
      (usageTotals.totalTokens ?? 0) > 0
    return hasUsage ? { ...base, usageTotals } : base
  }

  private stateView(): SnapshotStateView {
    this.updatedAt = this.now()
    return {
      roundtableId: this.roundtableId,
      topic: this.topic,
      stage: this.stage,
      round: this.round,
      cycle: this.cycle,
      roundsPerCycle: this.roundsPerCycle,
      maxCycles: this.maxCycles,
      blindOpeningRevealed: this.blindOpeningRevealed,
      plannerModel: this.plannerModel,
      planningBriefing: this.planningBriefing,
      planningRationale: this.planningRationale,
      planningFallback: this.planningFallback,
      leaderExecutionRequested: this.leaderExecutionRequested,
      judgeModel: this.judgeModel,
      lastVerdict: this.lastVerdict,
      lastJudgeReason: this.lastJudgeReason,
      totalCostUsd: this.totalCostUsd,
      whiteboard: this.whiteboard,
      resolutionPath: this.resolutionPath,
      transcriptPath: this.transcriptPath,
      resolutionTitle: this.resolutionTitle,
      resolutionSummary: this.resolutionSummary,
      pausedByUserStop: this.pausedByUserStop,
      members: this.members,
      posts: this.posts,
      seqCounter: this.seqCounter,
      revision: this.revision,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
    }
  }

  buildSnapshot(): SwarmSnapshot {
    return buildRoundtableSnapshot(this.stateView())
  }

  private emitSnapshot(): void {
    this.revision += 1
    try {
      this.callbacks.onSnapshot(this.buildSnapshot())
    } catch (err) {
      this.config.log?.warn('roundtable_snapshot_emit_failed', {
        roundtableId: this.roundtableId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private appendPost(post: Omit<RoundtablePost, 'seq' | 'time'>): RoundtablePost {
    this.seqCounter += 1
    const full: RoundtablePost = {
      ...post,
      seq: this.seqCounter,
      time: formatIsoTime(this.now()),
      channel: 'roundtable',
      kind: 'post',
    }
    // Steering after the verdict can still withdraw consent while the tape
    // is being acknowledged. Never execute a stale scope.
    if (post.tag === 'user' && this.stage === 'concluded' && !this.executionClaimed) {
      this.executionRequest = undefined
      this.leaderExecutionRequested = false
    }
    this.posts.push(full)
    return full
  }

  private memberNameMap(): Map<string, string> {
    const map = new Map<string, string>()
    for (const m of this.members) map.set(m.name, m.displayName)
    map.set('user', '主席（用户）')
    map.set(ROUNDTABLE_PLANNER_AGENT, '主模型组局')
    map.set('carbon-judge', 'Carbon 独立裁判')
    return map
  }

  private activeMembers(): RoundtableMember[] {
    return this.members.filter((m) => m.status !== 'killed')
  }

  private isMemberKilled(member: RoundtableMember): boolean {
    return member.status === 'killed'
  }

  private async runSingleMemberTurn(
    member: RoundtableMember,
    prompt: string,
    parentSignal: AbortSignal,
    opts: {
      blindRound1?: boolean
      roundForPost: number
      cycleForPost: number
      buildFreshSessionPrompt?: () => string
    },
  ): Promise<{ ok: boolean; consensusSignaled: boolean }> {
    if (member.status === 'killed' || parentSignal.aborted) {
      return { ok: false, consensusSignaled: false }
    }
    if (!this.activeRunPromise && this.stage === 'paused_for_user') {
      this.advanceExecutionGenerationIfCancelled()
    }
    member.status = 'working'
    member.attempts = (member.attempts ?? 0) + 1
    member.lastError = undefined
    member.lastOutcome = undefined
    this.emitSnapshot()

    const childSpanId = `${this.roundtableId}:${member.name}:r${opts.roundForPost}:c${opts.cycleForPost}:g${this.executionGeneration}`
    const detachChild = this.slotYieldCoordinator.attachChildSpan({
      childSpanId,
      parentSessionKey: this.sessionKey,
      slotGroupId: this.slotGroupId,
      rootTurnId: this.rootTurnId,
      onCancel: (reason) => {
        this.memberAbortControllers.get(member.name)?.abort(reason)
      },
    })
    const hadResumeSessionKey = Boolean(member.resumeSessionKey)
    const effectiveTimeoutMs = this.resolveEffectiveMemberTimeoutMs(member)
    let outcome: Awaited<ReturnType<typeof executeRoundtableMemberTurn>>
    try {
      outcome = await this.withYieldedParentSlot(() =>
        executeRoundtableMemberTurn({
          roundtableId: this.roundtableId,
          member,
          prompt,
          parentSignal,
          memberAbortControllers: this.memberAbortControllers,
          memberTurnTimeoutMs: effectiveTimeoutMs,
          memberMaxTurns: this.memberMaxTurns,
          workspaceDir: this.workspaceDir,
          parentSessionKey: this.sessionKey,
          traceId: this.traceId,
          parentEffort: this.effort,
          roundForPost: opts.roundForPost,
          knownMemberNames: this.members.map((m) => m.name),
          runMemberTurn: this.config.runMemberTurn,
          log: this.config.log,
        }),
      )
      this.totalCostUsd += outcome.costDeltaUsd
      this.totalInputTokens += outcome.tokensInDelta
      this.totalOutputTokens += outcome.tokensOutDelta

      if (this.isMemberKilled(member)) return { ok: false, consensusSignaled: false }

      if (
        hadResumeSessionKey &&
        outcome.kind === 'failed' &&
        !parentSignal.aborted &&
        !this.isMemberKilled(member)
      ) {
        this.config.log?.warn('roundtable_member_resume_self_heal', {
          roundtableId: this.roundtableId,
          member: member.name,
          model: member.model,
          round: opts.roundForPost,
          error: outcome.error,
        })
        member.resumeSessionKey = undefined
        const freshPrompt = opts.buildFreshSessionPrompt ? opts.buildFreshSessionPrompt() : prompt
        outcome = await this.withYieldedParentSlot(() =>
          executeRoundtableMemberTurn({
            roundtableId: this.roundtableId,
            member,
            prompt: freshPrompt,
            parentSignal,
            memberAbortControllers: this.memberAbortControllers,
            memberTurnTimeoutMs: effectiveTimeoutMs,
            memberMaxTurns: this.memberMaxTurns,
            workspaceDir: this.workspaceDir,
            parentSessionKey: this.sessionKey,
            traceId: this.traceId,
            parentEffort: this.effort,
            roundForPost: opts.roundForPost,
            knownMemberNames: this.members.map((m) => m.name),
            runMemberTurn: this.config.runMemberTurn,
            log: this.config.log,
          }),
        )
        this.totalCostUsd += outcome.costDeltaUsd
        this.totalInputTokens += outcome.tokensInDelta
        this.totalOutputTokens += outcome.tokensOutDelta
        if (this.isMemberKilled(member)) return { ok: false, consensusSignaled: false }
      }
    } finally {
      detachChild()
    }

    if (outcome.kind !== 'ok') {
      if (outcome.kind === 'timeout') {
        member.resumeSessionKey = undefined
      }
      if (outcome.kind === 'cancelled') {
        member.status = 'waiting'
        member.lastOutcome = 'cancelled'
      } else {
        const errText =
          outcome.error ||
          (outcome.kind === 'timeout' ? ROUNDTABLE_MEMBER_TIMEOUT_ERROR : '本轮执行异常')
        member.status = 'stopped'
        member.lastOutcome = outcome.kind
        member.lastError = errText
        member.failureCount = (member.failureCount ?? 0) + 1
        member.lastFailureReason = errText
        member.lastFailureKind = outcome.failureReason === 'max_turns' ? 'max_turns' : outcome.kind
      }
      this.emitSnapshot()
      return { ok: false, consensusSignaled: false }
    }

    if (outcome.sessionKey) member.resumeSessionKey = outcome.sessionKey
    member.turnsCompleted += 1
    member.lastActiveAt = this.now()
    member.status = 'waiting'
    member.lastOutcome = 'ok'
    member.lastError = undefined
    member.lastFailureReason = undefined
    member.lastFailureKind = undefined

    const isBlind = opts.blindRound1 === true && !this.blindOpeningRevealed
    const post = this.appendPost({
      agent: member.name,
      text: isBlind ? '' : outcome.parsed.text,
      ...(isBlind ? { _hiddenText: outcome.parsed.text, blindHidden: true } : {}),
      mentions: outcome.parsed.mentions,
      round: opts.roundForPost,
      cycle: opts.cycleForPost,
      tag: opts.blindRound1 ? 'position' : outcome.parsed.tag,
    })
    member.lastPostSeq = post.seq
    this.emitSnapshot()
    return { ok: true, consensusSignaled: outcome.parsed.consensusSignaled }
  }

  private revealBlindOpeningPosts(): void {
    this.blindOpeningRevealed = true
    for (const p of this.posts) {
      if (p.round === 1 && p.blindHidden) {
        if (p._hiddenText !== undefined) {
          p.text = p._hiddenText
          p._hiddenText = undefined
        }
        p.blindHidden = false
      }
    }
    this.emitSnapshot()
  }

  private getRecentRoundPosts(targetRound: number): RoundtablePost[] {
    if (targetRound <= 0) return []
    return this.posts.filter(
      (p) => p.round === targetRound && p.tag !== 'judge' && p.tag !== 'user' && p.tag !== 'briefing' && !p.blindHidden,
    )
  }

  private getChairPostsSince(seqExclusive: number): RoundtablePost[] {
    return this.posts.filter((p) => p.tag === 'user' && p.seq > seqExclusive)
  }

  private async runCycleJudge(
    signal: AbortSignal,
    opts: { earlyStopTriggered: boolean; cycleStartSeq: number; concludingNote?: string },
  ): Promise<{ verdict: ParsedJudgeVerdict; modelUsed: string; cancelled: boolean }> {
    this.stage = 'judging'
    this.emitSnapshot()

    const cyclePosts = this.posts.filter((p) => p.seq > opts.cycleStartSeq && !p.blindHidden)
    const absentSeats = collectAbsentSeats(this.members)
    const prompt = opts.concludingNote !== undefined
      ? buildConcludePrompt({
          topic: this.topic,
          round: Math.max(1, this.round),
          cycle: this.cycle,
          whiteboard: this.whiteboard,
          recentPosts: cyclePosts.length > 0 ? cyclePosts : this.posts.slice(-12),
          memberNameMap: this.memberNameMap(),
          userNote: opts.concludingNote || undefined,
          planningBriefing: this.planningBriefing,
          absentSeats,
        })
      : buildJudgePrompt({
          topic: this.topic,
          round: Math.max(1, this.round),
          cycle: this.cycle,
          maxCycles: this.maxCycles,
          earlyStopTriggered: opts.earlyStopTriggered,
          whiteboard: this.whiteboard,
          cyclePosts,
          memberNameMap: this.memberNameMap(),
          planningBriefing: this.planningBriefing,
          absentSeats,
        })

    const res = await this.withYieldedParentSlot(() =>
      runJudgeWithFailover({
        prompt,
        topic: this.topic,
        round: Math.max(1, this.round),
        prevWhiteboard: this.whiteboard,
        workspaceDir: this.workspaceDir,
        parentSessionKey: this.sessionKey,
        traceId: this.traceId,
        effort: resolveRoundtableJudgeEffort(this.effort, this.plannedJudgeEffort),
        leaderModel: this.leaderModel,
        overrideChain: this.config.judgeFailoverModels,
        defaultVerdictOnFailure: opts.concludingNote !== undefined ? 'CONVERGED' : 'NEED_USER_DECISION',
        absentSeats,
        signal,
        runJudgeTurn: this.config.runJudgeTurn,
        log: this.config.log,
        now: this.now,
      }),
    )

    this.totalCostUsd += res.costUsd
    this.totalInputTokens += res.tokensIn
    this.totalOutputTokens += res.tokensOut
    this.judgeModel = res.modelUsed
    this.lastVerdict = res.parsed.verdict
    this.lastJudgeReason = res.parsed.reason
    this.whiteboard = res.parsed.whiteboard
    if (res.parsed.resolutionTitle) this.resolutionTitle = res.parsed.resolutionTitle
    if (res.parsed.resolutionSummary) this.resolutionSummary = res.parsed.resolutionSummary

    if (!res.cancelled) {
      this.appendPost({
        agent: 'carbon-judge',
        text: formatJudgeVerdictPostText(res.parsed, res.modelUsed),
        mentions: [],
        round: Math.max(1, this.round),
        cycle: this.cycle,
        tag: 'judge',
      })
      this.emitSnapshot()
    }

    return { verdict: res.parsed, modelUsed: res.modelUsed, cancelled: Boolean(res.cancelled) }
  }

  private async finalizeConcluded(
    verdict: ParsedJudgeVerdict,
    userNote?: string,
  ): Promise<RoundtableTurnOutcome> {
    const title = verdict.resolutionTitle || this.resolutionTitle || this.topic.slice(0, 60)
    const baseSummary =
      verdict.resolutionSummary || this.resolutionSummary || this.whiteboard.summary || verdict.reason
    const absentSeats = collectAbsentSeats(this.members)
    const absentBanner = formatAbsentSeatsAlertBanner(absentSeats)
    const summary =
      absentBanner && !baseSummary.includes('核心审校维度缺失告警')
        ? `${absentBanner}\n\n${baseSummary}`
        : baseSummary
    const sections =
      absentBanner && verdict.resolutionSections
        ? {
            ...verdict.resolutionSections,
            conclusion: verdict.resolutionSections.conclusion.includes('核心审校维度缺失告警')
              ? verdict.resolutionSections.conclusion
              : `${absentBanner}\n\n${verdict.resolutionSections.conclusion}`,
          }
        : verdict.resolutionSections
    this.resolutionTitle = title
    this.resolutionSummary = summary

    const artifacts = await writeRoundtableArtifacts({
      workspaceDir: this.workspaceDir,
      roundtableId: this.roundtableId,
      topic: this.topic,
      title,
      summary,
      whiteboard: this.whiteboard,
      members: this.members,
      posts: this.posts,
      plannerModel: this.plannerModel,
      planningBriefing: this.planningBriefing,
      judgeModel: this.judgeModel,
      totalCostUsd: this.totalCostUsd,
      sections,
      userNote,
      concludedAt: this.now(),
    })

    this.resolutionPath = artifacts.resolutionPath
    this.transcriptPath = artifacts.transcriptPath
    const directions = this.posts.filter((post) => post.tag === 'user').map((post) => post.text)
    if (this.executionRequest && !this.pausedByUserStop && readyForLeader(verdict, this.members) &&
        !directions.some(withholdsExecution)) {
      if (directions.length) {
        this.executionRequest = {
          ...this.executionRequest,
          instruction: [this.executionRequest.instruction, '用户后续补充与限制：', ...directions].join('\n'),
        }
      }
      // Never truncate the user's scope to fit an origin-session handoff.
      this.leaderExecutionRequested = this.executionRequest.instruction.length <= 30_000
    }
    this.stage = 'concluded'
    this.slotYieldCoordinator.clearParentSpan(this.sessionKey)
    this.emitSnapshot()
    return this.buildOutcome()
  }

  private transitionPausedForUser(): RoundtableTurnOutcome {
    if (!this.blindOpeningRevealed && this.posts.some((p) => p.round === 1 && p.blindHidden)) {
      this.revealBlindOpeningPosts()
    }
    for (const m of this.members) {
      if (m.status === 'working') m.status = 'waiting'
    }
    if (this.stage !== 'concluded') {
      this.stage = 'paused_for_user'
      this.emitSnapshot()
    }
    return this.buildOutcome()
  }

  private ensureMembersPopulated(): void {
    if (this.members.length === 0 && this.fallbackMembers.length > 0) {
      this.members = this.fallbackMembers.map((m) => ({ ...m }))
    }
  }

  private applyPlanningFallback(reason: string): void {
    this.config.log?.warn('roundtable_planning_fallback', {
      roundtableId: this.roundtableId,
      plannerModel: this.plannerModel,
      reason,
    })
    this.planningFallback = true
    this.planningRationale = ROUNDTABLE_PLANNER_FALLBACK_RATIONALE
    this.ensureMembersPopulated()
    this.emitSnapshot()
  }

  private async runPhase0Planning(signal: AbortSignal): Promise<'ok' | 'fallback' | 'aborted'> {
    const runPlannerTurn = this.config.runPlannerTurn
    if (!runPlannerTurn) return 'ok'
    this.stage = 'planning'
    this.round = 0
    this.cycle = 1
    this.plannerModel = this.leaderModel || ROUNDTABLE_PREFERRED_MODELS[0]
    this.emitSnapshot()

    const outcome = await this.withYieldedParentSlot(() =>
      executeRoundtablePhase0Planning({
        topic: this.topic,
        workspaceDir: this.workspaceDir,
        parentSessionKey: this.sessionKey,
        parentAgentId: this.parentAgentId,
        parentEffort: this.effort,
        leaderModel: this.plannerModel,
        traceId: this.traceId,
        expertTeam: this.config.expertTeam,
        plannerContext: this.config.plannerContext,
        fallbackMembers: this.fallbackMembers,
        signal,
        runPlannerTurn,
      }),
    )
    this.totalCostUsd += outcome.costDeltaUsd
    this.totalInputTokens += outcome.tokensInDelta
    this.totalOutputTokens += outcome.tokensOutDelta
    this.plannerModel = outcome.plannerModel

    if (outcome.kind === 'aborted') {
      this.ensureMembersPopulated()
      return 'aborted'
    }
    if (outcome.kind === 'fallback') {
      this.applyPlanningFallback(outcome.reason)
      return 'fallback'
    }

    const { plan } = outcome
    if (signal.aborted || this.pausedByUserStop) return 'aborted'
    this.executionRequest = this.config.reviewRequest ??
      requestedExecution(this.config.userInstruction ?? '', plan.executionQuote)
    this.members = plan.members
    if (plan.briefing) this.planningBriefing = plan.briefing
    this.planningRationale = plan.rationale
    this.planningFallback = false
    if (plan.recommendedRoundsPerCycle !== undefined && this.config.roundsPerCycle === undefined) {
      this.roundsPerCycle = plan.recommendedRoundsPerCycle
    }
    if (plan.judgeEffort) this.plannedJudgeEffort = plan.judgeEffort
    this.appendPost({
      agent: ROUNDTABLE_PLANNER_AGENT,
      text: formatPlanningBriefingPostText(plan, this.members, outcome.plannerModel),
      mentions: [],
      round: 0,
      cycle: 1,
      tag: 'briefing',
    })
    this.emitSnapshot()
    return 'ok'
  }

  runInitial(): Promise<RoundtableTurnOutcome> {
    if (this.activeRunPromise) return this.activeRunPromise
    this.pausedByUserStop = false
    const ctrl = new AbortController()
    this.activeAbortController = ctrl

    const task = (async (): Promise<RoundtableTurnOutcome> => {
      try {
        if (this.config.runPlannerTurn) {
          const planOutcome = await this.runPhase0Planning(ctrl.signal)
          if (planOutcome === 'aborted' || ctrl.signal.aborted) {
            return this.transitionPausedForUser()
          }
        }
        this.ensureMembersPopulated()

        const cycleStartSeq = this.seqCounter
        this.stage = 'opening'
        this.round = 1
        this.cycle = 1
        this.blindOpeningRevealed = false
        this.emitSnapshot()

        await this.withYieldedParentSlot(() =>
          Promise.all(
            this.activeMembers().map((member) =>
              this.runSingleMemberTurn(
                member,
                buildBlindOpeningPrompt({
                  topic: this.topic,
                  member,
                  expertTeam: this.config.expertTeam,
                  planningBriefing: this.planningBriefing,
                  maxTurns: this.memberMaxTurns,
                  timeoutMs: this.resolveEffectiveMemberTimeoutMs(member),
                }),
                ctrl.signal,
                { blindRound1: true, roundForPost: 1, cycleForPost: 1 },
              ),
            ),
          ),
        )
        if (ctrl.signal.aborted) return this.transitionPausedForUser()

        this.revealBlindOpeningPosts()
        return await this.runCrossExamCycles(ctrl.signal, {
          targetCycles: this.maxCycles,
          initialCycleRoundsRemaining: this.roundsPerCycle - 1,
          initialCycleStartSeq: cycleStartSeq,
        })
      } finally {
        if (this.activeAbortController === ctrl) this.activeAbortController = null
        this.activeRunPromise = null
      }
    })()

    this.activeRunPromise = task
    return task
  }

  private async runCrossExamCycles(
    signal: AbortSignal,
    opts: { targetCycles: number; initialCycleRoundsRemaining: number; initialCycleStartSeq: number },
  ): Promise<RoundtableTurnOutcome> {
    let cycleRoundsRemaining = opts.initialCycleRoundsRemaining
    let cycleStartSeq = opts.initialCycleStartSeq

    while (true) {
      let earlyStopTriggered = false

      for (let step = 0; step < cycleRoundsRemaining; step++) {
        if (signal.aborted) return this.transitionPausedForUser()
        const active = this.activeMembers()
        if (active.length === 0) return this.transitionPausedForUser()

        const prevRound = this.round
        this.stage = 'cross_exam'
        this.round += 1
        this.emitSnapshot()

        const recentRoundPosts = this.getRecentRoundPosts(prevRound)
        const nameMap = this.memberNameMap()
        const results = await this.withYieldedParentSlot(() =>
          Promise.all(
            active.map((member) => {
              const chairPostsSinceLastTurn = this.getChairPostsSince(member.lastPostSeq ?? 0)
              const isRetryAfterFailure =
                member.turnsCompleted === 0 &&
                ((member.attempts ?? 0) > 0 ||
                  (member.failureCount ?? 0) > 0 ||
                  Boolean(member.lastFailureReason))
              const isNewlyJoined =
                member.turnsCompleted === 0 && !isRetryAfterFailure && member.joinedAtRound > 1
              const promptArgs = {
                topic: this.topic,
                round: this.round,
                cycle: this.cycle,
                member,
                whiteboard: this.whiteboard,
                recentRoundPosts,
                chairPostsSinceLastTurn,
                memberNameMap: nameMap,
                isNewlyJoined,
                isRetryAfterFailure,
                lastFailureReason: member.lastFailureReason,
                planningBriefing: this.planningBriefing,
                maxTurns: this.memberMaxTurns,
                timeoutMs: this.resolveEffectiveMemberTimeoutMs(member),
              }
              return this.runSingleMemberTurn(
                member,
                buildCrossExamPrompt({
                  ...promptArgs,
                  freshSessionContext: !member.resumeSessionKey,
                }),
                signal,
                {
                  roundForPost: this.round,
                  cycleForPost: this.cycle,
                  buildFreshSessionPrompt: () =>
                    buildCrossExamPrompt({
                      ...promptArgs,
                      freshSessionContext: true,
                    }),
                },
              )
            }),
          ),
        )
        if (signal.aborted) return this.transitionPausedForUser()

        const succeeded = results.filter((r) => r.ok)
        if (succeeded.length > 0 && succeeded.every((r) => r.consensusSignaled)) {
          earlyStopTriggered = true
          break
        }
      }

      if (signal.aborted) return this.transitionPausedForUser()

      const judgeRes = await this.runCycleJudge(signal, { earlyStopTriggered, cycleStartSeq })
      if (signal.aborted || judgeRes.cancelled) return this.transitionPausedForUser()
      if (judgeRes.verdict.verdict === 'CONVERGED') return await this.finalizeConcluded(judgeRes.verdict)
      if (judgeRes.verdict.verdict === 'NEED_USER_DECISION') return this.transitionPausedForUser()

      if (this.cycle < opts.targetCycles) {
        this.cycle += 1
        cycleRoundsRemaining = this.roundsPerCycle
        cycleStartSeq = this.seqCounter
        continue
      }
      return this.transitionPausedForUser()
    }
  }

  async resumeFromUserMessage(
    userMessage: string,
    callbacks: RoundtableCallbacks,
  ): Promise<RoundtableTurnOutcome> {
    this.callbacks = callbacks
    if (this.activeRunPromise) await this.activeRunPromise
    const trimmed = userMessage.trim()
    if (trimmed) {
      this.appendPost({
        agent: 'user',
        text: trimmed,
        mentions: ['all'],
        round: Math.max(1, this.round),
        cycle: this.cycle,
        tag: 'user',
      })
      this.emitSnapshot()
    }
    return this.startAdditionalCycle({ rounds: this.roundsPerCycle })
  }

  private startAdditionalCycle(opts: { focus?: string; rounds?: number }): Promise<RoundtableTurnOutcome> {
    if (this.activeRunPromise) return this.activeRunPromise
    this.pausedByUserStop = false
    this.advanceExecutionGeneration()
    this.ensureMembersPopulated()
    const ctrl = new AbortController()
    this.activeAbortController = ctrl

    const cycleStartSeq = this.seqCounter
    if (opts.focus?.trim()) {
      const focusText = opts.focus.trim()
      this.whiteboard = {
        ...this.whiteboard,
        nextFocus: [focusText, ...this.whiteboard.nextFocus.filter((f) => f !== focusText)].slice(0, 6),
        updatedAt: this.now(),
      }
      this.appendPost({
        agent: 'user',
        text: focusText,
        mentions: ['all'],
        round: Math.max(1, this.round),
        cycle: this.cycle,
        tag: 'user',
      })
    }

    if (this.round === 0) {
      this.cycle = 1
      // Phase 0 was paused before blind Round 1; resuming enters open cross-exam
      // where posts are immediately visible, so Round 1 must not stay marked blind.
      this.blindOpeningRevealed = true
    } else {
      this.cycle += 1
    }
    this.maxCycles = Math.max(this.maxCycles, this.cycle)
    const roundsToRun = Math.max(1, Math.min(6, Math.floor(opts.rounds ?? this.roundsPerCycle)))

    const task = (async (): Promise<RoundtableTurnOutcome> => {
      try {
        return await this.runCrossExamCycles(ctrl.signal, {
          targetCycles: this.cycle,
          initialCycleRoundsRemaining: roundsToRun,
          initialCycleStartSeq: cycleStartSeq,
        })
      } finally {
        if (this.activeAbortController === ctrl) this.activeAbortController = null
        this.activeRunPromise = null
      }
    })()

    this.activeRunPromise = task
    return task
  }

  async interrupt(reason = 'user_stop'): Promise<boolean> {
    // A later "继续讨论" must not silently restore a cancelled write request.
    this.executionRequest = undefined
    this.leaderExecutionRequested = false
    const hadActive =
      this.activeAbortController !== null ||
      this.concludeAbortController !== null ||
      this.memberAbortControllers.size > 0
    if (hadActive || (this.stage !== 'concluded' && this.stage !== 'paused_for_user')) {
      this.pausedByUserStop = true
    }
    this.slotYieldCoordinator.cancelRootTurn(this.rootTurnId, reason)
    this.activeAbortController?.abort(reason)
    this.concludeAbortController?.abort(reason)
    for (const ctrl of this.memberAbortControllers.values()) ctrl.abort(reason)
    if (this.activeRunPromise) await this.activeRunPromise.catch(() => undefined)
    if (this.concludePromise) await this.concludePromise.catch(() => undefined)
    if (this.stage !== 'concluded' && this.stage !== 'paused_for_user') {
      this.transitionPausedForUser()
      return true
    }
    return hadActive
  }

  private controlOpsContext(): RoundtableControlOpsContext {
    return {
      roundtableId: this.roundtableId,
      topic: this.topic,
      parentAgentId: this.parentAgentId,
      stage: this.stage,
      round: this.round,
      cycle: this.cycle,
      whiteboard: this.whiteboard,
      planningBriefing: this.planningBriefing,
      members: this.members,
      memberAbortControllers: this.memberAbortControllers,
      steerIdempotencySeqs: this.steerIdempotencySeqs,
      resolveAgentDef: this.config.resolveAgentDef,
      activeMembers: () => this.activeMembers(),
      memberNameMap: () => this.memberNameMap(),
      getRecentRoundPosts: (r) => this.getRecentRoundPosts(r),
      getChairPostsSince: (seq) => this.getChairPostsSince(seq),
      appendPost: (p) => this.appendPost(p),
      emitSnapshot: () => this.emitSnapshot(),
      touchWhiteboardIfPaused: () => {
        if (this.stage === 'paused_for_user') {
          this.whiteboard = { ...this.whiteboard, updatedAt: this.now() }
          this.emitSnapshot()
        }
      },
      runSingleMemberTurn: (member, prompt, signal, opts) =>
        this.runSingleMemberTurn(member, prompt, signal, opts),
    }
  }

  addMember(input: AddRoundtableMemberInput): Promise<AddRoundtableMemberResult> {
    return executeAddRoundtableMember(this.controlOpsContext(), input)
  }

  terminateMember(input: TerminateRoundtableMemberInput): TerminateRoundtableMemberResult {
    return executeTerminateRoundtableMember(this.controlOpsContext(), input)
  }

  steer(input: SteerRoundtableInput): SteerRoundtableResult {
    return executeSteerRoundtable(this.controlOpsContext(), input)
  }

  nextRound(input: NextRoundInput): NextRoundResult {
    if (this.stage === 'concluded') {
      return { ok: false, status: 409, code: 'ALREADY_CONCLUDED', error: 'roundtable is already concluded' }
    }
    if (this.activeRunPromise || this.concludePromise) {
      return { ok: false, status: 409, code: 'ROUNDTABLE_BUSY', error: 'roundtable is already running a cycle' }
    }
    if (this.activeMembers().length === 0) {
      return { ok: false, status: 400, code: 'NO_ACTIVE_MEMBERS', error: 'no active members available for next round' }
    }
    void this.startAdditionalCycle(input).then((outcome) => {
      if (outcome.stage === 'concluded') {
        this.callbacks.onControlConcluded?.(outcome, this.buildSnapshot())
      }
    })
    return { ok: true, action: 'next_round', roundtableId: this.roundtableId, cycle: this.cycle, round: this.round }
  }

  /**
   * Non-blocking control-plane entry for `action: "conclude"`.
   * Immediately accepts the request (preventing upstream HTTP proxy / CDN 100s-120s
   * timeouts while the final Carbon judge synthesizes the resolution) and deduplicates
   * repeated clicks onto the single in-flight conclude task.
   */
  startConclude(input: ConcludeRoundtableInput): ConcludeRoundtableResult {
    if (this.stage === 'concluded') {
      return {
        ok: true,
        action: 'conclude',
        roundtableId: this.roundtableId,
        status: 'concluded',
        ...(this.resolutionPath ? { resolutionPath: this.resolutionPath } : {}),
      }
    }
    if (this.concludePromise) {
      return {
        ok: true,
        action: 'conclude',
        roundtableId: this.roundtableId,
        status: 'concluding',
        accepted: true,
      }
    }
    void this.conclude(input).catch((err) => {
      this.config.log?.error(
        'roundtable_conclude_failed',
        { roundtableId: this.roundtableId },
        err instanceof Error ? err : new Error(String(err)),
      )
    })
    return {
      ok: true,
      action: 'conclude',
      roundtableId: this.roundtableId,
      status: 'concluding',
      accepted: true,
    }
  }

  async conclude(input: ConcludeRoundtableInput): Promise<ConcludeRoundtableResult> {
    if (this.stage === 'concluded') {
      return {
        ok: true,
        action: 'conclude',
        roundtableId: this.roundtableId,
        status: 'concluded',
        ...(this.resolutionPath ? { resolutionPath: this.resolutionPath } : {}),
      }
    }
    if (this.concludePromise) {
      return this.concludePromise
    }

    const ctrl = new AbortController()
    this.concludeAbortController = ctrl

    const task: Promise<ConcludeRoundtableResult> = (async () => {
      try {
        this.activeAbortController?.abort('conclude_requested')
        for (const memberCtrl of this.memberAbortControllers.values()) {
          memberCtrl.abort('conclude_requested')
        }
        if (this.stage !== 'judging') {
          this.stage = 'judging'
          this.emitSnapshot()
        }
        if (this.activeRunPromise) await this.activeRunPromise.catch(() => undefined)
        if (ctrl.signal.aborted) {
          const currentStage = this.getStage()
          if (currentStage !== 'concluded' && currentStage !== 'paused_for_user') {
            this.transitionPausedForUser()
          }
          return {
            ok: false,
            status: 409,
            code: 'CONCLUDE_CANCELLED',
            error: '结案流程已取消',
          }
        }
        this.advanceExecutionGenerationIfCancelled()
        this.ensureMembersPopulated()

        const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : undefined
        if (note) {
          this.appendPost({
            agent: 'user',
            text: `【主席结案拍板】${note}`,
            mentions: ['all'],
            round: Math.max(1, this.round),
            cycle: this.cycle,
            tag: 'user',
          })
          this.emitSnapshot()
        }
        // Closing the panel without a decision is not an answer to an open question.
        if (!note && this.lastVerdict === 'NEED_USER_DECISION') this.executionRequest = undefined
        const judgeRes = await this.runCycleJudge(ctrl.signal, {
          earlyStopTriggered: false,
          cycleStartSeq: Math.max(0, this.seqCounter - 24),
          concludingNote: note ?? '',
        })
        if (judgeRes.cancelled || ctrl.signal.aborted) {
          const currentStage = this.getStage()
          if (currentStage !== 'concluded' && currentStage !== 'paused_for_user') {
            this.transitionPausedForUser()
          }
          return {
            ok: false,
            status: 409,
            code: 'CONCLUDE_CANCELLED',
            error: '结案流程已取消',
          }
        }
        const outcome = await this.finalizeConcluded(judgeRes.verdict, note)
        await this.callbacks.onControlConcluded?.(outcome, this.buildSnapshot())
        return {
          ok: true,
          action: 'conclude',
          roundtableId: this.roundtableId,
          status: 'concluded',
          ...(outcome.resolutionPath ? { resolutionPath: outcome.resolutionPath } : {}),
        }
      } finally {
        if (this.concludeAbortController === ctrl) {
          this.concludeAbortController = null
          this.concludePromise = null
        }
      }
    })()

    this.concludePromise = task
    return task
  }
}
