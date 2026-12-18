/**
 * Gateway delegate runtime thin facade: delegate task/wait, core runner, capacity
 * slots and queue wait, reaper/reconcile, inflight surface.
 */
import { nativeRuns } from './nativeRuns.js'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolveCanonicalModelFamily, type OutboundMessage } from '@openclaude/protocol'
import {
  DEFAULT_CGROUP_V1_STAT_PATH,
  DEFAULT_CGROUP_V2_STAT_PATH,
  readCgroupMemoryUsageSync,
  type CgroupMemoryPaths,
} from './cgroupMemoryGuard.js'
import { notifyAssistantDelegateTerminal } from './assistant/runtime.js'
import { mintDelegateTrace, registerDelegateTraceWait, cancelDelegateTraceWait } from './delegateTrace.js'
import { runtimeConfigClient } from './runtimeConfigClient.js'
import { TaskboardCancelledError, taskboardRunControls } from './taskboard/runControl.js'
import { readTaskboardDelegateBody, TaskboardBodyTimeoutError } from './taskboard/delegateBody.js'
import { DELEGATE_CONTEXT_HEADER, verifyDelegateContextToken } from './delegateContext.js'
import { handoffDelegateWait } from './delegateWaitHandoff.js'
import type { AgentSession } from './sessionTypes.js'
import { parseVerificationVerdict } from './session/sessionUtils.js'
import { backfillCronOccurrenceDelegateJobs } from './cron.js'
import { isSendToAgentCallbackComplete } from './sendToAgentCallback.js'
import {
  makeDelegateProgressBlock, makeDelegateUsageProgressBlock, makeDelegateBlockPassthrough,
  coalesceDelegateTranscript, DELEGATE_TRANSCRIPT_WARN_BYTES, estimateTranscriptBytes,
  resolveDelegateProgressRouting, toNestedDelegateProgressLine, formatDelegateParentWorkingDetail,
  type DelegateProgressBlock, type DelegateProgressRouting,
} from './delegateProgress.js'
import { getDelegateTimeoutReason, resolveDelegateTimeoutConfig } from './delegateTimeout.js'
import {
  DelegateJobStore, DELEGATE_LEASE_HEARTBEAT_MAX_BEATS,
  DELEGATE_LEASE_HEARTBEAT_MS, resolveDelegateJobTtlMs, resolveDelegateWaitMs, type DelegateJobHttpResult,
} from './delegateJobs.js'
import { DelegateResumeRegistry, DELEGATE_RESUME_OCCUPIED_MESSAGE } from './delegateResume.js'
import {
  isDelegateCutoverEffective, isDelegateDurableEffective, isDelegateInflightSurfaceEffective,
  isDelegateNotifierEffective, isDelegateSmEnabled,
} from './delegateSmFlag.js'
import { DelegateInflightSurfaceStore } from './delegateInflightSurface.js'
import { parseParentEngine } from './jobTerminal.js'
import { openDelegateDurableDb } from './delegateDurable.js'
import { reconcileDelegateJobsOnBoot, restoreResumeOccupancyFromJobs } from './delegateReconciler.js'
import {
  DELEGATE_GOAL_REQUIRED_ERROR, isPlatformAgentId, parseDelegateAllowSelf,
  parseDelegateModel, rejectSelfDelegate,
} from './delegateModel.js'
import { acquireDelegateGrokRoute, delegateGrokMintModelId, shouldMintDelegateGrokRoute } from './delegateGrokRoute.js'
import { acquireDelegateAntigravityRoute } from './delegateAntigravityRoute.js'
import { acquireDelegateRemoteLane } from './delegateRemoteLane.js'
import { parseAdvisorAdmitRoute } from './advisorCodexRoute.js'
import {
  defaultDelegateEngineBilling, mapDelegateEngineBillingError,
  resolveDelegateEngineBillingEngine, shouldAdmitDelegateEngineBilling,
} from './delegateEngineBilling.js'
import { resolveDelegateToolsets } from './toolsetIntent.js'
import { isEngineLocalTurnExempt } from './modelAuthority.js'
import { resolveLocalExecutionIfEnforced, localExecutionOverride } from './localExecution.js'
import {
  DELEGATE_DEFAULT_PREFERRED_MODELS, DELEGATE_GROK_FALLBACK_MODEL, DELEGATE_QUEUE_MAX_WAITERS,
  MAX_HIDDEN_DELEGATIONS_PER_TURN, MEMBER_DELEGATIONS_PER_TURN_DEFAULT,
  PerTurnDelegationGuard, resolveDelegateParentClientSessionId, type RunDelegateInput,
} from './delegatePolicy.js'
import { parseDelegateQueueWaitMs } from './delegateCapacityRuntime.js'
import {
  extractDelegateSessionBaseline, mapDelegateResultToHttp,
  type DelegateRuntimeDeps, type DelegateRuntimeHost, type DelegateTaskResult,
  type ResolveDelegateParentArgs, type ResolveDelegateParentResult, type ResolveDelegateProgressTargetArgs,
} from './delegate/runtimeTypes.js'
import { handleDelegateTaskOp, handleDelegateWaitOp, runTaskboardDelegateOp } from './delegate/httpHandlers.js'
import {
  acquirePerTurnDelegateQuota, buildCapacityRejectOutcome, buildDelegateProgressContext,
  captureLaunchOwnerInfo, lookupDelegateTargetAndCaller, resolveDelegateModelExecution, resolveTeamReviewSetup,
} from './delegate/preflightAndContext.js'
import { acquireDelegateRoutesAndBilling } from './delegate/remoteLaneAcquire.js'
import {
  attachSpawnedDelegateSession, attachTaskboardRunControl, buildDelegateExecutionModelOverride,
  createDelegateTurnBuffers, handleDelegateSessionSpawnError, markDelegateAncestorActivityOp,
  recordTaskboardDelegateResult, resolveDelegateParentOp,
} from './delegate/sessionSpawn.js'
import { executeDelegateTurn } from './delegate/turnExecutor.js'
import { emitAndBuildCompletedDelegateResult, finalizeDelegateTurnResources } from './delegate/settlementAndCallback.js'
import {
  finishProjectedDelegateMember,
  lookupNamedDelegateBinding,
  startProjectedDelegateMember,
} from './delegate/swarmProjection.js'
import { resolveDelegateWorktree } from './delegate/worktree.js'

