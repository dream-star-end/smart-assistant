/**
 * Rolling Checkpoint handoff fallback for `prepareModelSwitch` (Feature P0-1).
 *
 * When the source engine does not support native compaction (`supportsNativeCompact === false`,
 * e.g. Antigravity / Zcode), reuse `compactSession`'s zero-model-call Rolling Checkpoint
 * summary builder (`buildRollingCheckpointSummary`) to synthesize a handoff summary so
 * "Compress & Switch" succeeds cleanly instead of throwing `MODEL_SWITCH_NATIVE_COMPACTION_UNAVAILABLE`.
 */
import { getEngineContextMessages } from '@openclaude/storage'
import { contextCompactionsTotal } from '../metrics.js'
import { buildRollingCheckpointSummary } from '../sessionCheckpointAnchors.js'
import { log } from '../sessionManagerLog.js'
import type { AgentSession } from '../sessionTypes.js'

export interface PrepareModelSwitchOptions {
  /** Optional test seam / override for loading persisted session history. */
  loadHistoryMessages?: () => Promise<unknown[] | null>
}

export interface CheckpointHandoffArtifact {
  summaryText: string
  source: 'checkpoint_reset'
  compactStartedAt: number
}

export async function buildModelSwitchCheckpointHandoff(
  session: AgentSession,
  engine: string,
  opts?: PrepareModelSwitchOptions,
): Promise<CheckpointHandoffArtifact | undefined> {
  const compactStartedAt = Date.now()
  let messages: unknown[] | null
  try {
    messages = opts?.loadHistoryMessages
      ? await opts.loadHistoryMessages()
      : await getEngineContextMessages(session.peerId, session.userId ?? 'default', {
          engine,
          currentUserText: '',
        })
  } catch (err) {
    log.warn(
      'prepareModelSwitch checkpoint handoff history load failed',
      { sessionKey: session.sessionKey, engine },
      err,
    )
    return undefined
  }
  if (!messages) return undefined
  const checkpoint = buildRollingCheckpointSummary(messages)
  const summaryText = checkpoint.summary.trim()
  if (checkpoint.beforeBytes === 0 || !summaryText) return undefined
  contextCompactionsTotal.inc({ engine, strategy: 'checkpoint_reset', outcome: 'ok' })
  return {
    summaryText,
    source: 'checkpoint_reset',
    compactStartedAt,
  }
}
