/**
 * Gateway delegate executor bridge for Roundtable Phase 1 runtime.
 *
 * Extracted from `roundtable/index.ts` so `roundtable/inboundBridge.ts` does not
 * import the barrel `roundtable/index.ts` (eliminating `inboundBridge <-> index` cycle).
 */
import { randomUUID } from 'node:crypto'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type { DelegateTaskResult } from '../delegate/runtimeTypes.js'
import {
  DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS,
  DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS,
  DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS,
  ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
} from './planner.js'
import type {
  RoundtableJudgeCallInput,
  RoundtableJudgeCallResult,
  RoundtableMemberCallInput,
  RoundtableMemberCallResult,
  RoundtablePlannerCallInput,
  RoundtablePlannerCallResult,
} from './types.js'

export interface GatewayRoundtableExecutorHost {
  _runDelegateTask(input: RunDelegateInput): Promise<DelegateTaskResult>
  _delegateQueueWaiters?: Map<string, () => void>
  _interruptDelegationsForParent?(parentSessionKey: string): boolean
  sessions: {
    interrupt(sessionKey: string, reason?: string): boolean
  }
}

type RoundtableDelegateAbortResult =
  | DelegateTaskResult
  | {
      kind: 'rejected'
      httpStatus: 504
      message: string
      failureClass: 'timeout'
      cancelled: false
    }

export function isRoundtableTimeoutAbortReason(reason: unknown): boolean {
  if (typeof reason === 'string') {
    return /timeout/i.test(reason) || reason.includes('超时')
  }
  if (reason instanceof Error) {
    return (
      /timeout/i.test(reason.name) ||
      /timeout/i.test(reason.message) ||
      reason.message.includes('超时')
    )
  }
  return false
}

