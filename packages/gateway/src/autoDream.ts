import { randomUUID } from 'node:crypto'
import { sha256Hex } from '@openclaude/kernel'
import { prepareExcerpts, sourceAllowed, type QueuePage, type ReviewSlice } from './autoDreamQueue.js'
import { fetchMasterAutoDreamScopes, fetchMasterAutoDreamScopesChecked } from './ocDreamScopeClient.js'
import { existsSync } from 'node:fs'
import { readState, writeState } from './autoDreamState.js'
import { agedProject, canWake, ProjectWake, queueStatus } from './autoDreamBacklog.js'

import {
  AUTO_MEMORY_TTL_DAYS,
  type KernelFileLock,
  MEMORY_FILE_RE,
  type MemoryDecision,
  MemoryDir,
  type MemoryType,
  ProjectMemoryDir,
  acquireKernelFileLock,
  findStrongLexicalMemory,
  isForbiddenAutoMemoryTarget,
  isProjectContextEnabled,
  isStrongLexicalDocument,
  isKernelFileLockBusyError,
  MemoryBarrierTimeoutError,
  loadAutoDreamQueue,
  settleAutoDreamQueue,
  memoryCalendarDate,
  paths,
  pruneAutoDreamSuccessEvents,
  runContextJanitor,
  scanMemoryContent,
  stampAutoMemoryFrontmatter,
  recordMemoryUsageEvent,
} from '@openclaude/storage'

import {
  AUTO_DREAM_LIMIT_IDS as LIM,
  autoDreamLimits,
  renderAutoDreamExcerpt,
} from './autoDreamLimits.js'
export { renderAutoDreamExcerpt }
import { type AutoDreamPolicy, AutoDreamPolicyClient } from './autoDreamPolicy.js'
import { isSemanticConsolidationEnabled, MAX_L2_CALLS_PER_RUN, runSemanticConsolidation } from './autoDreamSemanticConsolidator.js'
import { reviewLearningDecisions } from './autoDreamDecision.js'
import { reviewCorrections } from './autoDreamCorrection.js'
import type { SessionStreamEvent } from './engine/engineEvents.js'
import { consolidation, memoryControls } from './contracts/featurePorts.js'
import { projectBoard } from './contracts/projectBoardPort.js'
import { bindLearningEvidence, compactProposal, type EvidenceAnchors } from './autoDreamEvidence.js'
import { withEnhancedConsolidation } from './autoDreamEnhanced.js'
import {
  buildPrompt, validateProposal, MAX_REPORT_CHANGES, MAX_REPORT_SUMMARY_CHARS, MEMORY_TYPES,
  type MemoryIndexEntry, type MemorySnapshot, type Proposal, type ProposalUpsert,
} from './autoDreamProposal.js'
export { AUTO_DREAM_PROPOSAL_JSON_SCHEMA, validateProposal } from './autoDreamProposal.js'

const USER_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])
const SCAN_THROTTLE_MS = 10 * 60_000
const FAILURE_RETRY_BACKOFF_MS = 15 * 60_000
const BACKLOG_RETRY_INTERVAL_MS = 20 * 60_000
const JANITOR_THROTTLE_MS = 6 * 60 * 60_000
const JANITOR_RETRY_BACKOFF_MS = 5 * 60_000
const MAX_MEMORY_FILES = autoDreamLimits.resolve(LIM.memoryMaxFiles)
const MAX_MEMORY_CHARS = autoDreamLimits.resolve(LIM.memoryMaxChars)
const MAX_MEMORY_FILE_CHARS = autoDreamLimits.resolve(LIM.memoryMaxFileChars)
const MAX_EXCERPTS = autoDreamLimits.resolve(LIM.excerptsMaxCount)
const MAX_INDEX_ENTRIES = autoDreamLimits.resolve(LIM.indexMaxEntries)
const MAX_INDEX_CHARS = autoDreamLimits.resolve(LIM.indexMaxChars)
const MAX_INDEX_FIELD_CHARS = autoDreamLimits.resolve(LIM.indexMaxFieldChars)
export const MAX_AUTO_DREAM_RUN_MS = autoDreamLimits.resolve(LIM.runMaxDurationMs)
const REPORT_SUCCESS_CHANGED = '已完成本次长期记忆整理。'
const REPORT_SUCCESS_NOOP = '已检查近期会话，没有发现需要调整的长期记忆。'
const REPORT_FAILED_NO_CHANGE = '本次整理未完成，没有改动记忆。'
const REPORT_FAILED_UNKNOWN = '整理被中断，无法确认记忆是否发生变化，请查看记忆列表。'
const SAFE_REPORT_SUMMARIES = new Set([
  REPORT_SUCCESS_CHANGED,
  REPORT_SUCCESS_NOOP,
  REPORT_FAILED_NO_CHANGE,
  REPORT_FAILED_UNKNOWN,
])

/**
 * Minimal event collector for the hermetic CCB structured-output turn.
 * Free-form text is never treated as the proposal; result.structured_output
 * is the sole authority. The only permitted tool is CCB's internal
 * StructuredOutput tool, including repeated attempts from schema retries.
 */
export class AutoDreamStructuredOutputCollector {
  private finals = 0
  private invalidEvent: string | null = null
  private hasStructuredOutput = false
  private structuredOutput: unknown
  private sawStructuredOutputTool = false
  private stopReason: string | undefined

  accept(event: SessionStreamEvent): void {
    if (event.kind === 'block') {
      if (event.block.kind === 'thinking' || event.block.kind === 'text') return
      if (
        (event.block.kind === 'tool_use' || event.block.kind === 'tool_result') &&
        event.block.toolName === 'StructuredOutput'
      ) {
        this.sawStructuredOutputTool = true
        return
      }
      this.invalidEvent ??= `non_structured_block:${event.block.kind}`
      return
    }
    if (event.kind === 'final') {
      this.finals++
      this.stopReason = event.meta?.stopReason
      if (event.meta && Object.prototype.hasOwnProperty.call(event.meta, 'structuredOutput')) {
        this.hasStructuredOutput = true
        this.structuredOutput = event.meta.structuredOutput
      }
      return
    }
    // Token metering is a sideband of the same hermetic model turn. It carries
    // no proposal content or tool authority; the single structured final
    // remains the only accepted Auto-Dream result.
    if (event.kind === 'turn_status' || event.kind === 'usage' || event.kind === 'call_usage')
      return
    this.invalidEvent ??= event.kind
  }

  finish(): string {
    if (this.finals !== 1) throw new Error(`AUTO_DREAM_FINAL_COUNT_${this.finals}`)
    if (this.invalidEvent) throw new Error(`AUTO_DREAM_INVALID_EVENT_${this.invalidEvent}`)
    if (!this.hasStructuredOutput) {
      if (this.stopReason === 'tool_use') throw new Error('AUTO_DREAM_TOOL_USE_STOP')
      throw new Error('AUTO_DREAM_MISSING_STRUCTURED_OUTPUT')
    }
    if (this.stopReason === 'tool_use' && !this.sawStructuredOutputTool) {
      throw new Error('AUTO_DREAM_TOOL_USE_STOP')
    }
    const serialized = JSON.stringify(this.structuredOutput)
    if (typeof serialized !== 'string') throw new Error('AUTO_DREAM_MISSING_STRUCTURED_OUTPUT')
    return serialized
  }
}

type AutoDreamStatus = 'idle' | 'running' | 'success' | 'failed'

export interface AutoDreamMemoryChange {
  file: string
  action: 'created' | 'updated' | 'deleted'
  type?: MemoryType
}

export interface AutoDreamLastReport {
  status: 'success' | 'failed'
  finishedAt: string
  sessionsReviewed: number
  summary: string
  created: AutoDreamMemoryChange[]
  updated: AutoDreamMemoryChange[]
  deleted: AutoDreamMemoryChange[]
}

