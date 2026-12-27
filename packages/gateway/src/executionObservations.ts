/**
 * Runtime observations for one attempt, including its terminal output and
 * usage projection. The recorder is per attempt; read counters and the trace
 * from that attempt's live state when it ends, not when the hook is created.
 */
import { applyEfficiencyToolObservation } from './agentEfficiencyGuard.js'
import { applyPlatformCostIfMissing } from './usageCost.js'
import { normalizeAssistantOutputUiFences } from './uiFenceNormalize.js'
import { createTurnUsageRecorder, mapTurnTerminalStatus, type TurnTerminalStatus } from './telemetry/turnUsage.js'
import type { TurnAttemptParams, TurnAttemptState, TurnRunnerDeps } from './session/turnState.js'

type AttemptObservations = Pick<TurnRunnerDeps,
  'applyEfficiencyToolObservation' | 'applyPlatformCostIfMissing' | 'normalizeAssistantOutputUiFences'
  | 'mapTurnTerminalStatus' | 'recordTurnUsage'>

export function bindAttemptObservations(
  state: Pick<TurnAttemptState, 'turnToolCallCount'>,
  params: Pick<TurnAttemptParams, 'session' | 'prevTurns' | 'turnStartTime' | 'requestId'>,
): AttemptObservations {
  const turnUsage = createTurnUsageRecorder()
  const { session, prevTurns, turnStartTime, requestId } = params
  return {
    normalizeAssistantOutputUiFences,
    applyPlatformCostIfMissing,
    applyEfficiencyToolObservation,
    mapTurnTerminalStatus: (args) => mapTurnTerminalStatus(args),
    recordTurnUsage: (terminalStatus, usage, turnIndex = Math.max(session.turns, prevTurns + 1)) =>
      turnUsage.record({
        agentId: session.agentId,
        sessionKey: session.sessionKey,
        turnIndex,
        usage: {
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          cacheReadTokens: usage?.cacheReadTokens ?? 0,
          cacheCreationTokens: usage?.cacheCreationTokens ?? 0,
          costUsd: usage?.costUsd ?? 0,
          model: usage?.model ?? session.model,
        },
        toolCalls: state.turnToolCallCount,
        durationMs: Date.now() - turnStartTime,
        terminalStatus: terminalStatus as TurnTerminalStatus,
        ...(requestId ? { requestId } : {}),
        ...(session._currentTurnTraceId ? { traceId: session._currentTurnTraceId } : {}),
      }),
  }
}
