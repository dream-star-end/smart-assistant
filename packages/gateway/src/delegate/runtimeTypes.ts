/**
 * Shared types, injected runtime dependencies, output bounding, and HTTP result
 * mapping for the decomposed Gateway delegate runtime.
 */
import { join } from 'node:path'
import { paths as storagePaths, type AgentDef, type FrozenProjectContext } from '@openclaude/storage'
import {
  failureClassFromLocalExecutionCode,
  type DelegateFailureClass,
  type DurableCodexBilling,
  type DurableGoalUsageRecord,
  type DurableRuntimeEvent,
  type GoalStateSnapshot,
  type OutboundMessage,
  type ReviewVerdict,
} from '@openclaude/protocol'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import { offloadPayloadIfOversized } from '../payloadOffloadGate.js'
import type { LocalExecutionRejectCode } from '../modelCatalogClient.js'
import type { LocalExecutionDecision } from '../localExecution.js'
import type { GatewayHostPort as Gateway } from '../contracts/gatewayHostPort.js'
import type { DelegateJobHttpResult } from '../delegateJobs.js'
import type { DelegateGrokRouteLease } from '../delegateGrokRoute.js'
import type { DelegateAntigravityRouteLease } from '../delegateAntigravityRoute.js'
import type { DelegateRemoteLaneLease } from '../delegateRemoteLane.js'
import type {
  DelegateEngineBillingAdmission,
  DelegateEngineBillingClient,
  DelegateEngineBillingEngine,
} from '../delegateEngineBilling.js'
import type { DelegateOwnerTurnLocator } from '../delegateLateCompletion.js'
import type {
  DelegateProgressBlock,
  DelegateProgressRouting,
} from '../delegateProgress.js'
import type { DelegateTimeoutConfig } from '../delegateTimeout.js'
import type { CodexProviderConfigOverride } from '../engine/codexShared.js'
import type { AntigravityRouteOverride } from '../engine/antigravityAdapter.js'
import type { TaskboardRunControl } from '../taskboard/runControl.js'
import type {
  DelegateResumeRegistry,
} from '../delegateResume.js'
import type { PerTurnDelegationGuard } from '../delegatePolicy.js'
import type { AgentSession } from '../sessionTypes.js'