export interface AutoDreamPublicStatus {
  status: AutoDreamStatus
  mode?: 'legacy_memory_v1' | 'optimizer_v2'
  startedAt?: string
  pendingSessions: number
  pendingVerification?: boolean
  unpairedSources?: number
  excludedSources?: number
  sourceBreakdown?: {
    unknownOwnerOrDeleted: number
    unsupported: number
    scopeMismatch: number
    legacyWithoutSource: number
  }
  lastReport?: AutoDreamLastReport
}

export interface AutoDreamState {
  schemaVersion: 1
  status: AutoDreamStatus
  attemptId?: string
  lastScanAt?: string
  lastScanTriggerSessionKey?: string
  lastAttemptAt?: string
  lastSuccessAt?: string
  lastProjectWakeAt?: number
  /** Database-generated success-event sequence; never a wall-clock timestamp. */
  sessionsProcessedThroughSeq?: number
  /** True when the last settled run left unconsumed backlog in the queue. */
  backlogRemaining?: boolean
  /** Read-only probes by frozen scope; never a consumption watermark. */
  probes?: Record<string, { afterSeq: number; throughSeq: number }>
  /** Commit receipt: replay only the offset updates, never the paid request. */
  queueReceipt?: { userId: string; projectId?: string; reviewed: ReviewSlice[] }
  /** Private, short-lived, validated add-only proposal. No source transcript. */
  prepared?: { scope: string; output: string; reviewed: ReviewSlice[]; anchors?: EvidenceAnchors; decisionUsed?: boolean }
  startedAt?: string
  finishedAt?: string
  model?: string
  counts?: { sessionsSinceLastSuccess: number; memoryFiles: number; sessionsReviewed?: number }
  summary?: string
  error?: string
  /** Sanitized user-visible receipt. Never contains model/prompt/raw memory/internal errors. */
  lastReport?: AutoDreamLastReport
}

export interface AutoDreamTrigger {
  fromQueue?: true
  markerSeq?: number
  mediaChat?: string
  agentId: string
  userId: string
  sessionKey: string
  channel: string
  userText: string
  assistantText: string
  /** Bound work project; when set, auto writes go to project candidates. */
  projectId?: string
}

export interface AutoDreamModelRun {
  authorizationEpoch?: string
  /** Already scoped Core note projections only. Never send a free-form prompt to the relay. */
  evidence?: unknown
  enhanced?: true
  memoryJob?: 'extract' | 'organize' | 'synthesize' | 'resolve'
  attemptId: string
  agentId: string
  userId: string
  model: string
  prompt: string
  /** B6: Optional structured output JSON schema override (defaults to v1 Auto-Dream schema). */
  outputSchema?: Record<string, unknown>
  /** B7: Abort signal for real timeout/cancellation child-session teardown. */
  signal?: AbortSignal
}

export interface AutoDreamDeps {
  indexMedia?: (trigger: AutoDreamTrigger) => void
  decideLearning?: MemoryDecision
  policyClient?: AutoDreamPolicyClient
  runModel: (input: AutoDreamModelRun) => Promise<string>
  notifyResult?: (report: AutoDreamLastReport) => Promise<void>
  now?: () => number
  log?: (event: string, fields: Record<string, unknown>) => void
  /** Test seam for auto-write dedup. Production uses findStrongLexicalMemory. */
  hasStrongCoreHit?: typeof findStrongLexicalMemory
  /** Test seam for L1 deterministic context janitor. Production uses runContextJanitor. */
  runJanitor?: typeof runContextJanitor
  /** Optional zero-LLM runtime hygiene GC hook (invoked for 'main' under the 6h L1 throttle). */
  runRuntimeGc?: (nowMs: number) => Promise<void | { errors?: readonly string[] }>
  /** Test seam for L2 semantic auto-consolidation. Production uses runSemanticConsolidation. */
  runSemanticConsolidator?: typeof runSemanticConsolidation
  /** Optional dedicated model runner for L2 semantic consolidation (defaults to runModel). */
  runSemanticModel?: (input: AutoDreamModelRun) => Promise<string>
}

export interface AutoDreamTurnResult {
  signed: boolean
  turnErrored: boolean
  clientTurnThrew: boolean
  leaderFinalCount: number
  assistantText: string
  hasCanonicalApiError: boolean
}

/** Only a signed, non-empty, single-final terminal success can enter cadence. */
export function isAutoDreamSuccessfulTurn(result: AutoDreamTurnResult): boolean {
  return (
    result.signed &&
    !result.turnErrored &&
    !result.clientTurnThrew &&
    result.leaderFinalCount === 1 &&
    result.assistantText.trim().length > 0 &&
    !result.hasCanonicalApiError
  )
}

type DreamPolicy = Extract<AutoDreamPolicy, { enabled: true }>
type DreamScan = {
  scope: string
  page: QueuePage
  probe: QueuePage['nextProbe']
  afterSeq: number
  hasBacklog: boolean
  attemptId: string
  resume?: AutoDreamState['prepared']
}
type DreamAttempt = DreamScan & {
  trigger: AutoDreamTrigger
  batch: Awaited<ReturnType<typeof prepareExcerpts>>
  memory: MemorySnapshot
  sessionsReviewed: number
  freshPolicy: DreamPolicy
}
type ValidatedAttempt = DreamAttempt & { proposal: Proposal; anchors: EvidenceAnchors; decisionUsed: boolean }

function sameLearningPolicy(actual: AutoDreamPolicy | null, expected: DreamPolicy): actual is DreamPolicy {
  return Boolean(actual?.enabled && actual.mode === 'legacy_memory_v1' && actual.modelId === expected.modelId &&
    actual.authorizationEpoch === expected.authorizationEpoch && actual.learningEpoch === expected.learningEpoch &&
    actual.enhanced === expected.enhanced && actual.projectAgeFallback === expected.projectAgeFallback &&
    actual.minIntervalHours === expected.minIntervalHours && actual.minNewSessions === expected.minNewSessions)
}

function beforeNextAttempt(state: AutoDreamState, now: number, policy: DreamPolicy, hasBacklog = false) {
  if (state.status === 'failed') {
    const lastAttempt = parseTime(state.lastAttemptAt)
    return lastAttempt !== null && now - lastAttempt < FAILURE_RETRY_BACKOFF_MS
  }
  const anchor = parseTime(state.lastSuccessAt) ?? parseTime(state.lastAttemptAt)
  if (anchor === null) return false
  const normalIntervalMs = policy.minIntervalHours * 60 * 60_000
  const intervalMs = hasBacklog ? Math.min(BACKLOG_RETRY_INTERVAL_MS, normalIntervalMs) : normalIntervalMs
  return now - anchor < intervalMs
}

function scanThrottled(state: AutoDreamState, now: number, sessionKey: string) {
  const lastScan = parseTime(state.lastScanAt)
  return state.lastScanTriggerSessionKey === sessionKey && lastScan !== null && now - lastScan < SCAN_THROTTLE_MS
}

function learningScope({ agentId, userId, projectId }: AutoDreamTrigger, policy: DreamPolicy): string {
  return sha256Hex(JSON.stringify([agentId, userId, projectId ?? null, policy.enhanced === true,
    ...(policy.authorizationEpoch || policy.learningEpoch ? [policy.authorizationEpoch, policy.learningEpoch] : [])]))
}

/** V5-native, opt-in background memory consolidator. */
export class AutoDreamService {
  private readonly decideLearning: AutoDreamDeps['decideLearning']
  private readonly indexMedia?: AutoDreamDeps['indexMedia']
  private readonly policyClient: AutoDreamPolicyClient
  private readonly runModel: AutoDreamDeps['runModel']
  private readonly notifyResult: NonNullable<AutoDreamDeps['notifyResult']>
  private readonly now: () => number
  private readonly log: (event: string, fields: Record<string, unknown>) => void
  private readonly hasStrongCoreHit: typeof findStrongLexicalMemory
  private readonly runJanitor: typeof runContextJanitor
  private readonly hasCustomRunJanitor: boolean
  private readonly runRuntimeGc: (nowMs: number) => Promise<void | { errors?: readonly string[] }>
  private readonly runSemanticConsolidator: typeof runSemanticConsolidation
  private readonly runSemanticModel: AutoDreamDeps['runModel']
  private readonly nextJanitorAtByAgent = new Map<string, number>()
  private readonly janitorInFlightByAgent = new Set<string>()
  private nextRuntimeGcAt: number | undefined
  private runtimeGcInFlight = false