export { SYNC_DELEGATE_INLINE_MAX_CHARS, boundSyncDelegateOutput } from './delegate/runtimeTypes.js'
export type {
  DelegateRuntimeHost, DelegateTaskResult, ResolveDelegateParentArgs,
  ResolveDelegateParentResult, ResolveDelegateProgressTargetArgs,
} from './delegate/runtimeTypes.js'
export {
  _tryReserveDelegateSlot, _releaseDelegateSlot, _waitForDelegateCapacity,
  _releasePreadmittedDelegateCapacity, _admitDelegateCreate, _applyDelegateCapacityReject,
} from './delegateCapacityRuntime.js'
export type {
  TryReserveDelegateSlotOpts, ReleaseDelegateSlotOpts, WaitForDelegateCapacityResult,
  WaitForDelegateCapacityArgs, ApplyDelegateCapacityRejectArgs,
} from './delegateCapacityRuntime.js'

const DELEGATE_CGROUP_MEMORY_PATHS: CgroupMemoryPaths = {
  v2CurrentPath: '/sys/fs/cgroup/memory.current',
  v2MaxPath: '/sys/fs/cgroup/memory.max',
  v2StatPath: DEFAULT_CGROUP_V2_STAT_PATH,
  v1CurrentPath: '/sys/fs/cgroup/memory/memory.usage_in_bytes',
  v1MaxPath: '/sys/fs/cgroup/memory/memory.limit_in_bytes',
  v1StatPath: DEFAULT_CGROUP_V1_STAT_PATH,
}

function readCgroupTextOrNull(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (err) {
    void err
    return null
  }
}

export function readDelegateMemoryPressure(
  paths?: CgroupMemoryPaths,
): { current: number; max: number; ratio: number } | null {
  const reading = readCgroupMemoryUsageSync(paths ?? DELEGATE_CGROUP_MEMORY_PATHS, readCgroupTextOrNull)
  return reading ? { current: reading.currentBytes, max: reading.maxBytes, ratio: reading.ratio } : null
}

function parseNonNegativeMs(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback
}

export function resolveMemberDelegationsPerTurn(): number {
  const hot = runtimeConfigClient.getRuntimeValue('OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN')
  if (typeof hot === 'number' && Number.isFinite(hot) && hot >= 1) return Math.floor(hot)
  if (typeof hot === 'string' && hot.trim() !== '') {
    const parsedHot = Number(hot.trim())
    if (Number.isFinite(parsedHot) && parsedHot >= 1) return Math.floor(parsedHot)
  }
  const raw = Number(process.env.OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN)
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MEMBER_DELEGATIONS_PER_TURN_DEFAULT
}