export interface DelegateRuntimeHost {
  _buildTurnStatusFrame: typeof import('../turnFrames.js')._buildTurnStatusFrame
  _acquireDelegateGrokRoute: Gateway['_acquireDelegateGrokRoute']
  _acquireDelegateAntigravityRoute: Gateway['_acquireDelegateAntigravityRoute']
  _activeDelegations: Gateway['_activeDelegations']
  _activeDelegationsByParent: Gateway['_activeDelegationsByParent']
  _interruptDelegationsForParent: Gateway['_interruptDelegationsForParent']
  _settlePendingPermissionsForStop: Gateway['_settlePendingPermissionsForStop']
  _activeSendToAgentCallbacks: Gateway['_activeSendToAgentCallbacks']
  _admitDelegateCreate: Gateway['_admitDelegateCreate']
  _applyDelegateCapacityReject: Gateway['_applyDelegateCapacityReject']
  _armDelegateReaper: Gateway['_armDelegateReaper']
  _armDelegateReconcileFollowup: Gateway['_armDelegateReconcileFollowup']
  _armNotifyRetryScheduler: Gateway['_armNotifyRetryScheduler']
  _checkDelegateResourceGate: Gateway['_checkDelegateResourceGate']
  _completeDelegateResumeClaim: Gateway['_completeDelegateResumeClaim']
  _delegateChildAlive: Gateway['_delegateChildAlive']
  _delegateDurablePath: Gateway['_delegateDurablePath']
  _delegateEngineBilling: Gateway['_delegateEngineBilling']
  _delegateJobs: Gateway['_delegateJobs']
  _delegateModelByRunId: Gateway['_delegateModelByRunId']
  _delegateMonotonicMs: Gateway['_delegateMonotonicMs']
  _delegateOwnerByRunId: Gateway['_delegateOwnerByRunId']
  _delegateQueuePollMs: Gateway['_delegateQueuePollMs']
  _delegateQueueWaiters: Gateway['_delegateQueueWaiters']
  _delegateReconcileReady: Gateway['_delegateReconcileReady']
  _delegateResultToHttp: Gateway['_delegateResultToHttp']
  _delegateResume: Gateway['_delegateResume']
  _delegateTimeoutConfig: Gateway['_delegateTimeoutConfig']
  _dispatchDelegateNotify: Gateway['_dispatchDelegateNotify']
  _drainFlagOffCronOriginNotifies: Gateway['_drainFlagOffCronOriginNotifies']
  _dropDelegateInflightSurface: Gateway['_dropDelegateInflightSurface']
  _ensureDelegateInflightSurface: Gateway['_ensureDelegateInflightSurface']
  _ensureDelegateJobStore: Gateway['_ensureDelegateJobStore']
  _ensureDurableSendToAgentCallback: Gateway['_ensureDurableSendToAgentCallback']
  _forgetDelegateInflight: Gateway['_forgetDelegateInflight']
  _forgetEvictedDelegateResumes: Gateway['_forgetEvictedDelegateResumes']
  _formatDelegateConcurrencyReject: Gateway['_formatDelegateConcurrencyReject']
  _getAgentsConfig: Gateway['_getAgentsConfig']
  _hiddenDelegateGuard: Gateway['_hiddenDelegateGuard']
  _mapLocalExecutionError: Gateway['_mapLocalExecutionError']
  _markDelegateAncestorActivity: Gateway['_markDelegateAncestorActivity']
  _markingDelegateAncestorActivity: Gateway['_markingDelegateAncestorActivity']
  _memberDelegateGuard: Gateway['_memberDelegateGuard']
  _outboundRing: Gateway['_outboundRing']
  _persistSendToAgentIntent: Gateway['_persistSendToAgentIntent']
  _projectDelegateInflightFromJob: Gateway['_projectDelegateInflightFromJob']
  _queueSendToAgentCallback: Gateway['_queueSendToAgentCallback']
  _registerActiveDelegation: Gateway['_registerActiveDelegation']
  _releaseDelegateSlot: Gateway['_releaseDelegateSlot']
  _releasePreadmittedDelegateCapacity: Gateway['_releasePreadmittedDelegateCapacity']
  _resolveDelegateParent: Gateway['_resolveDelegateParent']
  _resolveDelegateParentEngine: Gateway['_resolveDelegateParentEngine']
  _resolveDelegateProgressTarget: Gateway['_resolveDelegateProgressTarget']
  _retryDelegateNotifies: Gateway['_retryDelegateNotifies']
  _runDelegateTask: Gateway['_runDelegateTask']
  _runDelegateTaskCore: Gateway['_runDelegateTaskCore']
  _runLog: Gateway['_runLog']
  _runningDelegationsByParent: Gateway['_runningDelegationsByParent']
  _shuttingDown: Gateway['_shuttingDown']
  _touchDelegateInflightSurface: Gateway['_touchDelegateInflightSurface']
  _tryReserveDelegateSlot: Gateway['_tryReserveDelegateSlot']
  _turnDelegatedNonHiddenByParent: Gateway['_turnDelegatedNonHiddenByParent']
  _waitForDelegateCapacity: Gateway['_waitForDelegateCapacity']
  deliver: Gateway['deliver']
  deps: Gateway['deps']
  getUserId: Gateway['getUserId']
  log: Gateway['log']
  readBody: Gateway['readBody']
  sendError: Gateway['sendError']
  sendJson: Gateway['sendJson']
  sessions: Gateway['sessions']
}

export type ResolveDelegateProgressTargetArgs = {
  parentSessionKey?: unknown
  sourceAgent?: unknown
}

export type ResolveDelegateParentResult = {
  sessionKey: string
  repoSessionId?: string
  workspaceMode: 'legacy' | 'isolated_v1'
  billingParentTurnKey?: string
  platformGoal?: GoalStateSnapshot | null
  workspaceCwd?: string
  projectId?: string | null
  frozenProjectContext?: FrozenProjectContext | null
} | null

export type ResolveDelegateParentArgs = {
  taskboardControl?: TaskboardRunControl
  parentSessionKey?: unknown
  sourceAgent?: unknown
}

/** `_runDelegateTask` 结果。rejected=闸/校验拒(HTTP 壳映射 4xx/429/503);error=session
 *  创建等意外(映射 500);completed=真正执行完(ok/output/error/timedOut,review 还带 verdict)。 */