  constructor(deps: AutoDreamDeps) {
    this.indexMedia = deps.indexMedia
    this.decideLearning = deps.decideLearning
    this.policyClient = deps.policyClient ?? new AutoDreamPolicyClient()
    this.runModel = withEnhancedConsolidation(deps.runModel)
    this.notifyResult = deps.notifyResult ?? (async () => {})
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? (() => {})
    this.hasStrongCoreHit = deps.hasStrongCoreHit ?? findStrongLexicalMemory
    this.hasCustomRunJanitor = deps.runJanitor !== undefined
    this.runJanitor = deps.runJanitor ?? runContextJanitor
    this.runRuntimeGc = deps.runRuntimeGc ?? (async () => {})
    this.runSemanticConsolidator = deps.runSemanticConsolidator ?? runSemanticConsolidation
    this.runSemanticModel = deps.runSemanticModel ?? this.runModel
  }

  async maybeSchedule(trigger: AutoDreamTrigger): Promise<void> {
    if (!USER_CHANNELS.has(trigger.channel)) return
    // OCV5-883: Zero-LLM-cost L1 hygiene runs independently of paid Auto-Dream
    // policy/mode and even when policyClient.get() fails.
    await this.maybeRunL1Hygiene(trigger.agentId)
    await this.reconcileStaleRun(trigger.agentId).catch((err) => {
      this.log('auto_dream_stale_reconcile_failed', {
        agentId: trigger.agentId,
        error: safeError(err),
      })
    })
    let policy: AutoDreamPolicy | null
    try {
      policy = await this.policyClient.get()
    } catch (err) {
      this.log('auto_dream_policy_fetch_failed', {
        agentId: trigger.agentId,
        error: safeError(err),
      })
      return
    }
    if (!policy) {
      // Transient policy outage: leave queued source at done=-1 for later retry.
      this.log('auto_dream_policy_unavailable', { agentId: trigger.agentId })
      return
    }
    try {
      if (trigger.markerSeq) {
        // A legacy queue cannot inherit access to a turn recorded while
        // learning was off or a different consumer owned the authorization.
        await settleAutoDreamQueue({
          agentId: trigger.agentId, userId: trigger.userId, projectId: trigger.projectId,
          afterSeq: 0, reviewed: [],
          learningEpoch: policy.enabled ? policy.learningEpoch : undefined,
          decision: { seq: trigger.markerSeq, allowed: policy.enabled && policy.mode === 'legacy_memory_v1' },
        })
      }
      if (!policy.enabled || policy.mode !== 'legacy_memory_v1') return
      this.indexMedia?.(trigger)
      await this.maybeRun(trigger, policy)
    } catch (err) {
      this.log('auto_dream_skipped', {
        agentId: trigger.agentId,
        error: safeError(err),
      })
    }
  }

  /**
   * Zero-LLM-cost L1 deterministic hygiene (Context Janitor + main-agent runtime GC).
   * Completely decoupled from paid Auto-Dream policy and strictly fail-open.
   */
  async maybeRunL1Hygiene(agentId: string): Promise<void> {
    await memoryControls().reconcileMemoryRetirements(agentId).catch(() => this.log('memory_retirement_deferred', { agentId }))
    await this.maybeRunJanitor(agentId)
    await this.maybeRunRuntimeGc(agentId)
    const owner = consolidation()
    try {
      owner.runOcp07IdleConsolidationCycle({ agentId, now: this.now })
    } catch (err) {
      this.log('auto_dream_ocp07_consolidation_failed', { agentId, error: safeError(err) })
    }
  }

  /** Identity-bound container API projection; stale paid attempts converge to a visible failure. */
  async getPublicStatus(agentId: string): Promise<AutoDreamPublicStatus> {
    await this.reconcileStaleRun(agentId)
    const state = await readState(paths.agentAutoDreamState(agentId))
    const status = projectAutoDreamPublicStatus(state)
    const policy = await this.policyClient.get()
    Object.assign(status, await queueStatus(agentId, state, policy))
    return policy?.enabled ? { ...status, mode: policy.mode } : status
  }

  private readonly wake = new ProjectWake()
  async wakeDueProjects(agents: () => Promise<string[]>, live: () => boolean) {
    return this.wake.tick({
      now: this.now, policy: () => this.policyClient.get({ fresh: true }),
      run: async (trigger, policy) => {
        await this.reconcileStaleRun(trigger.agentId)
        if (live()) await this.maybeRun(trigger, policy, live)
      },
    }, agents, live, SCAN_THROTTLE_MS)
  }

  private async reconcileStaleRun(agentId: string): Promise<void> {
    const statePath = paths.agentAutoDreamState(agentId)
    if (!existsSync(statePath)) return
    let lock: KernelFileLock
    try {
      lock = await acquireKernelFileLock(paths.agentAutoDreamLock(agentId))
    } catch {
      return
    }
    try {
      const state = await readState(statePath)
      if (state.status !== 'running') return
      const startedAt = parseTime(state.startedAt)
      const now = this.now()
      if (startedAt !== null && now - startedAt < MAX_AUTO_DREAM_RUN_MS) return
      if (startedAt !== null) {
        autoDreamLimits.enforce(LIM.runMaxDurationMs, Math.max(MAX_AUTO_DREAM_RUN_MS + 1, now - startedAt))
      }
      const finishedAt = new Date(now).toISOString()
      const report = failedReport(
        finishedAt,
        boundedSessionsReviewed(state.counts?.sessionsReviewed),
        REPORT_FAILED_UNKNOWN,
      )
      await writeState(statePath, {
        ...state,
        status: 'failed',
        finishedAt,
        summary: report.summary,
        error: 'AUTO_DREAM_INTERRUPTED',
        prepared: undefined,
        lastReport: report,
      })
    } finally {
      await lock.release().catch(() => {})
    }
  }

  private async lockStage(path: string, stage: string): Promise<KernelFileLock> {
    const started = Date.now()
    try {
      return await acquireKernelFileLock(path)
    } catch (err) {
      this.log('auto_dream_lock_failed', {
        stage, waitMs: Date.now() - started, busy: isKernelFileLockBusyError(err),
      })
      // Never retry a paid phase. Only wait once more for the terminal lock.
      if (stage === 'commit' && isKernelFileLockBusyError(err)) return acquireKernelFileLock(path)
      throw err
    }
  }

  private async settleReceipt(agentId: string, state: AutoDreamState): Promise<AutoDreamState> {
    if (!state.queueReceipt) return state
    const ack = await settleAutoDreamQueue({
      agentId, afterSeq: state.sessionsProcessedThroughSeq ?? 0, ...state.queueReceipt,
    })
    if (ack.pendingSessions === null) throw new Error('AUTO_DREAM_MISSING_RECEIPT')
    const next: AutoDreamState = {
      ...state,
      sessionsProcessedThroughSeq: ack.throughSeq,
      backlogRemaining: ack.boundSessions > 0,
      counts: { memoryFiles: state.counts?.memoryFiles ?? 0, sessionsSinceLastSuccess: ack.pendingSessions },
      queueReceipt: undefined,
    }
    await writeState(paths.agentAutoDreamState(agentId), next)
    await pruneAutoDreamSuccessEvents(agentId, ack.throughSeq, 'legacy_memory_v1', {
      activeConsumers: ['legacy_memory_v1'], keepOrphans: true,
    }).catch((err) => {
      this.log('auto_dream_marker_prune_failed', { agentId, error: safeError(err) })
    })
    return next
  }

