import { memoryDecisionAvailable, type MemoryTurnPolicyDecision } from '@openclaude/storage'
import { isRegisteredAssistantOrchestrator } from '../engine/assistantOrchestratorHook.js'
import { implicitMemoryTask, type RecallProof } from '../engine/semanticIndex.js'

const PERSONAL_DM_CHANNELS = new Set([
  'webchat', 'wechat', 'wecom', 'feishu', 'dingtalk', 'qq', 'telegram', 'discord', 'slack',
])

function isPersonalDirectChannel(channel: string, sessionKey: string): boolean {
  if (!PERSONAL_DM_CHANNELS.has(channel)) return false
  if (channel === 'webchat') return !sessionKey.includes(':group:') && !sessionKey.includes(':channel:')
  return sessionKey.includes(`:${channel}:dm:`)
}

// Pin the recall decision and trace to submit's generation. The registry,
// policy service and delivery journal remain owned by the resident gateway.
export function shouldEnableImplicitMemoryRecall(input: {
  continuity: boolean
  channel: string
  userId?: string | null
  parentSessionKey?: string | null
  sessionKey: string
  turnUserText: string
  memoryTurnPolicy: MemoryTurnPolicyDecision
  decisionAvailable?: boolean
}): boolean {
  return (
    !input.continuity &&
    isPersonalDirectChannel(input.channel, input.sessionKey) &&
    Boolean(input.userId) &&
    !input.parentSessionKey &&
    implicitMemoryTask(input.turnUserText, input.memoryTurnPolicy) &&
    !isRegisteredAssistantOrchestrator(input.sessionKey) &&
    (input.decisionAvailable ?? memoryDecisionAvailable())
  )
}

type Observer = NonNullable<RecallProof['observe']>
type Event = Parameters<Observer>[0]

/** One aggregate per actual lookup. Do not emit input, hashes, identities or the
 * selected file. A successful provider request is not proof of adoption. */
export function recallTrace() {
  const counts: Partial<Record<Event, number>> = {}
  let mode: 'implicit' | 'explicit' | undefined
  const observe: Observer = event => {
    counts[event] = (counts[event] ?? 0) + 1
  }
  return {
    bind(implicit: boolean): Observer {
      mode = implicit ? 'implicit' : 'explicit'
      return observe
    },
    snapshot(delivered: number, completed: boolean) {
      if (!mode || !Object.keys(counts).length) return
      return { mode, ...counts, hintProvided: delivered > 0, turnCompleted: completed }
    },
  }
}