function resolveHiddenDelegationsPerTurn(): number {
  const hot = runtimeConfigClient.getRuntimeValue('OPENCLAUDE_HIDDEN_DELEGATIONS_PER_TURN')
  if (typeof hot === 'number' && Number.isFinite(hot) && hot >= 1) return Math.floor(hot)
  if (typeof hot === 'string' && hot.trim() !== '') {
    const parsedHot = Number(hot.trim())
    if (Number.isFinite(parsedHot) && parsedHot >= 1) return Math.floor(parsedHot)
  }
  const raw = Number(process.env.OPENCLAUDE_HIDDEN_DELEGATIONS_PER_TURN)
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MAX_HIDDEN_DELEGATIONS_PER_TURN
}

const DELEGATE_CARD_DROPPED_MISSING_OWNER_MSG = 'delegate card dropped: missing frozen owner locator'

const DELEGATE_RUNTIME_DEPS: DelegateRuntimeDeps = {
  DELEGATE_CONTEXT_HEADER, DELEGATE_GOAL_REQUIRED_ERROR, DELEGATE_RESUME_OCCUPIED_MESSAGE,
  DELEGATE_DEFAULT_PREFERRED_MODELS, DELEGATE_GROK_FALLBACK_MODEL, DELEGATE_QUEUE_MAX_WAITERS,
  DELEGATE_TRANSCRIPT_WARN_BYTES, DELEGATE_LEASE_HEARTBEAT_MS, DELEGATE_LEASE_HEARTBEAT_MAX_BEATS,
  DELEGATE_CARD_DROPPED_MISSING_OWNER_MSG, verifyDelegateContextToken, handoffDelegateWait,
  mintDelegateTrace, registerDelegateTraceWait, cancelDelegateTraceWait, isSendToAgentCallbackComplete,
  makeDelegateProgressBlock, makeDelegateUsageProgressBlock, makeDelegateBlockPassthrough,
  coalesceDelegateTranscript, estimateTranscriptBytes, toNestedDelegateProgressLine,
  formatDelegateParentWorkingDetail, getDelegateTimeoutReason, resolveDelegateWaitMs,
  createDelegateResumeRegistry: () => new DelegateResumeRegistry(),
  createPerTurnDelegationGuard: (limit) => new PerTurnDelegationGuard(limit),
  isDelegateDurableEffective, isDelegateInflightSurfaceEffective, isDelegateNotifierEffective,
  isDelegateSmEnabled, isPlatformAgentId, parseDelegateAllowSelf, parseDelegateModel, rejectSelfDelegate,
  resolveInflightSurfaceJobId: (bgId, runId) => DelegateInflightSurfaceStore.resolveJobId(bgId, runId),
  acquireDelegateGrokRoute, delegateGrokMintModelId, shouldMintDelegateGrokRoute,
  acquireDelegateAntigravityRoute, acquireDelegateRemoteLane, defaultDelegateEngineBilling,
  mapDelegateEngineBillingError, resolveDelegateEngineBillingEngine, shouldAdmitDelegateEngineBilling,
  resolveDelegateParentClientSessionId,
  lookupTaskboardRunControl: (sessionKey) => taskboardRunControls.lookup(sessionKey),
  readTaskboardDelegateBody,
  isTaskboardBodyTimeoutError: (err): err is Error => err instanceof TaskboardBodyTimeoutError,
  isTaskboardCancelledError: (err): err is Error & { code: string } => err instanceof TaskboardCancelledError,
  createTaskboardCancelledError: () => new TaskboardCancelledError(),
  parseAdvisorAdmitRoute,
  parseVerificationVerdict: (...args) => parseVerificationVerdict(...args),
  resolveLocalExecutionIfEnforced: (...args) => resolveLocalExecutionIfEnforced(...args),
  localExecutionOverride: (...args) => localExecutionOverride(...args),
  toOutboundProgressBlock: (block: DelegateProgressBlock) => block as any as OutboundMessage['blocks'][number],
  resolveMemberDelegationsPerTurn, resolveHiddenDelegationsPerTurn, parseNonNegativeMs,
  isReviewRequireLocalEngines: () => !isEngineLocalTurnExempt(process.env),
  isPreferGrokDefaultExempt: () => isEngineLocalTurnExempt(process.env),
  resolveTimeoutConfigForInput: (idleTimeoutMs) => resolveDelegateTimeoutConfig(process.env, idleTimeoutMs),
  isCodexAuthorityEngine: (engine) => engine === 'codex',
  resolveFinalGoalUsageEngine: (engineId) => (engineId === 'codex' ? 'codex' : 'ccb'),
  resolveBillingGoalUsageEngine: (engine) => (engine === 'cursor' ? 'cursor' : 'codex'),
}