export type DelegateTaskResult =
  | {
      kind: 'rejected'
      httpStatus: number
      message: string
      code?: LocalExecutionRejectCode
      failureClass?: DelegateFailureClass
      cancelled?: boolean
      /** Capacity reject lost the race to claimQueued; job is already dispatched. */
      alreadyDispatched?: boolean
    }
  | { kind: 'error'; message: string; failureClass?: DelegateFailureClass }
  | {
      kind: 'completed'
      ok: boolean
      output: string
      error?: string
      timedOut: boolean
      cancelled?: boolean
      actualModel?: string
      runId: string
      verdict?: ReviewVerdict
      /** 从内存 session 抄的用量。taskboard 回写 run;普通 delegate 可忽略。 */
      tokensIn?: number | null
      tokensOut?: number | null
      costUsd?: number | null
      costImprecise?: boolean
      sessionKey?: string
      memberName?: string
      workspacePath?: string
      workspaceBranch?: string
    }

export interface DelegateRuntimeDeps {
  readonly DELEGATE_CONTEXT_HEADER: string
  readonly DELEGATE_GOAL_REQUIRED_ERROR: string
  readonly DELEGATE_RESUME_OCCUPIED_MESSAGE: string
  readonly DELEGATE_DEFAULT_PREFERRED_MODELS: readonly string[]
  readonly DELEGATE_GROK_FALLBACK_MODEL: string
  readonly DELEGATE_QUEUE_MAX_WAITERS: number
  readonly DELEGATE_TRANSCRIPT_WARN_BYTES: number
  readonly DELEGATE_LEASE_HEARTBEAT_MS: number
  readonly DELEGATE_LEASE_HEARTBEAT_MAX_BEATS: number
  readonly DELEGATE_CARD_DROPPED_MISSING_OWNER_MSG: string
  verifyDelegateContextToken: typeof import('../delegateContext.js').verifyDelegateContextToken
  handoffDelegateWait: typeof import('../delegateWaitHandoff.js').handoffDelegateWait
  mintDelegateTrace: typeof import('../delegateTrace.js').mintDelegateTrace
  registerDelegateTraceWait: typeof import('../delegateTrace.js').registerDelegateTraceWait
  cancelDelegateTraceWait: typeof import('../delegateTrace.js').cancelDelegateTraceWait
  isSendToAgentCallbackComplete: typeof import('../sendToAgentCallback.js').isSendToAgentCallbackComplete
  makeDelegateProgressBlock: typeof import('../delegateProgress.js').makeDelegateProgressBlock
  makeDelegateUsageProgressBlock: typeof import('../delegateProgress.js').makeDelegateUsageProgressBlock
  makeDelegateBlockPassthrough: typeof import('../delegateProgress.js').makeDelegateBlockPassthrough
  coalesceDelegateTranscript: typeof import('../delegateProgress.js').coalesceDelegateTranscript
  estimateTranscriptBytes: typeof import('../delegateProgress.js').estimateTranscriptBytes
  toNestedDelegateProgressLine: typeof import('../delegateProgress.js').toNestedDelegateProgressLine
  formatDelegateParentWorkingDetail: typeof import('../delegateProgress.js').formatDelegateParentWorkingDetail
  getDelegateTimeoutReason: typeof import('../delegateTimeout.js').getDelegateTimeoutReason
  resolveDelegateWaitMs: typeof import('../delegateJobs.js').resolveDelegateWaitMs
  createDelegateResumeRegistry: () => DelegateResumeRegistry
  createPerTurnDelegationGuard: (limit: number) => PerTurnDelegationGuard
  isDelegateDurableEffective: () => boolean
  isDelegateInflightSurfaceEffective: () => boolean
  isDelegateNotifierEffective: () => boolean
  isDelegateSmEnabled: () => boolean
  resolveInflightSurfaceJobId: (backgroundJobId?: string, progressRunId?: string) => string | undefined
  isPlatformAgentId: typeof import('../delegateModel.js').isPlatformAgentId
  parseDelegateAllowSelf: typeof import('../delegateModel.js').parseDelegateAllowSelf
  parseDelegateModel: typeof import('../delegateModel.js').parseDelegateModel
  rejectSelfDelegate: typeof import('../delegateModel.js').rejectSelfDelegate
  acquireDelegateGrokRoute: typeof import('../delegateGrokRoute.js').acquireDelegateGrokRoute
  delegateGrokMintModelId: typeof import('../delegateGrokRoute.js').delegateGrokMintModelId
  shouldMintDelegateGrokRoute: typeof import('../delegateGrokRoute.js').shouldMintDelegateGrokRoute
  acquireDelegateAntigravityRoute: typeof import('../delegateAntigravityRoute.js').acquireDelegateAntigravityRoute
  acquireDelegateRemoteLane: typeof import('../delegateRemoteLane.js').acquireDelegateRemoteLane
  defaultDelegateEngineBilling: DelegateEngineBillingClient
  mapDelegateEngineBillingError: typeof import('../delegateEngineBilling.js').mapDelegateEngineBillingError
  resolveDelegateEngineBillingEngine: typeof import('../delegateEngineBilling.js').resolveDelegateEngineBillingEngine
  shouldAdmitDelegateEngineBilling: typeof import('../delegateEngineBilling.js').shouldAdmitDelegateEngineBilling
  resolveDelegateParentClientSessionId: typeof import('../delegatePolicy.js').resolveDelegateParentClientSessionId
  lookupTaskboardRunControl: typeof import('../taskboard/runControl.js').taskboardRunControls.lookup
  readTaskboardDelegateBody: typeof import('../taskboard/delegateBody.js').readTaskboardDelegateBody
  isTaskboardBodyTimeoutError: (err: unknown) => err is Error
  isTaskboardCancelledError: (err: unknown) => err is Error & { code: string }
  createTaskboardCancelledError: () => Error
  parseAdvisorAdmitRoute: typeof import('../advisorCodexRoute.js').parseAdvisorAdmitRoute
  parseVerificationVerdict: typeof import('../session/sessionUtils.js').parseVerificationVerdict
  resolveLocalExecutionIfEnforced: typeof import('../localExecution.js').resolveLocalExecutionIfEnforced
  localExecutionOverride: typeof import('../localExecution.js').localExecutionOverride
  toOutboundProgressBlock: (block: DelegateProgressBlock) => OutboundMessage['blocks'][number]
  resolveMemberDelegationsPerTurn: () => number
  resolveHiddenDelegationsPerTurn: () => number
  parseNonNegativeMs: (name: string, fallback: number) => number
  isReviewRequireLocalEngines: () => boolean
  isPreferGrokDefaultExempt: () => boolean
  resolveTimeoutConfigForInput: (idleTimeoutMs?: number) => DelegateTimeoutConfig
  isCodexAuthorityEngine: (engine?: string) => boolean
  resolveFinalGoalUsageEngine: (engineId?: string) => 'codex' | 'ccb'
  resolveBillingGoalUsageEngine: (engine?: string) => 'cursor' | 'codex'
}