  private async maybeRun(trigger: AutoDreamTrigger, policy: DreamPolicy, live = () => true): Promise<void> {
    const scan = await this.scanQueue(trigger, policy)
    if (!scan) return
    const { page, resume } = scan
    const batch = await prepareExcerpts(trigger,
      resume ? page.sources.filter(r => resume.reviewed.some(a => a.seq === r.seq)) : page.sources, page.locateTurns,
      resume || trigger.fromQueue ? 1 : policy.minNewSessions)
    const admitted = resume ? JSON.stringify(resume.reviewed) === JSON.stringify(batch.reviewed)
      : trigger.fromQueue ? agedProject(trigger, policy, this.now(), batch.selected)
        // The authoritative shortlist satisfied the policy. Its full
        // threshold can exceed the number of excerpts allowed in one pass.
        : batch.scan.distinct >= Math.min(policy.minNewSessions, MAX_EXCERPTS)
    if (!batch.excerpts.length || !admitted) {
      await this.deferScan(trigger.agentId, scan, batch.scan)
      return
    }
    const memory = await snapshotMemory(trigger.agentId, trigger.projectId)
    const sessionsReviewed = batch.scan.distinct
    const freshPolicy = await this.policyClient.get({ fresh: true })
    if (!live() || !sameLearningPolicy(freshPolicy, policy)) return
    const attempt = { ...scan, trigger, memory, batch, sessionsReviewed, freshPolicy }
    if (trigger.fromQueue && !resume) await this.verifyLearning(attempt, true)
    if (!live() || (!resume && !(await this.claimRun(attempt)))) return
    const validated = await this.extract(attempt)
    if (!validated) return
    const receipt = await this.commitRun(validated)
    if (receipt) await this.notifyBestEffort(trigger.agentId, receipt)
    if (receipt?.status === 'success' && !trigger.projectId) {
      await this.maybeRunSemanticConsolidation(validated)
    }
  }

  private async scanQueue(trigger: AutoDreamTrigger, policy: DreamPolicy): Promise<DreamScan | undefined> {
    const { agentId, userId, projectId } = trigger
    if (projectId && !isProjectContextEnabled()) return
    const scope = learningScope(trigger, policy)
    const lockPath = paths.agentAutoDreamLock(agentId)
    const statePath = paths.agentAutoDreamState(agentId)
    const lock = await this.lockStage(lockPath, 'scan')
    let resume: AutoDreamState['prepared']
    let attemptId: string = randomUUID()
    try {
      const state = await this.settleReceipt(agentId, await readState(statePath))
      const now = this.now()
      if (state.status === 'running') {
        if (!state.attemptId || !state.prepared || state.prepared.scope !== scope) return
        if (state.model !== policy.modelId) return
        attemptId = state.attemptId
        resume = state.prepared
      }
      if (!resume && scanThrottled(state, now, trigger.sessionKey)) return
      const afterSeq = state.sessionsProcessedThroughSeq ?? 0
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error('AUTO_DREAM_INVALID_CURSOR')
      const probe = state.probes?.[scope]
      const page = await loadAutoDreamQueue({ agentId, afterSeq, userId, projectId, limit: 100, probe, learningEpoch: policy.learningEpoch })
      let sessionCount = page.scopedCount
      if (!trigger.fromQueue && !trigger.markerSeq && !page.sources.some((s) => s.id === trigger.sessionKey)) sessionCount++
      const hasBacklog = !!trigger.fromQueue || Boolean(state.backlogRemaining) || sessionCount > MAX_EXCERPTS
      if (!resume) {
        await writeState(statePath, {
          ...state,
          lastScanAt: new Date(now).toISOString(),
          lastScanTriggerSessionKey: trigger.sessionKey,
          counts: {
            sessionsSinceLastSuccess: page.pendingSessions,
            memoryFiles: state.counts?.memoryFiles ?? 0,
            sessionsReviewed: state.counts?.sessionsReviewed,
          },
        })
        if (trigger.fromQueue ? !canWake(state, policy, now) : sessionCount < policy.minNewSessions) return
        if (beforeNextAttempt(state, now, policy, hasBacklog)) return
      }
      return { scope, page, probe, afterSeq, hasBacklog, attemptId, resume }
    } finally {
      await lock.release().catch(() => {})
    }
  }

  private async deferScan(agentId: string, scan: DreamScan, diagnostics: DreamAttempt['batch']['scan']) {
    const { page, probe, scope, afterSeq, resume } = scan
    const statePath = paths.agentAutoDreamState(agentId)
    if (!resume && !diagnostics.unavailable && (probe || page.nextProbe)) {
      // Only rotate after checking the entire bounded page. Compare-and-set
      // the scan position under the existing interprocess lock; a concurrent
      // claim or receipt always wins. No acknowledgement or paid attempt.
      const lock = await this.lockStage(paths.agentAutoDreamLock(agentId), 'defer')
      try {
        const state = await readState(statePath)
        const current = state.probes?.[scope]
        if (state.status !== 'running' && !state.queueReceipt &&
            (state.sessionsProcessedThroughSeq ?? 0) === afterSeq &&
            current?.afterSeq === probe?.afterSeq && current?.throughSeq === probe?.throughSeq) {
          const probes = { ...state.probes }
          if (page.nextProbe) probes[scope] = page.nextProbe
          else delete probes[scope]
          await writeState(statePath, { ...state, probes })
        }
      } finally {
        await lock.release().catch(() => {})
      }
    }
    this.log('auto_dream_queue_deferred', { agentId, pending: page.pendingSessions, unknown: page.unknownSources, ...diagnostics })
  }

  private async claimRun(attempt: DreamAttempt): Promise<boolean> {
    const { trigger, scope, page, probe, afterSeq, attemptId, freshPolicy, memory, sessionsReviewed } = attempt
    const statePath = paths.agentAutoDreamState(trigger.agentId)
    const lock = await this.lockStage(paths.agentAutoDreamLock(trigger.agentId), 'claim')
    try {
      const state = await readState(statePath)
      const now = this.now()
      if (state.status === 'running' || state.queueReceipt ||
          state.probes?.[scope]?.afterSeq !== probe?.afterSeq ||
          state.probes?.[scope]?.throughSeq !== probe?.throughSeq ||
          (state.sessionsProcessedThroughSeq ?? 0) !== afterSeq ||
          (trigger.fromQueue && !canWake(state, freshPolicy, now)) ||
          beforeNextAttempt(state, now, freshPolicy, attempt.hasBacklog)) return false
      await writeState(statePath, {
        ...state, status: 'running', attemptId,
        ...(trigger.fromQueue ? { lastProjectWakeAt: now } : {}),
        lastAttemptAt: new Date(now).toISOString(), startedAt: new Date(now).toISOString(),
        finishedAt: undefined, model: freshPolicy.modelId,
        counts: { sessionsSinceLastSuccess: page.pendingSessions, memoryFiles: memory.versions.size, sessionsReviewed },
        summary: undefined, error: undefined,
      })
      return true
    } finally {
      await lock.release().catch(() => {})
    }
  }

  private async verifyLearning(attempt: DreamAttempt, verifyMarker: boolean) {
    const { trigger, batch, freshPolicy } = attempt
    const latest = await this.policyClient.get({ fresh: true })
    if (!sameLearningPolicy(latest, freshPolicy) || (trigger.projectId && !isProjectContextEnabled()))
      throw new Error('AUTO_DREAM_POLICY_CHANGED')
    const peerIds = batch.selected.map((row) => row.peerId).filter((id): id is string => Boolean(id))
    const freshMasterScopes = peerIds.length
      ? await fetchMasterAutoDreamScopes(peerIds, trigger.userId)
      : undefined
    for (const row of batch.selected) {
      if (!(await sourceAllowed(row, trigger, freshMasterScopes))) throw new Error('AUTO_DREAM_SCOPE_CHANGED')
      if (verifyMarker || row.seq !== trigger.markerSeq) {
        const turn = row.readTurn()
        if (!turn || sha256Hex(turn.user) !== row.userHash) throw new Error('AUTO_DREAM_SOURCE_CHANGED')
      }
    }
  }

