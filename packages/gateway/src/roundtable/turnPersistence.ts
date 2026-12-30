/**
 * Durable turn dispatch activation & lossless turn-tape persistence for Roundtable turns.
 *
 * Bridges Roundtable external turns into V5's `turnDispatchInbox` (`queued -> running -> terminal`)
 * and `v3MasterSink` (`persistServerAuthoredTurnOutcome`), persisting both the `SwarmBoard`
 * snapshot tool row (for reload hydration) and the assistant summary/resolution text.
 */
import { SWARM_BOARD_TOOL_NAME, type SwarmMemberSnapshot, type SwarmSnapshot } from '@openclaude/protocol'
import {
  getTurnDispatchByDispatchId,
  indexTurn,
  recordTurnDispatchRunning,
  reserveTurnIndex,
} from '@openclaude/storage'
import { buildDurableSwarmBoardInput, formatSwarmWorkingDetail } from '../engine/antigravitySwarmFormat.js'
import type { TurnToolEntry } from '../engine/engineEvents.js'
import type { InboundDispatchHost } from '../inbound/types.js'
import type { TapePersistResult } from '../session/types.js'
import { isMatchingRejectedDispatch } from '../contracts/routeTurnControl.js'
import type { persistServerAuthoredTurnOutcome } from '../sessionTurnOutcome.js'
import type { AgentSession } from '../sessionTypes.js'
import type { RoundtableLeaderProgress } from './leaderProgress.js'
import type { DispatchTurnContext } from '../turnDispatchInbox.js'
import { getDispatchContext, notifyDispatchRunningReceipt } from '../contracts/routeDispatchFrames.js'
import {
  deriveLosslessTurnKey,
  getV3MasterSinkOrNull,
  isCommercialManagedRuntime,
} from '../v3MasterSink.js'

export interface RoundtableTurnReservation {
  turnIndex: number
  turnKey: string
  messageId: string
  dispatchContext?: DispatchTurnContext
  cancelledBeforeStart: boolean
  durableEnabled: boolean
}