export interface DelegateProgressContext {
  progressRunId: string
  emitProgressRunId: string
  delegateOwnerLocator?: DelegateOwnerTurnLocator
  emitProgress: (block: DelegateProgressBlock | null) => void
  streamProgress: boolean
}

export interface DelegateRouteBundle {
  delegateExec?: LocalExecutionDecision
  execAgent: AgentDef
  flagOffDelegateModel?: string
  remoteLaneLease: DelegateRemoteLaneLease | null
  grokRoute: { baseUrl: string; routeToken: string } | null
  grokRouteLease: DelegateGrokRouteLease | null
  billingApi: DelegateEngineBillingClient
  engineBillingAdmission: DelegateEngineBillingAdmission | null
  billingEngine?: DelegateEngineBillingEngine
  codexRoute: CodexProviderConfigOverride | null
  antigravityRoute: AntigravityRouteOverride | null
  antigravityRouteLease: DelegateAntigravityRouteLease | null
  resetIdleLeaseBeats: () => void
  cancelPreparation: () => Promise<DelegateTaskResult>
}

export interface DelegateTurnBuffers {
  durableTranscript: unknown[]
  durableRuntimeEvents: DurableRuntimeEvent[]
  durableEngineBillings: DurableCodexBilling[]
  durableGoalUsageRecords: DurableGoalUsageRecord[]
  getLastChildActivityAt: () => number
  markChildActivity: () => void
}

export interface DelegateTurnOutcome {
  output: string
  error: string
  timedOut: boolean
  cancelled: boolean
  verdict?: ReviewVerdict
  ownGoalUsageRecord?: DurableGoalUsageRecord
  submitSettled: boolean
  turnStartedAt: number
  liveEngineBilling: DurableCodexBilling | null
  liveSettleTask: Promise<void> | null
  liveExternalBilling: { status: 'success' | 'error' | 'unavailable'; terminalCode?: string } | null
}

export interface DelegateOwnBaseline {
  input: number
  output: number
  cacheRead?: number
  cacheCreation?: number
  cost: number | null
  imprecise: boolean
}

