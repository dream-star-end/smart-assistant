/**
 * Core Roundtable Phase 1 runtime state machine (`RoundtableSession`).
 */
import type {
  RoundtableJudgeVerdict,
  RoundtableStage,
  RoundtableWhiteboard,
  SwarmSnapshot,
} from '@openclaude/protocol'
import { writeRoundtableArtifacts } from './artifactWriter.js'
import { runJudgeWithFailover } from './judgeRunner.js'
import { createInitialWhiteboard, parseMemberResponse } from './parser.js'
import {
  buildBlindOpeningPrompt, buildConcludePrompt, buildCrossExamPrompt,
  buildJudgePrompt, buildSteerResponsePrompt,
} from './prompts.js'
import { prepareNewRoundtableMember } from './rosterBuilder.js'
import {
  buildRoundtableSnapshot, buildRoundtableTurnOutcome, formatJudgeVerdictPostText,
  toMemberSnapshot, type SnapshotStateView,
} from './snapshotBuilder.js'
import type {
  AddRoundtableMemberInput, AddRoundtableMemberResult, ConcludeRoundtableInput,
  ConcludeRoundtableResult, NextRoundInput, NextRoundResult, ParsedJudgeVerdict,
  RoundtableCallbacks, RoundtableMember, RoundtableMemberCallInput, RoundtablePost,
  RoundtableSessionConfig, RoundtableTurnOutcome, SteerRoundtableInput,
  SteerRoundtableResult, TerminateRoundtableMemberInput, TerminateRoundtableMemberResult,
} from './types.js'

const DEFAULT_ROUNDS_PER_CYCLE = 3
const DEFAULT_MAX_CYCLES = 3
export const DEFAULT_ROUNDTABLE_MEMBER_TIMEOUT_MS = 180_000
export const ROUNDTABLE_MEMBER_TIMEOUT_ERROR = '本轮思考或检索超时（已跳过，避免阻塞全桌）'

export function resolveRoundtableMemberEffort(parentEffort?: string, memberEffort?: string): string {
  const explicit = memberEffort?.trim()
  if (explicit) return explicit
  const parent = parentEffort?.trim().toLowerCase()
  if (parent === 'low') return 'low'
  return 'medium'
}

export function resolveRoundtableJudgeEffort(parentEffort?: string): string {
  const parent = parentEffort?.trim().toLowerCase()
  if (parent === 'low' || parent === 'medium' || parent === 'high') return parent
  return 'high'
}

export function resolveRoundtableMemberTurnTimeoutMs(
  configured?: number,
  envValue: string | undefined = process.env.OPENCLAUDE_ROUNDTABLE_MEMBER_TIMEOUT_MS,
): number | undefined {
  if (configured !== undefined) {
    if (typeof configured === 'number' && Number.isFinite(configured)) {
      return configured > 0 ? Math.max(1, Math.floor(configured)) : undefined
    }
  }
  if (envValue !== undefined && envValue.trim() !== '') {
    const parsed = Number(envValue.trim())
    if (Number.isFinite(parsed)) {
      return parsed > 0 ? Math.max(1, Math.floor(parsed)) : undefined
    }
  }
  return DEFAULT_ROUNDTABLE_MEMBER_TIMEOUT_MS
}

function formatIsoTime(ts: number): string {
  return new Date(ts).toISOString().slice(11, 19)
}

export class RoundtableSession {
  readonly roundtableId: string
  readonly sessionKey: string
  readonly sessionId: string
  readonly topic: string
  readonly workspaceDir: string
  readonly leaderModel?: string
  readonly parentAgentId: string
  readonly traceId?: string
  readonly effort?: string
  readonly memberTurnTimeoutMs?: number
  readonly roundsPerCycle: number
  maxCycles: number