export interface RoundtableUsageTotals {
  cost?: number
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

type PersistedTurnUsage = NonNullable<
  Parameters<typeof persistServerAuthoredTurnOutcome>[0]['usage']
> & { cost?: number }

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function buildRoundtablePersistedUsage(opts: {
  turnIndex: number
  model?: string
  traceId?: string
  usageTotals?: RoundtableUsageTotals
  snapshot?: SwarmSnapshot | null
}): PersistedTurnUsage {
  const { turnIndex, model, traceId, usageTotals, snapshot } = opts
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let totalTokens: number | undefined
  let cost: number | undefined

  if (usageTotals) {
    const rawIn = positiveFinite(usageTotals.inputTokens)
    const rawOut = positiveFinite(usageTotals.outputTokens)
    const rawTotal = positiveFinite(usageTotals.totalTokens)
    const rawCost = positiveFinite(usageTotals.cost)
    if (rawIn !== undefined) inputTokens = Math.round(rawIn)
    if (rawOut !== undefined) outputTokens = Math.round(rawOut)
    if (rawTotal !== undefined) totalTokens = Math.round(rawTotal)
    if (rawCost !== undefined) cost = Number(rawCost.toFixed(6))
  } else if (snapshot) {
    let sumIn = 0
    let sumOut = 0
    let sumCost = 0
    for (const member of snapshot.members ?? []) {
      const m = member as SwarmMemberSnapshot & { tokensIn?: unknown; tokensOut?: unknown }
      const mIn = positiveFinite(m.inputTokens) ?? positiveFinite(m.tokensIn) ?? 0
      const mOut = positiveFinite(m.outputTokens) ?? positiveFinite(m.tokensOut) ?? 0
      const mCost = positiveFinite(m.costUsd) ?? 0
      sumIn += mIn
      sumOut += mOut
      sumCost += mCost
    }
    const metaCost = positiveFinite(snapshot.roundtable?.totalCostUsd) ?? 0
    const effectiveCost = Math.max(sumCost, metaCost)
    if (sumIn > 0) inputTokens = Math.round(sumIn)
    if (sumOut > 0) outputTokens = Math.round(sumOut)
    if (effectiveCost > 0) cost = Number(effectiveCost.toFixed(6))
  }

  if (totalTokens === undefined) {
    const derived = (inputTokens ?? 0) + (outputTokens ?? 0)
    if (derived > 0) totalTokens = Math.round(derived)
  }

  return {
    turn: turnIndex,
    ...(model ? { model } : {}),
    ...(traceId ? { traceId } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
  }
}

export function buildRoundtableSwarmToolEntry(
  snapshot: SwarmSnapshot,
  turnStartedAt: number,
  eventOrdinal = 1,
): TurnToolEntry {
  const blockId = `rt-${snapshot.swarmId}`
  const durableInput = buildDurableSwarmBoardInput(snapshot)
  const summary = formatSwarmWorkingDetail(snapshot)
  const startedAt = snapshot.startedAt ?? turnStartedAt
  const now = Date.now()
  return {
    toolUseId: blockId,
    blockId,
    toolName: SWARM_BOARD_TOOL_NAME,
    inputJson: durableInput,
    inputPreview: durableInput.title.slice(0, 500),
    output: summary,
    completed: true,
    isError: snapshot.phase === 'error',
    durationMs: Math.max(0, now - startedAt),
    ts: now,
    arrivedAt: startedAt,
    eventOrdinal,
  }
}

async function reserveLogicalTurnIdentity(
  session: AgentSession,
  sessionKey: string,
  durableEnabled: boolean,
): Promise<{ turnIndex: number; turnKey: string; messageId: string }> {
  let turnIndex: number
  try {
    turnIndex = await reserveTurnIndex(sessionKey, {
      minimumLastTurn: session.turns,
    })
  } catch (err) {
    if (durableEnabled) throw err
    turnIndex = Math.max(1, (session.turns ?? 0) + 1)
  }
  const turnKey = deriveLosslessTurnKey({
    sessionId: session.peerId,
    agentId: session.agentId,
    turnIndex,
    status: 'completed',
    text: '',
  })
  const messageId = `srv-${session.peerId}-${session.agentId}-t${turnIndex}`
  return { turnIndex, turnKey, messageId }
}

/**
 * Reserve a logical turn index/key, bind owner locators onto `session`, and
 * transition `turnDispatchInbox` from `queued -> running` when durable dispatch
 * context is attached to the inbound frame.
 */
export async function activateRoundtableTurnDispatch(opts: {
  host: InboundDispatchHost
  frame: object
  session: AgentSession
  sessionKey: string
  requestId?: string
}): Promise<RoundtableTurnReservation> {
  const { host, frame, session, sessionKey, requestId } = opts
  const dispatchContext = getDispatchContext(frame)
  const durableEnabled =
    Boolean(dispatchContext) || getV3MasterSinkOrNull() !== null || isCommercialManagedRuntime()

  const { turnIndex, turnKey, messageId } = await reserveLogicalTurnIdentity(
    session,
    sessionKey,
    durableEnabled,
  )

  session._currentTurnIndex = turnIndex
  session._currentTurnKey = turnKey

  if (!dispatchContext) {
    return {
      turnIndex,
      turnKey,
      messageId,
      cancelledBeforeStart: false,
      durableEnabled,
    }
  }

  let runningRow: Awaited<ReturnType<typeof recordTurnDispatchRunning>> = null
  let recordErr: unknown
  try {
    runningRow = await recordTurnDispatchRunning({
      userId: dispatchContext.uid,
      sessionId: dispatchContext.sessionId,
      clientMessageId: dispatchContext.clientMessageId,
      agentId: session.agentId,
      turnIndex,
      turnKey,
      requestId: typeof requestId === 'string' && requestId !== '' ? requestId : null,
      createdAt: Date.now(),
    })
  } catch (err) {
    recordErr = err
  }

  if (recordErr !== undefined || runningRow === null) {
    if (recordErr === undefined) {
      try {
        const current = await getTurnDispatchByDispatchId(
          dispatchContext.dispatchId,
          dispatchContext.attemptNo,
        )
        const sessionDispatchShape = {
          userId: dispatchContext.uid,
          sessionId: dispatchContext.sessionId,
          clientMessageId: dispatchContext.clientMessageId,
          dispatchId: dispatchContext.dispatchId,
          attemptNo: dispatchContext.attemptNo,
        }
        if (current && isMatchingRejectedDispatch(current, sessionDispatchShape)) {
          host.log.info('roundtable_dispatch_cancelled_before_start', {
            sessionKey,
            dispatchId: current.dispatchId,
            attemptNo: current.attemptNo,
          })
          return {
            turnIndex,
            turnKey,
            messageId,
            dispatchContext,
            cancelledBeforeStart: true,
            durableEnabled,
          }
        }
      } catch (err) {
        recordErr = err
      }
    }
    await host._failClosedOnRunningCasMiss({
      userId: dispatchContext.uid,
      sessionId: dispatchContext.sessionId,
      clientMessageId: dispatchContext.clientMessageId,
      dispatchId: dispatchContext.dispatchId,
      cause: recordErr,
    })
  }

  session._currentDispatch = {
    userId: dispatchContext.uid,
    sessionId: dispatchContext.sessionId,
    clientMessageId: dispatchContext.clientMessageId,
    dispatchId: dispatchContext.dispatchId,
    attemptNo: dispatchContext.attemptNo,
  }
  if (runningRow) {
    notifyDispatchRunningReceipt(dispatchContext, runningRow)
  }

  return {
    turnIndex,
    turnKey,
    messageId,
    dispatchContext,
    cancelledBeforeStart: false,
    durableEnabled,
  }
}

type SessionManagerWithSettle = {
  _settleDrainedOwnerGroups?: (
    session: AgentSession,
    turnKey: string,
    groups: ReturnType<InboundDispatchHost['sessions']['drainPendingAgentGroups']>,
    outcome: TapePersistResult,
  ) => void
}

/**
 * Persist a completed, paused, interrupted, or errored Roundtable inbound turn
 * to `v3MasterSink` (or local SQLite in legacy mode) BEFORE sending `isFinal: true`.
 */
export async function persistRoundtableTurn(opts: {
  host: InboundDispatchHost
  session: AgentSession
  sessionKey: string
  reservation: RoundtableTurnReservation
  userText: string
  assistantText: string
  leader?: RoundtableLeaderProgress
  status: 'completed' | 'interrupted' | 'crashed'
  snapshot?: SwarmSnapshot | null
  turnStartedAt: number
  clientMessageId?: string
  requestId?: string
  model?: string
  traceId?: string
  errorCode?: string
  errorDetail?: string
  usageTotals?: RoundtableUsageTotals
}): Promise<TapePersistResult> {
  const {
    host,
    session,
    sessionKey,
    reservation,
    userText,
    assistantText,
    status,
    snapshot,
    turnStartedAt,
    clientMessageId,
    requestId,
    model,
    traceId,
    errorCode,
    errorDetail,
    usageTotals,
  } = opts
  const { turnIndex, turnKey, dispatchContext, durableEnabled } = reservation

  const drainedGroups =
    typeof host.sessions.drainPendingAgentGroups === 'function'
      ? host.sessions.drainPendingAgentGroups(session, turnKey)
      : []

  const tools = Array.from(opts.leader?.tools.values() ?? [])
  if (snapshot) {
    const board = opts.leader?.board
    tools.push({
      ...buildRoundtableSwarmToolEntry(snapshot, turnStartedAt, board?.eventOrdinal),
      ...board,
    })
  }

  const finalText =
    assistantText.trim().length > 0
      ? assistantText
      : status === 'interrupted'
        ? '**圆桌讨论已取消**'
        : ''
  const assistantSegments = opts.leader?.withFinalText(finalText)
  const safeText = assistantSegments?.map((s) => s.text).join('') ?? finalText

  if (
    !safeText &&
    tools.length === 0 &&
    drainedGroups.length === 0 &&
    !errorCode &&
    !errorDetail
  ) {
    return 'skipped'
  }

  session.turns = Math.max(session.turns, turnIndex)
  session.currentUserText = userText
  session.currentAssistantBuf = safeText
  session.lastUsedAt = Date.now()

  if (durableEnabled) {
    void indexTurn(sessionKey, turnIndex, userText, safeText).catch((err) =>
      host.log.warn('roundtable_turn_index_failed', { sessionKey, turnIndex }, err),
    )
  }

  const usage = buildRoundtablePersistedUsage({
    turnIndex,
    model,
    traceId,
    usageTotals,
    snapshot,
  })

  try {
    const outcome = await host.sessions.persistServerAuthoredTurnOutcome({
      sessionKey,
      peerId: session.peerId,
      agentId: session.agentId,
      userId: session.userId,
      turnIndex,
      ...(clientMessageId ? { clientMessageId } : {}),
      turnKey,
      ...(dispatchContext
        ? {
            dispatch: {
              dispatchId: dispatchContext.dispatchId,
              attemptNo: dispatchContext.attemptNo,
            },
          }
        : {}),
      text: safeText,
      ...(assistantSegments ? { assistantSegments } : {}),
      status,
      ...(requestId ? { requestId } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(drainedGroups.length > 0 ? { agentGroups: drainedGroups } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(errorDetail ? { errorDetail } : {}),
      usage,
    })
    const settleFn = (host.sessions as unknown as SessionManagerWithSettle)._settleDrainedOwnerGroups
    if (typeof settleFn === 'function' && drainedGroups.length > 0) {
      settleFn.call(host.sessions, session, turnKey, drainedGroups, outcome)
    }
    return outcome
  } catch (err) {
    if (durableEnabled) {
      host.log.error(
        'roundtable_turn_persist_failed',
        { sessionKey, turnIndex, status },
        err as Error,
      )
      throw err
    }
    return 'skipped'
  }
}

/**
 * Persist a sideband Roundtable conclusion (triggered from the drawer via
 * `action: "conclude"` or background `action: "next_round"` converging) so the
 * concluded SwarmBoard snapshot and resolution summary survive page reload.
 */
export async function persistSidebandRoundtableConclusion(opts: {
  host: InboundDispatchHost
  session: AgentSession
  sessionKey: string
  snapshot: SwarmSnapshot
  summaryText: string
  model?: string
  traceId?: string
  usageTotals?: RoundtableUsageTotals
}): Promise<{ messageId?: string; outcome: TapePersistResult }> {
  const { host, session, sessionKey, snapshot, summaryText, model, traceId, usageTotals } = opts
  const durableEnabled = getV3MasterSinkOrNull() !== null || isCommercialManagedRuntime()
  if (!durableEnabled) {
    return { outcome: 'skipped' }
  }
  try {
    const { turnIndex, turnKey, messageId } = await reserveLogicalTurnIdentity(
      session,
      sessionKey,
      durableEnabled,
    )
    session.turns = Math.max(session.turns, turnIndex)
    session.lastUsedAt = Date.now()
    const tools = [buildRoundtableSwarmToolEntry(snapshot, snapshot.startedAt ?? Date.now(), 1)]
    const usage = buildRoundtablePersistedUsage({
      turnIndex,
      model,
      traceId,
      usageTotals,
      snapshot,
    })
    const outcome = await host.sessions.persistServerAuthoredTurnOutcome({
      sessionKey,
      peerId: session.peerId,
      agentId: session.agentId,
      userId: session.userId,
      turnIndex,
      turnKey,
      text: summaryText,
      status: 'completed',
      tools,
      usage,
    })
    return { messageId, outcome }
  } catch (err) {
    host.log.warn('roundtable_sideband_conclude_persist_failed', { sessionKey }, err as Error)
    return { outcome: 'dropped' }
  }
}