function extractPartialUsageFields(raw: unknown): {
  tokensIn?: number | null
  tokensOut?: number | null
  costUsd?: number | null
} {
  if (!raw || typeof raw !== 'object') return {}
  const rec = raw as Record<string, unknown>
  const nested = rec.usage && typeof rec.usage === 'object' ? (rec.usage as Record<string, unknown>) : undefined
  const pickNum = (...vals: unknown[]): number | undefined => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
    }
    return undefined
  }
  const tokensIn = pickNum(rec.tokensIn, rec.inputTokens, nested?.tokensIn, nested?.inputTokens)
  const tokensOut = pickNum(rec.tokensOut, rec.outputTokens, nested?.tokensOut, nested?.outputTokens)
  const costUsd = pickNum(rec.costUsd, nested?.costUsd, nested?.cost)
  return {
    ...(tokensIn !== undefined ? { tokensIn } : {}),
    ...(tokensOut !== undefined ? { tokensOut } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
}

function isTimeoutFailureClass(failureClass?: string): boolean {
  return (
    failureClass === 'timeout' ||
    failureClass === 'idle_timeout' ||
    failureClass === 'heartbeat_timeout' ||
    failureClass === 'capacity_timeout'
  )
}

function isGenericCancelMessage(msg?: string): boolean {
  if (!msg) return true
  const trimmed = msg.trim()
  return (
    !trimmed ||
    /USER_CANCELLED/i.test(trimmed) ||
    /本轮因系统调度中断|本轮已由用户停止|已取消/i.test(trimmed)
  )
}

export function createGatewayRoundtableExecutors(opts: {
  host: GatewayRoundtableExecutorHost
  roundtableId: string
  parentAgentId: string
  projectId?: string
  onPlannerBlock?: RunDelegateInput['onPlannerBlock']
}): {
  runPlannerTurn: (input: RoundtablePlannerCallInput) => Promise<RoundtablePlannerCallResult>
  runMemberTurn: (input: RoundtableMemberCallInput) => Promise<RoundtableMemberCallResult>
  runJudgeTurn: (input: RoundtableJudgeCallInput) => Promise<RoundtableJudgeCallResult>
} {
  const { host, roundtableId, parentAgentId, projectId } = opts

  const runDelegateWithAbort = async (
    delegateInput: RunDelegateInput,
    sessionKey: string,
    signal: AbortSignal,
  ): Promise<RoundtableDelegateAbortResult> => {
    if (signal.aborted) {
      if (isRoundtableTimeoutAbortReason(signal.reason)) {
        return {
          kind: 'rejected',
          httpStatus: 504,
          message: ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
          failureClass: 'timeout',
          cancelled: false,
        }
      }
      return {
        kind: 'rejected',
        httpStatus: 409,
        message: 'USER_CANCELLED',
        failureClass: 'cancelled',
        cancelled: true,
      }
    }
    let settled = false
    let retryTimer: ReturnType<typeof setInterval> | null = null
    const cancelDelegateOnce = (): boolean => {
      const interruptReason: 'user' | 'system' = isRoundtableTimeoutAbortReason(signal.reason)
        ? 'system'
        : 'user'
      let interrupted = false
      const wakeQueued = host._delegateQueueWaiters?.get(sessionKey)
      if (wakeQueued) {
        host._delegateQueueWaiters?.delete(sessionKey)
        try {
          wakeQueued()
          interrupted = true
        } catch {
          // ignore queue waiter abort errors
        }
      }
      try {
        if (host._interruptDelegationsForParent?.(sessionKey)) {
          interrupted = true
        }
      } catch {
        // ignore descendant interrupt errors
      }
      try {
        if (host.sessions.interrupt(sessionKey, interruptReason)) {
          interrupted = true
        }
      } catch {
        // ignore interrupt errors
      }
      return interrupted
    }
    const stopRetryTimer = () => {
      if (retryTimer !== null) {
        clearInterval(retryTimer)
        retryTimer = null
      }
    }
    const onAbort = () => {
      if (cancelDelegateOnce()) return
      if (!settled && retryTimer === null) {
        let attempts = 0
        retryTimer = setInterval(() => {
          attempts += 1
          if (settled || cancelDelegateOnce() || attempts >= 100) {
            stopRetryTimer()
          }
        }, 50)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await host._runDelegateTask({
        ...delegateInput,
        sessionKey,
      })
    } finally {
      settled = true
      stopRetryTimer()
      signal.removeEventListener('abort', onAbort)
    }
  }

  const mapDelegateResult = (
    res: RoundtableDelegateAbortResult,
    signal: AbortSignal,
    fallbackSessionKey?: string,
  ): RoundtableMemberCallResult => {
    const abortedByTimeout = signal.aborted && isRoundtableTimeoutAbortReason(signal.reason)
    if (res.kind === 'completed') {
      const timedOut = abortedByTimeout || res.timedOut === true
      if (timedOut) {
        return {
          ok: false,
          output: res.output,
          error: isGenericCancelMessage(res.error) ? ROUNDTABLE_MEMBER_TIMEOUT_ERROR : res.error,
          actualModel: res.actualModel,
          ...(fallbackSessionKey || res.sessionKey
            ? { sessionKey: res.sessionKey ?? fallbackSessionKey }
            : {}),
          tokensIn: res.tokensIn,
          tokensOut: res.tokensOut,
          costUsd: res.costUsd,
          cancelled: false,
          timedOut: true,
          failureClass: 'timeout',
        }
      }
      return {
        ok: res.ok,
        output: res.output,
        error: res.error,
        actualModel: res.actualModel,
        ...(fallbackSessionKey || res.sessionKey
          ? { sessionKey: res.sessionKey ?? fallbackSessionKey }
          : {}),
        tokensIn: res.tokensIn,
        tokensOut: res.tokensOut,
        costUsd: res.costUsd,
        cancelled: res.cancelled,
        ...(!res.ok
          ? { failureClass: res.cancelled ? ('cancelled' as const) : ('failed' as const) }
          : {}),
      }
    }

    const partialUsage = extractPartialUsageFields(res)
    const isTimeout = abortedByTimeout || isTimeoutFailureClass(res.failureClass)
    if (isTimeout) {
      return {
        ok: false,
        output: '',
        error: isGenericCancelMessage(res.message) ? ROUNDTABLE_MEMBER_TIMEOUT_ERROR : res.message,
        ...partialUsage,
        cancelled: false,
        timedOut: true,
        failureClass: 'timeout',
      }
    }
    const cancelled =
      (res.kind === 'rejected' && res.cancelled === true) || res.failureClass === 'cancelled'
    return {
      ok: false,
      output: '',
      error: res.message,
      ...partialUsage,
      cancelled,
      failureClass: cancelled ? 'cancelled' : 'failed',
    }
  }

  const runStatelessReadOnlyTurn = async (
    kind: 'planner' | 'judge',
    input: RoundtablePlannerCallInput | RoundtableJudgeCallInput,
  ): Promise<RoundtablePlannerCallResult> => {
    const callId = randomUUID().slice(0, 8)
    const sessionKey = `agent:${parentAgentId}:delegate:roundtable:rt-${roundtableId}-${kind}-${callId}`
    const res = await runDelegateWithAbort(
      {
        allowSelf: true,
        targetAgentId: parentAgentId,
        sourceAgent: parentAgentId,
        goal: input.prompt,
        model: input.model,
        depth: 0,
        parentSessionKey: input.parentSessionKey,
        workspaceCwd: input.workspaceDir,
        ...(projectId ? { projectId } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        streamProgress: false,
        ...(kind === 'planner' && opts.onPlannerBlock ? { onPlannerBlock: opts.onPlannerBlock } : {}),
        resumable: false,
        readOnly: true,
        maxTurns:
          input.maxTurns ??
          (kind === 'planner' ? DEFAULT_ROUNDTABLE_PLANNER_MAX_TURNS : DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS),
        delegationGuardOwnerKey: `roundtable:${roundtableId}:${kind}-${callId}`,
      },
      sessionKey,
      input.signal,
    )

    const mapped = mapDelegateResult(res, input.signal)
    return {
      ok: mapped.ok,
      output: mapped.output,
      ...(mapped.error !== undefined ? { error: mapped.error } : {}),
      ...(mapped.actualModel !== undefined ? { actualModel: mapped.actualModel } : {}),
      ...(mapped.tokensIn !== undefined ? { tokensIn: mapped.tokensIn } : {}),
      ...(mapped.tokensOut !== undefined ? { tokensOut: mapped.tokensOut } : {}),
      ...(mapped.costUsd !== undefined ? { costUsd: mapped.costUsd } : {}),
      ...(mapped.cancelled !== undefined ? { cancelled: mapped.cancelled } : {}),
      ...(mapped.timedOut !== undefined ? { timedOut: mapped.timedOut } : {}),
      ...(mapped.failureClass !== undefined ? { failureClass: mapped.failureClass } : {}),
    }
  }

  return {
    runPlannerTurn: (input) => runStatelessReadOnlyTurn('planner', input),

    runMemberTurn: async (input) => {
      const safeMember = input.member.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24)
      const callId = randomUUID().slice(0, 8)
      const sessionKey =
        input.resumeSessionKey ??
        `agent:${input.member.agentId}:delegate:roundtable:rt-${roundtableId}-${safeMember}-${callId}`
      const res = await runDelegateWithAbort(
        {
          allowSelf: true,
          targetAgentId: input.member.agentId,
          sourceAgent: parentAgentId,
          goal: input.prompt,
          model: input.member.model,
          depth: 0,
          parentSessionKey: input.parentSessionKey,
          workspaceCwd: input.workspaceDir,
          ...(projectId ? { projectId } : {}),
          ...(input.traceId ? { traceId: input.traceId } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
          streamProgress: false,
          resumable: true,
          readOnly: true,
          maxTurns: input.maxTurns ?? DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS,
          delegationGuardOwnerKey: `roundtable:${roundtableId}:${callId}`,
        },
        sessionKey,
        input.signal,
      )

      return mapDelegateResult(res, input.signal, sessionKey)
    },

    runJudgeTurn: (input) => runStatelessReadOnlyTurn('judge', input),
  }
}
