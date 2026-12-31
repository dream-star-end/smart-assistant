import { createLimitRegistry } from '@openclaude/kernel'
import {
  canEmbedMemoryText,
  isPersonalMemoryRuntime,
  memoryDecisionAvailable,
} from '@openclaude/storage'
import { contextFacadeEnabled } from './contextFacade.js'
import { shouldOmitPlatformMcp } from './engine/codexMcpPolicy.js'
import { mayProjectPersonalHints } from './engine/memoryPromptPolicy.js'
import { createLogger } from './logger.js'
import { completeMedia, takeMediaReceipt } from './mediaLearning.js'
import { mediaIntent } from './mediaSelection.js'
import type { AgentSession } from './sessionTypes.js'
import { type FeedbackGrant, feedbackScope } from './taskFeedbackScope.js'
import type { MediaEvidence, MediaRecall, MediaTurn } from './taskMediaDelivery.js'
import { type PreparedMedia, searchTaskMedia } from './taskMediaSearch.js'

const limits = createLimitRegistry()
const matching = 'gateway.memory_media.task_ms'
limits.register({
  id: matching,
  domain: 'gateway.memory_media',
  tier: 'L2_budget',
  unit: 'ms',
  owner: 'gateway',
  value: 45000,
  tunable: true,
  onHit: 'backpressure',
  rationale:
    'One quality-first window for overlap with runner prep, original lookup, Gemini evidence and decision',
})
const log = createLogger({ module: 'taskMediaRecall' })

async function untilStopped<T>(pending: Promise<T>, signal: AbortSignal) {
  if (signal.aborted) return
  let stop!: () => void
  const stopped = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined)
    signal.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([pending, stopped])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

export function beginTaskMedia(
  session: AgentSession,
  text: string,
  turn: MediaTurn,
): MediaRecall | undefined {
  const prior = takeMediaReceipt(session)
  if (
    !turn.enabled ||
    !turn.policy.allowed ||
    !turn.current() ||
    session.channel !== 'webchat' ||
    !isPersonalMemoryRuntime() ||
    !contextFacadeEnabled() ||
    session.parentSessionKey ||
    shouldOmitPlatformMcp(session.agentId, session.sessionKey) ||
    !memoryDecisionAvailable()
  )
    return
  const task = mediaIntent(
    text,
    turn.policy,
    turn.files.some((f) => f.mime.startsWith('image/')),
  )
  // A new upload makes “this one” ambiguous on both sides of this turn.
  // Consume the prior receipt but keep retrieval and submission independent.
  const mixed = turn.hasCurrentAttachments || turn.files.length > 0
  if (!task && (mixed || !prior || !canEmbedMemoryText(text))) return
  const s = feedbackScope(session, 'media')
  if (!s) return
  const key = `agent:${s.agent}:webchat:dm:${s.peer}`
  const current = () =>
    !turn.signal.aborted &&
    turn.current() &&
    session.sessionKey === key &&
    session.agentId === s.agent &&
    session.peerId === s.peer &&
    (session.projectId ?? null) === s.board &&
    (session.turnChatProjectId ?? null) === s.chat &&
    mayProjectPersonalHints(s.agent, key, s.revision)
  if (!current()) return
  const clock = AbortSignal.timeout(limits.resolve(matching))
  const signal = AbortSignal.any([clock, turn.signal])
  const since = Date.now()
  let grant: FeedbackGrant | undefined
  const selected = new Map<MediaEvidence, PreparedMedia>()
  const sent = new Map<MediaEvidence, boolean>()
  const ready = (async () => {
    if (!task) return []
    const result = await untilStopped(searchTaskMedia(s, task, turn, signal, current), signal)
    if (!current()) return []
    grant = result?.grant
    for (const item of result?.rows ?? []) selected.set(item.evidence, item)
    log.info('memory_media_recall', {
      stage: task.stage,
      selected: selected.size,
      imageQuery: !!result?.imageQuery,
      observed: result?.observed ?? 0,
      deadline: clock.aborted,
      elapsedMs: Date.now() - since,
    })
    return [...selected.keys()]
  })().catch(() => {
    log.warn('memory_media_recall_unavailable')
    return []
  })
  return {
    ready: () => ready,
    acknowledge(evidence, native) {
      if (selected.has(evidence)) sent.set(evidence, native)
    },
    finish(completed) {
      if (!completed || !current() || mixed) return
      const delivered = [...sent].map(([item, native]) => ({
        ...selected.get(item)!.material,
        native,
      }))
      return completeMedia(session, s, task?.stage ?? 'produce', text, prior, delivered, grant)
    },
  }
}
