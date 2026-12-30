import type { AgentSession } from '../sessionTypes.js'
import type { SessionSubmitHost } from '../sessionSubmit.js'
import type { beginMemoryPromptScope } from '../engine/memoryPromptPolicy.js'
import type { TurnUserInput } from './types.js'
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

type SubmitInputs = ReturnType<SessionSubmitHost['_turnServices']['beginSubmitInputs']>

export function bindSubmitRecall(args: {
  session: AgentSession
  inputs: SubmitInputs
  turnUserText: string
  memoryTurnPolicy: MemoryTurnPolicyDecision
  logicalTurnAbort: AbortController
  promptScope: ReturnType<typeof beginMemoryPromptScope>
  bindHints: boolean
  continuity: boolean
  narrow: boolean
}) {
  const { session, inputs, turnUserText, memoryTurnPolicy, logicalTurnAbort, promptScope, bindHints, continuity, narrow } = args
  // Overlap authorized recall with normal payload preparation. The
  // submit lock owns this scope, including overflow retries and aborts.
  const authority = inputs.contextAuthorities.mintTurn()
  const current = () => !!authority && !authority.revoked && !logicalTurnAbort.signal.aborted &&
    authority.expiresAt > Date.now() && promptScope.current()
  const stats = recallTrace()
  const task = inputs.taskMemory?.({
    policy: memoryTurnPolicy, signal: logicalTurnAbort.signal,
    enabled: bindHints && !isRegisteredAssistantOrchestrator(session.sessionKey),
    current: () => !!authority && !authority.revoked && promptScope.current() &&
      (authority.expiresAt > Date.now() || inputs.contextAuthorities.mintTurn()?.turnId === authority.turnId),
    observe: stats.bind(true),
  })
  let provided = 0
  let turnRecall: Promise<(() => void) | undefined> | undefined
  if (bindHints) {
    const implicit = shouldEnableImplicitMemoryRecall({
      continuity,
      channel: session.channel,
      userId: session.userId,
      parentSessionKey: session.parentSessionKey,
      sessionKey: session.sessionKey,
      turnUserText,
      memoryTurnPolicy,
    })
    const semantic = {
      file: undefined, continuity, implicit, signal: logicalTurnAbort.signal,
      observe: stats.bind(!!task?.ready || implicit),
    }
    turnRecall = session.runner.bindTurnRecall?.(
      turnUserText, memoryTurnPolicy.allowed && current(),
      () => task?.ready ? Promise.resolve(null) : inputs.readRecall(semantic),
      { current, onProvided: count => { provided = count }, narrow, semantic },
    )
    // Prevent premature unhandledRejection while prepareSubmitRunnerPayload awaits before `await turnRecall`.
    turnRecall?.catch(() => undefined)
  }
  return { turnRecall, task, current, provided: () => provided + (task?.count() ?? 0), stats, completed: false }
}

// The pinned submit and attempt share this generation, not the resident runner.
// No memory text enters the user observation, retry history or replay record.
type Hint = { input: TurnUserInput; acknowledge?: () => void }
const hints = new WeakMap<AgentSession, (input: TurnUserInput) => Hint | undefined>()

export function pinTaskHint(
  session: AgentSession, initial: TurnUserInput, retries: string[],
  apply: (input: TurnUserInput) => TurnUserInput, acknowledge: () => void,
) {
  hints.set(session, input => {
    if (session._turnInternalCompact || session._turnReadOnly) return
    if (input !== initial && !(typeof input === 'string' && retries.includes(input))) return
    const next = apply(input)
    if (next !== input) return { input: next, acknowledge }
  })
}

export function taskHintInput(session: AgentSession, input: TurnUserInput): Hint {
  return hints.get(session)?.(input) ?? { input }
}

export function clearTaskHint(session: AgentSession) {
  hints.delete(session)
}