  private async extract(attempt: DreamAttempt): Promise<ValidatedAttempt | undefined> {
    const { trigger, batch, memory, freshPolicy, attemptId, resume, sessionsReviewed } = attempt
    const { agentId, userId, projectId } = trigger
    const { excerpts } = batch
    try {
      const output = resume?.output ?? await this.runModel({
        attemptId, agentId, userId, model: freshPolicy.modelId,
        memoryJob: 'extract', enhanced: freshPolicy.enhanced, prompt: buildPrompt(memory, excerpts),
      })
      const proposal = validateProposal(output, memory)
      const decide = !resume && !projectId && freshPolicy.enhanced && isSemanticConsolidationEnabled() &&
        /^[0-9a-f]{32}$/.test(freshPolicy.authorizationEpoch ?? '') &&
        proposal.upserts.some(row => row.type === 'user' || row.type === 'feedback') ? this.decideLearning : undefined
      await this.verifyLearning(attempt, !!decide || !!resume?.decisionUsed)
      const anchors = bindLearningEvidence(proposal, batch, trigger.userText, resume?.anchors)
      const decisionUsed = decide
        ? await reviewLearningDecisions(proposal, anchors, batch, decide)
        : !!resume?.decisionUsed
      if (decide && decisionUsed) await this.verifyLearning(attempt, true)
      return { ...attempt, proposal, anchors, decisionUsed }
    } catch (err) {
      const report = await this.finishFailed(agentId, attemptId, sessionsReviewed, safeError(err))
      if (report) await this.notifyBestEffort(agentId, report)
      return
    }
  }

  private async applyNotes(input: ValidatedAttempt): Promise<ProposalUpsert[]> {
    const { trigger, proposal, memory, batch, attemptId } = input
    const { userId, agentId } = trigger
    const { userSlices, selected } = batch
    const sourceKey = selected[0]?.id ?? trigger.sessionKey
    const memdir = new MemoryDir(trigger.agentId)
    const today = memoryCalendarDate(new Date(this.now()))
    let appliedCreates: ProposalUpsert[]
    const planned = await this.planAddOnlyCreates(
      trigger.agentId,
      sourceKey,
      proposal,
      memory,
      today,
      trigger.projectId,
    )
    if (trigger.projectId) {
      if (!isProjectContextEnabled()) throw new Error('AUTO_DREAM_PROJECT_UNAVAILABLE')
      appliedCreates = await this.applyProjectCandidates(trigger, planned, today, attemptId, batch)
    } else {
      const result = await memdir.applyAutoAdds({
        creates: planned.map((row) => ({ file: row.file, content: row.content })),
        today,
      })
      if (!result.ok)
        throw new Error(`AUTO_DREAM_MEMORY_ADD_ONLY_FAILED:${result.reason}:${result.error}`)
      appliedCreates = planned.filter((row) => result.created.includes(row.file))
      const origins = appliedCreates.map(row => ({
        row, source: memoryControls().matchMemorySource(row.evidence, userSlices, selected),
      }))
      const peers = origins.flatMap(({ source }) => source?.peerId ? [source.peerId] : [])
      const committed = peers.length ? await fetchMasterAutoDreamScopesChecked(peers, userId) : undefined
      for (const { row, source } of origins) {
        await memoryControls().rememberMemoryOrigin(userId, agentId, row.file, row.content, source, committed)
          .catch(() => this.log('auto_dream_origin_unavailable', { agentId }))
      }
    }
    await Promise.all(appliedCreates.map((row) => recordMemoryUsageEvent({
      agentId: trigger.agentId,
      sessionKey: memoryControls().matchMemorySource(row.evidence, userSlices, selected)?.id,
      operation: 'auto_add',
      memoryType: 'core',
      outcome: 'success',
      topMatchKey: row.file,
      metadata: { source: 'auto_dream' },
    }).catch(() => {})))
    return appliedCreates
  }

  private async commitRun(input: ValidatedAttempt): Promise<AutoDreamLastReport | undefined> {
    const { trigger, proposal, memory, scope, page, attemptId, sessionsReviewed, freshPolicy, afterSeq, resume } = input
    const { agentId, userId, projectId } = trigger
    const { reviewed } = input.batch
    const statePath = paths.agentAutoDreamState(agentId)
    // Apply/terminal phase. Reacquire, reload and verify ownership before the
    // first mutation; keep the kernel lock through every bounded CAS and the
    // success state write. A superseded attempt is a strict no-op.
    const lock = await this.lockStage(paths.agentAutoDreamLock(agentId), 'commit')
    try {
      const state = await readState(statePath)
      if (state.attemptId !== attemptId || state.status !== 'running' ||
          (state.sessionsProcessedThroughSeq ?? 0) !== afterSeq) return
      if (!resume && reviewed.length) {
        // Persist the small validated proposal before mutation, so interrupted
        // submissions can finish without buying a second model call.
        const prepared = { scope, output: compactProposal(proposal), reviewed, anchors: input.anchors,
          decisionUsed: input.decisionUsed }
        await writeState(statePath, { ...state, prepared })
      }
      let appliedCreates: ProposalUpsert[]
      try {
        appliedCreates = await this.applyNotes(input)
      } catch (err) {
        if (reviewed.length && (isKernelFileLockBusyError(err) || err instanceof MemoryBarrierTimeoutError ||
            (err instanceof Error && err.message === 'memory file lock acquire timeout'))) {
          this.log('auto_dream_commit_deferred', { agentId, attemptId, stage: 'storage' })
          return
        }
        const finishedAt = new Date(this.now()).toISOString()
        const report = failedReport(finishedAt, sessionsReviewed, REPORT_FAILED_NO_CHANGE)
        await writeState(statePath, {
          ...state,
          status: 'failed',
          finishedAt,
          summary: report.summary,
          prepared: undefined,
          error: safeError(err),
          lastReport: report,
        })
        return report
      }
      const finishedAt = new Date(this.now()).toISOString()
      const report = successReport(finishedAt, sessionsReviewed, appliedCreates)
      const probes = { ...state.probes }
      // Return to the oldest gap on the next eligible scan of this scope.
      if (!page.nextProbe) delete probes[scope]
      const successState: AutoDreamState = {
        ...state,
        status: 'success',
        probes,
        lastSuccessAt: finishedAt,
        prepared: undefined,
        queueReceipt: { userId, projectId, reviewed },
        finishedAt,
        counts: { sessionsSinceLastSuccess: page.pendingSessions, memoryFiles: memory.versions.size },
        summary: proposal.summary,
        error: undefined,
        lastReport: report,
      }
      try {
        await writeState(statePath, successState)
      } catch (err) {
        // The memory batch is already committed. Never turn a transient
        // bookkeeping failure into a false “no memory changed” result.
        this.log('auto_dream_success_state_retry', {
          agentId: trigger.agentId,
          attemptId,
          error: safeError(err),
        })
        await writeState(statePath, successState)
      }
      await this.settleReceipt(agentId, successState)
      this.log('auto_dream_completed', {
        agentId: trigger.agentId,
        attemptId,
        model: freshPolicy.modelId,
        created: appliedCreates.length,
        refusedDeletes: proposal.deletes.length,
        proposedUpserts: proposal.upserts.length,
      })
      return report
    } finally {
      await lock.release().catch(() => {})
    }
  }

  private async finishFailed(
    agentId: string,
    attemptId: string,
    sessionsReviewed: number,
    error: string,
  ): Promise<AutoDreamLastReport | null> {
    let lock: KernelFileLock
    try {
      lock = await acquireKernelFileLock(paths.agentAutoDreamLock(agentId))
    } catch {
      return null
    }
    try {
      const statePath = paths.agentAutoDreamState(agentId)
      const state = await readState(statePath)
      if (state.attemptId !== attemptId || state.status !== 'running') return null
      const finishedAt = new Date(this.now()).toISOString()
      const report = failedReport(finishedAt, sessionsReviewed, REPORT_FAILED_NO_CHANGE)
      await writeState(statePath, {
        ...state,
        status: 'failed',
        finishedAt,
        summary: report.summary,
        error,
        prepared: undefined,
        lastReport: report,
      })
      return report
    } finally {
      await lock.release().catch(() => {})
    }
  }