export function _isDelegateHttpPath(this: DelegateRuntimeHost, pathname: string): boolean {
  return pathname === '/api/delegate/wait' || /^\/api\/agents\/[^/]+\/delegate$/.test(pathname)
}

export function _hasValidDelegateContext(this: DelegateRuntimeHost, req: IncomingMessage): boolean {
  const raw = req.headers[DELEGATE_CONTEXT_HEADER]
  const token = Array.isArray(raw) ? raw[0] : raw
  return typeof token === 'string' && verifyDelegateContextToken(token) !== null
}

export function _ensureDelegateJobStore(this: DelegateRuntimeHost): DelegateJobStore {
  if (this._delegateJobs) return this._delegateJobs
  const durableOn = isDelegateDurableEffective()
  const durable = durableOn ? openDelegateDurableDb(this._delegateDurablePath) : undefined
  const resume = (this._delegateResume ??= new DelegateResumeRegistry())
  const store = new DelegateJobStore({
    ttlMs: resolveDelegateJobTtlMs(),
    sm: isDelegateSmEnabled(),
    durable,
    onDrop: (job) => this._forgetDelegateInflight(job.id),
    onTerminal: (job) => {
      if (job.sessionKey) resume.release(job.sessionKey)
      this._projectDelegateInflightFromJob(job)
      notifyAssistantDelegateTerminal(this, job)
      if (isDelegateNotifierEffective()) void this._dispatchDelegateNotify(job)
    },
  })
  this._delegateJobs = store
  if (durableOn) {
    const queueWaitMs = parseDelegateQueueWaitMs()
    const summary = reconcileDelegateJobsOnBoot(store, {
      isChildAlive: (job) => this._delegateChildAlive(job.sessionKey),
      queueWaitMs,
      claimPaused: isDelegateCutoverEffective(),
    })
    if (summary.scanned > 0) this.log.info('delegate durable reconcile', summary)
    restoreResumeOccupancyFromJobs(resume, store)
    const filled = backfillCronOccurrenceDelegateJobs(store)
    if (filled > 0) this.log.info('cron occurrence delegateJobId backfill', { filled })
    this._armDelegateReconcileFollowup(store, queueWaitMs)
    this._armDelegateReaper(store)
    this._delegateReconcileReady = true
    const flush = isDelegateNotifierEffective()
      ? this._retryDelegateNotifies()
      : this._drainFlagOffCronOriginNotifies()
    void flush.finally(() => this._armNotifyRetryScheduler())
  } else {
    this._delegateReconcileReady = true
  }
  if (isDelegateInflightSurfaceEffective()) {
    this._ensureDelegateInflightSurface().rebuildFromJobs(store.listNonTerminal(), { dropMissingLive: true })
  }
  return store
}

export function _resolveDelegateParentEngine(
  this: DelegateRuntimeHost,
  sessionKey?: string,
): ReturnType<typeof parseParentEngine> {
  if (!sessionKey) return undefined
  try {
    const session = this.sessions?.getByKey?.(sessionKey) as { runner?: { engineId?: string } } | undefined
    return parseParentEngine(session?.runner?.engineId)
  } catch (err) {
    void err
    return undefined
  }
}

export function _resolveDelegateProgressTarget(
  this: DelegateRuntimeHost,
  args: ResolveDelegateProgressTargetArgs,
): DelegateProgressRouting | null {
  const parent =
    typeof args.parentSessionKey === 'string' ? this.sessions.getByKey(args.parentSessionKey) : undefined
  const profile = parent?._identityCompat?.assets?.profile
  if (profile && parent?.userId && process.env.OC_USER_ID && parent.userId !== process.env.OC_USER_ID) {
    return null
  }
  const sourceAgent =
    profile &&
    parent?.agentId === profile.canonicalAgentId &&
    typeof args.sourceAgent === 'string' &&
    [profile.legacyAgentId, profile.canonicalAgentId].includes(args.sourceAgent)
      ? profile.canonicalAgentId
      : args.sourceAgent
  return resolveDelegateProgressRouting({
    parentSessionKey: args.parentSessionKey,
    sourceAgent,
    maxDepth: 5,
    getSession: (key) => {
      const s = this.sessions.getByKey(key)
      if (!s) return undefined
      return {
        sessionKey: s.sessionKey, channel: s.channel, peerId: s.peerId, agentId: s.agentId,
        userId: s.userId, parentSessionKey: s.parentSessionKey, progressRunId: s.progressRunId,
      }
    },
  })
}