  private stage: RoundtableStage = 'opening'
  private round = 0
  private cycle = 1
  private blindOpeningRevealed = false
  private judgeModel?: string
  private lastVerdict?: RoundtableJudgeVerdict
  private lastJudgeReason?: string
  private totalCostUsd = 0
  private whiteboard: RoundtableWhiteboard
  private resolutionPath?: string
  private transcriptPath?: string
  private resolutionTitle?: string
  private resolutionSummary?: string

  private members: RoundtableMember[]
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
  private steerIdempotencySeqs = new Map<string, number>()

  constructor(config: RoundtableSessionConfig) {
    this.config = config
    this.now = config.now ?? (() => Date.now())
    this.roundtableId = config.roundtableId
    this.sessionKey = config.sessionKey
    this.sessionId = config.sessionId
    this.topic = config.topic
    this.workspaceDir = config.workspaceDir
    this.leaderModel = config.leaderModel
    this.parentAgentId = config.parentAgentId
    this.traceId = config.traceId
    this.effort = config.effort
    this.memberTurnTimeoutMs = resolveRoundtableMemberTurnTimeoutMs(config.memberTurnTimeoutMs)
    this.roundsPerCycle = Math.max(1, Math.floor(config.roundsPerCycle ?? DEFAULT_ROUNDS_PER_CYCLE))
    this.maxCycles = Math.max(1, Math.floor(config.maxCycles ?? DEFAULT_MAX_CYCLES))
    this.members = config.members.map((m) => ({ ...m }))
    this.callbacks = config.callbacks
    this.startedAt = this.now()
    this.updatedAt = this.startedAt
    this.whiteboard = createInitialWhiteboard(config.topic, this.startedAt)
  }