  private async applyProjectCandidates(
    trigger: AutoDreamTrigger,
    planned: ProposalUpsert[],
    today: string,
    attemptId: string,
    batch: DreamAttempt['batch'],
  ): Promise<ProposalUpsert[]> {
    const projectId = trigger.projectId
    if (!projectId) return []
    const ledger = await projectBoard().openProjectMemory()
    const applied: ProposalUpsert[] = []
    for (const row of planned) {
      const created = await ledger.createCandidate({
        projectId,
        slug: row.file,
        content: row.content,
        actor: `agent:${trigger.agentId}`,
        auto: true,
        today,
        sourceAgent: trigger.agentId,
        sourceSession: memoryControls().matchMemorySource(row.evidence, batch.userSlices, batch.selected)?.id ?? null,
        idempotencyKey: `autodream:${attemptId}:${row.file}`,
      })
      if (!created.ok) throw new Error('AUTO_DREAM_PROJECT_CANDIDATE_FAILED')
      if (!created.alreadyOfficial) applied.push(row)
    }
    return applied
  }

  private async planAddOnlyCreates(
    agentId: string,
    sessionKey: string,
    proposal: Proposal,
    memory: MemorySnapshot,
    today: string,
    projectId?: string,
  ): Promise<ProposalUpsert[]> {
    for (const file of proposal.deletes) {
      this.log('auto_memory_add_only_refuse_delete', { agentId, file })
      await recordMemoryUsageEvent({
        agentId,
        sessionKey,
        operation: 'auto_refuse',
        memoryType: 'core',
        outcome: 'skipped',
        topMatchKey: file,
        metadata: { reason: 'delete_forbidden' },
      }).catch(() => {})
    }
    const creates: ProposalUpsert[] = []
    for (const row of proposal.upserts) {
      if (isForbiddenAutoMemoryTarget(row.file, agentId)) {
        this.log('auto_memory_add_only_refuse_user_md', { agentId, file: row.file })
        await recordMemoryUsageEvent({
          agentId,
          sessionKey,
          operation: 'auto_refuse',
          memoryType: 'core',
          outcome: 'skipped',
          topMatchKey: row.file,
          metadata: { reason: 'forbidden_target' },
        }).catch(() => {})
        continue
      }
      if (
        !projectId &&
        (memory.versions.has(row.file) || memory.index.some((e) => e.file === row.file))
      ) {
        this.log('auto_memory_add_only_refuse_exists', { agentId, file: row.file })
        await recordMemoryUsageEvent({
          agentId,
          sessionKey,
          operation: 'auto_refuse',
          memoryType: 'core',
          outcome: 'skipped',
          topMatchKey: row.file,
          metadata: { reason: 'exists' },
        }).catch(() => {})
        continue
      }
      const topic = `${row.name} ${row.description}`.trim()
      if (projectId && isProjectContextEnabled()) {
        const projectHit = await this.hasStrongProjectHit(projectId, topic, today)
        if (projectHit.hit) {
          this.log('auto_memory_write_skipped_strong_hit', {
            agentId,
            file: row.file,
            query: topic,
            path: projectHit.path,
            reason: 'project_strong_hit',
          })
          continue
        }
      }
      const strong = projectId && isProjectContextEnabled()
        ? { hit: false as const }
        : await this.hasStrongCoreHit({ agentId, query: topic, today })
      if (strong.hit) {
        this.log('auto_memory_write_skipped_strong_hit', {
          agentId,
          file: row.file,
          query: topic,
          path: strong.path,
          reason: 'strong_hit',
        })
        await recordMemoryUsageEvent({
          agentId,
          sessionKey,
          operation: 'auto_skip',
          memoryType: 'core',
          outcome: 'skipped',
          query: topic,
          topMatchKey: strong.path ?? row.file,
          metadata: { reason: 'strong_hit' },
        }).catch(() => {})
        continue
      }
      const isProjectBound = Boolean(projectId && isProjectContextEnabled())
      creates.push({
        ...row,
        // OCV5-840: For project-bound writes, leave frontmatter unstamped here so
        // ProjectMemoryDir.prepareCandidateBody applies the 14-day project TTL
        // instead of inheriting Core's 30-day TTL.
        content: isProjectBound ? row.content : stampAutoMemoryFrontmatter(row.content, today),
      })
    }
    return creates
  }

  private async hasStrongProjectHit(
    projectId: string,
    query: string,
    today: string,
  ): Promise<{ hit: boolean; path?: string }> {
    try {
      const ledger = await projectBoard().openProjectMemory()
      const dir = new ProjectMemoryDir(projectId)
      for (const row of ledger.listOfficial(projectId)) {
        const read = await dir.readOfficial(row.slug, row.contentSha256)
        if (!read) continue
        if (isStrongLexicalDocument(query, read.content)) {
          return { hit: true, path: dir.officialFile(row.slug) }
        }
      }
      void today
      return { hit: false }
    } catch {
      return { hit: false }
    }
  }

  private async maybeRunJanitor(agentId: string): Promise<void> {
    const now = this.now()
    if (this.janitorInFlightByAgent.has(agentId)) return
    const nextAllowedAt = this.nextJanitorAtByAgent.get(agentId)
    if (nextAllowedAt !== undefined && now < nextAllowedAt) return

    // B2: Only the primary 'main' agent may run shared user-skill cold archival.
    const allowSharedSkills = agentId === 'main'
    const agentDir = paths.agentDir(agentId)
    if (
      !this.hasCustomRunJanitor &&
      !existsSync(agentDir) &&
      (!allowSharedSkills || !existsSync(paths.sharedSkillsDir))
    ) {
      return
    }

    this.janitorInFlightByAgent.add(agentId)
    try {
      const record = await this.runJanitor({
        agentId,
        agentDir,
        skillsDir: paths.sharedSkillsDir,
        mode: 'auto',
        archiveExpiredMemories: true,
        compactMemoryIndex: true,
        archiveColdSkills: allowSharedSkills,
        coldSkillDays: 60,
        maxColdSkillsPerRun: 10,
        pruneSkillHistory: allowSharedSkills,
        decayArchival: true,
        today: memoryCalendarDate(new Date(now)),
        nowMs: now,
      })
      const didWork =
        record.expiredMemoriesArchived > 0 ||
        record.coldSkillsArchived > 0 ||
        record.skillHistoriesPruned > 0 ||
        record.archivalCleaned > 0 ||
        Boolean(record.memoryIndexCompacted)
      const hasLockBusyError =
        Array.isArray(record.errors) &&
        record.errors.some((e) => /lock|busy|timeout|ebusy|eagain/i.test(e))
      if (!didWork && hasLockBusyError) {
        this.nextJanitorAtByAgent.set(agentId, now + JANITOR_RETRY_BACKOFF_MS)
      } else {
        this.nextJanitorAtByAgent.set(agentId, now + JANITOR_THROTTLE_MS)
      }
      if (didWork) {
        this.log('auto_dream_janitor_completed', {
          agentId,
          expiredMemoriesArchived: record.expiredMemoriesArchived,
          coldSkillsArchived: record.coldSkillsArchived,
          skillHistoriesPruned: record.skillHistoriesPruned,
          archivalDecayed: record.archivalDecayed,
          archivalCleaned: record.archivalCleaned,
          memoryIndexCompacted: record.memoryIndexCompacted ?? false,
          memoryIndexBytesSaved: record.memoryIndexBytesSaved ?? 0,
          memoryIndexBrokenLinksRemoved: record.memoryIndexBrokenLinksRemoved ?? 0,
          bytesFreed: record.bytesFreed,
        })
      }
    } catch (err) {
      // Short retry backoff on incomplete/lock-busy failure instead of blocking for 6h.
      this.nextJanitorAtByAgent.set(agentId, now + JANITOR_RETRY_BACKOFF_MS)
      this.log('auto_dream_janitor_failed', {
        agentId,
        error: safeError(err),
      })
    } finally {
      this.janitorInFlightByAgent.delete(agentId)
    }
  }