export function _resolveDelegateParent(
  this: DelegateRuntimeHost,
  args: ResolveDelegateParentArgs,
): ResolveDelegateParentResult {
  return resolveDelegateParentOp(this, DELEGATE_RUNTIME_DEPS, args)
}

export function _markDelegateAncestorActivity(
  this: DelegateRuntimeHost,
  parentSessionKey: string | undefined,
): void {
  markDelegateAncestorActivityOp(this, parentSessionKey)
}

export async function handleDelegateTask(
  this: DelegateRuntimeHost,
  req: IncomingMessage,
  res: ServerResponse,
  targetAgentId: string,
): Promise<void> {
  return handleDelegateTaskOp(this, DELEGATE_RUNTIME_DEPS, req, res, targetAgentId)
}

export function _delegateResultToHttp(
  this: DelegateRuntimeHost,
  result: DelegateTaskResult,
  targetAgentId: string,
): DelegateJobHttpResult {
  return mapDelegateResultToHttp(result, targetAgentId)
}

export async function handleDelegateWait(
  this: DelegateRuntimeHost,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleDelegateWaitOp(this, DELEGATE_RUNTIME_DEPS, req, res)
}

export async function _runDelegateTask(
  this: DelegateRuntimeHost,
  input: RunDelegateInput,
): Promise<DelegateTaskResult> {
  // Legacy in-process root jobs predate the required depth field. Normalize
  // only an omitted root field, before both validation and child depth + 1.
  // HTTP callers already have a parsed depth; never repair a nested caller.
  if (!Object.hasOwn(input, 'depth') && input.parentSessionKey === undefined && input.parentTraceId === undefined) {
    input.depth = 0
  }
  let sessionSpawned = false
  let leave: (() => void) | undefined
  let detachStop: (() => void) | undefined
  try {
    const tb = attachTaskboardRunControl(this, DELEGATE_RUNTIME_DEPS, input)
    leave = tb.leave
    detachStop = tb.detachStop
    const result = await this._runDelegateTaskCore(input, {
      onSessionSpawned: () => { sessionSpawned = true },
    })
    recordTaskboardDelegateResult(tb.control, input, result)
    if (result.kind === 'completed' && input.resumable && input.sessionKey) {
      return { ...result, sessionKey: input.sessionKey }
    }
    return result
  } catch (err) {
    if (err instanceof TaskboardCancelledError) {
      return { kind: 'rejected', httpStatus: 409, message: err.message, failureClass: 'cancelled', cancelled: true }
    }
    throw err
  } finally {
    if (input._leaseTimer) clearInterval(input._leaseTimer)
    try {
      this._releasePreadmittedDelegateCapacity(input)
      await this._completeDelegateResumeClaim(input, sessionSpawned)
    } finally {
      if (input.delegationGuardOwnerKey) {
        this._hiddenDelegateGuard.resetForParent(input.delegationGuardOwnerKey)
        this._memberDelegateGuard?.resetForParent(input.delegationGuardOwnerKey)
      }
      detachStop?.()
      leave?.()
    }
  }
}

function mergeDelegateParentBillingKey(
  raw: ResolveDelegateParentResult,
  launchTurnKey?: string,
): ResolveDelegateParentResult {
  return raw && !raw.billingParentTurnKey && launchTurnKey
    ? { ...raw, billingParentTurnKey: launchTurnKey }
    : raw
}

function resolveDelegateSlotOpts(
  input: RunDelegateInput,
  parentBucketKey: string | undefined,
  isReview: boolean,
): { slotOpts: { parentBucketKey?: string; isReview?: boolean }; preReserved: boolean } {
  const slotOpts =
    input.capacityReserved && input.capacitySlotOpts
      ? input.capacitySlotOpts
      : { parentBucketKey, isReview }
  const preReserved = input.capacityReserved === true
  input.capacityReserved = false
  input.capacitySlotOpts = undefined
  return { slotOpts, preReserved }
}

