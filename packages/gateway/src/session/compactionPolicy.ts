/**
 * Session compaction policy and result projections only. The lifecycle owner
 * controls locking, submission, durable checkpoint writes, restarts and telemetry.
 */
import { estimateModelHistoryTokens } from '@openclaude/protocol/modelHistory'
import { resolveNativeCompactMode } from '../contracts/engineProfiles.js'
import { safeSliceHead } from '../contracts/previewSlice.js'
import type { RollingCheckpointSummaryResult } from '../sessionCheckpointAnchors.js'
import type { AgentSession } from '../sessionTypes.js'
import { canRunLocalCcbNativeSlashCompact } from './autoCompactState.js'
import type { PromptQueueExecutionFence } from './types.js'

export interface SessionCompactOptions {
  instructions?: string
  requestId?: string
  /** 'manual' (default, user/WS initiated) or 'auto' (seamless background auto-compact). */
  mode?: 'manual' | 'auto'
  /** B3: Caller already holds its own single inbound clientTurn (allow _activeClientTurnCount <= 1, still reject >= 2). */
  allowSingleSelfClientTurn?: boolean
  /** B3: Active prompt-queue execution fence owned by caller so inner local CCB `/compact` shares the same owner. */
  queueExecutionFence?: PromptQueueExecutionFence
  /** Caller already holds `session.lock` (used ONLY by in-turn universal overflow auto-recovery). */
  skipLock?: boolean
  /** Force durable Rolling Checkpoint Reset regardless of engine native compact support. */
  forceCheckpointReset?: boolean
  /** Optional test seam / override for loading persisted session history. */
  loadHistoryMessages?: () => Promise<unknown[] | null>
  /** Optional test seam / override for checkpoint persistence directory. */
  checkpointDir?: string
}

export interface SessionCompactOutcome {
  ok: boolean
  supported: boolean
  engine: string
  strategy?: 'native_summary' | 'checkpoint_reset'
  beforeTokens?: number
  afterTokens?: number
  beforeBytes?: number
  afterBytes?: number
  droppedEntries?: number
  summaryPreview?: string
  error?: string
}

export function slashCompactionPrompt(instructions?: string): string {
  return instructions
    ? `/compact ${instructions}`
    : '/compact preserve the user goal, decisions, constraints, current work, files, errors, and next steps'
}

export function sessionBusyForCompact(session: AgentSession, maxClientTurns: number): boolean {
  return (
    (session._activeTurnCount ?? 0) > 0 ||
    (session._activeClientTurnCount ?? 0) > maxClientTurns ||
    (session._idleInternalTurns ?? 0) > 0
  )
}

export type CompactRunner = AgentSession['runner'] & { restartForConfigChange?: () => Promise<void> }

export function resolveCompactionPlan(
  session: AgentSession,
  engine: string,
  opts: SessionCompactOptions,
): { mode: 'slash_compact' | 'rpc_handoff' | 'checkpoint_reset'; nonTerminalRunner?: CompactRunner } {
  const runner: CompactRunner = session.runner
  const backend = runner.executionBackend?.kind
  // A remote Codex shutdown would stop its lane. Keep the original adapter for
  // non-terminal restart, including adapters that expose restart without a backend.
  const nonTerminalRunner = backend === 'codex-app-server-v1' || typeof runner.restartForConfigChange === 'function'
    ? runner
    : undefined
  const nativeMode = resolveNativeCompactMode(runner.capabilities, engine)
  if (canRunLocalCcbNativeSlashCompact(session, nativeMode === 'slash_compact', Boolean(backend), opts)) {
    return { mode: 'slash_compact' }
  }
  if (!opts.forceCheckpointReset && !backend && !nonTerminalRunner && nativeMode === 'rpc_handoff') {
    return { mode: 'rpc_handoff' }
  }
  return { mode: 'checkpoint_reset', nonTerminalRunner }
}

type CompactMeasurements = Pick<SessionCompactOutcome,
  'beforeBytes' | 'afterBytes' | 'beforeTokens' | 'afterTokens' | 'droppedEntries'>

// Only numeric measurements go to telemetry. The preview belongs to the caller.
function projectCompaction(
  session: AgentSession,
  engine: string,
  strategy: NonNullable<SessionCompactOutcome['strategy']>,
  summary: string,
  measurements: CompactMeasurements,
) {
  const event = {
    eventKind: 'context_compacted',
    sessionKey: session.sessionKey,
    agentId: session.agentId || 'main',
    turnIndex: session.turns > 0 ? session.turns : undefined,
    engine,
    model: session.model,
    compactionScope: 'session',
    compactionStrategy: strategy,
    ...measurements,
  } as const
  const outcome = {
    ok: true,
    supported: true,
    engine,
    strategy,
    ...measurements,
    ...(summary ? { summaryPreview: safeSliceHead(summary, 280) } : {}),
  } as const
  return { event, outcome }
}

export type CompactionProjection = ReturnType<typeof projectCompaction>

export function projectCheckpointCompaction(
  session: AgentSession,
  engine: string,
  checkpoint: RollingCheckpointSummaryResult,
): CompactionProjection {
  const { summary, beforeBytes, afterBytes, beforeTokens, afterTokens, droppedEntries } = checkpoint
  return projectCompaction(session, engine, 'checkpoint_reset', summary, {
    beforeBytes, afterBytes, beforeTokens, afterTokens, droppedEntries,
  })
}

export function projectNativeCompaction(
  session: AgentSession,
  engine: string,
  beforeTokens: number | undefined,
  summary: string,
): CompactionProjection {
  return projectCompaction(session, engine, 'native_summary', summary, {
    ...(beforeTokens !== undefined ? { beforeTokens } : {}),
    ...(summary ? {
      afterTokens: estimateModelHistoryTokens(summary),
      afterBytes: Buffer.byteLength(summary, 'utf8'),
    } : {}),
  })
}