  private async maybeRunRuntimeGc(agentId: string): Promise<void> {
    if (agentId !== 'main') return
    const now = this.now()
    if (this.runtimeGcInFlight) return
    if (this.nextRuntimeGcAt !== undefined && now < this.nextRuntimeGcAt) return
    this.runtimeGcInFlight = true
    try {
      const report = await this.runRuntimeGc(now)
      const errors = Array.isArray(report?.errors) ? report.errors : []
      if (errors.length > 0) {
        this.nextRuntimeGcAt = now + JANITOR_RETRY_BACKOFF_MS
        this.log('auto_dream_runtime_gc_partial_errors', {
          agentId,
          level: 'warn',
          errorCount: errors.length,
          errors: errors.slice(0, 5),
        })
      } else {
        this.nextRuntimeGcAt = now + JANITOR_THROTTLE_MS
      }
    } catch (err) {
      this.nextRuntimeGcAt = now + JANITOR_RETRY_BACKOFF_MS
      this.log('auto_dream_runtime_gc_failed', {
        agentId,
        level: 'warn',
        error: safeError(err),
      })
    } finally {
      this.runtimeGcInFlight = false
    }
  }

  private async maybeRunSemanticConsolidation({ trigger, batch, memory, freshPolicy, decisionUsed }: ValidatedAttempt): Promise<void> {
    const { modelId, enhanced, authorizationEpoch, learningEpoch } = freshPolicy
    const isStillAuthorized = async () => {
      const fresh = await this.policyClient.get({ fresh: true })
      return Boolean(fresh?.enabled && fresh.mode === 'legacy_memory_v1' &&
        fresh.modelId === modelId && fresh.enhanced === enhanced &&
        fresh.authorizationEpoch === authorizationEpoch && fresh.learningEpoch === learningEpoch)
    }
    try {
      if (!(await isStillAuthorized())) return
      await this.runSemanticConsolidator({
        maxCallsPerRun: MAX_L2_CALLS_PER_RUN - (decisionUsed ? 1 : 0),
        agentId: trigger.agentId,
        userId: trigger.userId,
        agentDir: paths.agentDir(trigger.agentId),
        skillsDir: paths.sharedSkillsDir,
        model: modelId,
        enhanced, authorizationEpoch,
        runModel: (input) => this.runSemanticModel({ ...input, enhanced, authorizationEpoch }),
        allowSharedSkillMaintenance: trigger.agentId === 'main',
        isStillAuthorized,
        reviewCorrections: (files, batchId) => reviewCorrections({
          trigger, batch, memory, enhanced, authorizationEpoch, isStillAuthorized,
        }, files, batchId),
        nowMs: this.now(),
        log: this.log,
      })
    } catch (err) {
      this.log('auto_dream_semantic_consolidation_failed', {
        agentId: trigger.agentId,
        error: safeError(err),
      })
    }
  }

  private async notifyBestEffort(agentId: string, report: AutoDreamLastReport): Promise<void> {
    try {
      await this.notifyResult(report)
    } catch (err) {
      this.log('auto_dream_receipt_failed', { agentId, error: safeError(err) })
    }
  }
}

function boundedSessionsReviewed(value: unknown): number {
  return Number.isSafeInteger(value) ? Math.max(0, Math.min(MAX_EXCERPTS, Number(value))) : 0
}

function cleanReportText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  let printable = ''
  for (const char of value) {
    const code = char.charCodeAt(0)
    printable += code <= 31 || (code >= 127 && code <= 159) ? ' ' : char
  }
  return printable.replace(/\s+/g, ' ').trim().slice(0, max)
}

function normalizeIso(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const n = Date.parse(value)
  return Number.isFinite(n) ? new Date(n).toISOString() : undefined
}

function reportChange(row: ProposalUpsert, action: 'created' | 'updated'): AutoDreamMemoryChange {
  return {
    file: row.file,
    action,
    type: row.type,
  }
}

function successReport(
  finishedAt: string,
  sessionsReviewed: number,
  createdRows: ProposalUpsert[],
): AutoDreamLastReport {
  const created = createdRows.map((row) => reportChange(row, 'created'))
  return {
    status: 'success',
    finishedAt,
    sessionsReviewed: boundedSessionsReviewed(sessionsReviewed),
    summary: created.length === 0 ? REPORT_SUCCESS_NOOP : REPORT_SUCCESS_CHANGED,
    created,
    updated: [],
    deleted: [],
  }
}

function failedReport(
  finishedAt: string,
  sessionsReviewed: number,
  summary: string,
): AutoDreamLastReport {
  return {
    status: 'failed',
    finishedAt,
    sessionsReviewed: boundedSessionsReviewed(sessionsReviewed),
    summary: cleanReportText(summary, MAX_REPORT_SUMMARY_CHARS),
    created: [],
    updated: [],
    deleted: [],
  }
}

function sanitizeReportChange(
  raw: unknown,
  action: AutoDreamMemoryChange['action'],
): AutoDreamMemoryChange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  if (row.action !== action || typeof row.file !== 'string' || !MEMORY_FILE_RE.test(row.file))
    return null
  const type =
    typeof row.type === 'string' && MEMORY_TYPES.has(row.type as MemoryType)
      ? (row.type as MemoryType)
      : undefined
  return {
    file: row.file,
    action,
    ...(type ? { type } : {}),
  }
}

function sanitizeLastReport(raw: unknown): AutoDreamLastReport | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const row = raw as Record<string, unknown>
  if (row.status !== 'success' && row.status !== 'failed') return undefined
  const finishedAt = normalizeIso(row.finishedAt)
  if (!finishedAt) return undefined
  let remaining = MAX_REPORT_CHANGES
  const take = (
    value: unknown,
    action: AutoDreamMemoryChange['action'],
  ): AutoDreamMemoryChange[] => {
    if (!Array.isArray(value) || remaining <= 0) return []
    const out: AutoDreamMemoryChange[] = []
    for (const item of value) {
      if (remaining <= 0) break
      const change = sanitizeReportChange(item, action)
      if (!change) continue
      out.push(change)
      remaining--
    }
    return out
  }
  const created = take(row.created, 'created')
  const updated = take(row.updated, 'updated')
  const deleted = take(row.deleted, 'deleted')
  const fallbackSummary =
    row.status === 'success'
      ? created.length + updated.length + deleted.length === 0
        ? REPORT_SUCCESS_NOOP
        : REPORT_SUCCESS_CHANGED
      : REPORT_FAILED_UNKNOWN
  const rawSummary = cleanReportText(row.summary, MAX_REPORT_SUMMARY_CHARS)
  return {
    status: row.status,
    finishedAt,
    sessionsReviewed: boundedSessionsReviewed(row.sessionsReviewed),
    summary: SAFE_REPORT_SUMMARIES.has(rawSummary) ? rawSummary : fallbackSummary,
    created,
    updated,
    deleted,
  }
}

/** Strict whitelist projection used by the browser-facing container route. */
export function projectAutoDreamPublicStatus(raw: unknown): AutoDreamPublicStatus {
  const row =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const status = ['idle', 'running', 'success', 'failed'].includes(String(row.status))
    ? (row.status as AutoDreamStatus)
    : 'idle'
  const counts =
    row.counts && typeof row.counts === 'object' && !Array.isArray(row.counts)
      ? (row.counts as Record<string, unknown>)
      : {}
  const pendingSessions = Number.isSafeInteger(counts.sessionsSinceLastSuccess)
    ? Math.max(0, Math.min(101, Number(counts.sessionsSinceLastSuccess)))
    : 0
  const startedAt = status === 'running' ? normalizeIso(row.startedAt) : undefined
  const lastReport = sanitizeLastReport(row.lastReport)
  return {
    status,
    ...(startedAt ? { startedAt } : {}),
    pendingSessions,
    ...(lastReport ? { lastReport } : {}),
  }
}

