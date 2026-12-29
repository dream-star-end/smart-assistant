import type { McpCallerScope } from '../callerIdentity.js'
import type { ExtendedInboundMessage } from '../inbound/types.js'
import type { AgentSession } from '../sessionTypes.js'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from './engineCollaboration.js'
import { userSentTurnFrames } from './routeWireFrames.js'

type Intent = {
  name: string | null
  operation: 'create' | 'update' | 'delete'
  personal: boolean
  clientMessageId: string
  frame: ExtendedInboundMessage
  attempt?: { scope: McpCallerScope; current: () => boolean }
}

// The logical-turn controller is assigned under session.lock, never while queued.
// Neither the prompt nor the reusable MCP connection carries a write grant.
const intents = new WeakMap<AbortController, Intent>()
const spent = new WeakSet<ExtendedInboundMessage>()

function directText(frame: ExtendedInboundMessage, clientMessageId: string) {
  const { text, displayText, recovery, replyTo, media, imageEdit } = frame.content
  if (!userSentTurnFrames.has(frame) || frame.channel !== 'webchat' || frame.peer.kind !== 'dm' ||
      !/^(?:webh?|prompt-queue):/.test(frame.idempotencyKey) ||
      frame.clientMessageId !== clientMessageId || /^(?:sta-cb-|lsc-|cron-)/.test(clientMessageId) ||
      frame._syntheticBarrierOwner !== undefined || frame._onSyntheticQueued !== undefined ||
      recovery || replyTo || media?.length || imageEdit || frame.roundtableHandoff ||
      typeof text !== 'string' || text.length > 120 || (displayText != null && displayText !== text)) return
  return text.trim()
}

function directCommand(frame: ExtendedInboundMessage, clientMessageId: string) {
  const text = directText(frame, clientMessageId)
  if (!text) return
  // The only nameless command is an explicit request to create one NEW
  // personal method. Existing rows always require a named, different verb.
  if (/^(?:请)?(?:帮我)?(?:把|将)(?:这套|这个|上述|刚才的)(?:流程|方法|操作)(?:保存|存)为个人技能[。！!]?$/u.test(text)) {
    return { name: null, operation: 'create' as const, personal: true, clientMessageId, frame }
  }
  // Only a complete, independently sent instruction, never a quote or a clause.
  const m = /^(?:请)?(?:帮我)?(?:(?:把|将)(?:这套|这个|上述)(?:流程|方法|操作))?(保存为?|新建|创建|更新|删除)(个人)?技能[ ：:]+([a-z0-9-]{1,64})[。！!]?$/u.exec(text)
  if (!m) return
  const operation: Intent['operation'] = m[1] === '删除' ? 'delete' : m[1] === '更新' ? 'update' : 'create'
  return { name: m[3], operation, personal: !!m[2], clientMessageId, frame }
}

export function bindSkillWriteIntent(session: AgentSession, frame: ExtendedInboundMessage, clientMessageId: string) {
  const turn = session._externalTurnAbort
  if (!turn || turn.signal.aborted || spent.has(frame) || session.peerId !== frame.peer.id ||
      !isTopLevelInteractiveSessionKey(session.sessionKey) || !isTopLevelCollabAgent(session.agentId)) return
  const intent = directCommand(frame, clientMessageId)
  if (intent) intents.set(turn, intent)
}

function active(session: AgentSession) {
  const turn = session._externalTurnAbort
  if (!turn || turn.signal.aborted || session.channel !== 'webchat' || session.parentSessionKey ||
      session._turnReadOnly || session._turnInternalCompact || session._advisorTurn) return
  const intent = intents.get(turn)
  if (!intent || spent.has(intent.frame) || intent.clientMessageId !== session._runningClientMessageId) return
  if (!intent.personal && (session.projectId || session.turnChatProjectId)) return
  return intent
}

/** Enroll only the MCP caller actually issued by this live attempt. A retry
 * sharing a logical turn and trace still gets a new caller scope. */
export function bindSkillWriteAttempt(
  session: AgentSession, prior: McpCallerScope | undefined, current: () => boolean,
): McpCallerScope | undefined {
  const intent = active(session)
  if (!intent) return prior
  const scope = prior ?? {
    sessionKey: session.sessionKey, agentId: session.agentId,
    traceId: session._currentTurnTraceId, callers: new Set<string>(),
  }
  intent.attempt = { scope, current }
  return scope
}

export function checkSkillWriteIntent(
  session: AgentSession, callerHash: string, name: string, operation: unknown, consume: boolean,
): boolean {
  const intent = active(session)
  if (!intent?.attempt || intent.operation !== operation ||
      (intent.name === null ? !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) : intent.name !== name) ||
      !intent.attempt.scope.callers.has(callerHash) || !intent.attempt.current() ||
      !session._persistActiveTurn || !session._currentTurnKey) return false
  if (consume) spent.add(intent.frame)
  return true
}
