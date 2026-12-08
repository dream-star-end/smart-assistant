/**
 * Single roundtable member turn runner with per-member abort propagation,
 * optional opt-in timeout, usage accounting, and tag/consensus parsing.
 */
import { parseMemberResponse, type ParsedMemberResponse } from './parser.js'
import {
  DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS,
  resolveRoundtableMemberEffort,
  ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
} from './planner.js'
import type {
  RoundtableLogger,
  RoundtableMember,
  RoundtableMemberCallInput,
  RoundtableMemberCallResult,
} from './types.js'

export interface ExecuteMemberTurnInput {
  roundtableId: string
  member: RoundtableMember
  prompt: string
  parentSignal: AbortSignal
  memberAbortControllers: Map<string, AbortController>
  memberTurnTimeoutMs?: number
  memberMaxTurns?: number
  workspaceDir: string
  parentSessionKey: string
  traceId?: string
  parentEffort?: string
  roundForPost: number
  knownMemberNames: readonly string[]
  runMemberTurn: (input: RoundtableMemberCallInput) => Promise<RoundtableMemberCallResult>
  log?: RoundtableLogger
}

export type ExecuteMemberTurnOutcome =
  | {
      kind: 'ok'
      parsed: ParsedMemberResponse
      sessionKey?: string
      costDeltaUsd: number
    }
  | {
      kind: 'cancelled' | 'timeout' | 'failed'
      error?: string
      costDeltaUsd: number
    }

function applyUsage(
  member: RoundtableMember,
  res: { costUsd?: number | null; tokensIn?: number | null; tokensOut?: number | null },
): number {
  let costDeltaUsd = 0
  if (typeof res.costUsd === 'number' && Number.isFinite(res.costUsd) && res.costUsd > 0) {
    member.costUsd += res.costUsd
    costDeltaUsd = res.costUsd
  }
  if (typeof res.tokensIn === 'number' && Number.isFinite(res.tokensIn) && res.tokensIn > 0) {
    member.inputTokens += res.tokensIn
  }
  if (typeof res.tokensOut === 'number' && Number.isFinite(res.tokensOut) && res.tokensOut > 0) {
    member.outputTokens += res.tokensOut
  }
  return costDeltaUsd
}

function createLinkedMemberSignal(
  memberName: string,
  parentSignal: AbortSignal,
  registry: Map<string, AbortController>,
) {
  const ctrl = new AbortController()
  registry.set(memberName, ctrl)
  const onParentAbort = () => ctrl.abort(parentSignal.reason)
  if (parentSignal.aborted) ctrl.abort(parentSignal.reason)
  else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  return {
    ctrl,
    signal: ctrl.signal,
    cleanup: () => {
      parentSignal.removeEventListener('abort', onParentAbort)
      if (registry.get(memberName) === ctrl) registry.delete(memberName)
    },
  }
}

export async function executeRoundtableMemberTurn(
  input: ExecuteMemberTurnInput,
): Promise<ExecuteMemberTurnOutcome> {
  const { member, parentSignal } = input
  const { ctrl, signal, cleanup } = createLinkedMemberSignal(
    member.name,
    parentSignal,
    input.memberAbortControllers,
  )
  let timedOut = false
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined

  const warnTimeout = () => {
    input.log?.warn('roundtable_member_turn_timeout', {
      roundtableId: input.roundtableId,
      member: member.name,
      model: member.model,
      round: input.roundForPost,
      timeoutMs: input.memberTurnTimeoutMs,
    })
  }

  try {
    const callInput: RoundtableMemberCallInput = {
      member: { ...member },
      prompt: input.prompt,
      ...(member.resumeSessionKey ? { resumeSessionKey: member.resumeSessionKey } : {}),
      readOnly: true,
      maxTurns: input.memberMaxTurns ?? DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS,
      signal,
      workspaceDir: input.workspaceDir,
      parentSessionKey: input.parentSessionKey,
      traceId: input.traceId,
      effort: resolveRoundtableMemberEffort(input.parentEffort, member.effort),
    }
    const turnPromise = input.runMemberTurn(callInput)
    let res: RoundtableMemberCallResult
    if (input.memberTurnTimeoutMs !== undefined) {
      turnPromise.catch(() => undefined)
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          if (parentSignal.aborted || member.status === 'killed') return
          timedOut = true
          ctrl.abort('member_turn_timeout')
          reject(new Error(ROUNDTABLE_MEMBER_TIMEOUT_ERROR))
        }, input.memberTurnTimeoutMs)
      })
      res = await Promise.race([turnPromise, timeoutPromise])
    } else {
      res = await turnPromise
    }

    const costDeltaUsd = applyUsage(member, res)
    if (member.status === 'killed') return { kind: 'cancelled', costDeltaUsd }
    if (timedOut && !parentSignal.aborted) {
      warnTimeout()
      return { kind: 'timeout', error: ROUNDTABLE_MEMBER_TIMEOUT_ERROR, costDeltaUsd }
    }
    if (signal.aborted || res.cancelled) {
      return { kind: 'cancelled', costDeltaUsd }
    }
    if (!res.ok || !res.output.trim()) {
      return { kind: 'failed', error: res.error || '成员未返回有效发言', costDeltaUsd }
    }

    const parsed = parseMemberResponse(res.output, input.roundForPost, input.knownMemberNames)
    return {
      kind: 'ok',
      parsed,
      ...(res.sessionKey ? { sessionKey: res.sessionKey } : {}),
      costDeltaUsd,
    }
  } catch (err) {
    if (timedOut && !parentSignal.aborted && member.status !== 'killed') {
      warnTimeout()
      return { kind: 'timeout', error: ROUNDTABLE_MEMBER_TIMEOUT_ERROR, costDeltaUsd: 0 }
    }
    if (signal.aborted || member.status === 'killed') {
      return { kind: 'cancelled', costDeltaUsd: 0 }
    }
    return {
      kind: 'failed',
      error: err instanceof Error ? err.message : String(err),
      costDeltaUsd: 0,
    }
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    cleanup()
  }
}