function escapeReceiptText(value: string): string {
  return cleanReportText(value, 320).replace(/([\\`*_\[\]<>#|])/g, '\\$1')
}

/** User-facing secondary receipt; the persisted report endpoint remains authoritative. */
export function formatAutoDreamReceipt(report: AutoDreamLastReport): {
  title: string
  bodyMd: string
} {
  const safe =
    sanitizeLastReport(report) ??
    failedReport(new Date(0).toISOString(), 0, REPORT_FAILED_NO_CHANGE)
  const lines = ['运行结果已保存到「管理中心 → 记忆」。']
  if (safe.status === 'failed') {
    lines.push(
      '',
      `本次参考了 ${safe.sessionsReviewed} 个近期会话，但整理未完成，没有改动任何记忆，也不会立即自动重试。`,
    )
  } else {
    const total = safe.created.length + safe.updated.length + safe.deleted.length
    lines.push('', `本次参考了 ${safe.sessionsReviewed} 个近期会话。`)
    if (total === 0) {
      lines.push('没有发现值得长期保存的新信息，本次没有改动记忆。')
    } else {
      // The automatic path only ever adds; updated/deleted stay in the
      // report shape for old persisted receipts and are named only when set.
      const parts = [`新增 ${safe.created.length} 条`]
      if (safe.updated.length > 0) parts.push(`更新 ${safe.updated.length} 条`)
      if (safe.deleted.length > 0) parts.push(`清理 ${safe.deleted.length} 条`)
      lines.push(
        `${parts.join('、')}记忆。自动新增的记忆保留 ${AUTO_MEMORY_TTL_DAYS} 天，已有记忆不会被自动修改或删除。`,
      )
      const labels: Record<AutoDreamMemoryChange['action'], string> = {
        created: '新增',
        updated: '更新',
        deleted: '清理',
      }
      const changes = [...safe.created, ...safe.updated, ...safe.deleted].slice(0, 8)
      if (changes.length > 0) {
        lines.push('', '**记忆变化**')
        for (const change of changes) {
          const name = escapeReceiptText(change.file.replace(/\.md$/i, ''))
          lines.push(`- ${labels[change.action]}「${name}」`)
        }
        if (total > changes.length)
          lines.push(`- 另有 ${total - changes.length} 条变化，请到记忆中心查看。`)
      }
    }
  }
  if (safe.summary) lines.push('', `整理摘要：${escapeReceiptText(safe.summary)}`)
  lines.push('', '本次实际用量可在「设置 → 用量」查看。')
  return { title: 'Auto‑Dream 梦境报告', bodyMd: lines.join('\n') }
}

async function snapshotMemory(agentId: string, projectId?: string): Promise<MemorySnapshot> {
  const memdir = new MemoryDir(agentId)
  const all = projectId ? [] : await memdir.list()
  autoDreamLimits.enforce(LIM.memoryMaxFiles, all.length)
  autoDreamLimits.enforce(LIM.indexMaxEntries, all.length)
  const files = all.slice(0, MAX_MEMORY_FILES)
  const rendered: MemorySnapshot['rendered'] = []
  const versions = new Map<string, string>()
  const metadata: MemorySnapshot['metadata'] = new Map()
  const index: MemoryIndexEntry[] = []
  const indexedFiles = new Set<string>()
  let indexUsed = 0
  for (const meta of all.slice(0, MAX_INDEX_ENTRIES)) {
    if (meta.name.length > MAX_INDEX_FIELD_CHARS) autoDreamLimits.enforce(LIM.indexMaxFieldChars, meta.name.length)
    if (meta.description.length > MAX_INDEX_FIELD_CHARS)
      autoDreamLimits.enforce(LIM.indexMaxFieldChars, meta.description.length)
    const entry: MemoryIndexEntry = {
      file: meta.file,
      type: cleanReportText(meta.type, 16),
      name: cleanReportText(meta.name, MAX_INDEX_FIELD_CHARS),
      description: cleanReportText(meta.description, MAX_INDEX_FIELD_CHARS),
      ...(meta.source === 'auto' ? { auto: true as const } : {}),
    }
    if (!scanMemoryContent(`${entry.name}\n${entry.description}`).ok) continue
    const cost = JSON.stringify(entry).length
    if (autoDreamLimits.enforce(LIM.indexMaxChars, indexUsed + cost).exceeded) break
    index.push(entry)
    indexedFiles.add(meta.file)
    indexUsed += cost
  }
  let used = 0
  for (const meta of files) {
    const row = await memdir.read(meta.file)
    if (!row) continue
    if (!scanMemoryContent(row.content).ok) continue
    if (used >= MAX_MEMORY_CHARS) {
      autoDreamLimits.enforce(LIM.memoryMaxChars, used + row.content.length)
      continue
    }
    const remaining = MAX_MEMORY_CHARS - used
    if (autoDreamLimits.enforce(LIM.memoryMaxFileChars, row.content.length).exceeded) continue
    if (row.content.length > remaining) {
      autoDreamLimits.enforce(LIM.memoryMaxChars, used + row.content.length)
      continue
    }
    versions.set(meta.file, row.version)
    metadata.set(meta.file, {
      type: MEMORY_TYPES.has(meta.type as MemoryType) ? (meta.type as MemoryType) : 'project',
    })
    rendered.push({ file: meta.file, content: row.content })
    used += row.content.length
  }
  if (projectId && isProjectContextEnabled())
    await addProjectSnapshot(projectId, { rendered, versions, metadata, index }, indexedFiles, indexUsed, used)
  return { rendered, versions, metadata, index }
}

// Project-bound batches only see official hash-checked project memory.
async function addProjectSnapshot(
  projectId: string, snapshot: MemorySnapshot, indexedFiles: Set<string>, indexUsed: number, used: number,
) {
  const { rendered, index } = snapshot
  try {
    const ledger = await projectBoard().openProjectMemory()
    const dir = new ProjectMemoryDir(projectId)
    const official = ledger.listOfficial(projectId)
    for (const row of official) {
      if (row.deprecated) continue
      const read = await dir.readOfficial(row.slug, row.contentSha256)
      if (!read || !scanMemoryContent(read.content).ok) continue
      if (index.length < MAX_INDEX_ENTRIES && !indexedFiles.has(read.file)) {
        const entry: MemoryIndexEntry = {
          file: read.file,
          type: 'project',
          name: cleanReportText(read.name, MAX_INDEX_FIELD_CHARS),
          description: cleanReportText(read.description, MAX_INDEX_FIELD_CHARS),
          ...(read.source === 'auto' ? { auto: true as const } : {}),
        }
        if (scanMemoryContent(`${entry.name}\n${entry.description}`).ok) {
          const cost = JSON.stringify(entry).length
          if (indexUsed + cost <= MAX_INDEX_CHARS) {
            index.push(entry)
            indexedFiles.add(read.file)
            indexUsed += cost
          }
        }
      }
      if (used < MAX_MEMORY_CHARS && !rendered.some((r) => r.file === read.file)) {
        const remaining = MAX_MEMORY_CHARS - used
        if (read.content.length <= MAX_MEMORY_FILE_CHARS && read.content.length <= remaining) {
          rendered.push({ file: read.file, content: read.content })
          used += read.content.length
        }
      }
    }
  } catch {
    // Fail-open: unavailable taskboard DB must never abort Core snapshot.
  }
}

function parseTime(value: string | undefined): number | null {
  if (!value) return null
  const n = Date.parse(value)
  return Number.isFinite(n) ? n : null
}

function safeError(err: unknown): string {
  const value = err instanceof Error ? err.message : String(err)
  return value.replace(/[\r\n]+/g, ' ').slice(0, 500)
}