export const SYNC_DELEGATE_INLINE_MAX_CHARS = 12_000

export function parseDelegateIdempotencyKey(
  body: { idempotencyKey?: unknown; idempotency_key?: unknown },
  headers: IncomingHttpHeaders,
): string | undefined {
  const fromBody =
    (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) ||
    (typeof body.idempotency_key === 'string' && body.idempotency_key.trim()) ||
    ''
  if (fromBody) return fromBody
  const header = headers['idempotency-key']
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  return undefined
}

export function waitForDelegateSettlement(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<{ settled: boolean; error?: unknown }> {
  return new Promise((resolve) => {
    let done = false
    const finish = (result: { settled: boolean; error?: unknown }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => finish({ settled: false }), timeoutMs)
    promise.then(
      () => finish({ settled: true }),
      (error) => finish({ settled: true, error }),
    )
  })
}

export function boundSyncDelegateOutput(
  output: string,
  opts?: { targetAgentId?: string; sessionKey?: string; workspaceDir?: string },
): { output: string; artifactPath?: string; offloaded: boolean } {
  if (output.length <= SYNC_DELEGATE_INLINE_MAX_CHARS) {
    return { output, offloaded: false }
  }
  const gated = offloadPayloadIfOversized({
    workspaceDir: opts?.workspaceDir ?? join(storagePaths.home, 'workspace', 'delegate-artifacts'),
    sessionKey: opts?.sessionKey,
    sessionId: opts?.sessionKey,
    category: `delegate-${opts?.targetAgentId ?? 'worker'}`,
    label: opts?.targetAgentId ? `delegate:${opts.targetAgentId}` : 'delegate',
    content: output,
    inlineMaxChars: SYNC_DELEGATE_INLINE_MAX_CHARS,
  })
  return {
    output: gated.text,
    ...(gated.artifactPath ? { artifactPath: gated.artifactPath } : {}),
    offloaded: gated.offloaded,
  }
}

export function mapDelegateResultToHttp(
  result: DelegateTaskResult,
  targetAgentId: string,
): DelegateJobHttpResult {
  if (result.kind === 'rejected') {
    const failureClass =
      result.failureClass ??
      (result.code ? failureClassFromLocalExecutionCode(result.code) : undefined)
    return {
      httpStatus: result.httpStatus,
      body: {
        error: result.message,
        ...(result.code ? { code: result.code } : {}),
        ...(failureClass ? { failure_class: failureClass } : {}),
      },
    }
  }
  if (result.kind === 'error') {
    return {
      httpStatus: 500,
      body: {
        error: result.message,
        ...(result.failureClass ? { failure_class: result.failureClass } : {}),
      },
    }
  }
  // Paid child replies must be delivered verbatim in `body.output`; keep
  // companion `artifactPath` offloaded for oversized replies.
  const bounded = boundSyncDelegateOutput(result.output, {
    targetAgentId,
    sessionKey: result.sessionKey,
  })
  return {
    httpStatus: 200,
    body: {
      ok: result.ok,
      agentId: targetAgentId,
      output: result.output,
      ...(bounded.artifactPath ? { artifactPath: bounded.artifactPath } : {}),
      error: result.error || undefined,
      ...(result.sessionKey ? { sessionKey: result.sessionKey } : {}),
      ...(result.memberName ? { memberName: result.memberName } : {}),
      ...(result.workspacePath ? { workspacePath: result.workspacePath } : {}),
      ...(result.workspaceBranch ? { workspaceBranch: result.workspaceBranch } : {}),
    },
  }
}

export function extractDelegateSessionBaseline(
  session: AgentSession,
  captureBaseline: boolean,
): DelegateOwnBaseline | undefined {
  if (!captureBaseline) return undefined
  const hasCostOrEmpty =
    (session.totalCostUSD ?? 0) > 0 || !(session.totalInputTokens || session.totalOutputTokens)
  return {
    input: session.totalInputTokens ?? 0,
    output: session.totalOutputTokens ?? 0,
    cacheRead: session.totalCacheReadTokens ?? 0,
    cacheCreation: session.totalCacheCreationTokens ?? 0,
    cost: hasCostOrEmpty ? (session.totalCostUSD ?? 0) : null,
    imprecise: session.costImprecise === true,
  }
}

export function readDelegateContextHeader(
  req: IncomingMessage,
  headerName: string,
): string | undefined {
  const raw = req.headers[headerName]
  return Array.isArray(raw) ? raw[0] : raw
}
