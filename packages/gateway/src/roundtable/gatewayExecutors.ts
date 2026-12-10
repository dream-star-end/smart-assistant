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

export function createGatewayRoundtableExecutors(opts: {
  host: GatewayRoundtableExecutorHost
  roundtableId: string
  parentAgentId: string
  projectId?: string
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
  ): Promise<DelegateTaskResult> => {
    if (signal.aborted) {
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
        if (host.sessions.interrupt(sessionKey, 'user')) {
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

    if (res.kind === 'completed') {
      return {
        ok: res.ok,
        output: res.output,
        error: res.error,
        actualModel: res.actualModel,
        tokensIn: res.tokensIn,
        tokensOut: res.tokensOut,
        costUsd: res.costUsd,
        cancelled: res.cancelled,
      }
    }
    return {
      ok: false,
      output: '',
      error: res.message,
      cancelled:
        (res.kind === 'rejected' && res.cancelled === true) || res.failureClass === 'cancelled',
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

      if (res.kind === 'completed') {
        return {
          ok: res.ok,
          output: res.output,
          error: res.error,
          actualModel: res.actualModel,
          sessionKey: res.sessionKey ?? sessionKey,
          tokensIn: res.tokensIn,
          tokensOut: res.tokensOut,
          costUsd: res.costUsd,
          cancelled: res.cancelled,
        }
      }
      return {
        ok: false,
        output: '',
        error: res.message,
        cancelled:
        (res.kind === 'rejected' && res.cancelled === true) || res.failureClass === 'cancelled',
      }
    },

    runJudgeTurn: (input) => runStatelessReadOnlyTurn('judge', input),
  }
}
