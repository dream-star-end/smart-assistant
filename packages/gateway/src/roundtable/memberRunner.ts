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
      tokensInDelta: number
      tokensOutDelta: number
      partialSalvaged?: boolean
      salvageReason?: 'timeout' | 'max_turns'
    }
  | {
      kind: 'cancelled' | 'timeout' | 'failed'
      error?: string
      failureReason?: 'timeout' | 'max_turns' | 'failed' | 'cancelled'
      costDeltaUsd: number
      tokensInDelta: number
      tokensOutDelta: number
    }

interface UsageDelta {
  costDeltaUsd: number
  tokensInDelta: number
  tokensOutDelta: number
}

function extractUsageFromUnknown(raw: unknown): {
  costUsd?: number | null
  tokensIn?: number | null
  tokensOut?: number | null
} {
  if (!raw || typeof raw !== 'object') return {}
  const rec = raw as Record<string, unknown>
  const nested = rec.usage && typeof rec.usage === 'object' ? (rec.usage as Record<string, unknown>) : undefined
  const pickPos = (...vals: unknown[]): number | undefined => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
    }
    return undefined
  }
  return {
    costUsd: pickPos(rec.costUsd, nested?.costUsd, nested?.cost),
    tokensIn: pickPos(rec.tokensIn, rec.inputTokens, nested?.tokensIn, nested?.inputTokens),
    tokensOut: pickPos(rec.tokensOut, rec.outputTokens, nested?.tokensOut, nested?.outputTokens),
  }
}

function extractPartialOutputFromError(err: unknown): string {
  if (!err || typeof err !== 'object') return ''
  const rec = err as Record<string, unknown>
  if (typeof rec.partialOutput === 'string' && rec.partialOutput.trim()) return rec.partialOutput
  if (typeof rec.output === 'string' && rec.output.trim()) return rec.output
  return ''
}

function applyUsage(
  member: RoundtableMember,
  res: { costUsd?: number | null; tokensIn?: number | null; tokensOut?: number | null },
): UsageDelta {
  let costDeltaUsd = 0
  let tokensInDelta = 0
  let tokensOutDelta = 0
  if (typeof res.costUsd === 'number' && Number.isFinite(res.costUsd) && res.costUsd > 0) {
    member.costUsd += res.costUsd
    costDeltaUsd = res.costUsd
  }
  if (typeof res.tokensIn === 'number' && Number.isFinite(res.tokensIn) && res.tokensIn > 0) {
    member.inputTokens += res.tokensIn
    tokensInDelta = res.tokensIn
  }
  if (typeof res.tokensOut === 'number' && Number.isFinite(res.tokensOut) && res.tokensOut > 0) {
    member.outputTokens += res.tokensOut
    tokensOutDelta = res.tokensOut
  }
  return { costDeltaUsd, tokensInDelta, tokensOutDelta }
}

const MAX_TURNS_ERROR_RE =
  /error_max_turns|\bmax[_ -]?turns\b|只读工具调用超过上限|工具步数达到上限|步数上限|turn limit/i
const TIMEOUT_ERROR_RE = /member_turn_timeout|DelegateTimeoutError|\btimed?\s*out\b|单轮执行超时/i
const NON_SUBSTANTIVE_PARTIAL_RE =
  /^(?:aborted|USER_CANCELLED|SYSTEM_INTERRUPT|error_max_turns|error_during_execution|\[error\]|本轮已由用户停止|本轮因系统调度中断)/i

export function isMaxTurnsErrorMessage(error?: string): boolean {
  return typeof error === 'string' && MAX_TURNS_ERROR_RE.test(error)
}

function hasSubstantivePartialOutput(rawOutput?: string): boolean {
  if (typeof rawOutput !== 'string') return false
  const trimmed = rawOutput.trim()
  if (!trimmed || NON_SUBSTANTIVE_PARTIAL_RE.test(trimmed)) return false
  if (trimmed.length >= 80) return true
  return /\[tag:\s*(?:position|challenge|support|synthesis)\]/i.test(trimmed) && trimmed.length >= 24
}

