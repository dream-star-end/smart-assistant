/**
 * Shared in-memory state and predicates for session auto-compaction.
 *
 * Extracted from `sessionAutoCompact.ts` so `sessionLifecycle.ts` can clear watermark
 * state and query native slash-compact eligibility without forming a cycle with
 * `sessionAutoCompact.ts -> sessionLifecycle.ts` (`compactSession`).
 */
import type { AgentSession } from '../sessionTypes.js'

export interface SessionContextWatermark {
  usedRatio: number
  usedTokens: number
  windowTokens: number
  estimatedBytes: number
  updatedAt: number
}

export interface SessionAutoCompactState {
  watermark: SessionContextWatermark
  /** Epoch ms timestamps of recent successful auto-compactions (pruned to 15m window). */
  recentRuns: number[]
}

export const sessionAutoStates = new Map<string, SessionAutoCompactState>()

export function getOrCreateAutoCompactState(sessionKey: string): SessionAutoCompactState {
  let state = sessionAutoStates.get(sessionKey)
  if (!state) {
    state = {
      watermark: {
        usedRatio: 0,
        usedTokens: 0,
        windowTokens: 200_000,
        estimatedBytes: 0,
        updatedAt: 0,
      },
      recentRuns: [],
    }
    sessionAutoStates.set(sessionKey, state)
  }
  return state
}

/** Clean up in-memory watermark and debounce state when a session is destroyed. */
export function clearSessionAutoCompactState(sessionKey: string): void {
  sessionAutoStates.delete(sessionKey)
}

export function canRunLocalCcbNativeSlashCompact(
  session: AgentSession,
  isCcbEngine: boolean,
  hasRemoteBackend: boolean,
  opts: { forceCheckpointReset?: boolean; skipLock?: boolean },
): boolean {
  if (opts.forceCheckpointReset || opts.skipLock || !isCcbEngine || hasRemoteBackend) {
    return false
  }
  if (session.runner.capabilities.supportsNativeCompact !== true) return false
  const ccbHist = (session.runner as { hasNativeConversationHistory?: boolean })
    .hasNativeConversationHistory
  return typeof ccbHist === 'boolean'
    ? ccbHist
    : Boolean(session.ccbSessionId || session.runner.nativeSessionId)
}