  getStage(): RoundtableStage { return this.stage }
  getRound(): number { return this.round }
  getCycle(): number { return this.cycle }
  isRunning(): boolean { return this.activeRunPromise !== null }
  getMembers(): readonly RoundtableMember[] { return this.members }
  getPosts(): readonly RoundtablePost[] { return this.posts }
  setCallbacks(callbacks: RoundtableCallbacks): void { this.callbacks = callbacks }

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
      judgeModel: this.judgeModel,
      lastVerdict: this.lastVerdict,
      lastJudgeReason: this.lastJudgeReason,
      totalCostUsd: this.totalCostUsd,
      whiteboard: this.whiteboard,
      resolutionPath: this.resolutionPath,
      transcriptPath: this.transcriptPath,
      resolutionTitle: this.resolutionTitle,
      resolutionSummary: this.resolutionSummary,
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
    this.posts.push(full)
    return full
  }

  private memberNameMap(): Map<string, string> {
    const map = new Map<string, string>()
    for (const m of this.members) map.set(m.name, m.displayName)
    map.set('user', '主席（用户）')
    map.set('carbon-judge', 'Carbon 独立裁判')
    return map
  }

  private activeMembers(): RoundtableMember[] {
    return this.members.filter((m) => m.status !== 'killed')
  }

  private isMemberKilled(member: RoundtableMember): boolean {
    return member.status === 'killed'
  }

  private createMemberSignal(memberName: string, parentSignal: AbortSignal) {
    const ctrl = new AbortController()
    this.memberAbortControllers.set(memberName, ctrl)
    const onParentAbort = () => ctrl.abort(parentSignal.reason)
    if (parentSignal.aborted) ctrl.abort(parentSignal.reason)
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
    return {
      ctrl,
      signal: ctrl.signal,
      cleanup: () => {
        parentSignal.removeEventListener('abort', onParentAbort)
        if (this.memberAbortControllers.get(memberName) === ctrl) {
          this.memberAbortControllers.delete(memberName)
        }
      },
    }
  }

  private applyMemberUsage(
    member: RoundtableMember,
    res: { costUsd?: number | null; tokensIn?: number | null; tokensOut?: number | null },
  ): void {
    if (typeof res.costUsd === 'number' && Number.isFinite(res.costUsd) && res.costUsd > 0) {
      member.costUsd += res.costUsd
      this.totalCostUsd += res.costUsd
    }
    if (typeof res.tokensIn === 'number' && Number.isFinite(res.tokensIn) && res.tokensIn > 0) {
      member.inputTokens += res.tokensIn
    }
    if (typeof res.tokensOut === 'number' && Number.isFinite(res.tokensOut) && res.tokensOut > 0) {
      member.outputTokens += res.tokensOut
    }
  }

  private async runSingleMemberTurn(
    member: RoundtableMember,
    prompt: string,
    parentSignal: AbortSignal,
    opts: { blindRound1?: boolean; roundForPost: number; cycleForPost: number },
  ): Promise<{ ok: boolean; consensusSignaled: boolean }> {
    if (member.status === 'killed' || parentSignal.aborted) {
      return { ok: false, consensusSignaled: false }
    }
    member.status = 'working'
    member.lastError = undefined
    this.emitSnapshot()

    const { ctrl, signal, cleanup } = this.createMemberSignal(member.name, parentSignal)
    let timedOut = false
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    try {
      const callInput: RoundtableMemberCallInput = {
        member: { ...member },
        prompt,
        ...(member.resumeSessionKey ? { resumeSessionKey: member.resumeSessionKey } : {}),
        readOnly: true,
        signal,
        workspaceDir: this.workspaceDir,
        parentSessionKey: this.sessionKey,
        traceId: this.traceId,
        effort: resolveRoundtableMemberEffort(this.effort, member.effort),
      }
      const memberTurnPromise = this.config.runMemberTurn(callInput)
      let res: Awaited<ReturnType<RoundtableSessionConfig['runMemberTurn']>>
      if (this.memberTurnTimeoutMs !== undefined) {
        memberTurnPromise.catch(() => undefined)
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            if (parentSignal.aborted || this.isMemberKilled(member)) return
            timedOut = true
            ctrl.abort('member_turn_timeout')
            reject(new Error(ROUNDTABLE_MEMBER_TIMEOUT_ERROR))
          }, this.memberTurnTimeoutMs)
        })
        res = await Promise.race([memberTurnPromise, timeoutPromise])
      } else {
        res = await memberTurnPromise
      }
      this.applyMemberUsage(member, res)

      if (this.isMemberKilled(member)) return { ok: false, consensusSignaled: false }
      if (timedOut && !parentSignal.aborted) {
        member.status = 'waiting'
        member.lastError = ROUNDTABLE_MEMBER_TIMEOUT_ERROR
        this.config.log?.warn('roundtable_member_turn_timeout', {
          roundtableId: this.roundtableId,
          member: member.name,
          model: member.model,
          round: opts.roundForPost,
          timeoutMs: this.memberTurnTimeoutMs,
        })
        this.emitSnapshot()
        return { ok: false, consensusSignaled: false }
      }
      if (signal.aborted || res.cancelled) {
        member.status = 'waiting'
        this.emitSnapshot()
        return { ok: false, consensusSignaled: false }
      }
      if (!res.ok || !res.output.trim()) {
        member.status = 'waiting'
        member.lastError = res.error || '成员未返回有效发言'
        this.emitSnapshot()
        return { ok: false, consensusSignaled: false }
      }

      if (res.sessionKey) member.resumeSessionKey = res.sessionKey
      member.turnsCompleted += 1
      member.lastActiveAt = this.now()
      member.status = 'waiting'

      const parsed = parseMemberResponse(res.output, opts.roundForPost, this.members.map((m) => m.name))
      const isBlind = opts.blindRound1 === true && !this.blindOpeningRevealed
      const post = this.appendPost({
        agent: member.name,
        text: isBlind ? '' : parsed.text,
        ...(isBlind ? { _hiddenText: parsed.text, blindHidden: true } : {}),
        mentions: parsed.mentions,
        round: opts.roundForPost,
        cycle: opts.cycleForPost,
        tag: opts.blindRound1 ? 'position' : parsed.tag,
      })
      member.lastPostSeq = post.seq
      this.emitSnapshot()
      return { ok: true, consensusSignaled: parsed.consensusSignaled }
    } catch (err) {
      if (!this.isMemberKilled(member)) {
        member.status = 'waiting'
        if (timedOut && !parentSignal.aborted) {
          member.lastError = ROUNDTABLE_MEMBER_TIMEOUT_ERROR
          this.config.log?.warn('roundtable_member_turn_timeout', {
            roundtableId: this.roundtableId,
            member: member.name,
            model: member.model,
            round: opts.roundForPost,
            timeoutMs: this.memberTurnTimeoutMs,
          })
        } else if (!signal.aborted) {
          member.lastError = err instanceof Error ? err.message : String(err)
        }
        this.emitSnapshot()
      }
      return { ok: false, consensusSignaled: false }
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
      cleanup()
    }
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
      (p) => p.round === targetRound && p.tag !== 'judge' && p.tag !== 'user' && !p.blindHidden,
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
    const prompt = opts.concludingNote !== undefined
      ? buildConcludePrompt({
          topic: this.topic,
          round: Math.max(1, this.round),
          cycle: this.cycle,
          whiteboard: this.whiteboard,
          recentPosts: cyclePosts.length > 0 ? cyclePosts : this.posts.slice(-12),
          memberNameMap: this.memberNameMap(),
          userNote: opts.concludingNote || undefined,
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
        })

    const res = await runJudgeWithFailover({
      prompt,
      topic: this.topic,
      round: Math.max(1, this.round),
      prevWhiteboard: this.whiteboard,
      workspaceDir: this.workspaceDir,
      parentSessionKey: this.sessionKey,
      traceId: this.traceId,
      effort: resolveRoundtableJudgeEffort(this.effort),
      leaderModel: this.leaderModel,
      overrideChain: this.config.judgeFailoverModels,
      defaultVerdictOnFailure: opts.concludingNote !== undefined ? 'CONVERGED' : 'NEED_USER_DECISION',
      signal,
      runJudgeTurn: this.config.runJudgeTurn,
      log: this.config.log,
      now: this.now,
    })

    this.totalCostUsd += res.costUsd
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
    const summary = verdict.resolutionSummary || this.resolutionSummary || this.whiteboard.summary || verdict.reason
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
      judgeModel: this.judgeModel,
      totalCostUsd: this.totalCostUsd,
      sections: verdict.resolutionSections,
      userNote,
      concludedAt: this.now(),
    })

    this.resolutionPath = artifacts.resolutionPath
    this.transcriptPath = artifacts.transcriptPath
    this.stage = 'concluded'
    this.emitSnapshot()
    return buildRoundtableTurnOutcome(this.stateView())
  }

  private transitionPausedForUser(): RoundtableTurnOutcome {
    for (const m of this.members) {
      if (m.status === 'working') m.status = 'waiting'
    }
    if (this.stage !== 'concluded') {
      this.stage = 'paused_for_user'
      this.emitSnapshot()
    }
    return buildRoundtableTurnOutcome(this.stateView())
  }

  runInitial(): Promise<RoundtableTurnOutcome> {
    if (this.activeRunPromise) return this.activeRunPromise
    const ctrl = new AbortController()
    this.activeAbortController = ctrl

    const task = (async (): Promise<RoundtableTurnOutcome> => {
      try {
        const cycleStartSeq = this.seqCounter
        this.stage = 'opening'
        this.round = 1
        this.cycle = 1
        this.blindOpeningRevealed = false
        this.emitSnapshot()

        await Promise.all(
          this.activeMembers().map((member) =>
            this.runSingleMemberTurn(
              member,
              buildBlindOpeningPrompt({ topic: this.topic, member, expertTeam: this.config.expertTeam }),
              ctrl.signal,
              { blindRound1: true, roundForPost: 1, cycleForPost: 1 },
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
        const results = await Promise.all(
          active.map((member) =>
            this.runSingleMemberTurn(
              member,
              buildCrossExamPrompt({
                topic: this.topic,
                round: this.round,
                cycle: this.cycle,
                member,
                whiteboard: this.whiteboard,
                recentRoundPosts,
                chairPostsSinceLastTurn: this.getChairPostsSince(member.lastPostSeq ?? 0),
                memberNameMap: nameMap,
                isNewlyJoined: member.turnsCompleted === 0,
              }),
              signal,
              { roundForPost: this.round, cycleForPost: this.cycle },
            ),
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

    this.cycle += 1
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
    const hadActive = this.activeAbortController !== null || this.memberAbortControllers.size > 0
    this.activeAbortController?.abort(reason)
    for (const ctrl of this.memberAbortControllers.values()) ctrl.abort(reason)
    if (this.activeRunPromise) await this.activeRunPromise.catch(() => undefined)
    if (this.stage !== 'concluded' && this.stage !== 'paused_for_user') {
      this.transitionPausedForUser()
      return true
    }
    return hadActive
  }

  async addMember(input: AddRoundtableMemberInput): Promise<AddRoundtableMemberResult> {
    const prepared = await prepareNewRoundtableMember({
      model: input.model,
      name: input.name,
      displayName: input.displayName,
      agentId: input.agentId,
      stance: input.stance,
      parentAgentId: this.parentAgentId,
      joinedAtRound: Math.max(1, this.round),
      existingNames: new Set(this.members.map((m) => m.name)),
      resolveAgentDef: this.config.resolveAgentDef,
    })
    if (!prepared.ok) return prepared
    const { member } = prepared
    this.members.push(member)
    this.emitSnapshot()

    let triggeredTurn = false
    if (this.stage === 'paused_for_user' && input.triggerTurn !== false) {
      triggeredTurn = true
      const ctrl = new AbortController()
      const prevRound = Math.max(1, this.round)
      const prompt = buildCrossExamPrompt({
        topic: this.topic,
        round: prevRound,
        cycle: this.cycle,
        member,
        whiteboard: this.whiteboard,
        recentRoundPosts: this.getRecentRoundPosts(prevRound),
        chairPostsSinceLastTurn: this.getChairPostsSince(0).slice(-2),
        memberNameMap: this.memberNameMap(),
        isNewlyJoined: true,
      })
      void this.runSingleMemberTurn(member, prompt, ctrl.signal, {
        roundForPost: prevRound,
        cycleForPost: this.cycle,
      })
    }

    return { ok: true, action: 'add_member', roundtableId: this.roundtableId, member: toMemberSnapshot(member), triggeredTurn }
  }

  terminateMember(input: TerminateRoundtableMemberInput): TerminateRoundtableMemberResult {
    const memberName = typeof input.memberName === 'string' ? input.memberName.trim() : ''
    if (!memberName) return { ok: false, status: 400, code: 'INVALID_MEMBER', error: 'memberName is required' }
    const member = this.members.find((m) => m.name === memberName)
    if (!member) return { ok: false, status: 404, code: 'MEMBER_NOT_FOUND', error: `member not found: ${memberName}` }
    if (member.status === 'killed') {
      return { ok: true, action: 'terminate', status: 'already_killed', memberName, alreadyKilled: true }
    }
    member.status = 'killed'
    this.memberAbortControllers.get(memberName)?.abort(input.reason || 'terminated')
    this.emitSnapshot()
    return { ok: true, action: 'terminate', status: 'confirmed', memberName, alreadyKilled: false }
  }

  steer(input: SteerRoundtableInput): SteerRoundtableResult {
    const target = typeof input.target === 'string' ? input.target.trim() : ''
    const message = typeof input.message === 'string' ? input.message.trim() : ''
    if (!target) return { ok: false, status: 400, code: 'INVALID_TARGET', error: 'target is required' }
    if (!message) return { ok: false, status: 400, code: 'INVALID_MESSAGE', error: 'message is required' }
    if (target !== 'all' && !this.members.some((item) => item.name === target && item.status !== 'killed')) {
      return { ok: false, status: 404, code: 'MEMBER_NOT_FOUND', error: `active member not found: ${target}` }
    }
    if (input.idempotencyKey && this.steerIdempotencySeqs.has(input.idempotencyKey)) {
      return {
        ok: true,
        action: 'steer',
        target,
        seq: this.steerIdempotencySeqs.get(input.idempotencyKey)!,
        wakeDelivery: this.stage === 'concluded' ? 'board_only_unwoken' : 'woken',
      }
    }

    const post = this.appendPost({
      agent: 'user',
      text: message,
      mentions: target === 'all' ? ['all'] : [target],
      round: Math.max(1, this.round),
      cycle: this.cycle,
      tag: 'user',
    })
    if (input.idempotencyKey) this.steerIdempotencySeqs.set(input.idempotencyKey, post.seq)
    this.emitSnapshot()

    if (this.stage === 'concluded') {
      return { ok: true, action: 'steer', target, seq: post.seq, wakeDelivery: 'board_only_unwoken' }
    }
    if (this.stage === 'paused_for_user') {
      const targets =
        target === 'all' ? this.activeMembers() : this.activeMembers().filter((m) => m.name === target)
      const ctrl = new AbortController()
      const recentRoundPosts = this.getRecentRoundPosts(Math.max(1, this.round))
      const nameMap = this.memberNameMap()
      void Promise.all(
        targets.map((member) =>
          this.runSingleMemberTurn(
            member,
            buildSteerResponsePrompt({
              topic: this.topic,
              round: Math.max(1, this.round),
              member,
              whiteboard: this.whiteboard,
              recentRoundPosts,
              steerPost: post,
              memberNameMap: nameMap,
              isNewlyJoined: member.turnsCompleted === 0,
            }),
            ctrl.signal,
            { roundForPost: Math.max(1, this.round), cycleForPost: this.cycle },
          ),
        ),
      ).then(() => {
        if (this.stage === 'paused_for_user') {
          this.whiteboard = { ...this.whiteboard, updatedAt: this.now() }
          this.emitSnapshot()
        }
      })
    }
    return { ok: true, action: 'steer', target, seq: post.seq, wakeDelivery: 'woken' }
  }

  nextRound(input: NextRoundInput): NextRoundResult {
    if (this.stage === 'concluded') {
      return { ok: false, status: 409, code: 'ALREADY_CONCLUDED', error: 'roundtable is already concluded' }
    }
    if (this.activeRunPromise) {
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

  async conclude(input: ConcludeRoundtableInput): Promise<ConcludeRoundtableResult> {
    if (this.stage === 'concluded') {
      return {
        ok: true,
        action: 'conclude',
        roundtableId: this.roundtableId,
        ...(this.resolutionPath ? { resolutionPath: this.resolutionPath } : {}),
      }
    }
    this.activeAbortController?.abort('conclude_requested')
    for (const memberCtrl of this.memberAbortControllers.values()) memberCtrl.abort('conclude_requested')
    if (this.activeRunPromise) await this.activeRunPromise.catch(() => undefined)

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
    const ctrl = new AbortController()
    const judgeRes = await this.runCycleJudge(ctrl.signal, {
      earlyStopTriggered: false,
      cycleStartSeq: Math.max(0, this.seqCounter - 24),
      concludingNote: note ?? '',
    })
    const outcome = await this.finalizeConcluded(judgeRes.verdict, note)
    this.callbacks.onControlConcluded?.(outcome, this.buildSnapshot())
    return {
      ok: true,
      action: 'conclude',
      roundtableId: this.roundtableId,
      ...(outcome.resolutionPath ? { resolutionPath: outcome.resolutionPath } : {}),
    }
  }
}