function formatMaxTurnsError(rawError: string | undefined, maxTurns: number): string {
  const cleaned = rawError?.trim()
  if (cleaned && cleaned.includes('工具步数达到上限')) return cleaned
  if (cleaned && cleaned.includes('只读工具调用超过上限')) {
    return `工具步数达到上限（max_turns=${maxTurns}）：${cleaned}`
  }
  return cleaned && !/^error_max_turns$/i.test(cleaned)
    ? `工具步数达到上限（max_turns=${maxTurns}）：${cleaned}`
    : `工具步数达到上限（max_turns=${maxTurns}），未能在步数预算内输出结论`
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
  const effectiveMaxTurns = input.memberMaxTurns ?? DEFAULT_ROUNDTABLE_MEMBER_MAX_TURNS
  let timedOut = false
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  let approachingHandle: ReturnType<typeof setTimeout> | undefined
  let graceHandle: ReturnType<typeof setTimeout> | undefined

  const warnTimeout = () => {
    input.log?.warn('roundtable_member_turn_timeout', {
      roundtableId: input.roundtableId,
      member: member.name,
      model: member.model,
      round: input.roundForPost,
      timeoutMs: input.memberTurnTimeoutMs,
    })
  }

  const buildSalvagedOutcome = (
    rawOutput: string,
    reason: 'timeout' | 'max_turns',
    usage: UsageDelta,
    sessionKey?: string,
  ): ExecuteMemberTurnOutcome => {
    const reasonLabel = reason === 'timeout' ? '单轮执行超时' : `工具步数达到上限（max_turns=${effectiveMaxTurns}）`
    const annotated = `${rawOutput.trim()}\n\n> [注：本席位因${reasonLabel}提前收尾，以上为已产出的阶段性结论]`
    input.log?.warn('roundtable_member_partial_output_salvaged', {
      roundtableId: input.roundtableId,
      member: member.name,
      model: member.model,
      round: input.roundForPost,
      reason,
      outputChars: rawOutput.trim().length,
    })
    const parsed = parseMemberResponse(annotated, input.roundForPost, input.knownMemberNames)
    return {
      kind: 'ok',
      parsed,
      ...(sessionKey ? { sessionKey } : {}),
      ...usage,
      partialSalvaged: true,
      salvageReason: reason,
    }
  }

  try {
    const callInput: RoundtableMemberCallInput = {
      member: { ...member },
      prompt: input.prompt,
      ...(member.resumeSessionKey ? { resumeSessionKey: member.resumeSessionKey } : {}),
      readOnly: true,
      maxTurns: effectiveMaxTurns,
      signal,
      workspaceDir: input.workspaceDir,
      parentSessionKey: input.parentSessionKey,
      traceId: input.traceId,
      effort: resolveRoundtableMemberEffort(input.parentEffort, member.effort),
    }

    if (input.memberTurnTimeoutMs !== undefined && input.memberTurnTimeoutMs >= 10_000) {
      const approachingMs = Math.floor(input.memberTurnTimeoutMs * 0.8)
      approachingHandle = setTimeout(() => {
        if (parentSignal.aborted || member.status === 'killed' || timedOut) return
        input.log?.warn('roundtable_member_turn_timeout_approaching', {
          roundtableId: input.roundtableId,
          member: member.name,
          model: member.model,
          round: input.roundForPost,
          elapsedMs: approachingMs,
          timeoutMs: input.memberTurnTimeoutMs,
        })
      }, approachingMs)
    }

    const turnPromise = input.runMemberTurn(callInput)
    let res: RoundtableMemberCallResult
    if (input.memberTurnTimeoutMs !== undefined) {
      turnPromise.catch(() => undefined)
      const graceMs = Math.min(1500, Math.max(25, Math.floor(input.memberTurnTimeoutMs / 2)))
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          if (parentSignal.aborted || member.status === 'killed') return
          timedOut = true
          ctrl.abort('member_turn_timeout')
          // Allow the interrupted delegate a brief grace window to settle and return
          // partial usage (tokens/cost) and any already-streamed partial output.
          graceHandle = setTimeout(() => {
            reject(new Error(ROUNDTABLE_MEMBER_TIMEOUT_ERROR))
          }, graceMs)
        }, input.memberTurnTimeoutMs)
      })
      res = await Promise.race([turnPromise, timeoutPromise])
    } else {
      res = await turnPromise
    }

    const usage = applyUsage(member, res)
    if (member.status === 'killed') return { kind: 'cancelled', failureReason: 'cancelled', ...usage }

    const isTimeoutOutcome =
      (timedOut && !parentSignal.aborted) ||
      res.timedOut === true ||
      res.failureClass === 'timeout' ||
      (!res.ok && typeof res.error === 'string' && TIMEOUT_ERROR_RE.test(res.error))
    if (isTimeoutOutcome && !parentSignal.aborted) {
      if (hasSubstantivePartialOutput(res.output)) {
        return buildSalvagedOutcome(res.output, 'timeout', usage, res.sessionKey)
      }
      warnTimeout()
      return {
        kind: 'timeout',
        failureReason: 'timeout',
        error: ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
        ...usage,
      }
    }

    if (signal.aborted || res.cancelled) {
      return { kind: 'cancelled', failureReason: 'cancelled', ...usage }
    }

    const isMaxTurns =
      !res.ok && (res.failureClass === 'max_turns' || isMaxTurnsErrorMessage(res.error))
    if (isMaxTurns) {
      if (hasSubstantivePartialOutput(res.output)) {
        return buildSalvagedOutcome(res.output, 'max_turns', usage, res.sessionKey)
      }
      return {
        kind: 'failed',
        failureReason: 'max_turns',
        error: formatMaxTurnsError(res.error, effectiveMaxTurns),
        ...usage,
      }
    }

    if (!res.ok || !res.output.trim()) {
      return {
        kind: 'failed',
        failureReason: 'failed',
        error: res.error || '成员未返回有效发言',
        ...usage,
      }
    }

    const parsed = parseMemberResponse(res.output, input.roundForPost, input.knownMemberNames)
    return {
      kind: 'ok',
      parsed,
      ...(res.sessionKey ? { sessionKey: res.sessionKey } : {}),
      ...usage,
    }
  } catch (err) {
    const usage = applyUsage(member, extractUsageFromUnknown(err))
    const errMsg = err instanceof Error ? err.message : String(err)
    const partialFromErr = extractPartialOutputFromError(err)
    if (timedOut && !parentSignal.aborted && member.status !== 'killed') {
      if (hasSubstantivePartialOutput(partialFromErr)) {
        return buildSalvagedOutcome(partialFromErr, 'timeout', usage)
      }
      warnTimeout()
      return {
        kind: 'timeout',
        failureReason: 'timeout',
        error: ROUNDTABLE_MEMBER_TIMEOUT_ERROR,
        ...usage,
      }
    }
    if (signal.aborted || member.status === 'killed') {
      return { kind: 'cancelled', failureReason: 'cancelled', ...usage }
    }
    if (isMaxTurnsErrorMessage(errMsg)) {
      if (hasSubstantivePartialOutput(partialFromErr)) {
        return buildSalvagedOutcome(partialFromErr, 'max_turns', usage)
      }
      return {
        kind: 'failed',
        failureReason: 'max_turns',
        error: formatMaxTurnsError(errMsg, effectiveMaxTurns),
        ...usage,
      }
    }
    return {
      kind: 'failed',
      failureReason: 'failed',
      error: errMsg,
      ...usage,
    }
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    if (approachingHandle !== undefined) clearTimeout(approachingHandle)
    if (graceHandle !== undefined) clearTimeout(graceHandle)
    cleanup()
  }
}