function buildDelegateCommonSessionOpts(
  input: RunDelegateInput,
  delegateParent: ResolveDelegateParentResult,
  parentClientSessionId: string | undefined,
) {
  return {
    channel: input.channel ?? 'delegate',
    workspaceMode: delegateParent?.workspaceMode,
    workspaceCwd: input.workspaceCwd ?? delegateParent?.workspaceCwd,
    projectId: input.projectId ?? delegateParent?.projectId ?? undefined,
    runContext: input.runContext,
    frozenProjectContext: input.frozenProjectContext ?? delegateParent?.frozenProjectContext,
    parentSessionKey: delegateParent?.sessionKey,
    title: `[delegate] ${input.goal.slice(0, 40)}`,
    delegationDepth: input.depth + 1,
    usageAttribution: {
      mode: 'delegate' as const,
      delegateAgentId: input.targetAgentId,
      ...(parentClientSessionId ? { parentSessionId: parentClientSessionId } : {}),
      ...(delegateParent?.billingParentTurnKey ? { parentTurnKey: delegateParent.billingParentTurnKey } : {}),
    },
  }
}

export async function _runDelegateTaskCore(
  this: DelegateRuntimeHost,
  input: RunDelegateInput,
  hooks?: { onSessionSpawned?: () => void },
): Promise<DelegateTaskResult> {
  const cancelledBeforeSpawn: DelegateTaskResult = {
    kind: 'rejected', httpStatus: 409, message: 'USER_CANCELLED: stopped before model execution',
    failureClass: 'cancelled', cancelled: true,
  }
  input.taskboardControl?.assertOpen()
  const { targetAgentId, goal, sourceAgent, toolsets, depth, parentSessionKey } = input
  const parentStop = input.backgroundJobId ? undefined : nativeRuns.stopSignal(parentSessionKey)
  const stopped = () => parentStop?.aborted || (!input.backgroundJobId && nativeRuns.stopSignal(parentSessionKey)?.aborted)
  if (stopped()) return cancelledBeforeSpawn
  const launchOwner = captureLaunchOwnerInfo(this, parentSessionKey)
  const reviewSetup = await resolveTeamReviewSetup(this, DELEGATE_RUNTIME_DEPS, input)
  if (!reviewSetup.ok) return reviewSetup.result
  const { isReview, context, reviewerModelOverride } = reviewSetup
  const agentRes = await lookupDelegateTargetAndCaller(this, DELEGATE_RUNTIME_DEPS, input)
  if (!agentRes.ok) return agentRes.result
  const { targetAgent, callerToolsets } = agentRes
  const delegateIntentText = [goal, context].filter(Boolean).join('\n')
  const resolvedToolsets = resolveDelegateToolsets(targetAgent, this.deps.config, toolsets, delegateIntentText, callerToolsets)
  const delegatedAgent = resolvedToolsets === undefined ? targetAgent : { ...targetAgent, toolsets: resolvedToolsets }
  const modelRes = await resolveDelegateModelExecution(this, DELEGATE_RUNTIME_DEPS, { input, delegatedAgent, isReview, reviewerModelOverride })
  if (!modelRes.ok) return modelRes.result
  // Check the resolved agent default as well as explicit models, before quota, worktree or billing.
  const requiredFamily = launchOwner.requiredFamily
  const memberModel = modelRes.delegateExec?.canonicalModel ?? modelRes.flagOffDelegateModel ??
    modelRes.requestedModel ?? modelRes.execAgent.model
  if (requiredFamily && (!memberModel || resolveCanonicalModelFamily(memberModel) !== requiredFamily)) {
    return {
      kind: 'rejected', httpStatus: 403, code: 'DELEGATE_MODEL_FAMILY_NOT_ALLOWED',
      message: '此蜂群未开启跨家族调用，请指定与协调者同家族的模型，或使用原生蜂群成员。',
    }
  }
  const quota = acquirePerTurnDelegateQuota(this, DELEGATE_RUNTIME_DEPS, input, isReview)
  if (!quota.ok) return quota.result
  try { input.taskboardControl?.assertOpen() } catch (err) { quota.refundMemberQuota(); throw err }
  const sessionKey = input.sessionKey ?? `agent:${targetAgentId}:delegate:${sourceAgent || 'system'}:${Date.now()}`
  this.log.info('delegate', { sourceAgent, targetAgentId, goalPreview: goal.slice(0, 60), depth })

  const progressRouting = this._resolveDelegateProgressTarget({ parentSessionKey, sourceAgent })
  const progressTarget = progressRouting?.target ?? null
  const rawDelegateParent = this._resolveDelegateParent({ taskboardControl: input.taskboardControl, parentSessionKey, sourceAgent })
  const delegateParent = mergeDelegateParentBillingKey(rawDelegateParent, launchOwner.turnKey)
  const projectionParentKey = parentSessionKey ?? delegateParent?.sessionKey ?? progressTarget?.sessionKey
  const existingNamedBinding = input.memberName
    ? lookupNamedDelegateBinding(projectionParentKey, input.memberName)
    : null
  if (input.workspaceMode || existingNamedBinding?.workspacePath) {
    const baseCwd = input.workspaceCwd ?? delegateParent?.workspaceCwd ?? process.cwd()
    try {
      const wt = resolveDelegateWorktree({
        requestedWorkspace: input.workspaceMode,
        baseCwd,
        parentSessionKey: projectionParentKey,
        memberName: input.memberName,
        targetAgentId,
        existingBinding: existingNamedBinding,
        log: this.log,
      })
      input.workspaceMode = wt.workspaceMode
      if (wt.workspaceMode !== 'inherit' || wt.reused) {
        input.workspaceCwd = wt.workspaceCwd
        input.workspaceBranch = wt.workspaceBranch
      }
    } catch (err) {
      quota.refundMemberQuota()
      return { kind: 'rejected', httpStatus: 400, message: err instanceof Error ? err.message : String(err) }
    }
  }
  const parentClientSessionId = input.taskboardControl?.rootSessionKey ?? resolveDelegateParentClientSessionId({
    progressPeerId: progressTarget?.peerId, parentRepoSessionId: delegateParent?.repoSessionId, parentSessionKey,
  })
  const progressCtx = buildDelegateProgressContext(this, DELEGATE_RUNTIME_DEPS, {
    input, targetAgent, progressRouting, delegateParent, launchOwner,
    resolvedModel: modelRes.delegateExec?.canonicalModel ?? modelRes.requestedModel ?? modelRes.execAgent.model,
  })
  const { slotOpts, preReserved } = resolveDelegateSlotOpts(input, delegateParent?.sessionKey, isReview)
  const unregisterDelegation = this._registerActiveDelegation(delegateParent?.sessionKey, sessionKey)
  let unregistered = false
  let queuedProjection = false
  const unregister = () => {
    if (unregistered) return
    unregistered = true
    unregisterDelegation?.()
    if (queuedProjection && projectionParentKey) {
      finishProjectedDelegateMember({
        parentSessionKey: projectionParentKey, runId: progressCtx.progressRunId,
        ok: false, error: '排队后未能启动', cancelled: stopped(),
      })
    }
  }
  if (input.taskboardControl?.signal.aborted) {
    quota.refundMemberQuota(); unregister(); this._delegateOwnerByRunId?.delete(progressCtx.progressRunId)
    await input.taskboardControl.waitForDescendants(sessionKey); return cancelledBeforeSpawn
  }
  let queuedNoticeSent = false
  const gate = preReserved ? ({ status: 'ok' } as const) : await this._waitForDelegateCapacity({
    sessionKey, parentBucketKey: delegateParent?.sessionKey, isReview,
    onQueued: (blocked) => {
      this.log.info('delegate_queue_wait', { targetAgentId, reason: blocked.kind, waiters: this._delegateQueueWaiters?.size ?? 0, depth })
      if (projectionParentKey) {
        queuedProjection = Boolean(startProjectedDelegateMember({
          parentSessionKey: projectionParentKey, runId: progressCtx.progressRunId,
          memberName: input.memberName, targetAgentId, model: memberModel,
          jobId: DelegateInflightSurfaceStore.resolveJobId(input.backgroundJobId, progressCtx.progressRunId), queued: true, goal, effort: input.effort,
        }))
      }
      if (!progressCtx.streamProgress) return
      queuedNoticeSent = true
      progressCtx.emitProgress(makeDelegateProgressBlock({
        runId: progressCtx.progressRunId, usageRunId: progressCtx.progressRunId, agentId: targetAgentId, phase: 'start', goal,
        text: `排队中:容器资源紧张(${blocked.kind === 'memory' ? '内存水位' : '并发已满'}),等待放行…`,
      }))
    },
  })
  if (gate.status !== 'ok') {
    return buildCapacityRejectOutcome(this, DELEGATE_RUNTIME_DEPS, {
      input, gate, isReview, parentBucketKey: delegateParent?.sessionKey, progressCtx, queuedNoticeSent,
      refundMemberQuota: quota.refundMemberQuota, unregister,
      memoryPrefix: 'delegate resource pressure', concurrencyPrefix: 'too many concurrent delegations',
    })
  }
  const acquired = await acquireDelegateRoutesAndBilling(this, DELEGATE_RUNTIME_DEPS, {
    input, sessionKey, progressRunId: progressCtx.progressRunId, delegatedAgent, execAgent: modelRes.execAgent,
    delegateExec: modelRes.delegateExec, requestedModel: modelRes.requestedModel, flagOffDelegateModel: modelRes.flagOffDelegateModel,
    explicitTaskboardAgentMatch: modelRes.explicitTaskboardAgentMatch, parentClientSessionId, delegateParent,
    slotOpts, refundMemberQuota: quota.refundMemberQuota, unregister, cancelledBeforeSpawn,
  })
  if (!acquired.ok) return acquired.result
  const { bundle: routeBundle } = acquired
  const { remoteLaneLease } = routeBundle
  let session: AgentSession | undefined
  const buffers = createDelegateTurnBuffers(routeBundle.resetIdleLeaseBeats, () => session)
  let detachAncestorActivity: (() => void) | undefined
  try {
    if (stopped()) return routeBundle.cancelPreparation()
    session = await this.sessions.getOrCreate({
      sessionKey, agent: routeBundle.execAgent,
      ...buildDelegateExecutionModelOverride(DELEGATE_RUNTIME_DEPS, routeBundle, modelRes.requestedModel),
      ...buildDelegateCommonSessionOpts(input, delegateParent, parentClientSessionId),
      peerId: remoteLaneLease
        ? `${sourceAgent || 'system'}_${progressCtx.progressRunId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}`
        : sourceAgent || 'system',
      repoSessionId: progressTarget?.peerId ?? delegateParent?.repoSessionId,
    })
    if (stopped() || input.taskboardControl?.signal.aborted) {
      await this.sessions.destroySession(sessionKey)
      return routeBundle.cancelPreparation()
    }
    session._swarmRequiredFamily = requiredFamily
    detachAncestorActivity = attachSpawnedDelegateSession(this, DELEGATE_RUNTIME_DEPS, {
      input, session, isReview, progressRouting, delegateParent, progressCtx, buffers, hooks,
    })
  } catch (err) {
    return handleDelegateSessionSpawnError(this, { err, routeBundle, slotOpts, refundMemberQuota: quota.refundMemberQuota, unregister })
  }
  const ownBaseline = extractDelegateSessionBaseline(
    session,
    Boolean(input.taskboardControl || input.resumable),
  )
  if (projectionParentKey) {
    queuedProjection = false
    startProjectedDelegateMember({
      jobId: DelegateInflightSurfaceStore.resolveJobId(input.backgroundJobId, progressCtx.progressRunId),
      parentSessionKey: projectionParentKey,
      runId: progressCtx.progressRunId,
      memberName: input.memberName,
      targetAgentId,
      model:
        routeBundle.remoteLaneLease?.canonicalModel ??
        routeBundle.delegateExec?.canonicalModel ??
        modelRes.requestedModel ??
        routeBundle.execAgent.model,
      effort: input.effort,
      goal,
      workspaceMode: input.workspaceMode,
      workspacePath: input.workspaceMode && input.workspaceMode !== 'inherit' ? input.workspaceCwd : undefined,
      workspaceBranch: input.workspaceBranch,
    })
  }
  const execRes = await executeDelegateTurn(this, DELEGATE_RUNTIME_DEPS, {
    input, session, sessionKey, context, isReview, requestedModel: modelRes.requestedModel,
    routeBundle, progressCtx, buffers, detachAncestorActivity,
  })
  if (execRes.abortedBeforeSubmit) {
    if (projectionParentKey) {
      finishProjectedDelegateMember({
        parentSessionKey: projectionParentKey,
        runId: progressCtx.progressRunId,
        ok: false,
        cancelled: true,
        error: 'USER_CANCELLED: stopped before model execution',
      })
    }
    return routeBundle.cancelPreparation()
  }
  await finalizeDelegateTurnResources(this, {
    input, session, sessionKey, routeBundle, buffers, outcome: execRes.outcome,
    slotOpts, refundMemberQuota: quota.refundMemberQuota, detachAncestorActivity, unregister,
  })
  return emitAndBuildCompletedDelegateResult(this, DELEGATE_RUNTIME_DEPS, {
    input, session, sessionKey, progressRouting, delegateParent, progressCtx, buffers, outcome: execRes.outcome,
    hasEngineBillingAdmission: Boolean(routeBundle.engineBillingAdmission), ownBaseline,
  })
}

export async function _runTaskboardDelegate(
  this: DelegateRuntimeHost,
  input: import('./taskboard/patrol.js').PatrolDelegateInput,
): Promise<import('./taskboard/patrol.js').PatrolDelegateResult> {
  return runTaskboardDelegateOp(this, input)
}

export function _readDelegateMemoryPressure(
  this: DelegateRuntimeHost,
): { current: number; max: number; ratio: number } | null {
  return readDelegateMemoryPressure()
}
