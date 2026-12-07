/**
 * Gateway delegate executor bridge for Roundtable Phase 1 runtime.
 *
 * Extracted from `roundtable/index.ts` so `roundtable/inboundBridge.ts` does not
 * import the barrel `roundtable/index.ts` (eliminating `inboundBridge <-> index` cycle).
 */
import { randomUUID } from 'node:crypto'
import type { RunDelegateInput } from '../delegatePolicy.js'
import type { DelegateTaskResult } from '../delegate/runtimeTypes.js'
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
    const onAbort = () => {
      try {
        host.sessions.interrupt(sessionKey, 'user')
      } catch {
        // ignore interrupt errors
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await host._runDelegateTask({
        ...delegateInput,
        sessionKey,
      })
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  const runStatelessReadOnlyTurn = async (
    kind: 'planner' | 'judge',
    input: RoundtablePlannerCallInput | RoundtableJudgeCallInput,
  ): Promise<RoundtablePlannerCallResult> => {
    const callId = randomUUID().slice(0, 8)
    const sessionKey = `agent:${parentAgentId}:delegate:rt-${roundtableId}-${kind}-${callId}`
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
      cancelled: res.kind === 'rejected' ? res.cancelled : res.failureClass === 'cancelled',
    }
  }

  return {
    runPlannerTurn: (input) => runStatelessReadOnlyTurn('planner', input),

    runMemberTurn: async (input) => {
      const safeMember = input.member.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24)
      const sessionKey =
        input.resumeSessionKey ??
        `agent:${input.member.agentId}:delegate:rt-${roundtableId}-${safeMember}`
      const callId = randomUUID().slice(0, 8)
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
        cancelled: res.kind === 'rejected' ? res.cancelled : res.failureClass === 'cancelled',
      }
    },

    runJudgeTurn: (input) => runStatelessReadOnlyTurn('judge', input),
  }
}
